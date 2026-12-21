//! Vulkan's standalone texel-buffer descriptors read and write the original
//! storage buffer. Packed formats use whole words without changing the
//! texel stride or the bytes other views of the buffer can access.

use std::collections::{BTreeMap, BTreeSet};
use spirv::{Decoration, Dim, GlslStd450Op as Glsl, Op, StorageClass};

fn emit(out: &mut Vec<u32>, op: Op, args: &[u32]) {
    out.push(((args.len() as u32 + 1) << 16) | op as u32);
    out.extend_from_slice(args);
}

fn instruction(out: &mut Vec<u32>, op: Op, ty: u32, args: &[u32], fresh: &mut dyn FnMut() -> u32) -> u32 {
    let id = fresh();
    out.push(((args.len() as u32 + 3) << 16) | op as u32);
    out.extend_from_slice(&[ty, id]);
    out.extend_from_slice(args);
    id
}

#[derive(Clone, Copy)]
enum Encoding {
    Direct,
    Integer(u32),
    Float(Glsl, Glsl, u32),
    Unorm10,
    Ufloat,
}

#[derive(Clone, Copy)]
struct Format {
    bytes: u32,
    channels: u32,
    kind: u32,
    encoding: Encoding,
    swap_red_blue: bool,
}

impl Format {
    fn from_vk(format: u32) -> Option<Self> {
        use Encoding::*;
        let (bytes, channels, kind, encoding) = match format {
            9 | 16 | 37 | 44 | 51 => {
                let channels = match format { 9 => 1, 16 => 2, _ => 4 };
                (channels, channels, 2, Float(Glsl::PackUnorm4x8, Glsl::UnpackUnorm4x8, 4))
            }
            10 | 17 | 38 | 52 => {
                let channels = match format { 10 => 1, 17 => 2, _ => 4 };
                (channels, channels, 2, Float(Glsl::PackSnorm4x8, Glsl::UnpackSnorm4x8, 4))
            }
            13 | 14 | 20 | 21 | 41 | 42 | 55 | 56 => {
                let (channels, unsigned) = match format {
                    13 | 14 => (1, 13), 20 | 21 => (2, 20), 41 | 42 => (4, 41), _ => (4, 55),
                };
                (channels, channels, format - unsigned, Integer(8))
            }
            64 => (4, 4, 2, Unorm10),
            68 => (4, 4, 0, Integer(10)),
            70 | 77 | 91 => {
                let channels = match format { 70 => 1, 77 => 2, _ => 4 };
                (channels * 2, channels, 2, Float(Glsl::PackUnorm2x16, Glsl::UnpackUnorm2x16, 2))
            }
            71 | 78 | 92 => {
                let channels = match format { 71 => 1, 78 => 2, _ => 4 };
                (channels * 2, channels, 2, Float(Glsl::PackSnorm2x16, Glsl::UnpackSnorm2x16, 2))
            }
            74 | 75 | 81 | 82 | 95 | 96 => {
                let (channels, unsigned) = match format { 74 | 75 => (1, 74), 81 | 82 => (2, 81), _ => (4, 95) };
                (channels * 2, channels, format - unsigned, Integer(16))
            }
            76 | 83 | 97 => {
                let channels = match format { 76 => 1, 83 => 2, _ => 4 };
                (channels * 2, channels, 2, Float(Glsl::PackHalf2x16, Glsl::UnpackHalf2x16, 2))
            }
            98..=100 => (4, 1, format - 98, Direct),
            101..=103 => (8, 2, format - 101, Direct),
            107..=109 => (16, 4, format - 107, Direct),
            122 => (4, 3, 2, Ufloat),
            _ => return None,
        };
        Some(Self { bytes, channels, kind, encoding, swap_red_blue: format == 44 })
    }

    fn field(self, channel: u32, bits: u32) -> (u32, u32, u32) {
        match self.encoding {
            Encoding::Unorm10 | Encoding::Integer(10) => (0, channel * 10, if channel == 3 { 2 } else { 10 }),
            Encoding::Ufloat => (0, channel * 11, if channel == 2 { 10 } else { 11 }),
            _ => (channel * bits / 32, (channel * bits) % 32, bits),
        }
    }
}

