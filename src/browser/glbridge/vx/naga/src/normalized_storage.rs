//! Normalized and packed storage images with no WebGPU read/write format use an
//! integer texture with the same texel footprint. Transfers preserve the bits.

use super::float_controls2::emit;
use spirv::{Dim, GlslStd450Op, ImageFormat, ImageOperands, Op::{self, *}};
use std::{borrow::Cow, collections::BTreeMap, string::String};

#[derive(Clone, Copy)]
struct Format {
    carrier: ImageFormat,
    scale: Option<f32>,
    channels: u32,
    signed: bool,
    packed_bits: u32,
    half_pair: bool,
    float_pair: bool,
    unsigned_float: bool,
}

impl Format {
    fn field_width(self, lane: u32) -> u32 {
        match (self.packed_bits, lane) {
            (10, 3) => 2,
            (11, 2) => 10,
            (width, _) => width,
        }
    }

    fn lane_scale(self, lane: u32) -> Option<f32> {
        self.scale.map(|scale| if self.packed_bits == 10 && lane == 3 { 3.0 } else { scale })
    }
}

fn format(vulkan: u32) -> Option<Format> {
    let image_format = ImageFormat::from_u32(vulkan)?;
    let (carrier, scale, channels, signed, packed_bits) = match image_format {
        ImageFormat::R8Snorm => (ImageFormat::R8i, Some(127.0), 1, true, 0),
        ImageFormat::R16Snorm => (ImageFormat::R16i, Some(32767.0), 1, true, 0),
        ImageFormat::R16 => (ImageFormat::R16ui, Some(65535.0), 1, false, 0),
        ImageFormat::Rgb10A2 => (ImageFormat::R32ui, Some(1023.0), 4, false, 10),
        ImageFormat::Rgb10a2ui => (ImageFormat::R32ui, None, 4, false, 10),
        ImageFormat::R11fG11fB10f => (ImageFormat::R32ui, None, 3, false, 11),
        ImageFormat::Rg8 => (ImageFormat::R16ui, Some(255.0), 2, false, 8),
        ImageFormat::Rg8Snorm => (ImageFormat::R16ui, Some(127.0), 2, true, 8),
        ImageFormat::Rg8ui => (ImageFormat::R16ui, None, 2, false, 8),
        ImageFormat::Rg8i => (ImageFormat::R16ui, None, 2, true, 8),
        ImageFormat::Rg16 => (ImageFormat::R32ui, Some(65535.0), 2, false, 16),
        ImageFormat::Rg16Snorm => (ImageFormat::R32ui, Some(32767.0), 2, true, 16),
        ImageFormat::Rg16ui => (ImageFormat::R32ui, None, 2, false, 16),
        ImageFormat::Rg16i => (ImageFormat::R32ui, None, 2, true, 16),
        ImageFormat::Rg16f => (ImageFormat::R32ui, None, 2, false, 16),
        ImageFormat::Rg32f | ImageFormat::Rg32i | ImageFormat::Rg32ui =>
            (ImageFormat::Rgba16ui, None, 2, false, 32),
        ImageFormat::Rgba16Snorm => (ImageFormat::Rgba16i, Some(32767.0), 4, true, 0),
        ImageFormat::Rgba16 => (ImageFormat::Rgba16ui, Some(65535.0), 4, false, 0),
        _ => return None,
    };
    Some(Format { carrier, scale, channels, signed, packed_bits, half_pair: image_format == ImageFormat::Rg16f,
        float_pair: image_format == ImageFormat::Rg32f,
        unsigned_float: image_format == ImageFormat::R11fG11fB10f })
}

