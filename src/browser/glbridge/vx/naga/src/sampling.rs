//! The sampling of inputs and outputs decorated Centroid or Sample: naga's
//! SPIR-V front end gives a binding without an interpolation decoration
//! (GLSL's smooth, the default) perspective interpolation at the center,
//! over what the decorations said. `read` takes them from the SPIR-V,
//! `restore` puts them back on the entry points' bindings.

use alloc::vec::Vec;
use naga::{Binding, Interpolation, Sampling, TypeInner};

const OP_VARIABLE: u32 = 59;
const OP_DECORATE: u32 = 71;
const DECORATION_CENTROID: u32 = 16;
const DECORATION_SAMPLE: u32 = 17;
const DECORATION_LOCATION: u32 = 30;
const STORAGE_INPUT: u32 = 1;
const STORAGE_OUTPUT: u32 = 3;

/// The inputs' and outputs' sampling other than the center: (output, location, sampling)
pub fn read(words: &[u32]) -> Vec<(bool, u32, Sampling)> {
    use alloc::collections::BTreeMap;
    let mut storage: BTreeMap<u32, bool> = BTreeMap::new();
    let mut locations: BTreeMap<u32, u32> = BTreeMap::new();
    let mut sampling: BTreeMap<u32, Sampling> = BTreeMap::new();
    let mut at = 5;
    while at < words.len() {
        let count = (words[at] >> 16) as usize;
        if count == 0 || at + count > words.len() {
            break;
        }
        let w = &words[at..at + count];
        match w[0] & 0xFFFF {
            OP_VARIABLE if count >= 4 && (w[3] == STORAGE_INPUT || w[3] == STORAGE_OUTPUT) => {
                storage.insert(w[2], w[3] == STORAGE_OUTPUT);
            },
            OP_DECORATE if count >= 4 && w[2] == DECORATION_LOCATION => {
                locations.insert(w[1], w[3]);
            },
            OP_DECORATE if count >= 3 && w[2] == DECORATION_CENTROID => {
                sampling.insert(w[1], Sampling::Centroid);
            },
            OP_DECORATE if count >= 3 && w[2] == DECORATION_SAMPLE => {
                sampling.insert(w[1], Sampling::Sample);
            },
            _ => {},
        }
        at += count;
    }
    sampling.iter().filter_map(|(id, s)| Some((*storage.get(id)?, *locations.get(id)?, *s))).collect()
}

/// The entry points' bindings at those locations given their sampling back
/// (before io.rs splits a matrix or array into locations after its first)
pub fn restore(module: &mut naga::Module, list: &[(bool, u32, Sampling)]) {
    if list.is_empty() {
        return;
    }
    let fix = |binding: &mut Option<Binding>, output: bool| {
        if let Some(Binding::Location { location, interpolation, sampling, .. }) = binding {
            if matches!(interpolation, Some(Interpolation::Perspective) | Some(Interpolation::Linear)) {
                if let Some((_, _, s)) = list.iter().find(|(o, l, _)| *o == output && *l == *location) {
                    *sampling = Some(*s);
                }
            }
        }
    };
    for ep in module.entry_points.iter_mut() {
        for a in ep.function.arguments.iter_mut() {
            fix(&mut a.binding, false);
        }
        let Some(result) = ep.function.result.as_mut() else { continue };
        fix(&mut result.binding, true);
        if let TypeInner::Struct { members, span } = module.types[result.ty].inner.clone() {
            let mut changed = members.clone();
            for m in changed.iter_mut() {
                fix(&mut m.binding, true);
            }
            // (UniqueArena's replace refuses a type it has)
            if changed != members {
                let name = module.types[result.ty].name.clone();
                module.types.replace(result.ty, naga::Type { name, inner: TypeInner::Struct { members: changed, span } });
            }
        }
    }
}

