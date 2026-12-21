// WGSL rejects infinity and NaN in creation-time floating-point
// expressions. Preserve SPIR-V's raw values as private integer words,
// then bitcast them when the function runs.
use naga::{AddressSpace, Arena, Block, Constant, Expression as E, Function, GlobalVariable, Handle, Literal, Module, Range, Scalar, ScalarKind, Span, Statement, Type, TypeInner};
use std::collections::{BTreeSet, HashMap, HashSet};

type Result<T> = std::result::Result<T, String>;
type Expr = Handle<E>;
const SPAN: Span = Span::UNDEFINED;

fn bits(e: &E) -> Option<u32> {
    match *e {
        E::Literal(Literal::F16(value)) if !value.is_finite() => Some(value.to_f32().to_bits()),
        E::Literal(Literal::F32(value)) if !value.is_finite() => Some(value.to_bits()),
        _ => None,
    }
}

struct Runtime<'a> {
    constants: &'a Arena<Constant>,
    global_expressions: &'a Arena<E>,
    words: &'a HashMap<u32, Handle<GlobalVariable>>,
    affected: &'a HashSet<Expr>,
    cache: HashMap<Expr, Expr>,
    arena: Arena<E>,
    prelude: Block,
}

impl Runtime<'_> {
    fn add(&mut self, expression: E) -> Expr {
        let needs_emit = !expression.needs_pre_emit();
        let id = self.arena.append(expression, SPAN);
        if needs_emit {
            self.prelude.push(Statement::Emit(Range::new_from_bounds(id, id)), SPAN);
        }
        id
    }

    fn float(&mut self, value: u32, expr: &E) -> Expr {
        let pointer = self.add(E::GlobalVariable(self.words[&value]));
        let word = self.add(E::Load { pointer });
        let float = self.add(E::As { expr: word, kind: ScalarKind::Float, convert: None });
        if matches!(expr, E::Literal(Literal::F16(_))) {
            self.add(E::As { expr: float, kind: ScalarKind::Float, convert: Some(2) })
        } else {
            float
        }
    }

    fn global(&mut self, id: Expr) -> Result<Expr> {
        if let Some(&cached) = self.cache.get(&id) {
            return Ok(cached);
        }
        let expr = &self.global_expressions[id];
        let remapped = if let Some(value) = bits(expr) {
            self.float(value, expr)
        } else if let E::Constant(handle) = *expr {
            self.global(self.constants[handle].init)?
        } else {
            let mut operands = Vec::new();
            match expr {
                E::Compose { components, .. } => operands.extend(components),
                E::Splat { value, .. } => operands.push(*value),
                E::Literal(_) | E::ZeroValue(_) => {}
                _ => return Err("unsupported nonfinite constant expression".into()),
            }
            let map = operands.into_iter().map(|h| self.global(h).map(|r| (h, r))).collect::<Result<HashMap<_, _>>>()?;
            self.add(crate::remap::remap_expression(expr, &|operand| map[&operand]).ok_or("unsupported constant expression")?)
        };
        self.cache.insert(id, remapped);
        Ok(remapped)
    }

    fn function(mut self, function: &mut Function, globals: &[(Handle<GlobalVariable>, Expr)]) -> Result<()> {
        if globals.is_empty() && !function.expressions.iter().any(|(_, e)| match e {
            E::Constant(c) => self.affected.contains(&self.constants[*c].init),
            _ => bits(e).is_some(),
        }) {
            return Ok(());
        }
        let old = core::mem::take(&mut function.expressions);
        let mut handles = Vec::with_capacity(old.len());
        let mut dynamic = HashSet::new();
        for (id, expr) in old.iter() {
            let replacement = match expr {
                E::Constant(constant) if self.affected.contains(&self.constants[*constant].init) => {
                    dynamic.insert(id);
                    self.global(self.constants[*constant].init)?
                }
                _ => if let Some(value) = bits(expr) {
                    dynamic.insert(id);
                    self.float(value, expr)
                } else {
                    let expr = crate::remap::remap_expression(expr, &|operand| handles[operand.index()])
                        .ok_or("unsupported expression in shader with nonfinite constants")?;
                    self.arena.append(expr, old.get_span(id))
                },
            };
            handles.push(replacement);
        }
        let at = |id: Expr| handles[id.index()];
        for &(variable, init) in globals {
            let pointer = self.add(E::GlobalVariable(variable));
            let value = self.global(init)?;
            self.prelude.push(Statement::Store { pointer, value }, SPAN);
        }
        for (local, var) in function.local_variables.iter_mut() {
            if let Some(init) = var.init {
                if dynamic.contains(&init) {
                    let pointer = self.add(E::LocalVariable(local));
                    self.prelude.push(Statement::Store { pointer, value: at(init) }, SPAN);
                    var.init = None;
                } else {
                    var.init = Some(at(init));
                }
            }
        }
        let ranges = |r: &Range<E>| match r.first_and_last() {
            Some((first, last)) => Range::new_from_bounds(at(first), at(last)),
            None => r.clone(),
        };
        if !crate::remap::remap_block(&mut function.body, &at, &ranges) {
            return Err("unsupported statement in shader with nonfinite constants".into());
        }
        self.prelude.append(&mut function.body);
        function.body = self.prelude;
        function.expressions = self.arena;
        let names = core::mem::take(&mut function.named_expressions);
        function.named_expressions.extend(names.into_iter().map(|(id, name)| (at(id), name)));
        Ok(())
    }
}

