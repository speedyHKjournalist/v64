//! Guard integer-coordinate image accesses before performing the memory access.
//! Sampling with normalized coordinates continues to use sampler addressing.

use std::{borrow::Cow, collections::BTreeMap};
use spirv::{Dim, Op};

fn emit(out: &mut Vec<u32>, op: Op, operands: &[u32]) {
    out.push(((operands.len() as u32 + 1) << 16) | op as u32);
    out.extend_from_slice(operands);
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Index {
    Level,
    Sample,
}

#[derive(PartialEq, Eq, PartialOrd, Ord)]
struct Access {
    image: u32,
    global: Option<u32>,
    coordinate: u32,
    components: usize,
    index: Option<(Index, u32)>,
    texel: u32,
    operation: u32,
    operands: u32,
}

struct Builder {
    bound: u32,
    declarations: Vec<u32>,
    helpers: Vec<u32>,
    void: u32,
    uint: u32,
    boolean: u32,
    vectors: BTreeMap<(u32, usize), u32>,
    signatures: BTreeMap<Vec<u32>, u32>,
    zeroes: BTreeMap<u32, u32>,
}

impl Builder {
    fn fresh(&mut self) -> u32 {
        let id = self.bound;
        self.bound += 1;
        id
    }

    fn define(&mut self, storage: Op, args: &[u32]) -> u32 {
        let id = self.fresh();
        let mut words = vec![id];
        words.extend(args);
        emit(&mut self.declarations, storage, &words);
        id
    }

    fn vector(&mut self, component: u32, count: usize) -> u32 {
        if count == 1 { return component; }
        if let Some(&ty) = self.vectors.get(&(component, count)) { return ty; }
        let ty = self.define(Op::TypeVector, &[component, count as u32]);
        self.vectors.insert((component, count), ty);
        ty
    }

    fn value(&mut self, op: Op, ty: u32, args: &[u32]) -> u32 {
        let id = self.fresh();
        let mut words = vec![ty, id];
        words.extend(args);
        emit(&mut self.helpers, op, &words);
        id
    }

    fn label(&mut self, id: u32) {
        emit(&mut self.helpers, Op::Label, &[id]);
    }

    fn reject_unless(&mut self, condition: u32, zero: Option<u32>) {
        let good = self.fresh();
        let bad = self.fresh();
        emit(&mut self.helpers, Op::SelectionMerge, &[good, 0]);
        emit(&mut self.helpers, Op::BranchConditional, &[condition, good, bad]);
        self.label(bad);
        if let Some(zero) = zero { emit(&mut self.helpers, Op::ReturnValue, &[zero]); }
        else { emit(&mut self.helpers, Op::Return, &[]); }
        self.label(good);
    }

    fn helper(&mut self, access: &Access) -> u32 {
        use Op::*;
        let write = access.operation == ImageWrite as u32;
        let result = if write { self.void } else { access.texel };
        let mut signature = vec![result];
        if access.global.is_none() { signature.push(access.image); }
        signature.push(access.coordinate);
        if let Some((_, ty)) = access.index { signature.push(ty); }
        if write { signature.push(access.texel); }
        let function_type = match self.signatures.get(&signature) {
            Some(&ty) => ty,
            None => {
                let ty = self.define(TypeFunction, &signature);
                self.signatures.insert(signature.clone(), ty);
                ty
            }
        };
        let zero = if write { None } else {
            Some(match self.zeroes.get(&result) {
                Some(&id) => id,
                None => {
                    let id = self.value_id_for_zero(result);
                    self.zeroes.insert(result, id);
                    id
                }
            })
        };
        let function = self.fresh();
        emit(&mut self.helpers, Function, &[result, function, 0, function_type]);
        let image = access.global.is_none().then(|| self.value(FunctionParameter, access.image, &[]));
        let coordinate = self.value(FunctionParameter, access.coordinate, &[]);
        let index = access.index.map(|(_, ty)| self.value(FunctionParameter, ty, &[]));
        let texel = write.then(|| self.value(FunctionParameter, access.texel, &[]));
        let label = self.fresh();
        self.label(label);
        let image = image.unwrap_or_else(|| self.value(Load, access.image, &[access.global.unwrap()]));

        let mut size_args = vec![image];
        let mut query = ImageQuerySize;
        if let (Some(index), Some((kind, ty))) = (index, access.index) {
            let unsigned = if ty == self.uint { index } else { self.value(Bitcast, self.uint, &[index]) };
            let count = self.value(match kind { Index::Level => ImageQueryLevels, Index::Sample => ImageQuerySamples }, self.uint, &[image]);
            let valid = self.value(ULessThan, self.boolean, &[unsigned, count]);
            self.reject_unless(valid, zero);
            if kind == Index::Level {
                query = ImageQuerySizeLod;
                size_args.push(index);
            }
        }
        let unsigned_type = self.vector(self.uint, access.components);
        let comparisons = self.vector(self.boolean, access.components);
        let limit = self.value(query, unsigned_type, &size_args);
        let unsigned = if unsigned_type == access.coordinate { coordinate } else { self.value(Bitcast, unsigned_type, &[coordinate]) };
        let valid = self.value(ULessThan, comparisons, &[unsigned, limit]);
        let valid = if access.components == 1 { valid } else { self.value(All, self.boolean, &[valid]) };
        self.reject_unless(valid, zero);

        let mut args = vec![image, coordinate];
        args.extend(texel);
        if access.operands != 0 { args.push(access.operands); }
        args.extend(index);
        if write {
            emit(&mut self.helpers, ImageWrite, &args);
            emit(&mut self.helpers, Return, &[]);
        } else {
            let value = self.value(Op::from_u32(access.operation).unwrap(), result, &args);
            emit(&mut self.helpers, ReturnValue, &[value]);
        }
        emit(&mut self.helpers, FunctionEnd, &[]);
        function
    }

    fn value_id_for_zero(&mut self, ty: u32) -> u32 {
        let id = self.fresh();
        emit(&mut self.declarations, Op::ConstantNull, &[ty, id]);
        id
    }
}

pub(super) fn lower(words: &[u32]) -> Result<Cow<'_, [u32]>, &'static str> {
    use Op::*;
    let mut instructions = Vec::new();
    let mut rest = words.get(5..).ok_or("invalid image guard module")?;
    while let Some(&head) = rest.first() {
        let count = (head >> 16) as usize;
        if count == 0 || count > rest.len() { return Err("invalid image guard instruction"); }
        let (raw, tail) = rest.split_at(count);
        instructions.push((Op::from_u32(head & 0xffff), &raw[1..], raw));
        rest = tail;
    }
    let first = instructions.iter().position(|i| i.0 == Some(Function)).ok_or("missing image guard function")?;
    let types: BTreeMap<_, _> = instructions[..first].iter().filter_map(|&(op, a, _)| {
        let op = op?;
        (19..=39).contains(&(op as u32)).then(|| (a[0], (op, &a[1..])))
    }).collect();
    let values: BTreeMap<_, _> = instructions.iter().filter_map(|&(op, a, _)| {
        let ty = a.first()?;
        (types.contains_key(ty) && !op.is_some_and(|o| (19..=39).contains(&(o as u32))))
            .then(|| a.get(1).map(|&id| (id, *ty))).flatten()
    }).collect();
    let globals: std::collections::BTreeSet<u32> = instructions[..first].iter().filter_map(|&(op, a, _)| {
        match (op, a) {
            (Some(Variable), &[_, id, storage, ..]) if storage == spirv::StorageClass::UniformConstant as u32 => Some(id),
            _ => None,
        }
    }).collect();
    let global_loads: BTreeMap<u32, u32> = instructions[first..].iter().filter_map(|&(op, a, _)| {
        match (op, a) {
            (Some(Load), &[_, result, source, ..]) if globals.contains(&source) => Some((result, source)),
            _ => None,
        }
    }).collect();
    let mut b = Builder { bound: words[3], declarations: Vec::new(), helpers: Vec::new(), void: 0, uint: 0, boolean: 0,
        vectors: BTreeMap::new(), signatures: BTreeMap::new(), zeroes: BTreeMap::new() };
    for (&id, &(op, a)) in &types {
        match (op, a) {
            (TypeInt, &[32, 0]) => b.uint = id,
            (TypeBool, []) => b.boolean = id,
            (TypeVoid, []) => b.void = id,
            (TypeVector, &[component, count]) => { b.vectors.insert((component, count as usize), id); }
            (TypeFunction, sig) => { b.signatures.insert(sig.to_vec(), id); }
            _ => {}
        }
    }
    let mut body = Vec::new();
    let mut helpers = BTreeMap::new();
    for &(op, a, raw) in &instructions[first..] {
        let (texel, result, image, coordinate, payload, trailing) = match (op, a) {
            (Some(ImageFetch | ImageRead), &[ty, result, image, coordinate, ref trailing @ ..]) =>
                (ty, result, image, coordinate, None, trailing),
            (Some(ImageWrite), &[image, coordinate, texel, ref trailing @ ..]) =>
                (*values.get(&texel).ok_or("missing image store value type")?, 0, image, coordinate, Some(texel), trailing),
            _ => { body.extend_from_slice(raw); continue; }
        };
        let image_type = *values.get(&image).ok_or("missing image access type")?;
        let coordinate_type = *values.get(&coordinate).ok_or("missing image coordinate type")?;
        let Some((TypeImage, &[_, dim, _, array, multi, mode, ..])) = types.get(&image_type) else {
            return Err("unsupported image access resource");
        };
        let spatial = match Dim::from_u32(dim) {
            Some(Dim::Dim1D) => 1,
            Some(Dim::Dim2D) => 2,
            Some(Dim::Dim3D) => 3,
            // Buffer, subpass and cube texels have independent address rules.
            _ => { body.extend_from_slice(raw); continue; }
        };
        let components = spatial + array as usize;
        let (component, count) = match types.get(&coordinate_type) {
            Some((TypeVector, &[component, count])) => (component, count as usize),
            _ => (coordinate_type, 1),
        };
        if components != count || !matches!(types.get(&component), Some((TypeInt, &[32, _]))) {
            return Err("unsupported image guard coordinate shape");
        }
        let (operands, index_id) = trailing.split_first().map_or((0, &[][..]), |(&mask, rest)| (mask, rest));
        let index_kind = match operands & 0x42 {
            0 => None,
            2 if mode == 1 && multi == 0 => Some(Index::Level),
            0x40 if multi != 0 => Some(Index::Sample),
            _ => return Err("unsupported image guard index"),
        };
        if operands & !(0x42 | 0x3000 | 0x4000) != 0 || index_id.len() != usize::from(index_kind.is_some()) ||
            (mode == 1 || multi != 0) && index_kind.is_none() {
            return Err("unsupported image guard operands");
        }
        let index = if let Some(kind) = index_kind {
            let ty = *values.get(&index_id[0]).ok_or("missing image index type")?;
            if !matches!(types.get(&ty), Some((TypeInt, &[32, _]))) { return Err("unsupported image guard index type"); }
            Some((kind, ty))
        } else { None };
        // Naga validates storage image accesses against a global resource's
        // access mode, so keep its original binding inside the helper.
        let global = if mode == 2 { Some(*global_loads.get(&image).ok_or("storage image guard requires a global binding")?) }
            else { None };
        if b.uint == 0 { b.uint = b.define(TypeInt, &[32, 0]); }
        if b.boolean == 0 { b.boolean = b.define(TypeBool, &[]); }
        let key = Access { image: image_type, global, coordinate: coordinate_type, components, index, texel,
            operation: op.unwrap() as u32, operands };
        let function = *helpers.entry(key).or_insert_with_key(|key| b.helper(key));
        let (ty, result) = if result == 0 { (b.void, b.fresh()) } else { (texel, result) };
        let mut call = vec![ty, result, function];
        if global.is_none() { call.push(image); }
        call.push(coordinate);
        call.extend(index_id);
        call.extend(payload);
        emit(&mut body, FunctionCall, &call);
    }
    if helpers.is_empty() { return Ok(Cow::Borrowed(words)); }
    let mut output = words[..5].to_vec();
    output[3] = b.bound;
    if !instructions.iter().any(|&(op, a, _)| op == Some(Op::Capability) && a == [spirv::Capability::ImageQuery as u32]) {
        emit(&mut output, Op::Capability, &[spirv::Capability::ImageQuery as u32]);
    }
    for &(_, _, raw) in &instructions[..first] { output.extend_from_slice(raw); }
    output.extend(b.declarations);
    output.extend(b.helpers);
    output.extend(body);
    Ok(Cow::Owned(output))
}
