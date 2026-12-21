//! Lower compute access to single-sampled R32 storage images to an atomic
//! storage buffer. The renderer supplies the byte layout of each bound view.

use std::collections::{BTreeMap, BTreeSet};
use spirv::{Decoration, Dim, ImageFormat, Op, StorageClass};

use Op::*;

fn emit(out: &mut Vec<u32>, op: Op, words: &[u32]) {
    out.push(((words.len() as u32 + 1) << 16) | op as u32);
    out.extend_from_slice(words);
}

struct Code {
    bound: u32,
    declarations: Vec<u32>,
    literals: BTreeMap<(u32, u32), u32>,
    uint: u32,
    boolean: u32,
}

impl Code {
    fn id(&mut self) -> u32 {
        let id = self.bound;
        self.bound += 1;
        id
    }

    fn value(&mut self, out: &mut Vec<u32>, op: Op, ty: u32, args: &[u32]) -> u32 {
        let id = self.id();
        emit(out, op, &[&[ty, id], args].concat());
        id
    }

    fn literal(&mut self, ty: u32, value: u32) -> u32 {
        if let Some(&id) = self.literals.get(&(ty, value)) { return id; }
        let id = self.id();
        emit(&mut self.declarations, Constant, &[ty, id, value]);
        self.literals.insert((ty, value), id);
        id
    }

    fn uint(&mut self, value: u32) -> u32 { self.literal(self.uint, value) }
}

#[derive(Clone, Copy)]
struct ImageType {
    scalar: u32,
    signed: bool,
    dim: Dim,
    array: bool,
}

impl ImageType {
    fn axes(self) -> &'static [usize] {
        match (self.dim, self.array) {
            (Dim::Dim1D, false) => &[0],
            (Dim::Dim1D, true) => &[0, 2],
            (Dim::Dim2D, false) => &[0, 1],
            _ => &[0, 1, 2],
        }
    }
}

#[derive(Clone, Copy)]
struct View {
    ty: ImageType,
    size: [u32; 3],
    row: u32,
    base: u32,
    sink: u32,
    buffer: u32,
    pointer: u32,
}

impl View {
    fn address(self, code: &mut Code, out: &mut Vec<u32>, coord: u32, scalar: u32) -> (u32, u32, u32) {
        let row = self.row;
        let mut index = code.uint(self.base);
        let mut valid = None;
        for (lane, &axis) in self.ty.axes().iter().enumerate() {
            let component = if self.ty.axes().len() == 1 { coord }
                else { code.value(out, CompositeExtract, scalar, &[coord, lane as u32]) };
            let component = if scalar == code.uint { component }
                else { code.value(out, Bitcast, code.uint, &[component]) };
            let extent = code.uint(self.size[axis]);
            let inside = code.value(out, ULessThan, code.boolean, &[component, extent]);
            valid = Some(if let Some(prior) = valid {
                code.value(out, LogicalAnd, code.boolean, &[prior, inside])
            } else { inside });
            let stride = [1, row, row * self.size[1]][axis];
            let offset = if stride == 1 { component } else {
                let stride = code.uint(stride);
                code.value(out, IMul, code.uint, &[component, stride])
            };
            index = code.value(out, IAdd, code.uint, &[index, offset]);
        }
        let valid = valid.unwrap();
        let sink = code.uint(self.sink);
        let index = code.value(out, Select, code.uint, &[valid, index, sink]);
        let member = code.uint(0);
        let addr = code.value(out, AccessChain, self.pointer, &[self.buffer, member, index]);
        (addr, valid, index)
    }
}

