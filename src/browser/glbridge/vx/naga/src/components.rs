//! Component-decorated SPIR-V variables can share one interface location.
//! Encode the component above the location while flattening array elements,
//! then present a single vector at the WGSL entry boundary.
use naga::{
    Binding, Expression, Function, Handle, Module, Span, Statement, Type, TypeInner, VectorSize,
};
use std::collections::BTreeMap;

const STEP: u32 = 256;
const SPAN: Span = Span::UNDEFINED;

// Capture happens before the raster interface is merged. Both paths
// must identify a separate output at each (location, component).
pub(super) fn marked_location(location: u32, component: u32) -> u32 {
    location + component * STEP
}

pub(super) fn mark(words: &mut [u32]) -> Result<bool, String> {
    let mut locations = BTreeMap::new();
    let mut components = Vec::new();
    let mut i = 5;
    while let Some(&head) = words.get(i) {
        let n = (head >> 16) as usize;
        if n == 0 || n > words.len() - i {
            return Err("invalid component instruction".into());
        }
        // Members of an interface block have independent locations
        // and components, even when they share the same structure ID.
        let key = match (head & 65535, n) {
            (71, 4) => Some((words[i + 1], None)), // OpDecorate
            (72, 5) => Some((words[i + 1], Some(words[i + 2]))), // OpMemberDecorate
            _ => None,
        };
        if let Some(key) = key {
            match words[i + n - 2] {
                30 => { locations.insert(key, i + n - 1); },
                31 => components.push((key, i, n)),
                _ => (),
            }
        }
        i += n;
    }
    for &(id, pos, len) in &components {
        let Some(&location) = locations.get(&id) else {
            return Err("component without location".into());
        };
        if words[pos + len - 1] > 3 || words[location] >= STEP {
            return Err("invalid interface component".into());
        }
        words[location] = marked_location(words[location], words[pos + len - 1]);
        words[pos..pos + len].fill(1 << 16);
    }
    Ok(!components.is_empty())
}

fn append(f: &mut Function, expr: Expression) -> Handle<Expression> {
    f.expressions.append(expr, SPAN)
}
fn access(f: &mut Function, base: Handle<Expression>, index: u32) -> Handle<Expression> {
    append(f, Expression::AccessIndex { base, index })
}
fn emit(f: &mut Function, start: usize) {
    if start < f.expressions.len() {
        f.body
            .push(Statement::Emit(f.expressions.range_from(start)), SPAN);
    }
}
fn shape(module: &Module, ty: Handle<Type>) -> Result<(naga::Scalar, u32), String> {
    match module.types[ty].inner {
        TypeInner::Scalar(scalar) => Ok((scalar, 1)),
        TypeInner::Vector { scalar, size } => Ok((scalar, size as u32)),
        _ => Err("expected a flattened component".into()),
    }
}
fn vector(module: &mut Module, scalar: naga::Scalar, count: u32) -> Handle<Type> {
    let size = match count {
        2 => VectorSize::Bi,
        3 => VectorSize::Tri,
        _ => VectorSize::Quad,
    };
    module.types.insert(
        Type {
            name: None,
            inner: TypeInner::Vector { scalar, size },
        },
        SPAN,
    )
}
fn groups<'a>(
    bindings: impl Iterator<Item = &'a Option<Binding>>,
) -> BTreeMap<u32, Vec<(usize, u32)>> {
    let mut groups = BTreeMap::<u32, Vec<_>>::new();
    for (i, binding) in bindings.enumerate() {
        if let Some(Binding::Location { location, .. }) = binding {
            groups
                .entry(location % STEP)
                .or_default()
                .push((i, location / STEP));
        }
    }
    groups.retain(|_, fields| fields.iter().any(|x| x.1 > 0));
    groups
}

