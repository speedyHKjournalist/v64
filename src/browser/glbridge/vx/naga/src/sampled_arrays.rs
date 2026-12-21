//! Lower runtime indexing of fixed image arrays before
//! blockarrays.rs and split.rs process its now constant-indexed accesses.
//! Each case loads only the selected descriptors, including when a sampled
//! image combines independently indexed image and sampler arrays.

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};

use spirv::{Decoration, Dim, Op, StorageClass};

fn opcode(words: &[u32]) -> Option<Op> { Op::from_u32(words[0] & 0xffff) }

fn emit(out: &mut Vec<u32>, op: Op, operands: &[u32]) {
    out.push((operands.len() as u32 + 1) << 16 | op as u32);
    out.extend_from_slice(operands);
}

fn resource_operands(words: &[u32]) -> std::ops::Range<usize> {
    match opcode(words) {
        Some(Op::SampledImage) => 3..5,
        Some(Op::Image | Op::CopyObject | Op::ImageTexelPointer) => 3..4,
        _ => 0..0,
    }
}

fn collect_selectors(value: u32, definitions: &BTreeMap<u32, &[u32]>, chains: &BTreeMap<u32, &[u32]>,
    arrays: &BTreeMap<u32, Option<u32>>, selectors: &mut BTreeMap<u32, u32>)
{
    let Some(&def) = definitions.get(&value) else { return; };
    if matches!(opcode(def), Some(Op::Load | Op::AccessChain | Op::InBoundsAccessChain)) {
        let chain = if opcode(def) == Some(Op::Load) { chains[&def[3]] } else { def };
        let count = arrays[&chain[3]].unwrap();
        selectors.entry(chain[4]).and_modify(|n| *n = (*n).min(count)).or_insert(count);
    } else {
        for operand in resource_operands(def) {
            collect_selectors(def[operand], definitions, chains, arrays, selectors);
        }
    }
}

fn materialize(value: u32, definitions: &BTreeMap<u32, &[u32]>, chains: &BTreeMap<u32, &[u32]>,
    selected: &BTreeMap<u32, u32>, output: &mut Vec<u32>, fresh: &mut impl FnMut() -> u32) -> u32
{
    let Some(&def) = definitions.get(&value) else { return value; };
    let id = fresh();
    if matches!(opcode(def), Some(Op::AccessChain | Op::InBoundsAccessChain)) {
        emit(output, Op::AccessChain, &[def[1], id, def[3], selected[&def[4]]]);
    } else if opcode(def) == Some(Op::Load) {
        let chain = chains[&def[3]];
        let pointer = fresh();
        emit(output, Op::AccessChain, &[chain[1], pointer, chain[3], selected[&chain[4]]]);
        emit(output, Op::Load, &[def[1], id, pointer]);
    } else {
        let mut operands = def[1..].to_vec();
        operands[1] = id;
        for operand in resource_operands(def) {
            operands[operand - 1] = materialize(def[operand], definitions, chains, selected, output, fresh);
        }
        emit(output, opcode(def).unwrap(), &operands);
    }
    id
}

pub(super) fn lower(words: &[u32]) -> Result<Cow<'_, [u32]>, String> {
    lower_arrays(words, false)
}

pub(super) fn lower_texels(words: &[u32]) -> Result<Cow<'_, [u32]>, String> {
    lower_arrays(words, true)
}

