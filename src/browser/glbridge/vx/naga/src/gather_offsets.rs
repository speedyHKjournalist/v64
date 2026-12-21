//! Vulkan's offset-array gather picks the top-left lane of four distinct
//! footprints. For a dynamic offset, move the footprint in texel space
//! and let WebGPU apply the sampler's addressing and depth comparison.

use spirv::{
    Dim, ImageOperands,
    Op::{self, *},
};
use std::{borrow::Cow, collections::BTreeMap, string::String};

fn opcode(words: &[u32]) -> Option<Op> {
    Op::from_u32(words[0] & 0xffff)
}

fn emit(out: &mut Vec<u32>, op: Op, operands: &[u32]) {
    out.push((operands.len() as u32 + 1) << 16 | op as u32);
    out.extend_from_slice(operands);
}

pub(super) fn lower(words: &[u32]) -> Result<Cow<'_, [u32]>, String> {
    let const_offsets = ImageOperands::CONST_OFFSETS.bits();
    let offset = ImageOperands::OFFSET.bits();
    let const_offset = ImageOperands::CONST_OFFSET.bits();
    let mut remaining = words.get(5..).ok_or("short SPIR-V header")?;
    let mut instructions = Vec::new();
    while let Some(&head) = remaining.first() {
        let count = (head >> 16) as usize;
        if count == 0 || count > remaining.len() {
            return Err("invalid SPIR-V instruction length".into());
        }
        let (instruction, tail) = remaining.split_at(count);
        instructions.push(instruction);
        remaining = tail;
    }
    let extended = |w: &[u32]| {
        matches!(opcode(w), Some(ImageGather | ImageDrefGather))
            && w.get(6)
                .is_some_and(|flags| flags & (const_offsets | offset) != 0)
    };
    if !instructions.iter().any(|w| extended(w)) {
        return Ok(Cow::Borrowed(words));
    }
    let first_function = instructions
        .iter()
        .position(|w| opcode(w) == Some(Function))
        .ok_or("missing gather function")?;
    let (globals, body) = instructions.split_at(first_function);
    let dynamic = body.iter().any(|w| extended(w) && w[6] & offset != 0);
    let types: BTreeMap<_, _> = globals
        .iter()
        .filter_map(|&w| (w.len() > 1 && (19..=39).contains(&(w[0] & 0xffff))).then(|| (w[1], w)))
        .collect();
    let value_types: BTreeMap<_, _> = instructions
        .iter()
        .filter(|w| {
            w.len() > 2
                && types.contains_key(&w[1])
                && !matches!(
                    opcode(w),
                    Some(
                        Name | Decorate
                            | DecorateId
                            | MemberDecorate
                            | GroupDecorate
                            | GroupMemberDecorate
                    )
                )
        })
        .map(|w| (w[2], w[1]))
        .collect();
    let arrays: BTreeMap<_, _> = globals
        .iter()
        .filter(|w| opcode(w) == Some(ConstantComposite))
        .map(|w| (w[2], &w[3..]))
        .collect();
    let glsl = globals
        .iter()
        .find(|w| {
            opcode(w) == Some(ExtInstImport)
                && w[2..]
                    .iter()
                    .flat_map(|word| word.to_le_bytes())
                    .take_while(|&b| b != 0)
                    .eq(b"GLSL.std.450".iter().copied())
        })
        .map(|w| w[1]);
    let mut next = words[3];
    let mut fresh = || {
        let id = next;
        next += 1;
        id
    };
    let import = (dynamic && glsl.is_none()).then(&mut fresh);
    let glsl = glsl.or(import);
    let mut declarations = Vec::new();
    let mut lowered = Vec::new();
    let mut common = BTreeMap::new();
    for &w in body {
        if !extended(w) {
            lowered.extend_from_slice(w);
            continue;
        }
        let &[ty, result, image, coordinate, component, flags, shift] = &w[1..] else {
            return Err("unsupported gather offset operands".into());
        };
        let operation = opcode(w).unwrap();
        if flags == const_offsets {
            let Some(&[scalar, 4]) = types.get(&ty).and_then(|w| w.get(2..)) else {
                return Err("gather needs a four-component result".into());
            };
            let offsets = arrays
                .get(&shift)
                .filter(|v| v.len() == 4)
                .ok_or("gather needs four constant offsets")?;
            let mut result_args = vec![ty, result];
            for &offset in *offsets {
                let (gather, lane) = (fresh(), fresh());
                emit(
                    &mut lowered,
                    operation,
                    &[
                        ty,
                        gather,
                        image,
                        coordinate,
                        component,
                        const_offset,
                        offset,
                    ],
                );
                emit(&mut lowered, CompositeExtract, &[scalar, lane, gather, 3]);
                result_args.push(lane);
            }
            emit(&mut lowered, CompositeConstruct, &result_args);
            continue;
        }
        if flags != offset {
            return Err("unsupported gather offset mask".into());
        }
        let glsl = glsl.ok_or("dynamic gather requires GLSL.std.450")?;
        let sampled = value_types
            .get(&image)
            .and_then(|ty| types.get(ty))
            .ok_or("missing sampled image type")?;
        if opcode(sampled) != Some(TypeSampledImage) {
            return Err("dynamic gather needs a sampled image".into());
        }
        let image_type = sampled[2];
        let definition = types.get(&image_type).ok_or("missing gather image type")?;
        if definition.get(3) != Some(&(Dim::Dim2D as u32)) {
            return Err("dynamic gather needs a 2D image".into());
        }
        let arrayed = definition[5] != 0;
        let coordinate_type = *value_types
            .get(&coordinate)
            .ok_or("missing gather coordinate type")?;
        let offset_type = *value_types
            .get(&shift)
            .ok_or("missing gather offset type")?;
        let &[scalar, dimensions] = &types[&coordinate_type][2..] else {
            return Err("gather coordinate must be a vector".into());
        };
        if dimensions != if arrayed { 3 } else { 2 }
            || types[&scalar].get(2) != Some(&32)
            || types[&offset_type].get(3) != Some(&2)
        {
            return Err("unsupported dynamic gather coordinate or offset".into());
        }
        let float2 = *common.entry((TypeVector, scalar)).or_insert_with(|| {
            types
                .values()
                .find(|w| opcode(w) == Some(TypeVector) && w[2..] == [scalar, 2])
                .map_or_else(
                    || {
                        let id = fresh();
                        emit(&mut declarations, TypeVector, &[id, scalar, 2]);
                        id
                    },
                    |w| w[1],
                )
        });
        let offset_scalar = types[&offset_type][2];
        let integer3 = if arrayed {
            *common
                .entry((TypeVector, offset_scalar))
                .or_insert_with(|| {
                    types
                        .values()
                        .find(|w| opcode(w) == Some(TypeVector) && w[2..] == [offset_scalar, 3])
                        .map_or_else(
                            || {
                                let id = fresh();
                                emit(&mut declarations, TypeVector, &[id, offset_scalar, 3]);
                                id
                            },
                            |w| w[1],
                        )
                })
        } else {
            offset_type
        };
        let zero = *common.entry((Constant, offset_scalar)).or_insert_with(|| {
            let id = fresh();
            emit(&mut declarations, Constant, &[offset_scalar, id, 0]);
            id
        });
        let mut splat = |bits| {
            *common.entry((ConstantComposite, bits)).or_insert_with(|| {
                let (single, vector) = (fresh(), fresh());
                emit(&mut declarations, Constant, &[scalar, single, bits]);
                emit(
                    &mut declarations,
                    ConstantComposite,
                    &[float2, vector, single, single],
                );
                vector
            })
        };
        let half = splat(0.5f32.to_bits());
        let three_quarters = splat(0.75f32.to_bits());
        let (image_id, dimensions, fsize, delta, scaled, bias, base, shifted, interior, normalized) = (
            fresh(),
            fresh(),
            fresh(),
            fresh(),
            fresh(),
            fresh(),
            fresh(),
            fresh(),
            fresh(),
            fresh(),
        );
        emit(&mut lowered, Image, &[image_type, image_id, image]);
        emit(
            &mut lowered,
            ImageQuerySizeLod,
            &[integer3, dimensions, image_id, zero],
        );
        let (dimensions, xy) = if arrayed {
            let (size, xy) = (fresh(), fresh());
            emit(
                &mut lowered,
                VectorShuffle,
                &[offset_type, size, dimensions, dimensions, 0, 1],
            );
            emit(
                &mut lowered,
                VectorShuffle,
                &[float2, xy, coordinate, coordinate, 0, 1],
            );
            (size, xy)
        } else {
            (dimensions, coordinate)
        };
        emit(&mut lowered, ConvertSToF, &[float2, fsize, dimensions]);
        emit(&mut lowered, ConvertSToF, &[float2, delta, shift]);
        emit(&mut lowered, FMul, &[float2, scaled, xy, fsize]);
        emit(&mut lowered, FSub, &[float2, bias, scaled, half]);
        emit(
            &mut lowered,
            ExtInst,
            &[float2, base, glsl, spirv::GlslStd450Op::Floor as u32, bias],
        );
        emit(&mut lowered, FAdd, &[float2, shifted, base, delta]);
        emit(
            &mut lowered,
            FAdd,
            &[float2, interior, shifted, three_quarters],
        );
        emit(&mut lowered, FDiv, &[float2, normalized, interior, fsize]);
        let xy = if arrayed {
            let combined = fresh();
            emit(
                &mut lowered,
                VectorShuffle,
                &[coordinate_type, combined, normalized, coordinate, 0, 1, 4],
            );
            combined
        } else {
            normalized
        };
        emit(&mut lowered, operation, &[ty, result, image, xy, component]);
    }
    let mut output = words[..5].to_vec();
    let query = spirv::Capability::ImageQuery as u32;
    if dynamic
        && !globals
            .iter()
            .any(|w| opcode(w) == Some(Capability) && w.get(1) == Some(&query))
    {
        emit(&mut output, Capability, &[query]);
    }
    for w in globals {
        if let Some(id) = import.filter(|_| opcode(w) == Some(MemoryModel)) {
            let mut args = vec![id];
            args.extend(crate::geometry::string_words("GLSL.std.450"));
            emit(&mut output, ExtInstImport, &args);
        }
        output.extend_from_slice(w);
    }
    output.extend(declarations);
    output.extend(lowered);
    output[3] = next;
    Ok(Cow::Owned(output))
}
