//! Compact Vulkan descriptor slots for one selected entry point. Packed
//! buffers retain their member layouts inside one WebGPU buffer binding.

use alloc::collections::BTreeMap;
use alloc::string::String;
use alloc::vec::Vec;
use naga::{
    AddressSpace, Arena, Block, Expression, Function, GlobalVariable, Handle,
    ArraySize, BinaryOperator, Literal, ResourceBinding, Scalar, Span, Statement, StorageAccess,
    StructMember, Type, TypeInner,
};

pub struct Mapping<'a> {
    pub entry: usize,
    pub bank: ResourceBinding,
    pub immediates: ResourceBinding,
    pub uniform_bank: bool,
    pub raw_bank: bool,
    // (original set/slot, host group/slot, bank offset or u32::MAX, runtime range or zero)
    pub slots: &'a [u32],
}

pub(super) fn fixed_storage(types: &naga::UniqueArena<Type>, var: &GlobalVariable) -> bool {
    if !matches!(var.space, AddressSpace::Storage { .. }) { return false; }
    let mut ty = var.ty;
    loop {
        match &types[ty].inner {
            TypeInner::Array { size, .. } => return matches!(size, naga::ArraySize::Constant(_)),
            TypeInner::Struct { members, .. } => {
                let Some(member) = members.last() else { return false; };
                ty = member.ty;
            },
            _ => return true,
        }
    }
}

fn sized_block(
    types: &mut naga::UniqueArena<Type>,
    ty: Handle<Type>,
    bytes: u32,
) -> Result<(Handle<Type>, u32), String> {
    let TypeInner::Struct { mut members, .. } = types[ty].inner.clone() else {
        return Err("packed runtime storage requires a block with a trailing array".into());
    };
    let tail = members.last_mut().ok_or("packed runtime storage has no array member")?;
    let TypeInner::Array { base, size: ArraySize::Dynamic, stride } = types[tail.ty].inner else {
        return Err("packed runtime storage requires a trailing runtime array".into());
    };
    let tail_bytes = bytes.checked_sub(tail.offset).ok_or("packed storage range excludes array member")?;
    let length = tail_bytes / stride;
    // WGSL has no empty fixed array. Keep a dummy element behind the
    // original bounds checks and report the unpadded length.
    let count = core::num::NonZeroU32::new(length).unwrap_or(core::num::NonZeroU32::MIN);
    tail.ty = types.insert(Type { name: None, inner: TypeInner::Array {
        base, stride, size: ArraySize::Constant(count),
    } }, Span::UNDEFINED);
    let ty = types.insert(Type { name: None, inner: TypeInner::Struct {
        span: tail.offset + count.get() * stride, members,
    } }, Span::UNDEFINED);
    Ok((ty, length))
}

pub fn lower(module: &mut naga::Module, mapping: &Mapping<'_>) -> Result<(), String> {
    if mapping.entry >= module.entry_points.len() {
        return Err("unknown descriptor mapping entry point".into());
    }
    let entry = module.entry_points.remove(mapping.entry);
    module.entry_points.clear();
    module.entry_points.push(entry);
    naga::compact::compact(module, naga::compact::KeepUnused::No);

    let slots: BTreeMap<_, _> = mapping.slots.chunks_exact(4).map(|slot| (slot[0], (slot[1], slot[2], slot[3]))).collect();
    let mut packed = Vec::new();
    let mut lengths = BTreeMap::new();
    let mut access = StorageAccess::LOAD;
    for (handle, var) in module.global_variables.iter_mut() {
        let Some(binding) = var.binding.as_mut() else { continue };
        let &(host, offset, range) = slots.get(&(binding.group << 16 | binding.binding))
            .ok_or("active binding missing from descriptor mapping")?;
        if offset == u32::MAX {
            *binding = ResourceBinding { group: host >> 16, binding: host & 0xffff };
        } else {
            let ty = match var.space {
                AddressSpace::Uniform => var.ty,
                // Rebinding represents the push constants as read-only storage
                // before the final bank address space is chosen.
                AddressSpace::Storage { access: StorageAccess::LOAD }
                    if mapping.uniform_bank && binding.binding == mapping.bank.binding && fixed_storage(&module.types, var) => var.ty,
                AddressSpace::Storage { access: storage_access } if !mapping.uniform_bank => {
                    access |= storage_access;
                    if range != 0 {
                        let (ty, length) = sized_block(&mut module.types, var.ty, range)?;
                        lengths.insert(handle, length);
                        ty
                    } else if fixed_storage(&module.types, var) {
                        var.ty
                    } else {
                        return Err("packing runtime storage requires an explicit range".into());
                    }
                },
                _ => return Err("descriptor bank has an incompatible buffer layout".into()),
            };
            // Rewrite references before compaction removes the original global.
            packed.push((offset, handle, ty));
        }
    }
    if packed.is_empty() {
        return Ok(());
    }

    let mut layout = naga::proc::Layouter::default();
    layout.update(module.to_ctx()).map_err(|_| "invalid descriptor bank layout")?;
    packed.sort_by_key(|&(offset, ..)| offset);
    let mut members = Vec::new();
    if packed[0].0 != 0 {
        let ty = module.types.insert(Type { name: None, inner: TypeInner::Scalar(Scalar::U32) }, Span::UNDEFINED);
        members.push(StructMember { name: None, ty, binding: None, offset: 0 });
    }
    let mut references = BTreeMap::new();
    let mut end = 0;
    let mut alignment = naga::proc::Alignment::ONE;
    for (offset, variable, ty) in packed {
        if let Some(member) = members.last() {
            if member.offset == offset && end > offset && member.ty == ty {
                references.insert(variable, (members.len() - 1) as u32);
                continue;
            }
        }
        let block = layout[ty];
        if offset < end || !block.alignment.is_aligned(offset) {
            return Err("overlapping or unaligned descriptor bank block".into());
        }
        references.insert(variable, members.len() as u32);
        members.push(StructMember { name: None, ty, binding: None, offset });
        end = offset.checked_add(block.size).ok_or("descriptor bank layout overflow")?;
        alignment = alignment.max(block.alignment);
    }
    let ty = module.types.insert(Type {
        name: Some("VxDescriptorBank".into()),
        inner: TypeInner::Struct { members, span: alignment.round_up(end) },
    }, Span::UNDEFINED);
    let bank = module.global_variables.append(GlobalVariable {
        name: Some("vx_descriptor_bank".into()), ty,
        binding: Some(mapping.bank),
        space: if mapping.uniform_bank { AddressSpace::Uniform } else { AddressSpace::Storage { access } },
        memory_decorations: Default::default(),
        init: None,
    }, Span::UNDEFINED);
    for (_, fun) in module.functions.iter_mut() {
        remap(fun, bank, &references, &lengths)?;
    }
    remap(&mut module.entry_points[0].function, bank, &references, &lengths)?;
    naga::compact::compact(module, naga::compact::KeepUnused::No);
    crate::validate(module)?;
    Ok(())
}

