//! In a specialized shader, an unreachable sample may refer to a different
//! image type at the same Vulkan binding. Eliminate constant branches before
//! WebGPU validates the bindings used by the shader.

use naga::{BinaryOperator, Block, Expression, Function, Literal, MathFunction, Module, Statement};
use std::collections::HashSet;

fn unsigned(value: Literal) -> Option<u32> {
    match value {
        Literal::U32(value) => Some(value),
        Literal::I32(value) => u32::try_from(value).ok(),
        _ => None,
    }
}

fn known_values(function: &Function, module: &Module) -> Vec<Option<Literal>> {
    let mut values: Vec<Option<Literal>> = Vec::with_capacity(function.expressions.len());
    for (_, expression) in function.expressions.iter() {
        let value = |handle: naga::Handle<Expression>| values.get(handle.index()).copied().flatten();
        let result = (|| match *expression {
            Expression::Literal(value) => Some(value),
            Expression::Constant(handle) => match module.global_expressions[module.constants[handle].init] {
                Expression::Literal(value) => Some(value),
                _ => None,
            },
            Expression::As { expr, kind: naga::ScalarKind::Uint, convert: None } => match value(expr)? {
                Literal::I32(value) => Some(Literal::U32(value as u32)),
                Literal::U32(value) => Some(Literal::U32(value)),
                _ => None,
            },
            Expression::Select { condition, accept, reject } => match value(condition)? {
                Literal::Bool(true) => value(accept),
                Literal::Bool(false) => value(reject),
                _ => None,
            },
            Expression::Binary { op: op @ (BinaryOperator::Equal | BinaryOperator::NotEqual), left, right } => {
                let equal = value(left)? == value(right)?;
                Some(Literal::Bool(equal == (op == BinaryOperator::Equal)))
            },
            Expression::Math { fun: MathFunction::ExtractBits, arg, arg1: Some(offset), arg2: Some(count), arg3: None } => {
                let Literal::U32(bits) = value(arg)? else { return None; };
                let offset = unsigned(value(offset)?)?;
                let count = unsigned(value(count)?)?;
                if offset > 32 || count > 32 - offset { return None; }
                Some(Literal::U32(if count == 0 { 0 } else { (bits >> offset) & (u32::MAX >> (32 - count)) }))
            },
            _ => None,
        })();
        values.push(result);
    }
    values
}

fn prune(block: &mut Block, values: &[Option<Literal>]) {
    for statement in block.iter_mut() {
        if let Statement::If { condition, accept, reject } = statement {
            if let Some(Literal::Bool(take_accept)) = values[condition.index()] {
                *statement = Statement::Block(std::mem::take(if take_accept { accept } else { reject }));
            }
        }
        match statement {
            Statement::Block(inner) => prune(inner, values),
            Statement::If { accept, reject, .. } => {
                prune(accept, values);
                prune(reject, values);
            },
            Statement::Switch { cases, .. } => {
                for case in cases { prune(&mut case.body, values); }
            },
            Statement::Loop { body, continuing, .. } => {
                prune(body, values);
                prune(continuing, values);
            },
            _ => {},
        }
    }
}

pub(super) fn lower(module: &mut Module) {
    let mut bindings = HashSet::new();
    if !module.global_variables.iter().filter_map(|(_, variable)| {
        variable.binding.as_ref().filter(|_| variable.space == naga::AddressSpace::Handle)
    }).any(|binding| !bindings.insert((binding.group, binding.binding))) { return; }

    let functions: Vec<_> = module.functions.iter().map(|(handle, function)| (handle, known_values(function, module))).collect();
    let entries: Vec<_> = module.entry_points.iter().map(|entry| known_values(&entry.function, module)).collect();
    for (handle, values) in functions { prune(&mut module.functions[handle].body, &values); }
    for (entry, values) in module.entry_points.iter_mut().zip(entries) { prune(&mut entry.function.body, &values); }
    naga::compact::compact(module, naga::compact::KeepUnused::No);
}
