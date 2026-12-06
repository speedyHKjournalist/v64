//! Compact Vulkan descriptor slots for one selected entry point. Read-only
//! buffer blocks selected by VX retain their original types and member
//! layouts inside one storage binding populated by the command executor.

use alloc::collections::BTreeMap;
use alloc::string::String;
use alloc::vec::Vec;
use naga::{
    AddressSpace, Arena, Block, Expression, Function, GlobalVariable, Handle,
    ResourceBinding, Scalar, Span, Statement, StorageAccess, StructMember, Type, TypeInner,
};

pub struct Mapping<'a> {
    pub entry: usize,
    pub bank: ResourceBinding,
    pub uniform_bank: bool,
    // (original set/slot, host group/slot, byte offset or u32::MAX)
    pub slots: &'a [u32],
}

pub fn lower(module: &mut naga::Module, mapping: &Mapping<'_>) -> Result<(), String> {
    if mapping.entry >= module.entry_points.len() {
        return Err("unknown descriptor mapping entry point".into());
    }
    let entry = module.entry_points.remove(mapping.entry);
    module.entry_points.clear();
    module.entry_points.push(entry);
    naga::compact::compact(module, naga::compact::KeepUnused::No);

    let slots: BTreeMap<_, _> = mapping.slots.chunks_exact(3).map(|slot| (slot[0], (slot[1], slot[2]))).collect();
    let mut packed = Vec::new();
    for (handle, var) in module.global_variables.iter_mut() {
        let Some(binding) = var.binding.as_mut() else { continue };
        let &(host, offset) = slots.get(&(binding.group << 16 | binding.binding))
            .ok_or("active binding missing from descriptor mapping")?;
        if offset == u32::MAX {
            *binding = ResourceBinding { group: host >> 16, binding: host & 0xffff };
        } else {
            if !matches!(var.space, AddressSpace::Uniform | AddressSpace::Storage { access: StorageAccess::LOAD }) {
                return Err("packing requires a read-only buffer block".into());
            }
            // The original global becomes unreachable after rewriting its
            // references. Give it a valid, unbound address space until compacted.
            var.space = AddressSpace::Private;
            var.binding = None;
            packed.push((offset, handle, var.ty));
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
        space: if mapping.uniform_bank { AddressSpace::Uniform } else { AddressSpace::Storage { access: StorageAccess::LOAD } },
        memory_decorations: Default::default(),
        init: None,
    }, Span::UNDEFINED);
    for (_, fun) in module.functions.iter_mut() {
        remap(fun, bank, &references)?;
    }
    remap(&mut module.entry_points[0].function, bank, &references)?;
    crate::validate(module)?;
    naga::compact::compact(module, naga::compact::KeepUnused::No);
    Ok(())
}

fn remap(fun: &mut Function, bank: Handle<GlobalVariable>, members: &BTreeMap<Handle<GlobalVariable>, u32>) -> Result<(), String> {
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
    let mut body = Block::new();
    for (var, index) in order {
        let access = arena.append(Expression::AccessIndex { base, index }, Span::UNDEFINED);
        body.push(Statement::Emit(naga::Range::new_from_bounds(access, access)), Span::UNDEFINED);
        fields.insert(var, access);
    }

    let mut handles = Vec::with_capacity(fun.expressions.len());
    for (handle, expression) in fun.expressions.iter() {
        if let Expression::GlobalVariable(var) = expression {
            if let Some(&access) = fields.get(var) {
                handles.push(access);
                continue;
            }
        }
        let remapped = crate::remap::remap_expression(expression, &|h| handles[h.index()])
            .ok_or("unsupported expression in a shader with packed descriptors")?;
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