// Convert to a five-bit biased exponent directly from binary32 so values at
// a rounding boundary are rounded just once, including subnormal texels.
fn pack_unsigned_float(fraction_width: u32, value: u32, uint: u32, boolean: u32,
    bits: &BTreeMap<u32, u32>, mut inst: impl FnMut(Op, u32, &[u32]) -> u32) -> u32 {
    let raw = inst(Bitcast, uint, &[value]);
    let magnitude = inst(BitwiseAnd, uint, &[raw, bits[&0x7fffffff]]);
    let exponent = inst(ShiftRightLogical, uint, &[magnitude, bits[&23]]);
    let fraction = inst(BitwiseAnd, uint, &[magnitude, bits[&0x7fffff]]);
    let subnormal = inst(ULessThan, boolean, &[exponent, bits[&113]]);
    let hidden = inst(BitwiseOr, uint, &[fraction, bits[&0x800000]]);
    let mantissa = inst(Select, uint, &[subnormal, hidden, fraction]);
    let normal_shift = 23 - fraction_width;
    let subnormal_shift = inst(ISub, uint, &[bits[&(113 + normal_shift)], exponent]);
    let shift = inst(Select, uint, &[subnormal, subnormal_shift, bits[&normal_shift]]);
    let too_small = inst(UGreaterThan, boolean, &[shift, bits[&31]]);
    let shift = inst(Select, uint, &[too_small, bits[&31], shift]);
    let truncated = inst(ShiftRightLogical, uint, &[mantissa, shift]);
    let unit = inst(ShiftLeftLogical, uint, &[bits[&1], shift]);
    let mask = inst(ISub, uint, &[unit, bits[&1]]);
    let midpoint = inst(ShiftRightLogical, uint, &[unit, bits[&1]]);
    let remainder = inst(BitwiseAnd, uint, &[mantissa, mask]);
    let odd = inst(BitwiseAnd, uint, &[truncated, bits[&1]]);
    let threshold = inst(ISub, uint, &[midpoint, odd]);
    let round_up = inst(UGreaterThan, boolean, &[remainder, threshold]);
    let carry = inst(Select, uint, &[round_up, bits[&1], bits[&0]]);
    let rounded = inst(IAdd, uint, &[truncated, carry]);
    let biased = inst(ISub, uint, &[exponent, bits[&112]]);
    let encoded = inst(ShiftLeftLogical, uint, &[biased, bits[&fraction_width]]);
    let base = inst(Select, uint, &[subnormal, bits[&0], encoded]);
    let encoded = inst(IAdd, uint, &[base, rounded]);
    let overflow = inst(UGreaterThan, boolean, &[exponent, bits[&142]]);
    let infinity = 31 << fraction_width;
    let encoded = inst(Select, uint, &[overflow, bits[&infinity], encoded]);
    let negative = inst(UGreaterThan, boolean, &[raw, bits[&0x7fffffff]]);
    let encoded = inst(Select, uint, &[negative, bits[&0], encoded]);
    let nan = inst(UGreaterThan, boolean, &[magnitude, bits[&0x7f800000]]);
    inst(Select, uint, &[nan, bits[&(infinity | 1 << (fraction_width - 1))], encoded])
}

