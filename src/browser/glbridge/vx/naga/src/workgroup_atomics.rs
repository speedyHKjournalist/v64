//! Naga's SPIR-V front end requires atomic pointer components to be array
//! elements or structure members. Represent an array's workgroup vec4 as
//! four scalars, preserving both constant and runtime lane indexing.
use std::collections::{BTreeMap, BTreeSet};
use spirv::{Op, StorageClass};

fn emit(out: &mut Vec<u32>, op: Op, operands: &[u32]) {
    out.push((1 + operands.len() as u32) << 16 | op as u32);
    out.extend_from_slice(operands);
}

#[derive(Clone, Copy)]
struct Lowering {
    vector: u32,
    count: u32,
    scalar: u32,
    scalar_ptr: u32,
    four: u32,
    lanes: u32,
    array: u32,
    pointer: u32,
    indices: [u32; 4],
}

pub(super) fn lower(words: &[u32]) -> Vec<u32> {
    use Op::*;
    let unchanged = || words.to_vec();
    let workgroup = StorageClass::Workgroup as u32;
    let mut instructions = Vec::new();
    let mut rest = &words[5..];
    let mut types = BTreeMap::new();
    let mut globals = BTreeMap::new();
    let mut chains = BTreeMap::new();
    let mut component_atomics = BTreeSet::new();
    while let Some(&head) = rest.first() {
        let n = (head >> 16) as usize;
        if n == 0 || n > rest.len() { return unchanged(); }
        let (w, next) = rest.split_at(n);
        rest = next;
        let op = Op::from_u32(head & 0xffff);
        match (op, &w[1..]) {
            (Some(TypePointer | TypeArray | TypeVector | TypeInt), [id, args @ ..]) => {
                types.insert(*id, (op.unwrap(), args));
            }
            (Some(Variable), &[ptr, id, class]) if class == workgroup => { globals.insert(id, ptr); }
            (Some(AccessChain | InBoundsAccessChain), &[ptr, id, base, index, lane]) =>
                { chains.insert(id, (ptr, base, index, lane)); }
            (Some(AtomicLoad | AtomicExchange | AtomicCompareExchange | AtomicIIncrement | AtomicIDecrement |
                AtomicIAdd | AtomicISub | AtomicSMin | AtomicUMin | AtomicSMax | AtomicUMax | AtomicAnd | AtomicOr | AtomicXor),
                [_, _, ptr, ..]) => { component_atomics.insert(*ptr); }
            (Some(AtomicStore), [ptr, ..]) => { component_atomics.insert(*ptr); }
            _ => (),
        }
        instructions.push((op, w));
    }
    let mut plans = BTreeMap::new();
    let mut bound = words[3];
    let mut fresh = || { let id = bound; bound += 1; id };
    for ptr in component_atomics {
        let Some(&(scalar_ptr, base, _, _)) = chains.get(&ptr) else { continue };
        let Some(global_ptr) = globals.get(&base) else { continue };
        let Some((TypePointer, &[_, array])) = types.get(global_ptr) else { continue };
        let Some((TypeArray, &[vector, count])) = types.get(&array) else { continue };
        let Some((TypeVector, &[scalar, 4])) = types.get(&vector) else { continue };
        if !matches!(types.get(&scalar), Some((TypeInt, &[32, _]))) || plans.contains_key(&base) { continue; }
        plans.insert(base, Lowering { vector, count, scalar, scalar_ptr, four: fresh(), lanes: fresh(),
            array: fresh(), pointer: fresh(), indices: [fresh(), fresh(), fresh(), fresh()] });
    }
    if plans.is_empty() { return unchanged(); }
    let mut out = words[..5].to_vec();
    let mut element_ptrs = BTreeMap::new();
    for (op, w) in instructions {
        match (op, &w[1..]) {
            (Some(Variable), &[_, base, class]) if plans.contains_key(&base) => {
                let Lowering { count, scalar, four, lanes, array, pointer, indices, .. } = plans[&base];
                emit(&mut out, Constant, &[scalar, four, 4]);
                emit(&mut out, TypeArray, &[lanes, scalar, four]);
                emit(&mut out, TypeArray, &[array, lanes, count]);
                emit(&mut out, TypePointer, &[pointer, workgroup, array]);
                for (lane, id) in indices.into_iter().enumerate() { emit(&mut out, Constant, &[scalar, id, lane as u32]); }
                emit(&mut out, Variable, &[pointer, base, class]);
            }
            (Some(AccessChain | InBoundsAccessChain), &[_, ptr, base, index]) if plans.contains_key(&base) => {
                element_ptrs.insert(ptr, (base, index));
            }
            (Some(Load | Store), operands) => {
                let load = op == Some(Load);
                let ptr = operands.get(if load { 2 } else { 0 }).copied().unwrap_or(0);
                let Some(&(base, index)) = element_ptrs.get(&ptr) else { out.extend_from_slice(w); continue };
                if operands.len() != if load { 3 } else { 2 } { return unchanged(); }
                let Lowering { vector, scalar, scalar_ptr, indices, .. } = plans[&base];
                let mut components = [0; 4];
                for (lane, component) in components.iter_mut().enumerate() {
                    let field = fresh();
                    *component = fresh();
                    emit(&mut out, AccessChain, &[scalar_ptr, field, base, index, indices[lane]]);
                    if load { emit(&mut out, Load, &[scalar, *component, field]); }
                    else {
                        emit(&mut out, CompositeExtract, &[scalar, *component, operands[1], lane as u32]);
                        emit(&mut out, Store, &[field, *component]);
                    }
                }
                if load {
                    emit(&mut out, CompositeConstruct, &[vector, operands[1], components[0], components[1], components[2], components[3]]);
                }
            }
            _ => out.extend_from_slice(w),
        }
    }
    out[3] = bound;
    out
}
