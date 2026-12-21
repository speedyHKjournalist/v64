//! Remove non-semantic extended instruction sets before semantic parsing.
//! SPIR-V guarantees that their result IDs are only consumed by other
//! non-semantic instructions. Keep the original module for guest capture.

use spirv::Op;
use std::{borrow::Cow, collections::{BTreeMap, BTreeSet}};

fn string(words: &[u32]) -> impl Iterator<Item = u8> + '_ {
    words
        .iter()
        .flat_map(|word| word.to_le_bytes())
        .take_while(|&byte| byte != 0)
}

pub(super) fn strip(words: &[u32]) -> Result<Cow<'_, [u32]>, String> {
    let mut rest = words.get(5..).ok_or("invalid SPIR-V header")?;
    let mut metadata_sets = BTreeSet::new();
    let mut output: Option<Vec<u32>> = None;
    let mut groups = BTreeSet::new();
    let mut selection = false;
    let mut variable_pointers = false;
    let mut duplicate_edges = false;
    while let Some(&header) = rest.first() {
        let count = (header >> 16) as usize;
        if count == 0 || count > rest.len() {
            return Err("invalid SPIR-V metadata instruction length".into());
        }
        let (instruction, next) = rest.split_at(count);
        let omit = match (Op::from_u32(header & 0xffff), &instruction[1..]) {
            (Some(Op::Line | Op::NoLine | Op::Source | Op::SourceContinued | Op::SourceExtension), _) => true,
            // Debug names need not be valid WGSL identifiers. Keep plain
            // names for diagnostics but never feed malformed UTF-8 to Naga.
            (Some(Op::Name), [_, name @ ..]) | (Some(Op::MemberName), [_, _, name @ ..]) =>
                name.len() > 256 || string(name).any(|c| !c.is_ascii_graphic()),
            (Some(Op::ExtInstImport), [id, name @ ..])
                if string(name).take(12).eq(b"NonSemantic.".iter().copied()) =>
            {
                metadata_sets.insert(*id);
                true
            },
            (Some(Op::ExtInst | Op::ExtInstWithForwardRefsKHR), [_, _, set, ..]) => {
                metadata_sets.contains(set)
            },
            // UniformId promises a uniform result within a given scope.
            // Keep the computation intact without relying on that promise.
            (Some(Op::DecorateId), [_, kind, _]) if *kind == spirv::Decoration::UniformId as u32 => true,
            // HLSL reflection hints associate resources and name semantics.
            // Actual accesses and interface locations are explicit in SPIR-V.
            (Some(Op::DecorateId), [_, kind, _]) if *kind == spirv::Decoration::CounterBuffer as u32 => true,
            (Some(Op::DecorateString), [_, kind, ..]) |
            (Some(Op::MemberDecorateString), [_, _, kind, ..]) if *kind == spirv::Decoration::UserSemantic as u32 => true,
            (Some(Op::DecorationGroup), [id]) => {
                groups.insert(*id);
                false
            }
            (Some(Op::Capability), [4441 | 4442]) => {
                variable_pointers = true;
                false
            },
            (Some(Op::Extension), name) => {
                // An extension declaration alone enables no pointer operations.
                !variable_pointers && string(name).eq(b"SPV_KHR_variable_pointers".iter().copied())
                    || string(name).eq(b"SPV_KHR_non_semantic_info".iter().copied())
                    || string(name).eq(b"SPV_KHR_relaxed_extended_instruction".iter().copied())
            },
            _ => false,
        };
        // Aligned is a promise about the address, not an extra access.
        // Naga accepts the memory mask but not its alignment literal.
        let mask = match Op::from_u32(header & 0xffff) {
            Some(Op::Load) => 4,
            Some(Op::Store | Op::CopyMemory) => 3,
            _ => count,
        };
        // Pre-1.6 modules may branch to the same block on either edge.
        // A duplicated graph edge confuses Naga's structured control flow.
        if header & 65535 == Op::BranchConditional as u32 && count >= 4 && instruction[2] == instruction[3] {
            let out = output.get_or_insert_with(|| words[..words.len() - rest.len()].to_vec());
            duplicate_edges = true;
            if selection {
                out.truncate(out.len() - 3);
            }
            out.extend([2 << 16 | Op::Branch as u32, instruction[2]]);
        } else if count == mask + 2 && instruction[mask] & 2 != 0 && instruction[mask] & !7 == 0 {
            let out = output.get_or_insert_with(|| words[..words.len() - rest.len()].to_vec());
            out.push(header - (1 << 16));
            out.extend_from_slice(&instruction[1..mask]);
            out.push(instruction[mask] & !2);
        } else if omit {
            output.get_or_insert_with(|| words[..words.len() - rest.len()].to_vec());
        } else if let Some(output) = output.as_mut() {
            output.extend_from_slice(instruction);
        }
        if !omit { selection = header == (3 << 16 | Op::SelectionMerge as u32); }
        rest = next;
    }
    if duplicate_edges {
        output = Some(prune_blocks(&output.unwrap()));
    }
    if !groups.is_empty() {
        return expand_groups(output.as_deref().unwrap_or(words), &groups).map(Cow::Owned);
    }
    Ok(output.map_or_else(|| Cow::Borrowed(words), Cow::Owned))
}