pub(super) fn lower(words: &[u32]) -> Result<Cow<'_, [u32]>, String> {
    let mut rest = words.get(5..).ok_or("missing SPIR-V header")?;
    if !rest.windows(9).any(|words| words[0] & 0xffff == TypeImage as u32 && words[7] == 2 &&
        format(words[8]).is_some()) {
        return Ok(Cow::Borrowed(words));
    }
    let mut instructions = Vec::new();
    let mut images = BTreeMap::new();
    let mut values = BTreeMap::new();
    let mut f32_ty = 0;
    let mut glsl = 0;
    let mut boolean = 0;
    while let Some(&header) = rest.first() {
        let len = (header >> 16) as usize;
        if len == 0 || len > rest.len() { return Err("invalid storage image instruction".into()); }
        let (raw, remaining) = rest.split_at(len);
        rest = remaining;
        let op = Op::from_u32(header & 0xffff);
        let args = &raw[1..];
        match (op, args) {
            (Some(ExtInstImport), [id, 0x4c534c47, 0x6474732e, 0x3035342e, 0]) => glsl = *id,
            (Some(TypeFloat), [id, 32]) => f32_ty = *id,
            (Some(TypeBool), [id]) => boolean = *id,
            (Some(TypeImage), [id, _, dim, _, _, 0, 2, texel, ..]) if *dim != Dim::DimBuffer as u32 => {
                if let Some(replacement) = format(*texel) { images.insert(*id, replacement); }
            },
            (Some(op), [ty, id, ..]) if op as u32 >= Function as u32 && images.contains_key(ty) => {
                values.insert(*id, *ty);
            },
            _ => (),
        }
        instructions.push((op, args, raw));
    }
    if images.is_empty() { return Ok(Cow::Borrowed(words)); }
    let mut next = words[3];
    let mut id = || { let old = next; next += 1; old };
    let integer = [[id(), id()], [id(), id()]];
    let low = id();
    let zero = id();
    let high = id();
    let mut scales = BTreeMap::new();
    for &format in images.values() {
        for scale in (0..format.channels).filter_map(|lane| format.lane_scale(lane)) {
            scales.entry(scale.to_bits()).or_insert_with(&mut id);
        }
    }
    let normalized = !scales.is_empty();
    let ufloat = images.values().any(|format| format.unsigned_float);
    let half_pairs = ufloat || images.values().any(|format| format.half_pair);
    if (normalized || half_pairs) && f32_ty == 0 { return Err("floating storage requires f32".into()); }
    let pair = half_pairs.then(&mut id);
    let new_bool = ufloat && boolean == 0;
    if new_bool { boolean = id(); }
    let mut bits: BTreeMap<_, _> = [0, 1, 3, 8, 10, 16, 20, 24, 30, 255, 1023, 65535, 0x3f800000].into_iter().map(|value| (value, id())).collect();
    if ufloat {
        for value in [0, 1, 4, 5, 6, 11, 17, 18, 22, 23, 31, 112, 113, 130, 131, 142, 992, 1008, 1984, 2016,
            2047, 0x7fffff, 0x800000, 0x7f800000, 0x7fffffff] {
            bits.entry(value).or_insert_with(&mut id);
        }
    }
    let import = (normalized || half_pairs) && glsl == 0;
    if import { glsl = id(); }
    let mut result = words[..5].to_vec();
    let mut added_types = false;
    let mut added_constants = false;
    let mut instruction = |out: &mut Vec<u32>, op, ty, args: &[u32]| {
        let value = id();
        let mut operands = vec![ty, value];
        operands.extend_from_slice(args);
        emit(out, op, &operands);
        value
    };
    // Channel extension is performed after reading the unsigned carrier.
    let strip_extension = |operands: &mut [u32]| {
        if let Some(mask) = operands.first_mut() {
            *mask &= !(ImageOperands::SIGN_EXTEND | ImageOperands::ZERO_EXTEND).bits();
        }
    };
    for (op, args, raw) in instructions {
        if import && op == Some(MemoryModel) {
            emit(&mut result, ExtInstImport, &[glsl, 0x4c534c47, 0x6474732e, 0x3035342e, 0]);
        }
        if !added_types && op == Some(TypeImage) {
            if new_bool { emit(&mut result, TypeBool, &[boolean]); }
            if let Some(pair) = pair { emit(&mut result, TypeVector, &[pair, f32_ty, 2]); }
            for (signed, [scalar, vector]) in integer.into_iter().enumerate() {
                emit(&mut result, TypeInt, &[scalar, 32, signed as u32]);
                emit(&mut result, TypeVector, &[vector, scalar, 4]);
            }
            added_types = true;
        }
        if !added_constants && op == Some(Function) {
            if normalized {
                emit(&mut result, Constant, &[f32_ty, low, (-1.0f32).to_bits()]);
                emit(&mut result, Constant, &[f32_ty, zero, 0]);
                emit(&mut result, Constant, &[f32_ty, high, 1.0f32.to_bits()]);
                for (&bits, &constant) in &scales { emit(&mut result, Constant, &[f32_ty, constant, bits]); }
            }
            for (&value, &constant) in &bits { emit(&mut result, Constant, &[integer[0][0], constant, value]); }
            added_constants = true;
        }
        let out = &mut result;
        let layout = match (op, args) {
            (Some(TypeImage), [ty, ..]) => images.get(ty),
            (Some(ImageRead), [_, _, image, ..]) | (Some(ImageWrite), [image, ..]) =>
                values.get(image).and_then(|ty| images.get(ty)),
            _ => None,
        };
        let Some(&layout) = layout else { out.extend_from_slice(raw); continue; };
        let packed = layout.packed_bits != 0;
        let [uint, _] = integer[0];
        let [scalar, _] = integer[usize::from(layout.signed)];
        let [int_ty, int_vec] = integer[usize::from(layout.signed && !packed)];
        match (op, args) {
            (Some(TypeImage), [ty, _, rest @ ..]) => {
                let mut args = vec![*ty, int_ty];
                args.extend_from_slice(rest);
                args[7] = layout.carrier as u32;
                emit(out, TypeImage, &args);
            },
            (Some(ImageRead), [ty, result, _, ..]) => {
                let mut operands = args[2..].to_vec();
                if packed { strip_extension(&mut operands[2..]); }
                let raw = instruction(out, ImageRead, int_vec, &operands);
                // WebGPU lacks read_write RG32. Reassemble each word from
                // the two adjacent little-endian RGBA16Uint channels.
                if layout.packed_bits == 32 {
                    let mut lanes = [bits[&0]; 4];
                    for i in 0..2 {
                        let lo = instruction(out, CompositeExtract, uint, &[raw, i * 2]);
                        let hi = instruction(out, CompositeExtract, uint, &[raw, i * 2 + 1]);
                        let hi = instruction(out, ShiftLeftLogical, uint, &[hi, bits[&16]]);
                        lanes[i as usize] = instruction(out, BitwiseOr, uint, &[lo, hi]);
                    }
                    lanes[3] = bits[&if layout.float_pair { 0x3f800000 } else { 1 }];
                    let value = instruction(out, CompositeConstruct, int_vec, &lanes);
                    emit(out, Bitcast, &[*ty, *result, value]);
                    continue;
                }
                let converted = if layout.scale.is_some() || layout.half_pair || layout.unsigned_float {
                    let op = if layout.signed && !packed { ConvertSToF } else { ConvertUToF };
                    instruction(out, op, *ty, &[raw])
                } else {
                    instruction(out, Bitcast, *ty, &[raw])
                };
                let mut texel = converted;
                if layout.half_pair {
                    let word = instruction(out, CompositeExtract, uint, &[raw, 0]);
                    let pair = instruction(out, ExtInst, pair.unwrap(), &[glsl, GlslStd450Op::UnpackHalf2x16 as u32, word]);
                    for i in 0..2 {
                        let component = instruction(out, CompositeExtract, f32_ty, &[pair, i]);
                        texel = instruction(out, CompositeInsert, *ty, &[component, texel, i]);
                    }
                    emit(out, CopyObject, &[*ty, *result, texel]);
                    continue;
                }
                let word = packed.then(|| instruction(out, CompositeExtract, uint, &[raw, 0]));
                for i in 0..layout.channels {
                    let channel = if let Some(word) = word {
                        let width = layout.field_width(i);
                        let field = if i == 0 { word } else {
                            instruction(out, ShiftRightLogical, uint, &[word, bits[&(i * layout.packed_bits)]])
                        };
                        if layout.signed {
                            let shift = bits[&(32 - width)];
                            let field = instruction(out, ShiftLeftLogical, uint, &[field, shift]);
                            let signed = instruction(out, Bitcast, scalar, &[field]);
                            instruction(out, ShiftRightArithmetic, scalar, &[signed, shift])
                        } else {
                            instruction(out, BitwiseAnd, uint, &[field, bits[&((1 << width) - 1)]])
                        }
                    } else { instruction(out, CompositeExtract, f32_ty, &[converted, i]) };
                    let channel = if let Some(scale) = layout.lane_scale(i) {
                        let channel = if packed {
                            let op = if layout.signed { ConvertSToF } else { ConvertUToF };
                            instruction(out, op, f32_ty, &[channel])
                        } else { channel };
                        let channel = instruction(out, FDiv, f32_ty, &[channel, scales[&scale.to_bits()]]);
                        if layout.signed {
                            instruction(out, ExtInst, f32_ty, &[glsl, GlslStd450Op::FMax as u32, channel, low])
                        } else { channel }
                    } else if layout.unsigned_float {
                        let half = instruction(out, ShiftLeftLogical, uint, &[channel, bits[&(15 - layout.field_width(i))]]);
                        let components = instruction(out, ExtInst, pair.unwrap(), &[glsl, GlslStd450Op::UnpackHalf2x16 as u32, half]);
                        instruction(out, CompositeExtract, f32_ty, &[components, 0])
                    } else { channel };
                    texel = instruction(out, CompositeInsert, *ty, &[channel, texel, i]);
                }
                emit(out, CopyObject, &[*ty, *result, texel]);
            },
            (Some(ImageWrite), [image, coords, texel, memory @ ..]) => {
                if layout.half_pair {
                    let pair = instruction(out, VectorShuffle, pair.unwrap(), &[*texel, *texel, 0, 1]);
                    let word = instruction(out, ExtInst, uint, &[glsl, GlslStd450Op::PackHalf2x16 as u32, pair]);
                    let packed_texel = instruction(out, CompositeConstruct, int_vec, &[word; 4]);
                    let mut args = vec![*image, *coords, packed_texel];
                    args.extend_from_slice(memory);
                    emit(out, ImageWrite, &args);
                    continue;
                }
                if layout.packed_bits == 32 {
                    let value = instruction(out, Bitcast, int_vec, &[*texel]);
                    let mut lanes = Vec::new();
                    for i in 0..2 {
                        let word = instruction(out, CompositeExtract, uint, &[value, i]);
                        lanes.push(instruction(out, BitwiseAnd, uint, &[word, bits[&65535]]));
                        lanes.push(instruction(out, ShiftRightLogical, uint, &[word, bits[&16]]));
                    }
                    let mut args = vec![*image, *coords, instruction(out, CompositeConstruct, int_vec, &lanes)];
                    args.extend_from_slice(memory);
                    strip_extension(&mut args[3..]);
                    emit(out, ImageWrite, &args);
                    continue;
                }
                let mut channels = Vec::new();
                for i in 0..layout.channels {
                    let channel = if let Some(scale) = layout.lane_scale(i) {
                        let lo = if layout.signed { low } else { zero };
                        let convert = if layout.signed { ConvertFToS } else { ConvertFToU };
                        let channel = instruction(out, CompositeExtract, f32_ty, &[*texel, i]);
                        let channel = instruction(out, ExtInst, f32_ty, &[glsl, GlslStd450Op::FClamp as u32, channel, lo, high]);
                        let channel = instruction(out, FMul, f32_ty, &[channel, scales[&scale.to_bits()]]);
                        let channel = instruction(out, ExtInst, f32_ty, &[glsl, GlslStd450Op::RoundEven as u32, channel]);
                        instruction(out, convert, scalar, &[channel])
                    } else if layout.unsigned_float {
                        let component = instruction(out, CompositeExtract, f32_ty, &[*texel, i]);
                        pack_unsigned_float(layout.field_width(i) - 5, component, uint, boolean, &bits,
                            |op, ty, args| instruction(out, op, ty, args))
                    } else {
                        instruction(out, CompositeExtract, scalar, &[*texel, i])
                    };
                    channels.push(channel);
                }
                if packed {
                    let mut word = None;
                    for (i, &value) in channels.iter().enumerate() {
                        let width = layout.field_width(i as u32);
                        let mask = bits[&((1 << width) - 1)];
                        let value = if layout.signed { instruction(out, Bitcast, uint, &[value]) } else { value };
                        let field = instruction(out, BitwiseAnd, uint, &[value, mask]);
                        word = Some(if let Some(lower) = word {
                            let upper = instruction(out, ShiftLeftLogical, uint, &[field, bits[&(i as u32 * layout.packed_bits)]]);
                            instruction(out, BitwiseOr, uint, &[lower, upper])
                        } else { field });
                    }
                    channels[0] = word.ok_or("packed storage format has no fields")?;
                    channels.truncate(1);
                }
                channels.resize(4, channels[0]);
                let texel = instruction(out, CompositeConstruct, int_vec, &channels);
                let mut args = vec![*image, *coords, texel];
                args.extend_from_slice(memory);
                if packed { strip_extension(&mut args[3..]); }
                emit(out, ImageWrite, &args);
            },
            _ => return Err("invalid normalized storage image operation".into()),
        }
    }
    result[3] = next;
    Ok(Cow::Owned(result))
}

