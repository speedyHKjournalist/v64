//! The default Venus device reports a one-lane subgroup. A broadcast's
//! defined source lane is therefore lane zero, including when the ID is
//! computed at runtime. The subgroup ID follows the local invocation index.

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use spirv::{BuiltIn, ExecutionModel, GroupOperation, Op, Scope, StorageClass};

fn emit(out: &mut Vec<u32>, op: Op, args: &[u32]) {
    out.push((args.len() as u32 + 1) << 16 | op as u32);
    out.extend_from_slice(args);
}

fn arithmetic(op: Op) -> bool {
    (Op::GroupNonUniformIAdd as u32..=Op::GroupNonUniformLogicalXor as u32).contains(&(op as u32))
}

// The exclusive prefix of lane zero contains no operands. Construct the
// operation's identity at the SPIR-V type's original width, before widening.
fn exclusive_identity(op: Op, ty: u32, types: &BTreeMap<u32, (Op, &[u32])>,
    declarations: &mut Vec<u32>, fresh: &mut impl FnMut() -> u32) -> Result<u32, String> {
    use Op::*;
    let &(kind, shape) = types.get(&ty).ok_or("unknown subgroup result type")?;
    let id = fresh();
    match (kind, shape) {
        (TypeVector, &[scalar, count @ 2..=4]) => {
            let scalar = exclusive_identity(op, scalar, types, declarations, fresh)?;
            let mut args = vec![ty, id];
            args.resize(2 + count as usize, scalar);
            emit(declarations, ConstantComposite, &args);
        }
        (TypeBool, []) => emit(declarations, if op == GroupNonUniformLogicalAnd { ConstantTrue } else { ConstantFalse }, &[ty, id]),
        (TypeInt, &[width @ (8 | 16 | 32 | 64), signed]) => {
            let mask = u64::MAX >> (64 - width);
            let sign = 1u64 << (width - 1);
            let value = match op {
                GroupNonUniformIMul => 1,
                GroupNonUniformBitwiseAnd | GroupNonUniformUMin => mask,
                GroupNonUniformSMin => sign - 1,
                GroupNonUniformSMax => sign,
                _ => 0,
            };
            let value = if signed == 1 && value & sign != 0 { value | !mask } else { value };
            let words = [ty, id, value as u32, (value >> 32) as u32];
            emit(declarations, Constant, &words[..if width == 64 { 4 } else { 3 }]);
        }
        (TypeFloat, &[width @ (16 | 32 | 64)]) => {
            let (one, inf) = match width {
                16 => (0x3c00, 0x7c00),
                32 => (0x3f80_0000, 0x7f80_0000),
                _ => (1f64.to_bits(), f64::INFINITY.to_bits()),
            };
            let value = match op {
                GroupNonUniformFMul => one, GroupNonUniformFMin => inf,
                GroupNonUniformFMax => inf | (1u64 << (width - 1)), _ => 0,
            };
            let words = [ty, id, value as u32, (value >> 32) as u32];
            emit(declarations, Constant, &words[..if width == 64 { 4 } else { 3 }]);
        }
        _ => return Err("unsupported subgroup exclusive scan type".into()),
    }
    Ok(id)
}