/// Naga keys legacy BufferBlock access by its interned struct type. In stripped
/// SPIR-V a push constant or UBO can otherwise inherit an identically laid out
/// SSBO's access. Give each legacy storage block its own type identity.
pub(super) fn name_storage_blocks(mut words: Vec<u32>) -> Vec<u32> {
    let mut blocks = BTreeSet::new();
    let mut existing = BTreeSet::new();
    let mut unique = BTreeMap::new();
    let mut position = None;
    let mut i = 5;
    while i < words.len() {
        let count = (words[i] >> 16) as usize;
        if count == 0 || count > words.len() - i { return words; }
        match (Op::from_u32(words[i] & 65535), &words[i + 1..i + count]) {
            (Some(Op::Name), [id, name @ ..]) => {
                let name: Vec<_> = string(name).collect();
                if !name.is_empty() {
                    if existing.insert(name.clone()) { unique.insert(name, *id); } else { unique.remove(&name); }
                }
            }
            (Some(Op::Decorate), [id, 3]) => { blocks.insert(*id); }
            (Some(Op::Function), _) => break,
            _ => (),
        }
        if position.is_none() && matches!(words[i] & 65535, 19..=39 | 71..=75 | 332) { position = Some(i); }
        i += count;
    }
    for id in unique.values() { blocks.remove(id); }
    if blocks.is_empty() { return words; }
    let mut names = Vec::new();
    for id in &blocks {
        let mut name = format!("vx_storage_block_{id}");
        while existing.contains(name.as_bytes()) { name.push('_'); }
        let string = crate::geometry::string_words(&name);
        names.push(((2 + string.len()) as u32) << 16 | Op::Name as u32);
        names.push(*id);
        names.extend(string);
    }
    // Drop the previous OpName to keep a single debug name per target id.
    let mut dst = 5;
    let mut src = 5;
    let end = position.unwrap();
    while src < end {
        let count = (words[src] >> 16) as usize;
        if words[src] & 65535 != Op::Name as u32 || !blocks.contains(&words[src + 1]) {
            words.copy_within(src..src + count, dst);
            dst += count;
        }
        src += count;
    }
    words.splice(dst..end, names);
    words
}