pub(super) fn merge(module: &mut Module) -> Result<(), String> {
    for index in 0..module.entry_points.len() {
        let mut shader = core::mem::take(&mut module.entry_points[index].function);
        let inputs = groups(shader.arguments.iter().map(|a| &a.binding));
        let mut fields = match &shader.result {
            Some(result) => match &module.types[result.ty].inner {
                TypeInner::Struct { members, .. } => members.clone(),
                _ => Vec::new(),
            },
            None => Vec::new(),
        };
        let outputs = groups(fields.iter().map(|m| &m.binding));
        if inputs.is_empty() && outputs.is_empty() {
            module.entry_points[index].function = shader;
            continue;
        }
        let mut f = Function::default();
        let mut unpack = BTreeMap::new();
        for (location, group) in inputs {
            let mut arg = shader.arguments[group[0].0].clone();
            let (scalar, _) = shape(module, arg.ty)?;
            let mut width = 0;
            for &(i, start) in &group {
                let (kind, count) = shape(module, shader.arguments[i].ty)?;
                if kind != scalar {
                    return Err("mixed component scalars".into());
                }
                width = width.max(start + count);
                unpack.insert(i, (f.arguments.len(), start, count));
            }
            if let Some(Binding::Location { location: slot, .. }) = &mut arg.binding {
                *slot = location;
            }
            arg.ty = vector(module, scalar, width.min(4));
            f.arguments.push(arg);
        }
        for (i, arg) in shader.arguments.iter_mut().enumerate() {
            if !unpack.contains_key(&i) {
                f.arguments.push(arg.clone());
            }
            arg.binding = None;
        }
        let args: Vec<_> = (0..f.arguments.len())
            .map(|i| append(&mut f, Expression::FunctionArgument(i as u32)))
            .collect();
        let start = f.expressions.len();
        let mut next = args.len() - (shader.arguments.len() - unpack.len());
        let mut actual = Vec::new();
        for (i, arg) in shader.arguments.iter().enumerate() {
            let Some(&(slot, offset, count)) = unpack.get(&i) else {
                actual.push(args[next]);
                next += 1;
                continue;
            };
            if count == 1 {
                actual.push(access(&mut f, args[slot], offset));
            } else {
                let parts = (0..count)
                    .map(|lane| access(&mut f, args[slot], (offset + lane).min(3)))
                    .collect();
                actual.push(append(
                    &mut f,
                    Expression::Compose {
                        ty: arg.ty,
                        components: parts,
                    },
                ));
            }
        }
        emit(&mut f, start);
        f.result = shader.result.clone();
        if let Some(result) = &mut shader.result {
            result.binding = None;
        }
        let callee = module.functions.append(shader, SPAN);
        let result = f
            .result
            .as_ref()
            .map(|_| ())
            .map(|_| append(&mut f, Expression::CallResult(callee)));
        f.body.push(
            Statement::Call {
                function: callee,
                arguments: actual,
                result,
            },
            SPAN,
        );
        let mut value = result;
        if !outputs.is_empty() {
            let result = result.unwrap();
            let start = f.expressions.len();
            let mut values: Vec<_> = (0..fields.len())
                .map(|i| access(&mut f, result, i as u32))
                .collect();
            let mut removed = vec![false; fields.len()];
            for (location, mut group) in outputs {
                group.sort_by_key(|x| x.1);
                let first = group[0].0;
                let (scalar, _) = shape(module, fields[first].ty)?;
                let mut lanes = [None; 4];
                for (i, offset) in group {
                    let (kind, count) = shape(module, fields[i].ty)?;
                    if kind != scalar {
                        return Err("mixed component scalars".into());
                    }
                    removed[i] = i != first;
                    for lane in 0..count.min(4 - offset) {
                        lanes[(offset + lane) as usize] = Some(if count == 1 {
                            values[i]
                        } else {
                            access(&mut f, values[i], lane)
                        });
                    }
                }
                let width = lanes.iter().rposition(Option::is_some).unwrap() + 1;
                let ty = vector(module, scalar, width as u32);
                let components = lanes[..width]
                    .iter()
                    .copied()
                    .collect::<Option<Vec<_>>>()
                    .ok_or("non-contiguous output components")?;
                values[first] = append(&mut f, Expression::Compose { ty, components });
                fields[first].ty = ty;
                if let Some(Binding::Location { location: slot, .. }) = &mut fields[first].binding {
                    *slot = location;
                }
            }
            let mut members = Vec::new();
            let mut components = Vec::new();
            for (i, mut field) in fields.drain(..).enumerate() {
                if removed[i] {
                    continue;
                }
                field.offset = members.len() as u32 * 16;
                members.push(field);
                components.push(values[i]);
            }
            let span = members.len() as u32 * 16;
            let ty = module.types.insert(
                Type {
                    name: None,
                    inner: TypeInner::Struct { members, span },
                },
                SPAN,
            );
            f.result = Some(naga::FunctionResult { ty, binding: None });
            value = Some(append(&mut f, Expression::Compose { ty, components }));
            emit(&mut f, start);
        }
        f.body.push(Statement::Return { value }, SPAN);
        module.entry_points[index].function = f;
    }
    Ok(())
}