/// SPIR-V 1.4 can specify channel extension independently of the sampled
/// integer type. WGSL storage textures always use the format's signedness.
/// Cast at the image boundary so arithmetic still sees the original type.
pub(super) fn integer_views(words: &[u32]) -> Result<Cow<'_, [u32]>, String> {
    use ImageFormat::*;
    if !words.windows(9).any(|w| w[0] & 0xffff == TypeImage as u32 && w[7] == 2 &&
        (Rgba32i as u32..=R8ui as u32).contains(&w[8])) {
        return Ok(Cow::Borrowed(words));
    }
    let mut scalar = BTreeMap::new();
    let mut vectors = BTreeMap::new();
    let mut images = BTreeMap::new();
    let mut views = BTreeMap::new();
    let mut out = Vec::new();
    let mut next = words[3];
    let mut start = 0;
    let mut at = 5;
    while at < words.len() {
        let len = (words[at] >> 16) as usize;
        if len == 0 || len > words.len() - at { return Err("invalid integer image instruction".into()); }
        let op = Op::from_u32(words[at] & 0xffff);
        let args = &words[at + 1..at + len];
        match (op, args) {
            (Some(TypeInt), &[id, 32, sign]) => { scalar.insert(id, sign); }
            (Some(TypeVector), &[id, component, 4]) => { vectors.insert(component, id); }
            (Some(TypeImage), &[id, sample, dim, _, _, 0, 2, format, ..]) if dim != Dim::DimBuffer as u32 => {
                let sign = match ImageFormat::from_u32(format) {
                    Some(Rgba32i | Rgba16i | Rgba8i | R32i | Rg32i | Rg16i | Rg8i | R16i | R8i) => 1,
                    Some(Rgba32ui | Rgba16ui | Rgba8ui | R32ui | Rg32ui | Rg16ui | Rg8ui | R16ui | R8ui | Rgb10a2ui) => 0,
                    _ => 2,
                };
                if sign < 2 && scalar.get(&sample) == Some(&(1 - sign)) {
                    out.extend_from_slice(&words[start..at]);
                    let ty = match scalar.iter().find(|(_, s)| **s == sign) {
                        Some((&id, _)) => id,
                        None => {
                            let id = next;
                            next += 1;
                            emit(&mut out, TypeInt, &[id, 32, sign]);
                            scalar.insert(id, sign);
                            id
                        }
                    };
                    let vector = *vectors.entry(ty).or_insert_with(|| {
                        let id = next;
                        next += 1;
                        emit(&mut out, TypeVector, &[id, ty, 4]);
                        id
                    });
                    out.extend_from_slice(&[words[at], id, ty]);
                    out.extend_from_slice(&args[2..]);
                    images.insert(id, vector);
                    start = at + len;
                }
            }
            (Some(Load | CopyObject), &[ty, id, ..]) if images.contains_key(&ty) => {
                views.insert(id, images[&ty]);
            }
            (Some(ImageRead), &[ty, result, image, ..]) if views.contains_key(&image) => {
                out.extend_from_slice(&words[start..at]);
                out.extend_from_slice(&[words[at], views[&image], next]);
                out.extend_from_slice(&args[2..]);
                emit(&mut out, Bitcast, &[ty, result, next]);
                next += 1;
                start = at + len;
            }
            (Some(ImageWrite), &[image, coord, value, ..]) if views.contains_key(&image) => {
                out.extend_from_slice(&words[start..at]);
                emit(&mut out, Bitcast, &[views[&image], next, value]);
                out.extend_from_slice(&[words[at], image, coord, next]);
                out.extend_from_slice(&args[3..]);
                next += 1;
                start = at + len;
            }
            _ => {}
        }
        at += len;
    }
    if start == 0 { return Ok(Cow::Borrowed(words)); }
    out.extend_from_slice(&words[start..]);
    out[3] = next;
    Ok(Cow::Owned(out))
}