/// Naga cannot emit a function-local OpUndef in an expression range.
/// Choose a module-scope zero for used values and discard unused opaque IDs.
/// Empty structures have no payload. Represent them by a dummy word without
/// reading or writing that word in guest storage.
pub(super) fn zero_values(words: &[u32]) -> Result<Cow<'_, [u32]>, String> {
    use Op::*;
    if !words[5..].iter().any(|&h| h == (3 << 16 | Undef as u32) || h == (2 << 16 | TypeStruct as u32)) {
        return Ok(Cow::Borrowed(words));
    }
    let mut rest = &words[5..];
    let mut empty = BTreeSet::new();
    let mut empty_values = BTreeSet::new();
    let mut ops = Vec::new();
    let mut uses = BTreeSet::new();
    let mut undefined = BTreeSet::new();
    while let Some(&h) = rest.first() {
        let n = (h >> 16) as usize;
        if n == 0 || n > rest.len() { return Err("invalid zero value instruction".into()); }
        let (raw, next) = rest.split_at(n);
        rest = next;
        let op = Op::from_u32(h & 65535);
        let a = &raw[1..];
        match (op, a) {
            (Some(TypeStruct), [id]) => { empty.insert(*id); },
            (Some(Undef), [_, id]) => { undefined.insert(*id); },
            _ => (),
        }
        if a.len() >= 2 && empty.contains(&a[0]) { empty_values.insert(a[1]); }
        ops.push((op, a, raw));
    }
    // A literal (e.g. 32 in OpTypeInt) can coincide with the ID of
    // an unused opaque value. Such types cannot have a null constant.
    for &(op, args, raw) in &ops {
        if matches!(op, Some(Undef | Name | Decorate)) { continue; }
        for &id in args {
            if undefined.contains(&id) && crate::blockarrays::names(raw, id) { uses.insert(id); }
        }
    }
    let mut out = words[..5].to_vec();
    let mut constants = Vec::new();
    let mut first = None;
    for (op, a, raw) in ops {
        match (op, a) {
            (Some(Function), _) => { first.get_or_insert(out.len()); },
            (Some(TypeStruct), [id]) => {
                out.extend([4 << 16 | TypeInt as u32, *id, 32, 0]);
                continue;
            },
            (Some(Store), [_, value, ..]) if empty_values.contains(value) => continue,
            (Some(Name | Decorate), [id, ..]) if undefined.contains(id) && !uses.contains(id) => continue,
            (Some(Undef), [_, id]) if !uses.contains(id) => continue,
            (Some(Undef | Load | CompositeConstruct | ConstantComposite | CopyLogical), [ty, id, ..])
                if op == Some(Undef) || empty.contains(ty) => {
                let target = if first.is_some() { &mut constants } else { &mut out };
                target.extend([3 << 16 | ConstantNull as u32, *ty, *id]);
                continue;
            },
            _ => (),
        }
        out.extend_from_slice(raw);
    }
    if let Some(at) = first { out.splice(at..at, constants); }
    Ok(Cow::Owned(out))
}

/// Naga can append a disconnected block after a loop, executing its stores.
/// Walk from each function's entry and retain merge and continue targets as
/// structural edges. OpSwitch literals may span two words, so conservatively
/// retain every operand that matches a block label.
fn prune_blocks(words: &[u32]) -> Vec<u32> {
    let mut edges = BTreeMap::<u32, Vec<u32>>::new();
    let mut roots = Vec::new();
    let mut label = None;
    let mut constants = BTreeMap::new();
    let mut folded = BTreeMap::new();
    let mut merge = false;
    let mut rest = &words[5..];
    let mut code = Vec::new();
    while let Some(&head) = rest.first() {
        let (raw, next) = rest.split_at((head >> 16) as usize);
        rest = next;
        let op = Op::from_u32(head & 65535);
        match (op, &raw[1..]) {
            (Some(Op::ConstantTrue | Op::ConstantFalse), [_, id]) => {
                constants.insert(*id, op == Some(Op::ConstantTrue));
            }
            (Some(Op::Function | Op::FunctionEnd), _) => label = None,
            (Some(Op::Label), &[id]) => {
                if label.is_none() { roots.push(id); }
                label = Some(id);
                edges.entry(id).or_default();
            }
            _ => if let Some(id) = label {
                let targets = edges.get_mut(&id).unwrap();
                match (op, &raw[1..]) {
                    (Some(Op::Branch | Op::SelectionMerge), [target, ..]) => targets.push(*target),
                    (Some(Op::LoopMerge), [merge, cont, ..]) => targets.extend([merge,cont]),
                    // Removing a redundant selection header may leave
                    // a conditional exit to its former merge block. Fold
                    // constant exits before Naga reconstructs the region.
                    (Some(Op::BranchConditional), [cond, yes, no, ..]) if !merge && constants.contains_key(cond) => {
                        let target = if constants[cond] { *yes } else { *no };
                        targets.push(target);
                        folded.insert(id, target);
                    }
                    (Some(Op::BranchConditional), [_, yes, no, ..]) => targets.extend([yes,no]),
                    (Some(Op::Switch), [_, values @ ..]) => targets.extend(values),
                    _ => (),
                }
            }
        }
        merge = matches!(op, Some(Op::SelectionMerge | Op::LoopMerge));
        code.push((label,op,raw));
    }
    let mut live = BTreeSet::new();
    while let Some(id) = roots.pop() {
        if live.insert(id) {
            if let Some(targets) = edges.get(&id) { roots.extend(targets); }
        }
    }
    let mut out = words[..5].to_vec();
    for (label,op,raw) in code {
        if label.is_some_and(|id| !live.contains(&id)) { continue; }
        if op == Some(Op::BranchConditional) {
            if let Some(target) = label.and_then(|id| folded.get(&id)) {
                out.extend([2 << 16 | Op::Branch as u32, *target]);
                continue;
            }
        }
        if op == Some(Op::Phi) && raw.len() >= 5 {
            let mut operands = raw[1..3].to_vec();
            for pair in raw[3..].chunks_exact(2) {
                if live.contains(&pair[1]) && folded.get(&pair[1]).is_none_or(|target| Some(*target) == label) {
                    operands.extend_from_slice(pair);
                }
            }
            super::float_controls2::emit(&mut out, Op::Phi, &operands);
        } else { out.extend_from_slice(raw); }
    }
    out
}

