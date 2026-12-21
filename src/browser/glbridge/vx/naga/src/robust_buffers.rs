//! Guard direct loads, stores and atomics of 32-bit scalar/vector elements in an SSBO's
//! runtime array. OpArrayLength observes the bound descriptor range. Guard
//! before the access so an out-of-range write cannot modify a clamped element.

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use spirv::{Decoration, Op, StorageClass};

fn emit(out: &mut Vec<u32>, op: Op, words: &[u32]) {
    out.push(((words.len() as u32 + 1) << 16) | op as u32);
    out.extend_from_slice(words);
}

#[derive(Clone, Copy)]
struct Access {
    block: u32,
    member: u32,
    member_id: u32,
    index: u32,
    element: u32,
    pointer: u32,
    bound_range: bool,
    fixed_len: Option<u32>,
}

struct MemoryOp<'a> {
    pointer: u32,
    result: Option<u32>,
    memory: &'a [u32],
    values: &'a [u32],
}

fn memory_op(op: Op, a: &[u32]) -> Option<MemoryOp<'_>> {
    use Op::*;
    let (pointer, result, memory, values) = match (op, a) {
        (Load, [_, id, ptr, memory @ ..]) => (*ptr, Some(*id), memory, &[][..]),
        (Store, [ptr, value, memory @ ..]) => (*ptr, None, memory, std::slice::from_ref(value)),
        (AtomicStore, [ptr, _, _, _]) => (*ptr, None, &a[1..3], &a[3..]),
        (AtomicLoad | AtomicIIncrement | AtomicIDecrement, [_, id, ptr, _, _]) =>
            (*ptr, Some(*id), &a[3..], &[][..]),
        (AtomicExchange | AtomicIAdd | AtomicISub | AtomicSMin | AtomicUMin | AtomicSMax |
            AtomicUMax | AtomicAnd | AtomicOr | AtomicXor, [_, id, ptr, _, _, _]) =>
            (*ptr, Some(*id), &a[3..5], &a[5..]),
        (AtomicCompareExchange, [_, id, ptr, _, _, _, _, _]) =>
            (*ptr, Some(*id), &a[3..6], &a[6..]),
        _ => return None,
    };
    Some(MemoryOp { pointer, result, memory, values })
}

/// Fully atomic bindings use explicit atomic loads and stores on the
/// guarded path. No ordinary accesses rely on the storage qualifiers.
pub(super) fn atomic_storage_qualifiers(module: &mut naga::Module) {
    fn atomic_type(types: &naga::UniqueArena<naga::Type>, ty: naga::Handle<naga::Type>) -> bool {
        match &types[ty].inner {
            naga::TypeInner::Atomic(_) => true,
            naga::TypeInner::Array { base, .. } => atomic_type(types, *base),
            naga::TypeInner::Struct { members, .. } => members.iter().all(|m| atomic_type(types, m.ty)),
            _ => false,
        }
    }

    for (_, var) in module.global_variables.iter_mut() {
        if !var.memory_decorations.is_empty() && matches!(var.space, naga::AddressSpace::Storage { .. }) &&
            atomic_type(&module.types, var.ty)
        {
            var.memory_decorations = naga::MemoryDecorations::empty();
        }
    }
}