fn signed_extremum(code: &mut Code, helpers: &mut Vec<u32>, view: View,
    function_type: u32, compare: Op, scope: u32, relaxed: u32) -> u32 {
    let (function, index, operand, entry, head, body, retry, done) =
        (code.id(), code.id(), code.id(), code.id(), code.id(), code.id(), code.id(), code.id());
    let uint = code.uint;
    let signed = view.ty.scalar;
    emit(helpers, Function, &[uint, function, 0, function_type]);
    emit(helpers, FunctionParameter, &[uint, index]);
    emit(helpers, FunctionParameter, &[signed, operand]);
    emit(helpers, Label, &[entry]);
    let member = code.uint(0);
    let ptr = code.value(helpers, AccessChain, view.pointer, &[view.buffer, member, index]);
    let arg_bits = code.value(helpers, Bitcast, uint, &[operand]);
    emit(helpers, Branch, &[head]);
    emit(helpers, Label, &[head]);
    emit(helpers, LoopMerge, &[done, retry, 0]);
    emit(helpers, Branch, &[body]);
    emit(helpers, Label, &[body]);
    let prior = code.value(helpers, AtomicLoad, uint, &[ptr, scope, relaxed]);
    let signed_prior = code.value(helpers, Bitcast, signed, &[prior]);
    let replace = code.value(helpers, compare, code.boolean, &[operand, signed_prior]);
    let replacement = code.value(helpers, Select, uint, &[replace, arg_bits, prior]);
    let observed = code.value(helpers, AtomicCompareExchange, uint, &[ptr, scope, relaxed, relaxed, replacement, prior]);
    let exchanged = code.value(helpers, IEqual, code.boolean, &[observed, prior]);
    emit(helpers, BranchConditional, &[exchanged, done, retry]);
    emit(helpers, Label, &[retry]);
    emit(helpers, Branch, &[head]);
    emit(helpers, Label, &[done]);
    emit(helpers, ReturnValue, &[prior]);
    emit(helpers, FunctionEnd, &[]);
    function
}