#[derive(Clone, Copy)]
struct Buffer {
    variable: u32,
    ptr: u32,
    element: u32,
    components: u32,
    scalar: u32,
    zero: u32,
    one: u32,
    format: Format,
    unpack_vector: u32,
    extent: u32,
    zero_element: u32,
    predicate_type: u32,
}

fn constant(literals: &mut BTreeMap<(u32, u32), u32>, code: &mut Vec<u32>, ty: u32, value: u32,
    fresh: &mut dyn FnMut() -> u32) -> u32 {
    *literals.entry((ty, value)).or_insert_with(|| instruction(code, Op::Constant, ty, &[value], fresh))
}

struct PackedCode<'a> {
    out: &'a mut Vec<u32>,
    declarations: &'a mut Vec<u32>,
    literals: &'a mut BTreeMap<(u32, u32), u32>,
    fresh: &'a mut dyn FnMut() -> u32,
    uint: u32,
    glsl: u32,
}

impl PackedCode<'_> {
    fn op(&mut self, op: Op, ty: u32, args: &[u32]) -> u32 {
        instruction(self.out, op, ty, args, self.fresh)
    }

    fn literal(&mut self, ty: u32, value: u32) -> u32 {
        constant(self.literals, self.declarations, ty, value, self.fresh)
    }

    fn read_index(&mut self, index: u32, bytes: u32) -> (u32, Option<u32>) {
        use Op::*;
        if bytes >= 4 { return (index, None); }
        let index = self.op(Bitcast, self.uint, &[index]);
        let per_word = 4 / bytes;
        let mask = self.literal(self.uint, per_word - 1);
        let log_per_word = self.literal(self.uint, per_word.trailing_zeros());
        let bits = self.literal(self.uint, 8 * bytes);
        let lane = self.op(BitwiseAnd, self.uint, &[index, mask]);
        let shift = self.op(IMul, self.uint, &[lane, bits]);
        (self.op(ShiftRightLogical, self.uint, &[index, log_per_word]), Some(shift))
    }

    fn unpack(&mut self, b: Buffer, value: u32) -> [u32; 4] {
        use Op::*;
        let mut rgba = [b.zero, b.zero, b.zero, b.one];
        let mut words = [value; 2];
        if b.components == 2 {
            for (i, word) in words.iter_mut().enumerate() {
                *word = self.op(CompositeExtract, self.uint, &[value, i as u32]);
            }
        }
        match b.format.encoding {
            Encoding::Direct => unreachable!(),
            Encoding::Float(_, unpack, lanes) => {
                for (i, &word) in words.iter().take(b.components as usize).enumerate() {
                    let vector = self.op(ExtInst, b.unpack_vector, &[self.glsl, unpack as u32, word]);
                    for lane in 0..lanes {
                        let channel = i * lanes as usize + lane as usize;
                        if channel >= b.format.channels as usize { break; }
                        rgba[channel] = self.op(CompositeExtract, b.scalar, &[vector, lane]);
                    }
                }
            }
            encoding => {
                let bits = if let Encoding::Integer(bits) = encoding { bits } else { 0 };
                for (i, channel) in rgba.iter_mut().take(b.format.channels as usize).enumerate() {
                    let (word, start, width) = b.format.field(i as u32, bits);
                    let offset = self.literal(self.uint, start);
                    let count = self.literal(self.uint, width);
                    let value = words[word as usize];
                    *channel = if b.format.kind == 1 {
                        let signed = self.op(Bitcast, b.scalar, &[value]);
                        self.op(BitFieldSExtract, b.scalar, &[signed, offset, count])
                    } else {
                        let raw = self.op(BitFieldUExtract, self.uint, &[value, offset, count]);
                        match encoding {
                            Encoding::Unorm10 => {
                                let converted = self.op(ConvertUToF, b.scalar, &[raw]);
                                let max = self.literal(b.scalar, (((1 << width) - 1) as f32).to_bits());
                                self.op(FDiv, b.scalar, &[converted, max])
                            }
                            Encoding::Ufloat => {
                                // The unsigned float has the same exponent as binary16.
                                let pad = self.literal(self.uint, 15 - width);
                                let half = self.op(ShiftLeftLogical, self.uint, &[raw, pad]);
                                let pair = self.op(ExtInst, b.unpack_vector, &[self.glsl, Glsl::UnpackHalf2x16 as u32, half]);
                                self.op(CompositeExtract, b.scalar, &[pair, 0])
                            }
                            _ => raw,
                        }
                    };
                }
            }
        }
        if b.format.swap_red_blue { rgba.swap(0, 2); }
        rgba
    }

    fn pack(&mut self, b: Buffer, value: u32) -> Result<u32, String> {
        use Op::*;
        let mut words = [0; 2];
        match b.format.encoding {
            Encoding::Float(pack, _, lanes) => {
                for (i, word) in words.iter_mut().take(b.components as usize).enumerate() {
                    let vector = if lanes == 4 { value } else {
                        let lane = i as u32 * 2;
                        self.op(VectorShuffle, b.unpack_vector, &[value, value, lane, lane + 1])
                    };
                    *word = self.op(ExtInst, self.uint, &[self.glsl, pack as u32, vector]);
                }
            }
            Encoding::Integer(bits) => {
                words.fill(self.literal(self.uint, 0));
                for channel in 0..b.format.channels {
                    let (word, start, width) = b.format.field(channel, bits);
                    let component = self.op(CompositeExtract, b.scalar, &[value, channel]);
                    let component = if b.format.kind == 1 { self.op(Bitcast, self.uint, &[component]) } else { component };
                    let offset = self.literal(self.uint, start);
                    let count = self.literal(self.uint, width);
                    let word = &mut words[word as usize];
                    *word = self.op(BitFieldInsert, self.uint, &[*word, component, offset, count]);
                }
            }
            _ => return Err("texel buffer format does not support stores".into()),
        }
        Ok(if b.components == 1 { words[0] } else { self.op(CompositeConstruct, b.element, &words) })
    }
}