/// The SPIR-V reader infers the comparison type on global samplers, but
/// sampler parameters passed to a Dref helper may retain the ordinary type.
/// Naga stores callees first, so propagate comparison use to callers in arena order.
pub(super) fn comparison_parameters(module: &mut naga::Module) {
    use naga::{Block, Expression, Function, Handle, Statement, Type};
    use std::collections::{BTreeMap, BTreeSet};
    type Params = BTreeMap<Handle<Function>, BTreeSet<usize>>;
    fn callers(block: &Block, params: &Params, needed: &mut Vec<Handle<Expression>>) {
        for statement in block.iter() {
            match statement {
                Statement::Call { function, arguments, .. } => {
                    if let Some(indices) = params.get(function) {
                        needed.extend(indices.iter().filter_map(|&index| arguments.get(index).copied()));
                    }
                }
                Statement::Block(body) => callers(body, params, needed),
                Statement::If { accept, reject, .. } => {
                    callers(accept, params, needed);
                    callers(reject, params, needed);
                }
                Statement::Switch { cases, .. } => for case in cases { callers(&case.body, params, needed); },
                Statement::Loop { body, continuing, .. } => {
                    callers(body, params, needed);
                    callers(continuing, params, needed);
                }
                _ => (),
            }
        }
    }
    // WGSL has no bias operand on a comparison sampler. A literal
    // zero bias is equivalent to automatic derivative selection.
    for f in module.functions.iter_mut().map(|(_, f)| f).chain(module.entry_points.iter_mut().map(|e| &mut e.function)) {
        let mut automatic = Vec::new();
        for (id, expression) in f.expressions.iter() {
            if let Expression::ImageSample { depth_ref: Some(_), level: naga::SampleLevel::Bias(bias), .. } = expression {
                let value = match f.expressions[*bias] {
                    Expression::Constant(c) => &module.global_expressions[module.constants[c].init],
                    ref value => value,
                };
                if matches!(value, Expression::Literal(naga::Literal::F32(v)) if *v == 0.0) {
                    automatic.push(id);
                }
            }
        }
        for id in automatic {
            if let Expression::ImageSample { level, .. } = &mut f.expressions[id] { *level = naga::SampleLevel::Auto; }
        }
    }
    let mut params = Params::new();
    let handles: Vec<_> = module.functions.iter().map(|(h, _)| h).collect();
    for function in handles.into_iter().map(|h| (Some(h), &module.functions[h]))
        .chain(module.entry_points.iter().map(|e| (None, &e.function))) {
        let (handle, f) = function;
        let mut needed = Vec::new();
        for (_, expression) in f.expressions.iter() {
            if let Expression::ImageSample { image, sampler, depth_ref: Some(_), .. } = expression {
                needed.push(*image);
                needed.push(*sampler);
            }
        }
        if !params.is_empty() { callers(&f.body, &params, &mut needed); }
        for resource in needed {
            match f.expressions[resource] {
                Expression::FunctionArgument(index) => if let Some(h) = handle {
                    params.entry(h).or_default().insert(index as usize);
                }
                Expression::GlobalVariable(var) => {
                    let ty = &mut module.global_variables[var].ty;
                    *ty = comparison_type(&mut module.types, *ty);
                }
                _ => (),
            }
        }
    }
    fn comparison_type(types: &mut naga::UniqueArena<Type>, ty: Handle<Type>) -> Handle<Type> {
        let inner = match types[ty].inner {
            TypeInner::Sampler { .. } => TypeInner::Sampler { comparison: true },
            TypeInner::Image { dim, arrayed, class: naga::ImageClass::Sampled { multi, .. } } =>
                TypeInner::Image { dim, arrayed, class: naga::ImageClass::Depth { multi } },
            _ => return ty,
        };
        types.insert(Type { name: None, inner }, naga::Span::UNDEFINED)
    }
    for (h, indices) in params {
        for index in indices {
            let ty = &mut module.functions[h].arguments[index].ty;
            *ty = comparison_type(&mut module.types, *ty);
        }
    }
}