pub(super) fn lower(module: &mut Module) -> Result<()> {
    let mut affected = HashSet::new();
    let mut words = BTreeSet::new();
    for (id, expr) in module.global_expressions.iter() {
        if let Some(word) = bits(expr) {
            words.insert(word);
            affected.insert(id);
            continue;
        }
        let depends = match expr {
            E::Constant(constant) => affected.contains(&module.constants[*constant].init),
            E::Compose { components, .. } => components.iter().any(|h| affected.contains(h)),
            E::Splat { value, .. } => affected.contains(value),
            _ => false,
        };
        if depends {
            affected.insert(id);
        }
    }
    for f in module.functions.iter().map(|(_, f)| f).chain(module.entry_points.iter().map(|e| &e.function)) {
        for (_, expression) in f.expressions.iter() {
            if let Some(word) = bits(expression) {
                words.insert(word);
            }
        }
    }
    if words.is_empty() {
        return Ok(());
    }

    let u32_type = module.types.insert(Type { name: None, inner: TypeInner::Scalar(Scalar::U32) }, SPAN);
    let words = words.into_iter().map(|word| {
        let init = module.global_expressions.append(E::Literal(Literal::U32(word)), SPAN);
        let variable = module.global_variables.append(GlobalVariable {
            name: Some(format!("vx_nonfinite_{word:08x}")), space: AddressSpace::Private, binding: None,
            ty: u32_type, init: Some(init), memory_decorations: Default::default(),
        }, SPAN);
        (word, variable)
    }).collect::<HashMap<_, _>>();
    let globals = module.global_variables.iter_mut().filter_map(|(h, v)| {
        if v.init.is_some_and(|init| affected.contains(&init)) {
            Some((h, v.init.take().unwrap()))
        } else {
            None
        }
    }).collect::<Vec<_>>();
    let runtime = || Runtime { constants: &module.constants, global_expressions: &module.global_expressions,
        words: &words, affected: &affected, cache: HashMap::new(), arena: Arena::new(), prelude: Block::new() };
    for (_, function) in module.functions.iter_mut() {
        runtime().function(function, &[])?;
    }
    for entry in &mut module.entry_points {
        runtime().function(&mut entry.function, &globals)?;
    }
    for (_, expr) in module.global_expressions.iter_mut() {
        if bits(expr).is_some() {
            *expr = if matches!(expr, E::Literal(Literal::F16(_))) {
                E::Literal(Literal::F16(half::f16::ZERO))
            } else {
                E::Literal(Literal::F32(0.0))
            };
        }
    }
    Ok(())
}