fn lower_arrays(words: &[u32], texel_buffers: bool) -> Result<Cow<'_, [u32]>, String> {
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
        if texel_buffers {
            let image = if opcode(element) == Some(TypeSampledImage) { types.get(element.get(2)?)? } else { element };
            if opcode(image) != Some(TypeImage) || image.get(3) != Some(&(Dim::DimBuffer as u32)) { return None; }
        } else if !matches!(opcode(element), Some(TypeSampledImage | TypeSampler)) &&
            !(opcode(element) == Some(TypeImage) && element.get(3) != Some(&(Dim::DimBuffer as u32))) {
            return None;
        }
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

    let unsupported = |reason| Err(format!("SPIR-V image array lowering: {reason}"));
    if words[3] > (1 << 22) {
        return unsupported("module ID bound outside the supported subset");
    }
    let mut extent = 0;
    for chain in dynamic.values() {
        let array = chain[3];
        let count = arrays[&array].unwrap_or(0);
        if chain.len() != 5 || !(1..=crate::blockarrays::WIDE_ELEMENTS).contains(&count) ||
            decorated(array, Decoration::DescriptorSet).is_none() ||
            !decorated(array, Decoration::Binding).is_some_and(|binding| binding <= crate::blockarrays::WIDE_LAST_BINDING) {
            return unsupported("requires a fixed one-dimensional descriptor array at a supported binding");
        }
        extent = extent.max(count);
    }
    let int32: BTreeSet<_> = types.values().filter(|w| opcode(w) == Some(TypeInt) && w.get(2) == Some(&32)).map(|w| w[1]).collect();
    let selector_types: BTreeMap<_, _> = instructions.iter().filter(|w| w.len() >= 3 && int32.contains(&w[1]))
        .map(|w| (w[2], w[1])).collect();
    if dynamic.values().any(|chain| !selector_types.contains_key(&chain[4])) { return unsupported("requires a 32-bit selector"); }

    let mut definitions: BTreeMap<_, _> = body.iter().filter_map(|&w| match (opcode(w), &w[1..]) {
        (Some(Load), [_, id, ptr]) if dynamic.contains_key(ptr) => Some((*id, w)),
        _ => None,
    }).collect();
    for &w in body {
        if let (Some(ImageTexelPointer), [_, _, pointer, ..]) = (opcode(w), &w[1..]) {
            if let Some(&chain) = dynamic.get(pointer) { definitions.insert(*pointer, chain); }
        }
        if resource_operands(w).any(|i| definitions.contains_key(&w[i])) {
            definitions.insert(w[2], w);
        }
    }
    let image_operand = |w: &[u32]| {
        match opcode(w) {
            Some(ImageFetch | ImageRead | ImageQuerySize | ImageQuerySizeLod | ImageQueryLevels | ImageQuerySamples |
                AtomicLoad | AtomicExchange | AtomicCompareExchange | AtomicIIncrement | AtomicIDecrement | AtomicIAdd |
                AtomicISub | AtomicSMin | AtomicUMin | AtomicSMax | AtomicUMax | AtomicAnd | AtomicOr | AtomicXor) => Some(3),
            Some(ImageWrite | AtomicStore) => Some(1),
            Some(ImageSampleImplicitLod | ImageSampleExplicitLod | ImageSampleDrefImplicitLod | ImageSampleDrefExplicitLod |
                ImageSampleProjImplicitLod | ImageSampleProjExplicitLod | ImageSampleProjDrefImplicitLod |
                ImageSampleProjDrefExplicitLod | ImageGather | ImageDrefGather) if !texel_buffers => Some(3),
            _ => None,
        }
    };
    for &w in body {
        let op = w[0] & 0xffff;
        let defined_here = w.get(2).and_then(|id| definitions.get(id)).is_some_and(|def| *def == w);
        for (pos, id) in w.iter().enumerate().skip(1) {
            if crate::blockarrays::literal(op, pos) { continue; }
            if dynamic.contains_key(id) && !matches!((opcode(w), pos),
                (Some(AccessChain | InBoundsAccessChain), 2) | (Some(Load | ImageTexelPointer), 3)) ||
                definitions.contains_key(id) && !(defined_here && (pos == 2 || resource_operands(w).contains(&pos)) ||
                    dynamic.contains_key(id) && opcode(w) == Some(Load) && pos == 3 ||
                    image_operand(w) == Some(pos)) {
                return unsupported("descriptor escapes its supported image operations");
            }
        }
    }
    let replaced = |id| dynamic.contains_key(id) || definitions.contains_key(id);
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
    let existing_uint = types.values().find(|w| opcode(w) == Some(TypeInt) && w.get(2..) == Some(&[32, 0])).map(|w| w[1]);
    let existing_bool = types.values().find(|w| opcode(w) == Some(TypeBool)).map(|w| w[1]);
    let uint = existing_uint.unwrap_or_else(&mut fresh);
    let boolean = existing_bool.unwrap_or_else(&mut fresh);
    let case_constants: Vec<_> = (0..=extent).map(|_| fresh()).collect();
    let invalid = fresh();
    let mut zeroes = BTreeMap::new();
    let mut rewritten = Vec::new();
    let mut block = 0;
    let mut tails = BTreeMap::new();
    let mut headers = crate::blockarrays::loop_headers(body);
    for &w in body {
        let op = opcode(w);
        if op == Some(Label) { block = w[1]; }
        if op == Some(LoopMerge) && !headers.contains_key(&block) { continue; }
        if matches!(op, Some(AccessChain | InBoundsAccessChain)) && dynamic.contains_key(&w[2]) ||
            w.get(2).and_then(|id| definitions.get(id)).is_some_and(|def| *def == w) {
            continue;
        }
        let Some(operand) = image_operand(w).filter(|&i| w.get(i).is_some_and(|id| definitions.contains_key(id))) else {
            rewritten.extend_from_slice(w);
            continue;
        };
        let value = w[operand];
        let mut selectors = BTreeMap::new();
        collect_selectors(value, &definitions, &dynamic, &arrays, &mut selectors);
        if selectors.len() > 2 { return unsupported("image and sampler choices exceed the expansion limit"); }
        let count = selectors.values().copied().product::<u32>();
        if count > 1024 { return unsupported("image and sampler combinations exceed the switch expansion limit"); }
        if let Some(loop_merge) = headers.remove(&block) {
            let inner = fresh();
            rewritten.extend_from_slice(loop_merge);
            emit(&mut rewritten, Branch, &[inner]);
            emit(&mut rewritten, Label, &[inner]);
        }
        let merge = fresh();
        let default = fresh();
        let mut selector = *selectors.first_key_value().unwrap().0;
        if selectors.len() == 2 {
            let mut valid = None;
            let mut flattened = case_constants[0];
            for (&index, &extent) in &selectors {
                let operand = if selector_types[&index] == uint { index } else {
                    let id = fresh();
                    emit(&mut rewritten, Bitcast, &[uint, id, index]);
                    id
                };
                let stride = case_constants[extent as usize];
                let (under, scaled, combined) = (fresh(), fresh(), fresh());
                emit(&mut rewritten, ULessThan, &[boolean, under, operand, stride]);
                emit(&mut rewritten, IMul, &[uint, scaled, flattened, stride]);
                emit(&mut rewritten, IAdd, &[uint, combined, scaled, operand]);
                flattened = combined;
                valid = Some(if let Some(other) = valid {
                    let both = fresh();
                    emit(&mut rewritten, LogicalAnd, &[boolean, both, under, other]);
                    both
                } else { under });
            }
            selector = fresh();
            emit(&mut rewritten, Select, &[uint, selector, valid.unwrap(), flattened, invalid]);
        }
        let mut switch = vec![selector, default];
        let labels: Vec<_> = (0..count).map(|i| { let case = fresh(); switch.extend([i, case]); case }).collect();
        let mut phi = if matches!(op, Some(ImageWrite | AtomicStore)) { Vec::new() }
            else { vec![w[1], w[2], *zeroes.entry(w[1]).or_insert_with(&mut fresh), default] };
        emit(&mut rewritten, SelectionMerge, &[merge, 0]);
        emit(&mut rewritten, Switch, &switch);
        for (arm, &label) in labels.iter().enumerate() {
            emit(&mut rewritten, Label, &[label]);
            let mut indexes = arm;
            let mut selected = BTreeMap::new();
            for (&key, &extent) in selectors.iter().rev() {
                selected.insert(key, case_constants[indexes % extent as usize]);
                indexes /= extent as usize;
            }
            let selected_value = materialize(value, &definitions, &dynamic, &selected, &mut rewritten, &mut fresh);
            let mut operands = w[1..].to_vec();
            operands[operand - 1] = selected_value;
            if !phi.is_empty() {
                let result = fresh();
                operands[1] = result;
                phi.extend([result, label]);
            }
            emit(&mut rewritten, op.unwrap(), &operands);
            emit(&mut rewritten, Branch, &[merge]);
        }
        emit(&mut rewritten, Label, &[default]);
        emit(&mut rewritten, Branch, &[merge]);
        emit(&mut rewritten, Label, &[merge]);
        if !phi.is_empty() { emit(&mut rewritten, Phi, &phi); }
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
    if existing_uint.is_none() { emit(&mut output, TypeInt, &[uint, 32, 0]); }
    if existing_bool.is_none() { emit(&mut output, TypeBool, &[boolean]); }
    for (i, id) in case_constants.into_iter().enumerate() { emit(&mut output, Constant, &[uint, id, i as u32]); }
    emit(&mut output, Constant, &[uint, invalid, u32::MAX]);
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