/// Recreate function-local access chains in their consuming basic block.
/// A pointer that crosses a loop's continuing edge cannot be spilled to
/// a WGSL local. The index values are SSA values and may safely cross it.
pub(super) fn local_accesses(words: &[u32]) -> Cow<'_, [u32]> {
    use Op::*;
    if !words.iter().any(|w| matches!(Op::from_u32(w & 65535), Some(AccessChain | InBoundsAccessChain | CopyObject))) { return Cow::Borrowed(words); }
    let mut shapes = BTreeMap::new();
    let mut pointees = BTreeMap::new();
    let mut objects = BTreeMap::new();
    let mut constants = BTreeMap::new();
    let mut zeros = BTreeMap::new();
    let mut locals = BTreeSet::new();
    let mut paths = BTreeMap::new();
    let mut block = 0;
    let mut next = words[3];
    let mut output = None;
    let mut at = 5;
    while at < words.len() {
        let len = (words[at] >> 16) as usize;
        if len == 0 || len > words.len() - at { return Cow::Borrowed(words); }
        let raw = &words[at..at + len];
        let op = Op::from_u32(raw[0] & 65535);
        let index = match (op, &raw[1..]) {
            (Some(Label), [id]) => { block = *id; None }
            (Some(TypeVector | TypeMatrix), [ty, elem, size]) => {
                shapes.insert(*ty, (*elem, *size));
                None
            }
            (Some(Constant), [ty, id, value]) => {
                constants.insert(*id, (*ty, *value));
                if *value == 0 { zeros.insert(*ty, *id); }
                None
            }
            (Some(TypePointer), [ty, class, target]) if *class == spirv::StorageClass::Function as u32 ||
                *class == spirv::StorageClass::Private as u32 => {
                pointees.insert(*ty, *target);
                None
            }
            (Some(Variable | FunctionParameter), [ty, id, ..]) if pointees.contains_key(ty) => {
                locals.insert(*id);
                objects.insert(*id, pointees[ty]);
                None
            }
            (Some(AccessChain | InBoundsAccessChain), [_, id, base, indices @ ..]) if locals.contains(base) => {
                // A constant out-of-range vector/matrix subscript can occur
                // on an unreachable path. WGSL rejects it even in dead code.
                // Only substitute undefined indices on private values.
                let mut ty = objects[base];
                let mut chain = raw.to_vec();
                for (i, index) in indices.iter().enumerate() {
                    let Some(&(elem, size)) = shapes.get(&ty) else { break };
                    if let Some(&(kind, value)) = constants.get(index) {
                        if value >= size {
                            if let Some(&zero) = zeros.get(&kind) { chain[4+i] = zero; }
                        }
                    }
                    ty = elem;
                }
                if chain != raw {
                    output.get_or_insert_with(|| words[..at].to_vec()).extend_from_slice(&chain);
                    paths.insert(*id, (block, chain));
                    at += len;
                    continue;
                }
                paths.insert(*id, (block, chain));
                None
            }
            // Even a zero-index chain or pointer copy can cause Naga
            // to spill a pointer when it feeds another chain across a block.
            (Some(CopyObject), [_, id, base]) if locals.contains(base) => {
                paths.insert(*id, (block, raw.to_vec()));
                None
            }
            (Some(Load | CopyObject | AccessChain | InBoundsAccessChain), [_, _, _, ..]) => Some(3),
            (Some(Store), [_, _, ..]) => Some(1),
            _ => None,
        };
        if let Some((i, chain)) = index.and_then(|i| paths.get(&raw[i])
            .filter(|(origin, _)| *origin != block).map(|(_, chain)| (i, chain))) {
            let out = output.get_or_insert_with(|| words[..at].to_vec());
            out.extend_from_slice(&chain[..2]);
            out.push(next);
            out.extend_from_slice(&chain[3..]);
            out.extend_from_slice(&raw[..i]);
            out.push(next);
            out.extend_from_slice(&raw[i+1..]);
            next += 1;
        } else if let Some(out) = output.as_mut() {
            out.extend_from_slice(raw);
        }
        at += len;
    }
    if let Some(mut out) = output {
        out[3] = next;
        Cow::Owned(out)
    } else { Cow::Borrowed(words) }
}