pub(super) fn singleton(words: &[u32]) -> Result<Cow<'_, [u32]>, String> {
    use Op::*;
    let mut instructions = Vec::new();
    let mut rest = &words[5..];
    let mut groups = BTreeMap::new();
    let mut local_ids = BTreeSet::new();
    let mut sizes = BTreeSet::new();
    let mut entry_sizes = BTreeMap::new();
    let mut literals = BTreeMap::new();
    let mut unsigned = BTreeSet::new();
    let mut private_pointers = BTreeMap::new();
    let mut vector_types = BTreeMap::new();
    let mut types = BTreeMap::new();
    let mut workgroup_size = None;
    let mut has_group = false;
    while let Some(&head) = rest.first() {
        let n = (head >> 16) as usize;
        if n == 0 || n > rest.len() { return Err("invalid subgroup instruction size".into()); }
        let (w, next) = rest.split_at(n);
        let op = Op::from_u32(head & 65535);
        if let (Some(kind @ (TypeInt | TypeFloat | TypeBool | TypeVector)), [ty, args @ ..]) = (op, &w[1..]) {
            types.insert(*ty, (kind, args));
        }
        match (op, &w[1..]) {
            (Some(Decorate), &[id, 11, value]) => match BuiltIn::from_u32(value) {
                Some(b @ (BuiltIn::SubgroupSize | BuiltIn::SubgroupLocalInvocationId | BuiltIn::SubgroupId | BuiltIn::NumSubgroups)) => { groups.insert(id, b); }
                Some(b @ (BuiltIn::SubgroupEqMask | BuiltIn::SubgroupGeMask | BuiltIn::SubgroupGtMask |
                    BuiltIn::SubgroupLeMask | BuiltIn::SubgroupLtMask)) => { groups.insert(id, b); }
                Some(BuiltIn::LocalInvocationIndex) => { local_ids.insert(id); }
                Some(BuiltIn::WorkgroupSize) => workgroup_size = Some(id),
                _ => (),
            },
            (Some(ExecutionMode), &[entry, 17, x, y, z]) => {
                let size = x.saturating_mul(y).saturating_mul(z);
                sizes.insert(size);
                entry_sizes.insert(entry, size);
            }
            (Some(TypeInt), &[ty, 32, 0]) => { unsigned.insert(ty); }
            (Some(TypePointer), &[pointer, storage, ty]) if storage == StorageClass::Private as u32 => {
                private_pointers.insert(ty, pointer);
            }
            (Some(TypeVector), &[id, scalar, 4]) => { vector_types.insert(id, scalar); }
            (Some(Constant), &[ty, id, value]) if unsigned.contains(&ty) => { literals.insert(id, value); }
            (Some(op), _) if (GroupNonUniformElect as u32..=GroupNonUniformLogicalXor as u32).contains(&(op as u32)) ||
                op == GroupNonUniformRotateKHR => has_group = true,
            (Some(ControlBarrier | MemoryBarrier), [scope, ..]) if literals.get(scope) == Some(&(Scope::Subgroup as u32)) => has_group = true,
            _ => (),
        }
        instructions.push((op, w));
        rest = next;
    }
    if groups.is_empty() && !has_group { return Ok(Cow::Borrowed(words)); }
    let mut declarations = Vec::new();
    let mut constants = BTreeMap::new();
    let mut bound = words[3];
    let mut value_types = BTreeMap::new();
    for &(op, w) in &instructions {
        if let [_, ty, id, ..] = w {
            if vector_types.contains_key(ty) && !matches!(op, Some(Name | Decorate | MemberDecorate)) {
                value_types.insert(*id, *ty);
            }
        }
    }
    let mut fresh = || { let id = bound; bound += 1; id };
    let linear = local_ids.first().copied().or_else(|| groups.iter().find(|(_, b)| **b == BuiltIn::SubgroupId).map(|(&id, _)| id));
    let per_entry: Vec<_> = if sizes.len() > 1 && workgroup_size.is_none() {
        groups.iter().filter(|(_, builtin)| **builtin == BuiltIn::NumSubgroups).map(|(&id, _)| id).collect()
    } else { Vec::new() };
    let mut entry_values = BTreeMap::new();
    if !per_entry.is_empty() {
        // The subgroup count is the specialized local size of the entry
        // currently running. A shared function may be called from several
        // entries, so initialize an invocation-private variable in each.
        let ty = *unsigned.first().ok_or("NumSubgroups requires a 32-bit unsigned type")?;
        let private = StorageClass::Private as u32;
        let pointer = private_pointers.get(&ty).copied().unwrap_or_else(|| {
            let id = fresh();
            emit(&mut declarations, TypePointer, &[id, private, ty]);
            id
        });
        for &id in &per_entry {
            emit(&mut declarations, Variable, &[pointer, id, private]);
        }
        for (entry, size) in entry_sizes {
            let constant = *constants.entry((ty, size)).or_insert_with(|| {
                let id = fresh();
                emit(&mut declarations, Constant, &[ty, id, size]);
                id
            });
            entry_values.insert(entry, constant);
        }
    }
    let mut out = words[..5].to_vec();
    let mut body = Vec::new();
    let mut in_body = false;
    let mut entry_value = None;
    let mut first_block = false;
    let mut identities = BTreeMap::new();
    let subgroup_scope = |id: &u32| literals.get(id) == Some(&(Scope::Subgroup as u32));
    for (op, w) in instructions {
        let raw = if in_body || op == Some(Function) { in_body = true; &mut body } else { &mut out };
        if op == Some(Function) {
            entry_value = if per_entry.is_empty() { None } else { entry_values.get(&w[2]).copied() };
            first_block = false;
        } else if entry_value.is_some() && op == Some(Label) {
            first_block = true;
        } else if first_block && !matches!(op, Some(Variable | Line | NoLine)) {
            let value = entry_value.take().unwrap();
            for &id in &per_entry { emit(raw, Store, &[id, value]); }
            first_block = false;
        }
        match (op, &w[1..]) {
            (Some(Capability), &[cap]) if cap == spirv::Capability::GroupNonUniformRotateKHR as u32 ||
                cap == spirv::Capability::GroupNonUniformClustered as u32 => (),
            (Some(Extension), name) if name.iter().flat_map(|word| word.to_le_bytes()).take_while(|&byte| byte != 0)
                .eq(b"SPV_KHR_subgroup_rotate".iter().copied()) => (),
            (Some(EntryPoint), a) => {
                let end = a[2..].iter().position(|x| x.to_le_bytes().contains(&0)).ok_or("invalid entry name")? + 3;
                let mut args = a[..end].to_vec();
                let mut ids = BTreeSet::new();
                for &id in &a[end..] {
                    let id = match groups.get(&id) {
                        Some(BuiltIn::SubgroupId) => linear.ok_or("missing subgroup index")?,
                        Some(_) => continue,
                        None => id,
                    };
                    if ids.insert(id) { args.push(id); }
                }
                if a[0] == ExecutionModel::GLCompute as u32 && words[1] >= 0x0001_0400 {
                    args.extend_from_slice(&per_entry);
                }
                emit(raw, EntryPoint, &args);
            }
            (Some(Decorate), [id, 11, ..]) if groups.contains_key(id) => {
                if Some(*id) == linear { emit(raw, Decorate, &[*id, 11, BuiltIn::LocalInvocationIndex as u32]); }
            }
            (Some(Name | Decorate), [id, ..]) if groups.contains_key(id) && Some(*id) != linear => (),
            (Some(Variable), [_, id, ..]) if groups.contains_key(id) && Some(*id) != linear => (),
            (Some(Load), [_, _, ptr, ..]) if per_entry.contains(ptr) => raw.extend_from_slice(w),
            (Some(Load), [ty, id, ptr, ..]) if groups.contains_key(ptr) && vector_types.contains_key(ty) => {
                let scalar = vector_types[ty];
                let value = u32::from(matches!(groups[ptr], BuiltIn::SubgroupEqMask | BuiltIn::SubgroupGeMask | BuiltIn::SubgroupLeMask));
                let mut literal = |n| *constants.entry((scalar, n)).or_insert_with(|| {
                    let c = fresh();
                    emit(&mut declarations, Constant, &[scalar, c, n]);
                    c
                });
                let (zero, first) = (literal(0), literal(value));
                let mask = *constants.entry((*ty, value)).or_insert_with(|| {
                    let c = fresh();
                    emit(&mut declarations, ConstantComposite, &[*ty, c, first, zero, zero, zero]);
                    c
                });
                emit(raw, CopyObject, &[*ty, *id, mask]);
            }
            (Some(Load), [ty, id, ptr, ..]) if groups.contains_key(ptr) => {
                let value = match groups[ptr] {
                    BuiltIn::SubgroupId => { emit(raw, Load, &[*ty, *id, linear.unwrap()]); continue; }
                    BuiltIn::SubgroupLocalInvocationId => 0,
                    BuiltIn::SubgroupSize => 1,
                    BuiltIn::NumSubgroups if workgroup_size.is_some() => {
                        let components = [fresh(), fresh(), fresh()];
                        for (i, &c) in components.iter().enumerate() { emit(raw, CompositeExtract, &[*ty, c, workgroup_size.unwrap(), i as u32]); }
                        let xy = fresh();
                        emit(raw, IMul, &[*ty, xy, components[0], components[1]]);
                        emit(raw, IMul, &[*ty, *id, xy, components[2]]);
                        continue;
                    }
                    BuiltIn::NumSubgroups if sizes.len() == 1 => *sizes.first().unwrap(),
                    _ => return Err("ambiguous local size for NumSubgroups".into()),
                };
                let constant = *constants.entry((*ty, value)).or_insert_with(|| {
                    let c = fresh();
                    emit(&mut declarations, Constant, &[*ty, c, value]);
                    c
                });
                emit(raw, CopyObject, &[*ty, *id, constant]);
            }
            (Some(GroupNonUniformElect | GroupNonUniformAllEqual), [ty, id, _, ..]) => {
                let (ty, id) = (*ty, *id);
                let c = *constants.entry((ty, 1)).or_insert_with(|| {
                    let c = fresh(); emit(&mut declarations, ConstantTrue, &[ty, c]); c
                });
                emit(raw, CopyObject, &[ty, id, c]);
            }
            (Some(GroupNonUniformAll | GroupNonUniformAny | GroupNonUniformShuffle | GroupNonUniformShuffleUp |
                GroupNonUniformShuffleDown | GroupNonUniformShuffleXor | GroupNonUniformBroadcast |
                GroupNonUniformBroadcastFirst | GroupNonUniformRotateKHR), [ty, id, _, value, ..]) =>
                emit(raw, CopyObject, &[*ty, *id, *value]),
            (Some(op), [ty, id, _, group, value, ..]) if arithmetic(op) => {
                let source = match GroupOperation::from_u32(*group) {
                    Some(GroupOperation::Reduce | GroupOperation::InclusiveScan | GroupOperation::ClusteredReduce) => *value,
                    Some(GroupOperation::ExclusiveScan) => {
                        let entry = identities.entry((*ty, op as u32));
                        match entry {
                            std::collections::btree_map::Entry::Occupied(found) => *found.get(),
                            std::collections::btree_map::Entry::Vacant(slot) =>
                                *slot.insert(exclusive_identity(op, *ty, &types, &mut declarations, &mut fresh)?),
                        }
                    }
                    _ => return Err("unsupported subgroup arithmetic operation".into()),
                };
                emit(raw, CopyObject, &[*ty, *id, source]);
            }
            (Some(GroupNonUniformBallot), &[ty, id, _, predicate]) => {
                let scalar = *vector_types.get(&ty).ok_or("ballot mask must have four components")?;
                let mut literal = |value| *constants.entry((scalar, value)).or_insert_with(|| {
                    let c = fresh(); emit(&mut declarations, Constant, &[scalar, c, value]); c
                });
                let (zero, one) = (literal(0), literal(1));
                let bit = fresh();
                emit(raw, Select, &[scalar, bit, predicate, one, zero]);
                emit(raw, CompositeConstruct, &[ty, id, bit, zero, zero, zero]);
            }
            (Some(GroupNonUniformInverseBallot | GroupNonUniformBallotBitExtract | GroupNonUniformBallotBitCount |
                GroupNonUniformBallotFindLSB | GroupNonUniformBallotFindMSB), [ty, id, _, tail @ ..]) => {
                let counting = op == Some(GroupNonUniformBallotBitCount);
                let mask = tail.get(counting as usize).ok_or("missing ballot operand")?;
                let scalar = *value_types.get(mask).and_then(|v| vector_types.get(v)).ok_or("unknown ballot type")?;
                let mut literal = |value| *constants.entry((scalar, value)).or_insert_with(|| {
                    let c = fresh(); emit(&mut declarations, Constant, &[scalar, c, value]); c
                });
                let (zero, one) = (literal(0), literal(1));
                if matches!(op, Some(GroupNonUniformBallotFindLSB | GroupNonUniformBallotFindMSB)) ||
                    counting && tail[0] == GroupOperation::ExclusiveScan as u32 {
                    // Lane zero is the only valid bit. Finding a set bit in
                    // an empty mask is undefined in SPIR-V.
                    emit(raw, CopyObject, &[*ty, *id, zero]);
                    continue;
                }
                let first = fresh();
                emit(raw, CompositeExtract, &[scalar, first, *mask, 0]);
                if counting {
                    emit(raw, BitwiseAnd, &[*ty, *id, first, one]);
                } else {
                    let bit = fresh();
                    emit(raw, BitwiseAnd, &[scalar, bit, first, one]);
                    // BallotBitExtract is defined only for an index below
                    // the subgroup size. Here the only such index is zero.
                    emit(raw, INotEqual, &[*ty, *id, bit, zero]);
                }
            }
            // With one participant, subgroup synchronization cannot order
            // memory with another invocation. Keep wider-scope barriers.
            (Some(ControlBarrier), &[execution, memory, _]) if subgroup_scope(&execution) && subgroup_scope(&memory) => (),
            (Some(MemoryBarrier), &[memory, _]) if subgroup_scope(&memory) => (),
            _ => raw.extend_from_slice(w),
        }
    }
    out[3] = bound;
    out.extend(declarations);
    out.extend(body);
    Ok(Cow::Owned(out))
}