fn vector_type(vectors: &mut BTreeMap<(u32, u32), u32>, code: &mut Vec<u32>, scalar: u32, count: u32,
    fresh: &mut dyn FnMut() -> u32) -> u32 {
    *vectors.entry((scalar, count)).or_insert_with(|| {
        let ty = fresh();
        emit(code, Op::TypeVector, &[ty, scalar, count]);
        ty
    })
}

pub(super) fn specialize(words: &[u32], formats: &[(u32, u32, u32, u32)]) -> Result<Option<Vec<u32>>, String> {
    use Op::*;
    if words.len() < 5 || words[0] != 0x0723_0203 || words[3] > 1 << 22 {
        return Err("invalid module header".into());
    }
    let indexed = crate::sampled_arrays::lower_texels(words)?;
    // The splitter needs constant selectors for every descriptor array
    // in the module, including any non-buffer images used alongside texels.
    let images_indexed = crate::sampled_arrays::lower(&indexed)?;
    let words = crate::blockarrays::lower(&images_indexed);
    let mut instructions = Vec::new();
    let mut rest = &words[5..];
    while let Some(&head) = rest.first() {
        let n = (head >> 16) as usize;
        if n == 0 || n > rest.len() { return Err("invalid instruction length".into()); }
        let (w, tail) = rest.split_at(n);
        instructions.push((Op::from_u32(head & 65535), w));
        rest = tail;
    }
    let first = instructions.iter().position(|i| i.0 == Some(Function)).ok_or("missing function")?;
    let mut groups = BTreeMap::new();
    let mut slots = BTreeMap::new();
    let mut images = BTreeMap::new();
    let mut sampled_images = BTreeMap::new();
    let mut pointers = BTreeMap::new();
    let mut scalars = BTreeMap::new();
    let mut vectors = BTreeMap::new();
    let mut glsl = None;
    let mut boolean = None;
    for &(op, w) in &instructions[..first] {
        match (op, &w[1..]) {
            (Some(Decorate), &[id, 34, group]) => { groups.insert(id, group); }
            (Some(Decorate), &[id, 33, slot]) => { slots.insert(id, slot); }
            (Some(TypeImage), &[id, scalar, dim, _, _, _, sampled, ..]) if dim == Dim::DimBuffer as u32 => {
                images.insert(id, (scalar, sampled == 1));
            }
            (Some(TypeSampledImage), &[id, image]) if images.contains_key(&image) => { sampled_images.insert(id, image); }
            (Some(TypePointer), &[id, _, ty]) if images.contains_key(&ty) || sampled_images.contains_key(&ty) => { pointers.insert(id, ty); }
            (Some(TypeInt), &[id, 32, signed]) => { scalars.insert(id, signed); }
            (Some(TypeFloat), &[id, 32]) => { scalars.insert(id, 2); }
            (Some(TypeBool), &[id]) => { boolean = Some(id); }
            (Some(TypeVector), &[id, scalar, count]) => { vectors.insert((scalar, count), id); }
            (Some(ExtInstImport), [id, name @ ..]) if name.iter().flat_map(|word| word.to_le_bytes())
                .take_while(|&byte| byte != 0).eq(b"GLSL.std.450".iter().copied()) => { glsl = Some(*id); }
            _ => (),
        }
    }
    if images.is_empty() { return Ok(None); }

    // Keep old modules in the storage class they already use for SSBOs.
    let modern = words[1] >= 0x0001_0300;
    let space = if modern { StorageClass::StorageBuffer } else { StorageClass::Uniform } as u32;
    let block = if modern { Decoration::Block } else { Decoration::BufferBlock } as u32;
    let mut bound = words[3];
    let mut fresh = || { let id = bound; bound += 1; id };
    let mut declarations = Vec::new();
    let mut literals = BTreeMap::new();
    let mut decorations = Vec::new();
    let mut values = BTreeMap::new();
    let uint = scalars.iter().find(|&(_, &kind)| kind == 0).map(|(&id, _)| id).unwrap_or_else(|| {
        let id = fresh();
        emit(&mut declarations, TypeInt, &[id, 32, 0]);
        id
    });
    let glsl_id = glsl.unwrap_or_else(&mut fresh);
    let non_writable: BTreeSet<_> = instructions[..first].iter().filter_map(|&(op, w)| match (op, &w[1..]) {
        (Some(Decorate), &[id, access]) if access == Decoration::NonWritable as u32 => Some(id),
        _ => None,
    }).collect();
    for &(op, w) in &instructions[..first] {
        let (Some(Variable), &[ty, id, _]) = (op, &w[1..]) else { continue };
        let Some(&image) = pointers.get(&ty) else { continue };
        let (scalar, read_only) = images[sampled_images.get(&image).unwrap_or(&image)];
        let group = *groups.get(&id).ok_or("texel buffer descriptor is missing a set")?;
        let slot = *slots.get(&id).ok_or("texel buffer descriptor is missing a binding")?;
        let (_, _, format, range) = *formats.iter().find(|&&(g, b, _, _)| g == group && b == slot)
            .ok_or_else(|| format!("texel buffer {group}:{slot} is unbound"))?;
        let format = Format::from_vk(format).ok_or_else(|| format!("unsupported texel buffer format {format}"))?;
        if scalars.get(&scalar) != Some(&format.kind) { return Err("texel buffer scalar type does not match its view".into()); }
        if format.bytes < 4 && (!read_only || range == 0) {
            return Err("subword texel buffers require a bounded uniform view".into());
        }
        let (array, structure, global, ptr) = (fresh(), fresh(), fresh(), fresh());
        let components = format.bytes.div_ceil(4);
        let raw = if matches!(format.encoding, Encoding::Direct) { scalar } else { uint };
        let element = if components == 1 { raw } else { vector_type(&mut vectors, &mut declarations, raw, components, &mut fresh) };
        let unpack_vector = match format.encoding {
            Encoding::Float(_, _, lanes) => vector_type(&mut vectors, &mut declarations, scalar, lanes, &mut fresh),
            Encoding::Ufloat => vector_type(&mut vectors, &mut declarations, scalar, 2, &mut fresh),
            _ => 0,
        };
        let zero = constant(&mut literals, &mut declarations, scalar, 0, &mut fresh);
        let one = constant(&mut literals, &mut declarations, scalar, if format.kind == 2 { 1.0f32.to_bits() } else { 1 }, &mut fresh);
        let (extent, zero_element, predicate_type) = if read_only && range != 0 {
            if range % format.bytes != 0 { return Err("incomplete texel buffer view element".into()); }
            let boolean = *boolean.get_or_insert_with(|| {
                let id = fresh();
                emit(&mut declarations, TypeBool, &[id]);
                id
            });
            let extent = constant(&mut literals, &mut declarations, uint, range / format.bytes, &mut fresh);
            let word_extent = constant(&mut literals, &mut declarations, uint, range.div_ceil(components * 4), &mut fresh);
            let zero_element = fresh();
            emit(&mut declarations, ConstantNull, &[element, zero_element]);
            let predicate_type = if components == 1 { boolean } else {
                vector_type(&mut vectors, &mut declarations, boolean, components, &mut fresh)
            };
            emit(&mut declarations, TypeArray, &[array, element, word_extent]);
            (extent, zero_element, predicate_type)
        } else {
            emit(&mut declarations, TypeRuntimeArray, &[array, element]);
            (0, 0, 0)
        };
        let code = &mut declarations;
        emit(code, TypeStruct, &[structure, array]);
        emit(code, TypePointer, &[global, space, structure]);
        emit(code, TypePointer, &[ptr, space, element]);
        emit(code, Variable, &[global, id, space]);
        emit(&mut decorations, Decorate, &[array, Decoration::ArrayStride as u32, components * 4]);
        emit(&mut decorations, Decorate, &[structure, block]);
        emit(&mut decorations, MemberDecorate, &[structure, 0, Decoration::Offset as u32, 0]);
        if read_only && !non_writable.contains(&id) {
            emit(&mut decorations, Decorate, &[id, Decoration::NonWritable as u32]);
        }
        values.insert(id, Buffer { variable: id, ptr, element, components, scalar, zero, one, format, unpack_vector,
            extent, zero_element, predicate_type });
    }
    if values.is_empty() { return Err("unsupported texel buffer declaration".into()); }
    let globals: BTreeSet<_> = values.keys().copied().collect();
    let import_glsl = glsl.is_none() && values.values().any(|b| b.unpack_vector != 0);
    let mut removed = BTreeSet::new();
    let mut atomic_pointers = BTreeSet::new();
    let mut ordinary_access = BTreeSet::new();
    for &(op, w) in &instructions[first..] {
        match (op, &w[1..]) {
            (Some(Load | Image | CopyObject | SampledImage), [_, id, source, ..]) if values.contains_key(source) => {
                values.insert(*id, values[source]);
                removed.insert(*id);
            }
            (Some(ImageTexelPointer), [ty, _, image, ..]) if values.contains_key(image) => {
                atomic_pointers.insert(*ty);
            }
            (Some(ImageFetch | ImageRead), [_, _, image, ..]) | (Some(ImageWrite), [image, ..])
                if values.contains_key(image) => { ordinary_access.insert(values[image].variable); }
            _ => (),
        }
    }
    let member = constant(&mut literals, &mut declarations, uint, 0, &mut fresh);
    let mut out = words[..5].to_vec();
    let mut annotated = false;
    let mut first_function = 0;
    for (i, (op, w)) in instructions.into_iter().enumerate() {
        if !annotated && (matches!(op, Some(TypeVoid | TypeBool | TypeInt | TypeFloat)) || i == first) {
            out.append(&mut decorations);
            annotated = true;
        }
        if i == first { first_function = out.len(); }
        let address = |out: &mut Vec<u32>, buffer: Buffer, coordinate: u32, fresh: &mut dyn FnMut() -> u32| {
            let id = fresh();
            emit(out, AccessChain, &[buffer.ptr, id, buffer.variable, member, coordinate]);
            id
        };
        match (op, &w[1..]) {
            (Some(Capability), &[46 | 47]) => (),
            (Some(MemoryModel), _) if import_glsl => {
                emit(&mut out, ExtInstImport, &[glsl_id, 0x4c534c47, 0x6474732e, 0x3035342e, 0]);
                out.extend_from_slice(w);
            }
            // WGSL has no @volatile variable attribute. Keep the individual
            // loads, stores and explicit storage barriers in the buffer path.
            (Some(Decorate), &[id, decoration]) if decoration == Decoration::Volatile as u32 &&
                globals.contains(&id) => (),
            // Atomic storage operations already provide visibility to other invocations.
            (Some(Decorate), &[id, decoration]) if decoration == Decoration::Coherent as u32 &&
                globals.contains(&id) && !ordinary_access.contains(&id) => (),
            (Some(TypeImage | TypeSampledImage | TypePointer), [id, ..]) if images.contains_key(id) ||
                sampled_images.contains_key(id) || pointers.contains_key(id) || atomic_pointers.contains(id) => (),
            (Some(Name | Decorate | MemberDecorate), [id, ..]) if removed.contains(id) || images.contains_key(id) ||
                sampled_images.contains_key(id) || pointers.contains_key(id) || atomic_pointers.contains(id) => (),
            (Some(Variable), [_, id, ..]) if globals.contains(id) => (),
            (Some(Load | Image | CopyObject | SampledImage), [_, id, ..]) if removed.contains(id) => (),
            (Some(ImageTexelPointer), [_, id, image, coordinate, ..]) if values.contains_key(image) => {
                let b = values[image];
                if b.components != 1 || b.format.kind == 2 || !matches!(b.format.encoding, Encoding::Direct) {
                    return Err("unsupported texel buffer atomic format".into());
                }
                emit(&mut out, AccessChain, &[b.ptr, *id, b.variable, member, *coordinate]);
            }
            (Some(ImageFetch | ImageRead), [ty, id, image, coordinate, ..]) if values.contains_key(image) => {
                let b = values[image];
                let (index, valid) = if b.extent != 0 {
                    let (unsigned, inside, index) = (fresh(), fresh(), fresh());
                    emit(&mut out, Bitcast, &[uint, unsigned, *coordinate]);
                    emit(&mut out, ULessThan, &[boolean.unwrap(), inside, unsigned, b.extent]);
                    emit(&mut out, Select, &[uint, index, inside, unsigned, member]);
                    (index, Some(inside))
                } else { (*coordinate, None) };
                let (index, shift) = PackedCode { out: &mut out, declarations: &mut declarations, literals: &mut literals,
                    fresh: &mut fresh, uint, glsl: glsl_id }.read_index(index, b.format.bytes);
                let ptr = address(&mut out, b, index, &mut fresh);
                let loaded = fresh();
                emit(&mut out, Load, &[b.element, loaded, ptr]);
                let value = if let Some(inside) = valid {
                    let condition = if b.components == 1 { inside } else {
                        let condition = fresh();
                        let mut words = vec![b.predicate_type, condition];
                        words.extend(std::iter::repeat_n(inside, b.components as usize));
                        emit(&mut out, CompositeConstruct, &words);
                        condition
                    };
                    let value = fresh();
                    emit(&mut out, Select, &[b.element, value, condition, loaded, b.zero_element]);
                    value
                } else { loaded };
                if !matches!(b.format.encoding, Encoding::Direct) {
                    let mut packed = PackedCode { out: &mut out, declarations: &mut declarations, literals: &mut literals,
                        fresh: &mut fresh, uint, glsl: glsl_id };
                    let value = if let Some(shift) = shift { packed.op(ShiftRightLogical, uint, &[value, shift]) } else { value };
                    let [r, g, b, a] = packed.unpack(b, value);
                    emit(&mut out, CompositeConstruct, &[*ty, *id, r, g, b, a]);
                } else if b.components == 4 { emit(&mut out, CopyObject, &[*ty, *id, value]); }
                else {
                    let mut rgba = [b.zero, b.zero, b.zero, b.one];
                    if b.components == 1 { rgba[0] = value; }
                    else {
                        for (i, component) in rgba.iter_mut().take(b.components as usize).enumerate() {
                            *component = fresh();
                            emit(&mut out, CompositeExtract, &[b.scalar, *component, value, i as u32]);
                        }
                    }
                    emit(&mut out, CompositeConstruct, &[*ty, *id, rgba[0], rgba[1], rgba[2], rgba[3]]);
                }
            }
            (Some(ImageWrite), [image, coordinate, value, ..]) if values.contains_key(image) => {
                let b = values[image];
                if b.format.bytes < 4 || b.format.swap_red_blue { return Err("texel buffer format does not support stores".into()); }
                let ptr = address(&mut out, b, *coordinate, &mut fresh);
                let value = if !matches!(b.format.encoding, Encoding::Direct) {
                    PackedCode { out: &mut out, declarations: &mut declarations, literals: &mut literals,
                        fresh: &mut fresh, uint, glsl: glsl_id }.pack(b, *value)?
                } else { match b.components {
                    1 => { let id = fresh(); emit(&mut out, CompositeExtract, &[b.scalar, id, *value, 0]); id }
                    2 => { let id = fresh(); emit(&mut out, VectorShuffle, &[b.element, id, *value, *value, 0, 1]); id }
                    _ => *value,
                } };
                emit(&mut out, Store, &[ptr, value]);
            }
            (Some(ImageQuerySize), &[ty, id, image]) if values.contains_key(&image) => {
                let length = if ty == uint { id } else { fresh() };
                let b = values[&image];
                if b.extent != 0 { emit(&mut out, CopyObject, &[uint, length, b.extent]); }
                else { emit(&mut out, ArrayLength, &[uint, length, b.variable, 0]); }
                if length != id { emit(&mut out, Bitcast, &[ty, id, length]); }
            }
            _ => out.extend_from_slice(w),
        }
    }
    out.splice(first_function..first_function, declarations);
    out[3] = bound;
    Ok(Some(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_dynamic_texel_index_selects_the_same_buffer_for_load_and_store() {
        use Op::*;
        let mut words = vec![0x0723_0203, 0x0001_0000, 0, 33, 0];
        let instructions: &[(Op, &[u32])] = &[
            (Capability, &[1]), (Capability, &[47]), (MemoryModel, &[0, 1]),
            (EntryPoint, &[5, 1, 0x6e69616d, 0, 20]), (ExecutionMode, &[1, 17, 2, 1, 1]),
            (Decorate, &[16, 34, 0]), (Decorate, &[16, 33, 0]), (Decorate, &[20, 11, 29]),
            (TypeVoid, &[2]), (TypeFunction, &[3, 2]), (TypeBool, &[4]), (TypeInt, &[6, 32, 0]),
            (TypeFloat, &[7, 32]), (TypeVector, &[8, 7, 4]), (TypeImage, &[9, 7, 5, 0, 0, 0, 2, 1]),
            (Constant, &[6, 11, 2]), (Constant, &[6, 12, 0]), (Constant, &[6, 15, 1]), (TypeArray, &[10, 9, 11]),
            (TypePointer, &[13, 0, 10]), (TypePointer, &[14, 0, 9]), (TypePointer, &[18, 1, 6]),
            (Variable, &[13, 16, 0]), (Variable, &[18, 20, 1]),
            (Function, &[2, 1, 0, 3]), (Label, &[21]), (Branch, &[26]),
            (Label, &[26]), (Phi, &[6, 29, 12, 21, 30, 27]), (Load, &[6, 22, 20]),
            (AccessChain, &[14, 23, 16, 22]), (Load, &[9, 24, 23]),
            (ImageRead, &[8, 25, 24, 29]), (ImageWrite, &[24, 29, 25]), (ULessThan, &[4, 32, 29, 11]),
            (LoopMerge, &[28, 27, 0]), (BranchConditional, &[32, 27, 28]),
            (Label, &[27]), (IAdd, &[6, 30, 29, 15]), (Branch, &[26]), (Label, &[28]), (Return, &[]), (FunctionEnd, &[]),
        ];
        for &(op, args) in instructions { emit(&mut words, op, args); }
        let output = specialize(&words, &[(0, 0, 109, 0), (0, crate::blockarrays::ELEMENT_BINDING + 1, 109, 0)])
            .unwrap().unwrap();
        let bytes: Vec<_> = output.iter().flat_map(|word| word.to_le_bytes()).collect();
        let result = crate::translate(&bytes, &crate::Options {
            immediates_group: 3, immediates_binding: 998, keep_coordinate_space: true, storage_uniforms: Vec::new(),
            drop_frag_depth: false, reverse_depth: false, gl_depth: false, int_wraps: Vec::new(),
        }).unwrap();
        for expected in ["@binding(0)", "@binding(302)", "loop", "switch"] {
            assert!(result.contains(expected), "missing {expected} in {result}");
        }
    }
}