/// A trailing fixed-size storage array can use the bound range as its
/// length when the shader only takes pointers to elements. Keep any type
/// also used as a whole array or in another address space unchanged.
pub(super) fn runtime_tails<'a>(words: &'a [u32], lengths: &mut BTreeMap<u32, u32>) -> Cow<'a, [u32]> {
    use Op::*;
    let mut instructions = Vec::new();
    let Some(mut rest) = words.get(5..) else { return Cow::Borrowed(words); };
    while let Some(&head) = rest.first() {
        let len = (head >> 16) as usize;
        if len == 0 || len > rest.len() { return Cow::Borrowed(words); }
        let (raw, tail) = rest.split_at(len);
        instructions.push((Op::from_u32(head & 0xffff), &raw[1..], raw));
        rest = tail;
    }
    let blocks: BTreeMap<_, _> = instructions.iter().filter_map(|&(op, a, _)| {
        match (op, a) {
            (Some(Decorate), &[id, decoration]) if decoration == Decoration::Block as u32 => Some((id, StorageClass::StorageBuffer as u32)),
            (Some(Decorate), &[id, decoration]) if decoration == Decoration::BufferBlock as u32 => Some((id, StorageClass::Uniform as u32)),
            _ => None,
        }
    }).collect();
    let types: BTreeMap<_, _> = instructions.iter().filter_map(|&(op, a, _)| {
        let op = op?;
        (19..=39).contains(&(op as u32)).then(|| (a[0], (op, &a[1..])))
    }).collect();
    let constants: BTreeMap<_, _> = instructions.iter().filter_map(|&(op, a, _)| {
        match (op, a) { (Some(Constant), &[_, id, value]) => Some((id, value)), _ => None }
    }).collect();
    let strides: BTreeMap<_, _> = instructions.iter().filter_map(|&(op, a, _)| match (op, a) {
        (Some(Decorate), &[id, kind, stride]) if kind == Decoration::ArrayStride as u32 => Some((id, stride)),
        _ => None,
    }).collect();
    let int32: BTreeSet<_> = types.iter().filter_map(|(&id, &(op, args))|
        (op == TypeInt && matches!(args, [32, _])).then_some(id)).collect();
    let index_types: BTreeMap<_, _> = instructions.iter().filter_map(|&(op, args, _)| {
        let op = op? as u32;
        let [ty, id, ..] = args else { return None; };
        (matches!(op, 1 | 41..=52 | 54..) && int32.contains(ty)).then_some((*id, *ty))
    }).collect();
    let mut packed = BTreeMap::new();
    for &(op, a, _) in &instructions {
        let (Some(TypeArray), &[array, element, length_id]) = (op, a) else { continue; };
        let Some(&length) = constants.get(&length_id) else { continue; };
        let (component, count) = match types.get(&element) {
            Some((TypeVector, &[component, count @ (2 | 4)])) => (component, count),
            _ => (element, 1),
        };
        let scalar = |ty| matches!(types.get(&ty), Some((TypeInt, &[32, _])) | Some((TypeFloat, &[32])));
        let mut vector = None;
        let mut matrix_stride = None;
        let shape = if scalar(component) && strides.get(&array) == Some(&(count * 4)) {
            None
        } else {
            let mut dims = Vec::new();
            let mut ty = array;
            while dims.len() < 8 {
                match types.get(&ty) {
                    Some((TypeArray, &[child, extent])) => {
                        let (Some(&extent), Some(&stride)) = (constants.get(&extent), strides.get(&ty)) else { break; };
                        if extent == 0 || stride % 4 != 0 { break; }
                        dims.push((extent, stride / 4));
                        ty = child;
                    },
                    Some((TypeMatrix, &[column, columns])) => {
                        let Some((TypeVector, &[_, rows @ (2 | 4)])) = types.get(&column) else { break; };
                        matrix_stride = Some(rows * 4);
                        dims.push((columns, rows));
                        ty = column;
                    },
                    Some((TypeVector, &[child, extent])) => {
                        if matches!(extent, 2 | 4) { vector = Some((ty, extent)); }
                        dims.push((extent, 1));
                        ty = child;
                    },
                    _ => break,
                }
            }
            if !scalar(ty) || dims.len() < 2 || dims.last().is_none_or(|&(_, stride)| stride != 1) ||
                dims.windows(2).any(|d| d[1].0.checked_mul(d[1].1) != Some(d[0].1)) { continue; }
            let Some(total) = dims[0].0.checked_mul(dims[0].1) else { continue; };
            Some((ty, dims, total))
        };
        let mut access_depth = None;
        let mut used = false;
        let supported = instructions.iter().all(|&(op, a, raw)| {
            if !super::blockarrays::names(raw, array) { return true; }
            if op == Some(TypeArray) && a[0] == array { return true; }
            let (Some(TypeStruct), [structure, members @ ..]) = (op, a) else { return false; };
            let Some(&storage) = blocks.get(structure) else { return false; };
            let Some((&last, prefix)) = members.split_last() else { return false; };
            if last != array || prefix.contains(&array) { return false; }
            // Only densely packed column-major matrices have this linear
            // address calculation. Check the layout on every block member.
            if let Some(stride) = matrix_stride {
                let mut matched = false;
                for &(op, args, _) in &instructions {
                    let (Some(MemberDecorate), [id, member, kind, rest @ ..]) = (op, args) else { continue; };
                    if id != structure || *member as usize != prefix.len() { continue; }
                    if *kind == Decoration::RowMajor as u32 { return false; }
                    if *kind == Decoration::MatrixStride as u32 { matched = rest == [stride]; }
                }
                if !matched { return false; }
            }
            used = true;
            instructions.iter().all(|&(op, a, raw)| {
                if !super::blockarrays::names(raw, *structure) || op == Some(TypeStruct) && a[0] == *structure { return true; }
                let (Some(TypePointer), &[pointer, class, pointee]) = (op, a) else { return false; };
                if pointee != *structure || class != storage { return false; }
                instructions.iter().all(|&(op, a, raw)| {
                    if !super::blockarrays::names(raw, pointer) { return true; }
                    let (Some(Variable), &[ty, variable, _]) = (op, a) else { return false; };
                    if ty != pointer { return false; }
                    instructions.iter().all(|&(op, a, raw)| {
                        if !super::blockarrays::names(raw, variable) || matches!(op, Some(EntryPoint | Variable)) { return true; }
                        let (Some(AccessChain | InBoundsAccessChain), [_, result, base, member, indexes @ ..]) = (op, a) else { return false; };
                        if *base != variable { return false; }
                        let Some(&index) = constants.get(member) else { return false; };
                        if index != prefix.len() as u32 { return true; }
                        let shape_matches = if let Some((_, dims, _)) = &shape {
                            // A nested array may be accessed by whole vectors. Preserve
                            // the pointer type and measure every stride in those units.
                            let whole_vector = vector.is_some() && indexes.len() + 1 == dims.len();
                            let whole_matrix = matrix_stride.is_some() && dims.len() == 3 && indexes.len() == 1;
                            (whole_vector || whole_matrix || indexes.len() == dims.len()) &&
                                *access_depth.get_or_insert(indexes.len()) == indexes.len() &&
                                indexes.iter().all(|id| index_types.contains_key(id))
                        } else { indexes.len() == 1 };
                        shape_matches && instructions.iter().all(|&(op, a, raw)| {
                            !super::blockarrays::names(raw, *result) || match (op, a) {
                                (Some(AccessChain | InBoundsAccessChain), [_, id, ..]) => id == result,
                                (Some(op), _) => memory_op(op, a).is_some_and(|access| access.pointer == *result),
                                (None, _) => false,
                            }
                        })
                    })
                })
            })
        });
        if used && supported {
            if let Some((ty, mut dims, total)) = shape {
                if matrix_stride.is_some() && access_depth == Some(1) {
                    // Keep MatrixStride and the original element type for
                    // whole-matrix loads and stores.
                    lengths.insert(array, length);
                    continue;
                }
                let (element, lanes) = if access_depth == Some(dims.len() - 1) {
                    dims.pop();
                    let (element, lanes) = vector.unwrap();
                    for (_, stride) in &mut dims { *stride /= lanes; }
                    (element, lanes)
                } else { (ty, 1) };
                lengths.insert(array, total / lanes);
                packed.insert(array, (element, dims, lanes * 4));
            } else {
                lengths.insert(array, length);
            }
        }
    }
    if lengths.is_empty() { return Cow::Borrowed(words); }
    if packed.is_empty() {
        let mut out = words[..5].to_vec();
        for (op, a, raw) in instructions {
            if op == Some(TypeArray) && lengths.contains_key(&a[0]) {
                emit(&mut out, TypeRuntimeArray, &a[..2]);
            } else {
                out.extend_from_slice(raw);
            }
        }
        return Cow::Owned(out);
    }
    let mut targets = BTreeMap::new();
    for &(op, a, _) in &instructions {
        let (Some(Variable), &[pointer, id, _]) = (op, a) else { continue; };
        if let Some((TypePointer, &[_, structure])) = types.get(&pointer) {
            if let Some((TypeStruct, members)) = types.get(&structure) {
                targets.insert(id, *members);
            }
        }
    }
    let mut bound = words[3];
    let mut fresh = || { let id = bound; bound += 1; id };
    let uint_type = types.iter().find_map(|(&id, &(op, a))| (op == TypeInt && a == [32, 0]).then_some(id));
    let uint = uint_type.unwrap_or_else(&mut fresh);
    let boolean_type = types.iter().find_map(|(&id, &(op, _))| (op == TypeBool).then_some(id));
    let boolean = boolean_type.unwrap_or_else(&mut fresh);
    let mut declarations = Vec::new();
    if uint_type.is_none() { emit(&mut declarations, TypeInt, &[uint, 32, 0]); }
    if boolean_type.is_none() { emit(&mut declarations, TypeBool, &[boolean]); }
    let mut uint_constants: BTreeMap<_, _> = instructions.iter().filter_map(|&(op, a, _)| match (op, a) {
        (Some(Constant), &[ty, id, value]) if ty == uint => Some((value, id)),
        _ => None,
    }).collect();
    let mut constant = |value, fresh: &mut dyn FnMut() -> u32| *uint_constants.entry(value).or_insert_with(|| {
        let id = fresh();
        emit(&mut declarations, Constant, &[uint, id, value]);
        id
    });
    let mut out = words[..5].to_vec();
    let mut globals_end = None;
    for (op, a, raw) in instructions {
        if let (Some(MemberDecorate), [id, member, kind, ..]) = (op, a) {
            if matches!(Decoration::from_u32(*kind), Some(Decoration::MatrixStride | Decoration::ColMajor)) &&
                matches!(types.get(id), Some((TypeStruct, members)) if members.get(*member as usize).is_some_and(|ty| packed.contains_key(ty))) {
                continue;
            }
        }
        if op == Some(Function) && globals_end.is_none() { globals_end = Some(out.len()); }
        if let (Some(Decorate), &[array, kind, _]) = (op, a) {
            if kind == Decoration::ArrayStride as u32 && packed.contains_key(&array) {
                emit(&mut out, Decorate, &[array, kind, packed[&array].2]);
                continue;
            }
        }
        if op == Some(TypeArray) && lengths.contains_key(&a[0]) {
            let element = packed.get(&a[0]).map_or(a[1], |shape| shape.0);
            emit(&mut out, TypeRuntimeArray, &[a[0], element]);
        } else {
            let shape = match (op, a) {
                (Some(AccessChain | InBoundsAccessChain), [_, _, base, member, ..]) => targets.get(base)
                    .and_then(|members| members.get(*constants.get(member)? as usize)).and_then(|id| packed.get(id)),
                _ => None,
            };
            let Some((_, dims, _)) = shape else { out.extend_from_slice(raw); continue; };
            let mut offset = constant(0, &mut fresh);
            let mut valid = None;
            for (&index, &(extent, stride)) in a[4..].iter().zip(dims) {
                let value = if index_types[&index] == uint { index } else {
                    let value = fresh();
                    emit(&mut out, Bitcast, &[uint, value, index]);
                    value
                };
                let in_bounds = fresh();
                emit(&mut out, ULessThan, &[boolean, in_bounds, value, constant(extent, &mut fresh)]);
                valid = Some(if let Some(previous) = valid {
                    let both = fresh();
                    emit(&mut out, LogicalAnd, &[boolean, both, previous, in_bounds]);
                    both
                } else { in_bounds });
                let scaled = fresh();
                emit(&mut out, IMul, &[uint, scaled, value, constant(stride, &mut fresh)]);
                let next = fresh();
                emit(&mut out, IAdd, &[uint, next, offset, scaled]);
                offset = next;
            }
            let index = fresh();
            emit(&mut out, Select, &[uint, index, valid.unwrap(), offset, constant(u32::MAX, &mut fresh)]);
            emit(&mut out, AccessChain, &[a[0], a[1], a[2], a[3], index]);
        }
    }
    let globals_end = globals_end.expect("storage array accesses require a function");
    out.splice(globals_end..globals_end, declarations);
    out[3] = bound;
    Cow::Owned(out)
}