fn remap(fun: &mut Function, bank: Handle<GlobalVariable>, members: &BTreeMap<Handle<GlobalVariable>, u32>,
    lengths: &BTreeMap<Handle<GlobalVariable>, u32>) -> Result<(), String> {
    let order: BTreeMap<_, _> = fun.expressions.iter().filter_map(|(_, exp)| match exp {
        Expression::GlobalVariable(var) if members.contains_key(var) => Some((*var, members[var])),
        _ => None,
    }).collect();
    if order.is_empty() {
        return Ok(());
    }
    let mut arena = Arena::new();
    let base = arena.append(Expression::GlobalVariable(bank), Span::UNDEFINED);
    let mut fields = BTreeMap::new();
    let mut length_literals = BTreeMap::new();
    let mut body = Block::new();
    for (var, index) in order {
        let access = arena.append(Expression::AccessIndex { base, index }, Span::UNDEFINED);
        body.push(Statement::Emit(naga::Range::new_from_bounds(access, access)), Span::UNDEFINED);
        fields.insert(var, access);
        if let Some(&length) = lengths.get(&var) {
            let literal = arena.append(Expression::Literal(Literal::U32(length)), Span::UNDEFINED);
            length_literals.insert(var, literal);
        }
    }
    let zero = arena.append(Expression::Literal(Literal::U32(0)), Span::UNDEFINED);

    let mut handles = Vec::with_capacity(fun.expressions.len());
    for (handle, expression) in fun.expressions.iter() {
        if let Expression::GlobalVariable(var) = expression {
            if let Some(&access) = fields.get(var) {
                handles.push(access);
                continue;
            }
        }
        let length = match *expression {
            Expression::ArrayLength(ptr) => match fun.expressions[ptr] {
                Expression::AccessIndex { base, .. } => match fun.expressions[base] {
                    Expression::GlobalVariable(var) => length_literals.get(&var).copied(),
                    _ => None,
                },
                _ => None,
            },
            _ => None,
        };
        let remapped = if let Some(left) = length {
            // Keep the computed expression in its original Emit range.
            Expression::Binary { op: BinaryOperator::Add, left, right: zero }
        } else {
            crate::remap::remap_expression(expression, &|h| handles[h.index()])
                .ok_or("unsupported expression in a shader with packed descriptors")?
        };
        handles.push(arena.append(remapped, fun.expressions.get_span(handle)));
    }
    let at = |h: Handle<Expression>| handles[h.index()];
    let range = |range: &naga::Range<Expression>| range.first_and_last()
        .map_or_else(|| range.clone(), |(first, last)| naga::Range::new_from_bounds(at(first), at(last)));
    if !crate::remap::remap_block(&mut fun.body, &at, &range) {
        return Err("unsupported statement in a shader with packed descriptors".into());
    }
    body.append(&mut fun.body);
    fun.body = body;
    fun.expressions = arena;
    fun.named_expressions = core::mem::take(&mut fun.named_expressions).into_iter().map(|(h, n)| (at(h), n)).collect();
    for (_, local) in fun.local_variables.iter_mut() {
        local.init = local.init.map(at);
    }
    Ok(())
}