/// Expand decoration groups before layout and binding analysis. A group
/// may carry multiple decorations and may be applied to struct members.
fn expand_groups(words: &[u32], groups: &BTreeSet<u32>) -> Result<Vec<u32>, String> {
    use super::float_controls2::emit;
    let mut decorations = BTreeMap::<u32, Vec<&[u32]>>::new();
    let mut code = Vec::new();
    let mut rest = &words[5..];
    while let Some(&head) = rest.first() {
        let (raw, next) = rest.split_at((head >> 16) as usize);
        rest = next;
        let op = Op::from_u32(head & 65535);
        match (op, &raw[1..]) {
            (Some(Op::DecorationGroup | Op::Name), [id, ..]) if groups.contains(id) => (),
            (Some(Op::Decorate), [id, values @ ..]) if groups.contains(id) =>
                decorations.entry(*id).or_default().push(values),
            _ => code.push((op, raw)),
        }
    }
    let mut out = words[..5].to_vec();
    for (op, raw) in code {
        match (op, &raw[1..]) {
            (Some(Op::GroupDecorate | Op::GroupMemberDecorate), [group, targets @ ..]) => {
                let member = op == Some(Op::GroupMemberDecorate);
                let width = if member { 2 } else { 1 };
                if targets.len() % width != 0 || !groups.contains(group) {
                    return Err("invalid SPIR-V decoration group".into());
                }
                for target in targets.chunks_exact(width) {
                    for values in decorations.get(group).into_iter().flatten() {
                        let kind = if member { Op::MemberDecorate } else { Op::Decorate };
                        emit(&mut out, kind, &[target, *values].concat());
                    }
                }
            }
            _ => out.extend_from_slice(raw),
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn undef_id_matching_integer_width_is_not_a_use() {
        let mut words = vec![0x07230203, 0x10000, 0, 40, 0,
            4 << 16 | Op::TypeInt as u32, 1, 32, 0,
            2 << 16 | Op::TypeSampler as u32, 2];
        let expected = words.clone();
        words.extend([3 << 16 | Op::Undef as u32, 2, 32]);
        assert_eq!(zero_values(&words).unwrap().as_ref(), expected);

        // A real reference to a scalar undefined value still needs a definition.
        words.truncate(expected.len());
        words.extend([3 << 16 | Op::Undef as u32, 1, 32,
            4 << 16 | Op::CopyObject as u32, 1, 33, 32]);
        let rewritten = zero_values(&words).unwrap();
        assert_eq!(rewritten[expected.len()], 3 << 16 | Op::ConstantNull as u32);
    }
}