pub(super) fn lower<'a>(words: &'a [u32], fixed_lengths: &BTreeMap<u32, u32>, fixed_uniforms: bool) -> Cow<'a, [u32]> {
    use Op::*;
    let original = || Cow::Borrowed(words);
    let mut instructions = Vec::new();
    let Some(mut rest) = words.get(5..) else { return original(); };
    while let Some(&head) = rest.first() {
        let count = (head >> 16) as usize;
        if count == 0 || count > rest.len() { return original(); }
        let (w, next) = rest.split_at(count);
        instructions.push((Op::from_u32(head & 0xffff), &w[1..], w));
        rest = next;
    }
    let Some(first) = instructions.iter().position(|i| i.0 == Some(Function)) else { return original() };
    let mut types: BTreeMap<u32, (Op, &[u32])> = BTreeMap::new();
    let mut blocks = BTreeMap::new();
    let mut legacy_blocks = BTreeSet::new();
    let mut uniform_blocks = BTreeSet::new();
    let mut constants = BTreeMap::new();
    let mut signatures = BTreeMap::new();
    let (mut uint, mut void, mut boolean) = (0, 0, 0);
    for &(op, a, _) in &instructions[..first] {
        match (op, a) {
            (Some(TypeInt), &[id, 32, 0]) => uint = id,
            (Some(TypeVoid), &[id]) => void = id,
            (Some(TypeBool), &[id]) => boolean = id,
            (Some(Decorate), &[id, kind]) if kind == Decoration::BufferBlock as u32 => {
                legacy_blocks.insert(id);
            }
            (Some(Decorate), &[id, kind]) if fixed_uniforms && kind == Decoration::Block as u32 => {
                uniform_blocks.insert(id);
            }
            // Vulkan 1.0 SPIR-V encodes an SSBO as Uniform + BufferBlock.
            (Some(Variable), &[pointer, id, space]) if space == StorageClass::StorageBuffer as u32 ||
                space == StorageClass::Uniform as u32 && matches!(types.get(&pointer),
                    Some((TypePointer, &[_, ty])) if legacy_blocks.contains(&ty)) => {
                blocks.insert(id, (pointer, true));
            }
            (Some(Variable), &[pointer, id, space]) if space == StorageClass::Uniform as u32 &&
                matches!(types.get(&pointer), Some((TypePointer, &[_, ty])) if uniform_blocks.contains(&ty)) => {
                blocks.insert(id, (pointer, false));
            }
            (Some(Constant), &[_, id, value]) => { constants.insert(id, value); }
            (Some(TypeFunction), [id, sig @ ..]) => { signatures.insert(sig.to_vec(), *id); }
            _ => (),
        }
        if let (Some(op), Some(&id)) = (op, a.first()) {
            if (19..=39).contains(&(op as u32)) { types.insert(id, (op, &a[1..])); }
        }
    }
    if blocks.is_empty() || void == 0 { return original(); }
    let element_ok = |mut id: u32| {
        if let Some((TypeMatrix, &[t, _])) = types.get(&id) { id = t; }
        if let Some((TypeVector, &[t, _])) = types.get(&id) { id = t; }
        matches!(types.get(&id), Some((TypeInt, &[32, _])) | Some((TypeFloat, &[32])))
    };
    let mut pointers = BTreeMap::new();
    let mut value_types = BTreeMap::new();
    for &(op, a, _) in &instructions {
        // Type declarations carry literal widths and counts in the second
        // operand, which may equal an unrelated value's ID.
        if a.len() >= 2 && op.is_some_and(|op| matches!(op as u32, 1 | 41..=52 | 54..)) && types.contains_key(&a[0]) {
            value_types.insert(a[1], a[0]);
        }
        if let (Some(AccessChain | InBoundsAccessChain), &[pointer, result, block, member_id, index]) = (op, a) {
            let Some(&(block_pointer, bound_range)) = blocks.get(&block) else { continue };
            let Some((TypePointer, &[_, ty])) = types.get(&block_pointer) else { continue };
            let Some((TypeStruct, fields)) = types.get(&ty) else { continue };
            let Some(&member) = constants.get(&member_id) else { continue };
            let Some(array) = fields.get(member as usize) else { continue };
            let (element, fixed_len) = match (bound_range, types.get(array)) {
                (true, Some((TypeRuntimeArray, &[element]))) => (element, fixed_lengths.get(array).copied()),
                (false, Some((TypeArray, &[element, length]))) if constants.contains_key(&length) =>
                    (element, constants.get(&length).copied()),
                _ => continue,
            };
            if element_ok(element) {
                pointers.insert(result, Access { block, member_id, member, index, element, pointer, bound_range, fixed_len });
            }
        }
    }
    if pointers.is_empty() { return original(); }
    let mut bound = words[3];
    if bound > 0x3fffff { return original(); }
    let mut fresh = || { let id = bound; bound += 1; id };
    let mut declarations = Vec::new();
    if uint == 0 {
        uint = fresh();
        emit(&mut declarations, TypeInt, &[uint, 32, 0]);
    }
    let mut helpers = Vec::new();
    let mut body = Vec::new();
    let mut functions = BTreeMap::new();
    let mut zeroes = BTreeMap::new();
    let mut lengths = BTreeMap::new();
    for &(op, a, raw) in &instructions[first..] {
        let Some((op, operation, access)) = op.and_then(|op| {
            let operation = memory_op(op, a)?;
            let access = pointers.get(&operation.pointer)?;
            Some((op, operation, access))
        }) else { body.extend_from_slice(raw); continue };
        let Some(&index_ty) = value_types.get(&access.index) else { body.extend_from_slice(raw); continue };
        if !matches!(types.get(&index_ty), Some((TypeInt, &[32, _]))) { body.extend_from_slice(raw); continue; }
        let value_types: Vec<_> = operation.values.iter().map(|id| value_types.get(id).copied().unwrap_or(access.element)).collect();
        let returns_value = operation.result.is_some();
        let result_ty = if returns_value { access.element } else { void };
        let key = (access.block, access.member, access.pointer, index_ty, op as u32, operation.memory, value_types.clone());
        let function = *functions.entry(key).or_insert_with(|| {
            if boolean == 0 { boolean = fresh(); emit(&mut declarations, TypeBool, &[boolean]); }
            let mut signature = vec![result_ty, index_ty];
            signature.extend_from_slice(&value_types);
            let function_ty = *signatures.entry(signature.clone()).or_insert_with(|| {
                let id = fresh();
                let mut def = vec![id];
                def.extend(signature);
                emit(&mut declarations, TypeFunction, &def);
                id
            });
            let function = fresh();
            emit(&mut helpers, Function, &[result_ty, function, 0, function_ty]);
            let index = fresh();
            emit(&mut helpers, FunctionParameter, &[index_ty, index]);
            let params: Vec<_> = value_types.iter().map(|&ty| {
                let value = fresh();
                emit(&mut helpers, FunctionParameter, &[ty, value]);
                value
            }).collect();
            let entry = fresh();
            emit(&mut helpers, Label, &[entry]);
            let ix = if index_ty == uint { index } else {
                let ix = fresh();
                emit(&mut helpers, Bitcast, &[uint, ix, index]);
                ix
            };
            let valid = if access.bound_range {
                let length = fresh();
                emit(&mut helpers, ArrayLength, &[uint, length, access.block, access.member]);
                let valid = fresh();
                emit(&mut helpers, ULessThan, &[boolean, valid, ix, length]);
                Some(valid)
            } else { None };
            let valid = if let Some(length) = access.fixed_len {
                let size = *lengths.entry(length).or_insert_with(|| {
                    let id = fresh();
                    emit(&mut declarations, Constant, &[uint, id, length]);
                    id
                });
                let within_type = fresh();
                emit(&mut helpers, ULessThan, &[boolean, within_type, ix, size]);
                if let Some(valid) = valid {
                    let within_both = fresh();
                    emit(&mut helpers, LogicalAnd, &[boolean, within_both, valid, within_type]);
                    within_both
                } else { within_type }
            } else { valid.expect("storage access has a descriptor bound") };
            let yes = fresh();
            let end = fresh();
            emit(&mut helpers, SelectionMerge, &[end, 0]);
            emit(&mut helpers, BranchConditional, &[valid, yes, end]);
            emit(&mut helpers, Label, &[yes]);
            let ptr = fresh();
            emit(&mut helpers, AccessChain, &[access.pointer, ptr, access.block, access.member_id, index]);
            let result = returns_value.then(&mut fresh);
            let mut args = Vec::new();
            if let Some(result) = result { args.extend_from_slice(&[result_ty, result]); }
            args.push(ptr);
            if op == Store {
                args.extend_from_slice(&params);
                args.extend_from_slice(operation.memory);
            } else {
                args.extend_from_slice(operation.memory);
                args.extend_from_slice(&params);
            }
            emit(&mut helpers, op, &args);
            if let Some(result) = result {
                emit(&mut helpers, ReturnValue, &[result]);
            } else {
                emit(&mut helpers, Branch, &[end]);
            }
            emit(&mut helpers, Label, &[end]);
            if returns_value {
                let zero = *zeroes.entry(access.element).or_insert_with(|| {
                    let z = fresh();
                    emit(&mut declarations, ConstantNull, &[access.element, z]);
                    z
                });
                emit(&mut helpers, ReturnValue, &[zero]);
            } else {
                emit(&mut helpers, Return, &[]);
            }
            emit(&mut helpers, FunctionEnd, &[]);
            function
        });
        let mut args = vec![result_ty, operation.result.unwrap_or_else(&mut fresh), function, access.index];
        args.extend_from_slice(operation.values);
        emit(&mut body, FunctionCall, &args);
    }
    if helpers.is_empty() { return original(); }
    let mut out = words[..5].to_vec();
    out[3] = bound;
    for &(_, _, raw) in &instructions[..first] { out.extend_from_slice(raw); }
    out.extend(declarations);
    out.extend(helpers);
    out.extend(body);
    Cow::Owned(out)
}
