//! Preserve immutable lookup tables as constants. Metal can miscompile
//! runtime-indexed reads from an invocation-private array assigned a literal.

use naga::{AddressSpace, Block, Expression, Function, Handle, Module, Statement, TypeInner};
use std::{cell::Cell, collections::BTreeMap};

type Expr = Handle<Expression>;

pub(super) fn lower(module: &mut Module) -> bool {
    let mut uses = BTreeMap::new();
    for function in module.functions.iter().map(|(_, f)| f).chain(module.entry_points.iter().map(|e| &e.function)) {
        for (_, expr) in function.expressions.iter() {
            if let Expression::GlobalVariable(global) = *expr {
                *uses.entry(global).or_insert(0) += 1;
            }
        }
    }
    let mut changed = false;
    for function in module.functions.iter_mut().map(|(_, f)| f).chain(module.entry_points.iter_mut().map(|e| &mut e.function)) {
        let candidates: Vec<_> = function.body.iter().enumerate().filter_map(|(index, statement)| {
            let Statement::Store { pointer, value } = *statement else { return None; };
            let Expression::GlobalVariable(global) = function.expressions[pointer] else { return None; };
            let Expression::Constant(value) = function.expressions[value] else { return None; };
            let var = &module.global_variables[global];
            if uses.get(&global) != Some(&1) || var.space != AddressSpace::Private || var.init.is_some() {
                return None;
            }
            let TypeInner::Array { base, .. } = module.types[var.ty].inner else { return None; };
            matches!(module.types[base].inner, TypeInner::Scalar(_)).then_some((index, pointer, value))
        }).collect();
        for (index, pointer, value) in candidates.into_iter().rev() {
            let Some(reads) = immutable_reads(function, index, pointer) else { continue; };
            function.expressions[pointer] = Expression::Constant(value);
            for (load, access) in reads {
                function.expressions[load] = function.expressions[access].clone();
            }
            function.body.cull(index..=index);
            changed = true;
        }
    }
    changed
}

fn immutable_reads(function: &Function, initializer: usize, array: Expr) -> Option<Vec<(Expr, Expr)>> {
    let mut elements = Vec::new();
    let mut reads = Vec::new();
    for (handle, expr) in function.expressions.iter() {
        match *expr {
            Expression::Access { base, .. } | Expression::AccessIndex { base, .. } if base == array => {
                elements.push(handle);
                continue;
            }
            Expression::Load { pointer } if elements.contains(&pointer) => {
                reads.push((handle, pointer));
                continue;
            }
            _ => (),
        }
        let used = Cell::new(false);
        super::remap::remap_expression(expr, &|operand| {
            used.set(used.get() || operand == array || elements.contains(&operand));
            operand
        })?;
        if used.get() { return None; }
    }
    if reads.is_empty() { return None; }

    let mut body = function.body.clone();
    body.cull(initializer..=initializer);
    if mentions(&mut body, array, &elements, &[]) { return None; }
    body.cull(initializer..);
    if mentions(&mut body, array, &elements, &reads) { return None; }
    Some(reads)
}

fn mentions(body: &mut Block, array: Expr, elements: &[Expr], early_reads: &[(Expr, Expr)]) -> bool {
    let used = Cell::new(false);
    let supported = super::remap::remap_block(body, &|operand| {
        used.set(used.get() || operand == array || elements.contains(&operand));
        operand
    }, &|range| {
        used.set(used.get() || range.clone().any(|expr| early_reads.iter().any(|&(load, _)| load == expr)));
        range.clone()
    });
    !supported || used.get()
}