/// Each slot is set, binding, VkFormat, width, height, depth or layers, row
/// stride, first texel and a private out-of-bounds word. Offsets are in words.
pub(crate) fn lower(words: &[u32], slots: &[[u32; 9]]) -> Result<Option<Vec<u32>>, std::string::String> {
    let mut instructions = Vec::new();
    let mut at = 5;
    while at < words.len() {
        let end = at + (words[at] >> 16) as usize;
        if end <= at || end > words.len() { return Err("invalid storage-image SPIR-V".into()); }
        instructions.push((Op::from_u32(words[at] & 0xffff), &words[at..end]));
        at = end;
    }
    let first = instructions.iter().position(|(op, _)| *op == Some(Function)).ok_or("missing compute function")?;
    let mut images = BTreeMap::new();
    let mut pointers = BTreeMap::new();
    let mut coords = BTreeMap::new();
    let mut scalars = BTreeMap::new();
    let mut constants = BTreeMap::new();
    let mut bindings = BTreeMap::<u32, [u32; 2]>::new();
    let mut dependencies = BTreeMap::new();
    let mut sample_zero = BTreeSet::new();
    let mut code = Code { bound: words[3], declarations: Vec::new(), literals: BTreeMap::new(), uint: 0, boolean: 0 };
    for &(op, raw) in &instructions[..first] {
        match (op, &raw[1..]) {
            (Some(TypeInt), &[id, 32, sign]) => {
                scalars.insert(id, sign);
                if sign == 0 { code.uint = id; }
            }
            (Some(TypeBool), &[id]) => code.boolean = id,
            (Some(TypeVector), &[id, scalar, _]) if scalars.contains_key(&scalar) => { coords.insert(id, scalar); }
            (Some(TypeImage), &[id, scalar, dim, 0, array, 0, 2, format])
                if matches!(ImageFormat::from_u32(format), Some(ImageFormat::R32i | ImageFormat::R32ui)) =>
            {
                let dim = Dim::from_u32(dim).ok_or("unknown storage image dimension")?;
                if matches!(dim, Dim::Dim1D | Dim::Dim2D | Dim::Dim3D | Dim::DimCube) {
                    images.insert(id, ImageType { scalar, dim, array: array != 0, signed: format == ImageFormat::R32i as u32 });
                }
            }
            (Some(TypePointer), &[id, class, ty]) => { pointers.insert(id, (class, ty)); }
            (Some(Decorate), &[id, 34 | 33, n]) => {
                bindings.entry(id).or_insert([u32::MAX; 2])[(raw[2] == 33) as usize] = n;
            }
            (Some(Constant), &[ty, id, value]) if scalars.contains_key(&ty) => {
                constants.insert(id, (ty, value));
                if value == 0 { sample_zero.insert(id); }
            }
            (Some(ConstantNull), &[ty, id]) if scalars.contains_key(&ty) => { sample_zero.insert(id); }
            _ => (),
        }
    }
    let mut globals = BTreeMap::new();
    for &(op, raw) in &instructions[..first] {
        if let (Some(Variable), &[pointer, id, 0]) = (op, &raw[1..]) {
            if let Some(&(_, ty)) = pointers.get(&pointer) {
                if let Some(image) = images.get(&ty) { globals.insert(id, *image); }
            }
        }
    }
    let mut atomic_images = BTreeSet::new();
    for &(op, raw) in &instructions[first..] {
        match (op, &raw[1..]) {
            (Some(Load | CopyObject), &[_, id, src, ..]) if globals.contains_key(&src) || dependencies.contains_key(&src) => {
                dependencies.insert(id, *dependencies.get(&src).unwrap_or(&src));
            }
            (Some(ImageTexelPointer), &[_, _, src, _, _]) => {
                let global = *dependencies.get(&src).unwrap_or(&src);
                if globals.contains_key(&global) { atomic_images.insert(global); }
            }
            _ => (),
        }
    }
    if code.uint == 0 {
        code.uint = code.id();
        emit(&mut code.declarations, TypeInt, &[code.uint, 32, 0]);
    }
    if code.boolean == 0 {
        code.boolean = code.id();
        emit(&mut code.declarations, TypeBool, &[code.boolean]);
    }
    let modern = words[1] >= 0x0001_0300;
    let storage = if modern { StorageClass::StorageBuffer } else { StorageClass::Uniform } as u32;
    let block = if modern { Decoration::Block } else { Decoration::BufferBlock } as u32;
    let mut decorations = Vec::new();
    let mut buffer = None;
    let mut views = BTreeMap::new();
    for (global, ty) in globals {
        let [group, binding] = bindings.get(&global).copied().ok_or("storage image without descriptor binding")?;
        let format = if ty.signed { 99 } else { 98 };
        let Some(&[_, _, _, width, height, depth, row, base, sink]) =
            slots.iter().find(|s| s[..3] == [group, binding, format]) else {
            if atomic_images.contains(&global) { return Err(format!("invalid R32 atomic image view at {group}:{binding}")); }
            continue;
        };
        let (buffer, pointer) = *buffer.get_or_insert_with(|| {
            let (array, structure, descriptor, pointer) = (code.id(), code.id(), code.id(), code.id());
            emit(&mut code.declarations, TypeRuntimeArray, &[array, code.uint]);
            emit(&mut code.declarations, TypeStruct, &[structure, array]);
            emit(&mut code.declarations, TypePointer, &[descriptor, storage, structure]);
            emit(&mut code.declarations, TypePointer, &[pointer, storage, code.uint]);
            emit(&mut code.declarations, Variable, &[descriptor, global, storage]);
            emit(&mut decorations, Decorate, &[array, Decoration::ArrayStride as u32, 4]);
            emit(&mut decorations, Decorate, &[structure, block]);
            emit(&mut decorations, MemberDecorate, &[structure, 0, Decoration::Offset as u32, 0]);
            (global, pointer)
        });
        views.insert(global, View { ty, size: [width, height, depth], row, base, sink, buffer, pointer });
    }
    if views.is_empty() { return Ok(None); }
    let mut atomic_ptrs = BTreeMap::new();
    let mut types = BTreeMap::new();
    let mut signed_types = BTreeMap::new();
    let mut signed_functions = BTreeMap::new();
    let mut helpers = Vec::new();
    let mut out = words[..5].to_vec();
    let mut annotated = false;
    let mut declaration_at = 0;
    let scope = code.uint(1);
    let relaxed = code.uint(0);
    let image_pointer = |id: &u32| pointers.get(id).is_some_and(|(class, _)| *class == StorageClass::Image as u32);
    let view = |id: &u32| views.get(dependencies.get(id).unwrap_or(id)).copied();
    for (i, (op, raw)) in instructions.into_iter().enumerate() {
        if !annotated && matches!(op, Some(TypeVoid | TypeBool | TypeInt | TypeFloat)) {
            out.append(&mut decorations);
            annotated = true;
        }
        if i == first { declaration_at = out.len(); }
        let args = &raw[1..];
        if let &[ty, id, ..] = args {
            if scalars.contains_key(&ty) || coords.contains_key(&ty) { types.insert(id, ty); }
        }
        match (op, args) {
            (Some(EntryPoint), &[model, function, ref tail @ ..]) if words[1] >= 0x0001_0400 => {
                let name_end = tail.iter().position(|word| word.to_le_bytes().contains(&0)).ok_or("invalid entry name")? + 1;
                let mut words = vec![model, function];
                words.extend_from_slice(&tail[..name_end]);
                let mut seen = BTreeSet::new();
                words.extend(tail[name_end..].iter().map(|&id| views.get(&id).map_or(id, |v| v.buffer)).filter(|id| seen.insert(*id)));
                emit(&mut out, EntryPoint, &words);
            }
            (Some(Name | Decorate), &[id, ..]) if image_pointer(&id) || dependencies.get(&id).is_some_and(|v| views.contains_key(v)) => (),
            (Some(Decorate), &[id, decoration, ..]) if view(&id).is_some_and(|v| v.buffer != id || !matches!(decoration, 33 | 34)) => (),
            (Some(Variable), &[_, id, ..]) if views.contains_key(&id) => (),
            (Some(Load | CopyObject), &[_, id, ..]) if dependencies.get(&id).is_some_and(|v| views.contains_key(v)) => (),
            (Some(TypePointer), &[id, ..]) if image_pointer(&id) => (),
            (Some(ImageTexelPointer), &[_, id, src, coordinate, sample]) => {
                let Some(v) = view(&src) else {
                    return Err("unsupported image atomic pointer in R32 compute shader".into());
                };
                if !sample_zero.contains(&sample) { return Err("storage-image atomics require a single sample".into()); }
                let ty = *types.get(&coordinate).ok_or("unknown image atomic coordinate type")?;
                let (ptr, valid, index) = v.address(&mut code, &mut out, coordinate, coords.get(&ty).copied().unwrap_or(ty));
                atomic_ptrs.insert(id, (v, ptr, valid, index));
            }
            (Some(AtomicStore), &[id, scope, semantics, value]) if atomic_ptrs.contains_key(&id) => {
                let (v, ptr, _, _) = atomic_ptrs[&id];
                let value = if v.ty.scalar == code.uint { value } else { code.value(&mut out, Bitcast, code.uint, &[value]) };
                emit(&mut out, AtomicStore, &[ptr, scope, semantics, value]);
            }
            (Some(op), &[ty, id, ptr, ref rest @ ..]) if (227..=242).contains(&(op as u32)) &&
                atomic_ptrs.contains_key(&ptr) =>
            {
                let (v, pointer, valid, index) = atomic_ptrs[&ptr];
                let value = if matches!(op, AtomicSMin | AtomicSMax) {
                    let [scope, semantics, operand] = *rest else { return Err("invalid signed image extremum".into()); };
                    if constants.get(&semantics).map(|&(_, bits)| bits) != Some(0) {
                        return Err("signed storage image extrema require relaxed memory semantics".into());
                    }
                    let function_type = *signed_types.entry(v.ty.scalar).or_insert_with(|| {
                        let id = code.id();
                        emit(&mut code.declarations, TypeFunction, &[id, code.uint, code.uint, v.ty.scalar]);
                        id
                    });
                    let function = *signed_functions.entry((v.ty.scalar, scope, op as u32)).or_insert_with(|| {
                        let compare = if op == AtomicSMin { SLessThan } else { SGreaterThan };
                        signed_extremum(&mut code, &mut helpers, v, function_type, compare, scope, relaxed)
                    });
                    code.value(&mut out, FunctionCall, code.uint, &[function, index, operand])
                } else {
                    let mut operands = [&[pointer], rest].concat();
                    if ty != code.uint {
                        let values = if op == AtomicCompareExchange { 4 } else { 3 };
                        for value in operands.iter_mut().skip(values) {
                            *value = code.value(&mut out, Bitcast, code.uint, &[*value]);
                        }
                    }
                    code.value(&mut out, op, code.uint, &operands)
                };
                let value = if ty == code.uint { value } else { code.value(&mut out, Bitcast, ty, &[value]) };
                let zero = code.literal(ty, 0);
                emit(&mut out, Select, &[ty, id, valid, value, zero]);
            }
            (Some(ImageRead), &[ty, id, src, coordinate, ..]) if view(&src).is_some() => {
                let v = view(&src).unwrap();
                let ty_coord = *types.get(&coordinate).ok_or("unknown image load coordinate type")?;
                let (ptr, valid, _) = v.address(&mut code, &mut out, coordinate, coords.get(&ty_coord).copied().unwrap_or(ty_coord));
                let r = code.value(&mut out, AtomicLoad, code.uint, &[ptr, scope, relaxed]);
                let r = if v.ty.scalar == code.uint { r } else { code.value(&mut out, Bitcast, v.ty.scalar, &[r]) };
                let zero = code.literal(v.ty.scalar, 0);
                let one = code.literal(v.ty.scalar, 1);
                let r = code.value(&mut out, Select, v.ty.scalar, &[valid, r, zero]);
                let alpha = code.value(&mut out, Select, v.ty.scalar, &[valid, one, zero]);
                emit(&mut out, CompositeConstruct, &[ty, id, r, zero, zero, alpha]);
            }
            (Some(ImageWrite), &[src, coordinate, value, ..]) if view(&src).is_some() => {
                let v = view(&src).unwrap();
                let ty_coord = *types.get(&coordinate).ok_or("unknown image store coordinate type")?;
                let (ptr, _, _) = v.address(&mut code, &mut out, coordinate, coords.get(&ty_coord).copied().unwrap_or(ty_coord));
                let value = code.value(&mut out, CompositeExtract, v.ty.scalar, &[value, 0]);
                let value = if v.ty.scalar == code.uint { value } else { code.value(&mut out, Bitcast, code.uint, &[value]) };
                emit(&mut out, AtomicStore, &[ptr, scope, relaxed, value]);
            }
            (Some(ImageQuerySize), &[ty, id, src]) if view(&src).is_some() => {
                let v = view(&src).unwrap();
                let scalar = coords.get(&ty).copied().unwrap_or(ty);
                let size = v.ty.axes().iter().filter_map(|&axis| {
                    let mut size = v.size[axis];
                    if v.ty.dim == Dim::DimCube && axis == 2 {
                        if !v.ty.array { return None; }
                        size /= 6;
                    }
                    Some(code.literal(scalar, size))
                }).collect::<Vec<_>>();
                emit(&mut out, if size.len() == 1 { CopyObject } else { CompositeConstruct }, &[&[ty, id], &size[..]].concat());
            }
            (Some(op @ (MemoryBarrier | ControlBarrier)), args) => {
                let mut args = args.to_vec();
                let semantics = args.last_mut().ok_or("missing image barrier semantics")?;
                if let Some(&(ty, bits)) = constants.get(semantics) {
                    // Keep texture synchronization for any images that the pipeline
                    // still binds as textures and include the atomic image buffer.
                    if bits & 0x800 != 0 { *semantics = code.literal(ty, bits | 0x40); }
                }
                emit(&mut out, op, &args);
            }
            _ => out.extend_from_slice(raw),
        }
    }
    out.splice(declaration_at..declaration_at, code.declarations);
    out.extend(helpers);
    out[3] = code.bound;
    Ok(Some(out))
}
