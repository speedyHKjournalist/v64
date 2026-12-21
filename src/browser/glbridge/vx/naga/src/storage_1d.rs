//! VX represents 1D images (including arrays) with single-row 2D textures.
//! Insert the physical Y coordinate and drop it from Vulkan size queries.
use super::float_controls2::emit;
use spirv::{Dim, Op::{self, *}};
use std::{borrow::Cow, collections::BTreeMap, string::String};

pub(super) fn lower(words: &[u32]) -> Result<Cow<'_, [u32]>, String> {
    let mut rest = words.get(5..).ok_or("missing SPIR-V header")?;
    if !rest.windows(9).any(|w| w[0] & 0xffff == TypeImage as u32 && w[3] == Dim::Dim1D as u32 && matches!(w[7], 1 | 2)) {
        return Ok(Cow::Borrowed(words));
    }
    let mut images = BTreeMap::new();
    let mut pointers = BTreeMap::new();
    let mut vectors = BTreeMap::new();
    let mut components = BTreeMap::new();
    let mut values = BTreeMap::new();
    let mut zeroes = BTreeMap::new();
    let mut halves = BTreeMap::new();
    let mut instructions = Vec::new();
    while let Some(&header) = rest.first() {
        let len = (header >> 16) as usize;
        if len == 0 || len > rest.len() { return Err("invalid 1D image instruction".into()); }
        let (raw, next) = rest.split_at(len);
        rest = next;
        let op = Op::from_u32(header & 0xffff);
        match (op, &raw[1..]) {
            (Some(TypeImage), [id, _, dim, _, array, 0, 1 | 2, ..]) if *dim == Dim::Dim1D as u32 => {
                images.insert(*id, *array != 0);
            }
            (Some(TypeSampledImage), [id, image]) if images.contains_key(image) => {
                images.insert(*id, images[image]);
            }
            (Some(TypeFloat), [id, 32]) | (Some(TypeInt), [id, 32, _]) => { components.insert(*id, (*id, 1)); }
            (Some(TypeVector), [id, scalar, lanes]) => {
                if components.contains_key(scalar) {
                    vectors.insert((*scalar, *lanes), *id);
                    components.insert(*id, (*scalar, *lanes));
                }
            }
            (Some(TypePointer), [id, _, ty]) => { pointers.insert(*id, *ty); }
            (Some(Constant), [ty, id, 0]) if components.get(ty) == Some(&(*ty, 1)) => {
                zeroes.insert(*ty, *id);
                values.insert(*id, *ty);
            }
            (_, [ty, id, ..]) if images.contains_key(ty) || components.contains_key(ty) || pointers.contains_key(ty) => {
                // Only result instructions start with a type ID. Annotations
                // and names can also start with one and precede type declarations.
                values.insert(*id, *ty);
            }
            _ => {}
        }
        instructions.push((op, raw));
    }
    let mut out = words[..5].to_vec();
    let mut declarations = Vec::new();
    let mut bound = words[3];
    let mut fresh = || { let id = bound; bound += 1; id };
    let mut declaration_at = None;
    for (op, raw) in instructions {
        let mut args = raw[1..].to_vec();
        if op == Some(Function) { declaration_at.get_or_insert(out.len()); }
        if op == Some(TypeImage) && images.contains_key(&args[0]) { args[2] = Dim::Dim2D as u32; }
        let image_at = match op {
            Some(ImageRead | ImageFetch | ImageQuerySize | ImageQuerySizeLod | ImageTexelPointer |
                ImageSampleImplicitLod | ImageSampleExplicitLod | ImageSampleDrefImplicitLod |
                ImageSampleDrefExplicitLod | ImageQueryLod) => Some(2),
            Some(ImageWrite) => Some(0),
            _ => None,
        };
        if let Some(i) = image_at {
            let ty = args.get(i).and_then(|image| values.get(image));
            let image_type = if op == Some(ImageTexelPointer) { ty.and_then(|ty| pointers.get(ty)) } else { ty };
            if let Some(&array) = image_type.and_then(|ty| images.get(ty)) {
                let query = matches!(op, Some(ImageQuerySize | ImageQuerySizeLod));
                let coord_type = if query { Some(&args[0]) } else { args.get(i + 1).and_then(|id| values.get(id)) };
                let &(scalar, supplied) = coord_type.and_then(|id| components.get(id)).ok_or("unknown 1D image coordinate type")?;
                // Shadow samplers can pass a packed vec3 coordinate as
                // well as the separate Dref operand. Only x and the optional
                // array index are part of the physical texture address.
                let lanes = if array && op != Some(ImageQueryLod) { 2 } else { 1 };
                if supplied < lanes || query && supplied != lanes {
                    return Err("invalid 1D image coordinate width".into());
                }
                let vector = *vectors.entry((scalar, lanes + 1)).or_insert_with(|| {
                    let id = fresh();
                    emit(&mut declarations, TypeVector, &[id, scalar, lanes + 1]);
                    id
                });
                let physical = fresh();
                if query {
                    let logical = args[0];
                    args[0] = vector;
                    let result = args[1];
                    args[1] = physical;
                    emit(&mut out, op.unwrap(), &args);
                    if array { emit(&mut out, VectorShuffle, &[logical, result, physical, physical, 0, 2]); }
                    else { emit(&mut out, CompositeExtract, &[scalar, result, physical, 0]); }
                    continue;
                }
                // Normalized coordinates address the center of the sole row.
                let sample = matches!(op, Some(ImageSampleImplicitLod | ImageSampleExplicitLod |
                    ImageSampleDrefImplicitLod | ImageSampleDrefExplicitLod | ImageQueryLod));
                let constants = if sample { &mut halves } else { &mut zeroes };
                let y = *constants.entry(scalar).or_insert_with(|| {
                    let id = fresh();
                    emit(&mut declarations, Constant, &[scalar, id, if sample { 0.5f32.to_bits() } else { 0 }]);
                    id
                });
                let coord = args[i + 1];
                let x = if supplied == 1 { coord } else {
                    let id = fresh();
                    emit(&mut out, CompositeExtract, &[scalar, id, coord, 0]);
                    id
                };
                if lanes == 2 {
                    let layer = fresh();
                    emit(&mut out, CompositeExtract, &[scalar, layer, coord, 1]);
                    emit(&mut out, CompositeConstruct, &[vector, physical, x, y, layer]);
                } else {
                    emit(&mut out, CompositeConstruct, &[vector, physical, x, y]);
                }
                args[i + 1] = physical;
            }
        }
        out.push(raw[0]);
        out.extend(args);
    }
    if let Some(at) = declaration_at { out.splice(at..at, declarations); }
    out[3] = bound;
    Ok(Cow::Owned(out))
}