/// SPIR-V can supply only the channels present in a storage image.
/// WGSL textureStore and the packed-format helpers require a full vec4.
/// Fill discarded lanes from lane zero, preserving the original bits.
pub(super) fn write_width(words: &[u32]) -> Result<Cow<'_, [u32]>, String> {
    if !words.iter().any(|w| w & 65535 == ImageWrite as u32 && w >> 16 >= 4) {
        return Ok(Cow::Borrowed(words));
    }
    let mut next = words[3];
    let mut declarations = Vec::new();
    let mut functions = None;
    let mut shapes = BTreeMap::new();
    let mut vectors = BTreeMap::new();
    let mut values = BTreeMap::new();
    let mut output = Vec::new();
    let mut start = 0;
    let mut at = 5;
    while let Some(&header) = words.get(at) {
        let len = (header >> 16) as usize;
        if len == 0 || len > words.len() - at { return Err("invalid storage write instruction".into()); }
        let args = &words[at + 1..at + len];
        match (Op::from_u32(header & 65535), args) {
            (Some(TypeFloat | TypeInt), &[id, 32, ..]) => { shapes.insert(id, (id, 1)); },
            (Some(TypeVector), &[id, scalar, count]) if shapes.contains_key(&scalar) => {
                shapes.insert(id, (scalar, count));
                if count == 4 { vectors.insert(scalar, id); }
            },
            (Some(Function), _) => { functions.get_or_insert(at); },
            (Some(ImageWrite), &[image, coord, value, ref memory @ ..]) => {
                if let Some(&(scalar, count @ 1..=3)) = values.get(&value) {
                    output.extend_from_slice(&words[start..at]);
                    let ty = *vectors.entry(scalar).or_insert_with(|| {
                        let id = next;
                        next += 1;
                        emit(&mut declarations, TypeVector, &[id, scalar, 4]);
                        id
                    });
                    if count == 1 {
                        emit(&mut output, CompositeConstruct, &[ty, next, value, value, value, value]);
                    } else {
                        emit(&mut output, VectorShuffle, &[ty, next, value, value, 0, 1, if count == 3 { 2 } else { 0 }, 0]);
                    }
                    output.extend_from_slice(&[header, image, coord, next]);
                    output.extend_from_slice(memory);
                    next += 1;
                    start = at + len;
                }
            },
            (_, &[ty, id, ..]) if shapes.contains_key(&ty) => { values.insert(id, shapes[&ty]); },
            _ => (),
        }
        at += len;
    }
    if start == 0 { return Ok(Cow::Borrowed(words)); }
    output.extend_from_slice(&words[start..]);
    let pos = functions.ok_or("storage write outside a function")?;
    output.splice(pos..pos, declarations);
    output[3] = next;
    Ok(Cow::Owned(output))
}
