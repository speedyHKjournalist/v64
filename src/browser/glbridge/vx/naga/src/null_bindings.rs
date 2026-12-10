//! Specialize a shader for explicitly null standalone buffer and image descriptors.
//! Remove accesses to each null resource before translation, so a write is
//! discarded even if a later invocation reads the same byte.

use std::collections::{BTreeMap, BTreeSet};
use spirv::{Op, StorageClass};

pub(super) fn specialize(words: &[u32], slots: &[(u32, u32)]) -> Result<Option<Vec<u32>>, String> {
    use Op::*;
    if words.len() < 5 || words[0] != 0x07230203 { return Err("invalid module header".into()); }
    let mut instructions = Vec::new();
    let mut tail = &words[5..];
    while let Some(&head) = tail.first() {
        let n = (head >> 16) as usize;
        if n == 0 || n > tail.len() { return Err("invalid instruction length".into()); }
        let (w, rest) = tail.split_at(n);
        instructions.push((Op::from_u32(head & 0xffff), w));
        tail = rest;
    }
    let first = instructions.iter().position(|i| i.0 == Some(Function)).ok_or("missing function")?;
    let mut set = BTreeMap::new();
    let mut binding = BTreeMap::new();
    let mut pointers = BTreeMap::new();
    let mut structs = BTreeSet::new();
    let mut images = BTreeSet::new();
    for &(op, w) in &instructions[..first] {
        match (op, &w[1..]) {
            (Some(Decorate), &[id, 34, group]) => { set.insert(id, group); }
            (Some(Decorate), &[id, 33, slot]) => { binding.insert(id, slot); }
            (Some(TypeStruct), [id, ..]) => { structs.insert(*id); }
            (Some(TypeImage | TypeSampledImage), [id, ..]) => { images.insert(*id); }
            (Some(TypePointer), &[id, _, ty]) => { pointers.insert(id, ty); }
            _ => (),
        }
    }
    let mut null = BTreeSet::new();
    let mut null_images = BTreeSet::new();
    for &(op, w) in &instructions[..first] {
        if let (Some(Variable), &[ty, id, space]) = (op, &w[1..]) {
            let (Some(&group), Some(&slot)) = (set.get(&id), binding.get(&id)) else { continue };
            if !slots.contains(&(group, slot)) { continue; }
            let pointee = pointers.get(&ty).ok_or("invalid null resource pointer")?;
            if space == StorageClass::UniformConstant as u32 {
                if !images.contains(pointee) { return Err("unsupported null image descriptor type".into()); }
                null_images.insert(id);
            } else if space == StorageClass::Uniform as u32 || space == StorageClass::StorageBuffer as u32 {
                if !structs.contains(pointee) { return Err("array of null buffer descriptors".into()); }
                null.insert(id);
            }
        }
    }
    if null.is_empty() && null_images.is_empty() { return Ok(None); }
    let mut body = Vec::new();
    let mut zeroes = BTreeMap::new();
    let mut bound = words[3];
    let mut removed = BTreeSet::new();
    for &(op, w) in &instructions[first..] {
        match (op, &w[1..]) {
            (Some(Load | Image | SampledImage | CopyObject), [_, id, source, ..]) if null_images.contains(source) => {
                null_images.insert(*id);
                removed.insert(*id);
            }
            (Some(ImageTexelPointer), [_, id, image, ..]) if null_images.contains(image) => {
                null.insert(*id);
                removed.insert(*id);
            }
            (Some(AccessChain | InBoundsAccessChain | CopyObject), [_, id, base, ..]) if null.contains(base) => {
                null.insert(*id);
                removed.insert(*id);
            }
            (Some(ImageSampleImplicitLod | ImageSampleExplicitLod | ImageSampleDrefImplicitLod | ImageSampleDrefExplicitLod |
                ImageSampleProjImplicitLod | ImageSampleProjExplicitLod | ImageSampleProjDrefImplicitLod |
                ImageSampleProjDrefExplicitLod | ImageFetch | ImageGather | ImageDrefGather | ImageRead |
                ImageQuerySize | ImageQuerySizeLod | ImageQueryLod | ImageQueryLevels | ImageQuerySamples), [ty, result, image, ..])
                if null_images.contains(image) => {
                    let zero = *zeroes.entry(*ty).or_insert_with(|| { let id = bound; bound += 1; id });
                    body.extend([4 << 16 | CopyObject as u32, *ty, *result, zero]);
                }
            (Some(ImageWrite), [image, ..]) if null_images.contains(image) => (),
            (Some(Load | ArrayLength | AtomicLoad | AtomicExchange | AtomicCompareExchange |
                AtomicIIncrement | AtomicIDecrement | AtomicIAdd | AtomicISub |
                AtomicSMin | AtomicUMin | AtomicSMax | AtomicUMax | AtomicAnd |
                AtomicOr | AtomicXor), [ty, result, ptr, ..]) if null.contains(ptr) => {
                let zero = *zeroes.entry(*ty).or_insert_with(|| { let id = bound; bound += 1; id });
                body.extend([4 << 16 | CopyObject as u32, *ty, *result, zero]);
            }
            (Some(Store | AtomicStore), [ptr, ..]) if null.contains(ptr) => (),
            _ => {
                if null.iter().chain(&null_images).any(|&id| super::blockarrays::names(w, id)) {
                    return Err(format!("null descriptor used by unsupported {:?}", op));
                }
                body.extend_from_slice(w);
            }
        }
    }
    let mut out = words[..5].to_vec();
    out[3] = bound;
    let mut live_pointer_types = BTreeSet::new();
    let mut tail = body.as_slice();
    while let Some(&head) = tail.first() {
        let (w, rest) = tail.split_at((head >> 16) as usize);
        if let Some(&ty) = w.get(1) { live_pointer_types.insert(ty); }
        tail = rest;
    }
    let dead_image_pointers: BTreeSet<_> = instructions[..first].iter().filter_map(|&(op, w)| {
        match (op, &w[1..]) {
            (Some(TypePointer), &[id, class, _]) if class == StorageClass::Image as u32 &&
                !live_pointer_types.contains(&id) => Some(id),
            _ => None,
        }
    }).collect();
    for &(op, w) in &instructions[..first] {
        if matches!(op, Some(Name | Decorate | TypePointer)) &&
            w.get(1).is_some_and(|id| removed.contains(id) || dead_image_pointers.contains(id)) { continue; }
        out.extend_from_slice(w);
    }
    for (ty, zero) in zeroes { out.extend([3 << 16 | ConstantNull as u32, ty, zero]); }
    out.extend(body);
    Ok(Some(out))
}
