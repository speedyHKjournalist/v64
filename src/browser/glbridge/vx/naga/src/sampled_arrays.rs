//! Lower runtime indexing of a fixed combined sampled-image array before
//! blockarrays.rs and split.rs process its now constant-indexed accesses.
//! Each case loads and samples only the selected descriptor. Explicit LOD
//! sampling has no implicit derivatives to invalidate at the switch.

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};

use spirv::{Decoration, Op, StorageClass};

fn opcode(words: &[u32]) -> Option<Op> { Op::from_u32(words[0] & 0xffff) }

fn emit(out: &mut Vec<u32>, op: Op, operands: &[u32]) {
    out.push((operands.len() as u32 + 1) << 16 | op as u32);
    out.extend_from_slice(operands);
}

pub(super) fn lower(words: &[u32]) -> Result<Cow<'_, [u32]>, String> {
    use Op::*;

    let mut instructions = Vec::new();
    let mut remaining = words.get(5..).unwrap_or_default();
    while let Some(&head) = remaining.first() {
        let count = (head >> 16) as usize;
        if count == 0 || count > remaining.len() { return Ok(Cow::Borrowed(words)); }
        let (instruction, tail) = remaining.split_at(count);
        instructions.push(instruction);
        remaining = tail;
    }
    let Some(function_start) = instructions.iter().position(|w| opcode(w) == Some(Function)) else { return Ok(Cow::Borrowed(words)); };
    let (globals, body) = instructions.split_at(function_start);
    let types: BTreeMap<_, _> = globals.iter().filter_map(|&w| {
        (w.len() >= 2 && (19..=39).contains(&(w[0] & 0xffff))).then(|| (w[1], w))
    }).collect();
    let constants: BTreeMap<_, _> = globals.iter().filter(|w| opcode(w) == Some(Constant) && w.len() == 4)
        .map(|w| (w[2], w[3])).collect();

    let decorated = |id, decoration: Decoration| globals.iter().find_map(|w| match (opcode(w), &w[1..]) {
        (Some(Decorate), [target, kind, value]) if *target == id && *kind == decoration as u32 => Some(*value),
        _ => None,
    });
    let arrays: BTreeMap<_, _> = globals.iter().filter_map(|&w| {
        let (Some(Variable), [pointer, id, class]) = (opcode(w), &w[1..]) else { return None; };
        if *class != StorageClass::UniformConstant as u32 { return None; }
        let ptr = types.get(pointer)?;
        let array = types.get(ptr.get(3)?)?;
        let element = types.get(array.get(2)?)?;
        if opcode(element) != Some(TypeSampledImage) { return None; }
        let extent = match (opcode(array), &array[1..]) {
            (Some(TypeArray), [_, _, length]) => constants.get(length).copied(),
            (Some(TypeRuntimeArray), [_, _]) => None,
            _ => return None,
        };
        Some((*id, extent))
    }).collect();
    let dynamic: BTreeMap<_, _> = body.iter().filter_map(|&w| {
        let (Some(AccessChain | InBoundsAccessChain), [_, result, base, index, ..]) = (opcode(w), &w[1..]) else { return None; };
        (!constants.contains_key(index) && arrays.contains_key(base)).then_some((*result, w))
    }).collect();
    if dynamic.is_empty() { return Ok(Cow::Borrowed(words)); }

    let unsupported = |reason| Err(format!("SPIR-V sampled-image array lowering: {reason}"));
    if words[3] > (1 << 22) || body.iter().any(|w| opcode(w) == Some(LoopMerge)) {
        return unsupported("loop control flow or module ID bound outside the supported subset");
    }
    let mut extent = 0;
    for chain in dynamic.values() {
        let array = chain[3];
        let count = arrays[&array].unwrap_or(0);
        if chain.len() != 5 || !(1..=16).contains(&count) || decorated(array, Decoration::DescriptorSet).is_none() ||
            !decorated(array, Decoration::Binding).is_some_and(|binding| binding <= 19) {
            return unsupported("requires a fixed one-dimensional descriptor array at a supported binding");
        }
        extent = extent.max(count);
    }
    let int32: BTreeSet<_> = types.values().filter(|w| opcode(w) == Some(TypeInt) && w.get(2) == Some(&32)).map(|w| w[1]).collect();
    let Some(&integer) = int32.first() else { return unsupported("requires a 32-bit selector"); };
    let selector_ids: BTreeSet<_> = instructions.iter().filter(|w| w.len() >= 3 && int32.contains(&w[1]))
        .map(|w| w[2]).collect();
    if dynamic.values().any(|chain| !selector_ids.contains(&chain[4])) { return unsupported("requires a 32-bit selector"); }

    let loads: BTreeMap<_, _> = body.iter().filter_map(|&w| match (opcode(w), &w[1..]) {
        (Some(Load), [_, id, ptr]) if dynamic.contains_key(ptr) => Some((*id, w)),
        _ => None,
    }).collect();
    let plain_lod = |w: &[u32]| matches!((opcode(w), &w[1..]),
        (Some(ImageSampleExplicitLod), [_, _, _, _, 2, _]) |
        (Some(ImageSampleDrefExplicitLod), [_, _, _, _, _, 2, _]));
    for &w in body {
        let op = w[0] & 0xffff;
        for (pos, id) in w.iter().enumerate().skip(1) {
            if crate::blockarrays::literal(op, pos) { continue; }
            if dynamic.contains_key(id) && !matches!((opcode(w), pos),
                (Some(AccessChain | InBoundsAccessChain), 2) | (Some(Load), 3)) ||
                loads.contains_key(id) && !(opcode(w) == Some(Load) && pos == 2 || plain_lod(w) && pos == 3) {
                return unsupported("descriptor escapes direct explicit-LOD sampling");
            }
        }
    }
    let replaced = |id| dynamic.contains_key(id) || loads.contains_key(id);
    let non_uniform = |w: &[u32]| w.len() == 3 && opcode(w) == Some(Decorate) && w[2] == Decoration::NonUniform as u32;
    if globals.iter().any(|w| match opcode(w) {
        Some(Decorate | DecorateId) => w.get(1).is_some_and(replaced) && !non_uniform(w),
        Some(GroupDecorate) => w.iter().skip(2).any(replaced),
        _ => false,
    }) {
        return unsupported("decorated dynamic descriptor pointer or load");
    }
    let mut id_bound = words[3];
    let mut fresh = || {
        let id = id_bound;
        id_bound += 1;
        id
    };
    let case_constants: Vec<_> = (0..extent).map(|_| fresh()).collect();
    let mut zeroes = BTreeMap::new();
    let mut rewritten = Vec::new();
    let mut block = 0;
    let mut tails = BTreeMap::new();
    for &w in body {
        let op = opcode(w);
        if op == Some(Label) { block = w[1]; }
        if matches!(op, Some(AccessChain | InBoundsAccessChain)) && dynamic.contains_key(&w[2]) ||
            op == Some(Load) && loads.contains_key(&w[2]) {
            continue;
        }
        let Some(load) = w.get(3).and_then(|id| loads.get(id)).filter(|_| plain_lod(w)) else {
            rewritten.extend_from_slice(w);
            continue;
        };
        let chain = dynamic[&load[3]];
        let cases = &case_constants[..arrays[&chain[3]].unwrap() as usize];
        let merge = fresh();
        let default = fresh();
        let mut switch = vec![chain[4], default];
        let labels: Vec<_> = cases.iter().enumerate().map(|(i, _)| { let case = fresh(); switch.extend([i as u32, case]); case }).collect();
        let zero = *zeroes.entry(w[1]).or_insert_with(&mut fresh);
        let mut phi = vec![w[1], w[2], zero, default];
        emit(&mut rewritten, SelectionMerge, &[merge, 0]);
        emit(&mut rewritten, Switch, &switch);
        for (&label, &constant) in labels.iter().zip(cases) {
            let ptr = fresh();
            let image = fresh();
            let result = fresh();
            emit(&mut rewritten, Label, &[label]);
            emit(&mut rewritten, AccessChain, &[chain[1], ptr, chain[3], constant]);
            emit(&mut rewritten, Load, &[load[1], image, ptr]);
            let mut operands = w[1..].to_vec();
            operands[1..3].copy_from_slice(&[result, image]);
            emit(&mut rewritten, op.unwrap(), &operands);
            emit(&mut rewritten, Branch, &[merge]);
            phi.extend([result, label]);
        }
        emit(&mut rewritten, Label, &[default]);
        emit(&mut rewritten, Branch, &[merge]);
        emit(&mut rewritten, Label, &[merge]);
        emit(&mut rewritten, Phi, &phi);
        tails.insert(block, merge);
        if rewritten.len() > 1_000_000 { return unsupported("expanded shader exceeds the size limit"); }
    }
    let mut output = words[..5].to_vec();
    for &w in globals {
        // Each generated access now names one constant descriptor. The
        // eliminated pointer/load's NonUniform decoration has no target.
        if (opcode(w) == Some(Name) || non_uniform(w)) && w.get(1).is_some_and(replaced) { continue; }
        output.extend_from_slice(w);
    }
    for (i, id) in case_constants.into_iter().enumerate() { emit(&mut output, Constant, &[integer, id, i as u32]); }
    for (ty, id) in zeroes { emit(&mut output, ConstantNull, &[ty, id]); }
    let mut at = 0;
    while at < rewritten.len() {
        let n = (rewritten[at] >> 16) as usize;
        let inst = &mut rewritten[at..at + n];
        if opcode(inst) == Some(Phi) {
            for incoming in inst[3..].chunks_exact_mut(2) {
                if let Some(&tail) = tails.get(&incoming[1]) { incoming[1] = tail; }
            }
        }
        at += n;
    }
    output.extend(rewritten);
    output[3] = id_bound;
    Ok(Cow::Owned(output))
}
