//! Preserve narrow integer values in graphics shaders with ordinary WGSL
//! integer operations. Buffer layouts stay intact. Scalar and vector 16-bit
//! shader inputs and outputs use 32-bit lanes in the host interface.

use super::float_controls2::emit;
use spirv::{Capability, Decoration, GlslStd450Op, Op::{self, *}, StorageClass};
use std::{borrow::Cow, collections::{BTreeMap, BTreeSet}, string::String};

#[derive(Clone, Copy)]
struct Integer {
    scalar: u32,
    bits: u32,
    signed: bool,
    lanes: u32,
}

impl Integer {
    fn narrow(self) -> bool { self.bits < 32 }

    fn literal(self, bits: u32) -> u32 {
        let shift = 32 - self.bits;
        if self.signed { (((bits << shift) as i32) >> shift) as u32 }
        else { (bits << shift) >> shift }
    }
}

struct Values {
    next: u32,
    word: Option<u32>,
    constants: BTreeMap<(u32, u32), u32>,
    declarations: Vec<u32>,
}

impl Values {
    fn fresh(&mut self) -> u32 {
        let id = self.next;
        self.next += 1;
        id
    }

    fn instruction(&mut self, out: &mut Vec<u32>, op: Op, ty: u32, args: &[u32]) -> u32 {
        let id = self.fresh();
        let mut words = vec![ty, id];
        words.extend_from_slice(args);
        emit(out, op, &words);
        id
    }

    fn constant(&mut self, ty: u32, shape: Integer, value: u32) -> u32 {
        if let Some(&id) = self.constants.get(&(ty, value)) { return id; }
        let id = if shape.lanes == 1 {
            let id = self.fresh();
            emit(&mut self.declarations, Constant, &[ty, id, value]);
            id
        } else {
            let element = self.constant(shape.scalar, Integer { lanes: 1, ..shape }, value);
            let id = self.fresh();
            let mut args = vec![ty, id];
            args.resize(2 + shape.lanes as usize, element);
            emit(&mut self.declarations, ConstantComposite, &args);
            id
        };
        self.constants.insert((ty, value), id);
        id
    }

    fn normalize(&mut self, body: &mut Vec<u32>, ty: u32, shape: Integer, value: u32, signed: bool) -> u32 {
        if !shape.narrow() { return value; }
        if signed && !shape.signed {
            // WGSL selects logical shift for a u32 operand. Extend the
            // sign with unsigned arithmetic before a signed conversion.
            let sign = self.constant(ty, shape, 1 << (shape.bits - 1));
            let biased = self.instruction(body, BitwiseXor, ty, &[value, sign]);
            self.instruction(body, ISub, ty, &[biased, sign])
        } else if signed {
            // A left shift of a negative constant can overflow during WGSL
            // constant evaluation. Bias the masked low bits instead.
            let low = self.normalize(body, ty, shape, value, false);
            let sign = self.constant(ty, shape, 1 << (shape.bits - 1));
            let biased = self.instruction(body, BitwiseXor, ty, &[low, sign]);
            self.instruction(body, ISub, ty, &[biased, sign])
        } else {
            let mask = self.constant(ty, shape, (1 << shape.bits) - 1);
            self.instruction(body, BitwiseAnd, ty, &[value, mask])
        }
    }

    fn bitcast(&mut self, body: &mut Vec<u32>, dst: u32, into: Integer, src: u32, from: Integer) -> Result<u32, String> {
        if from.bits * from.lanes != into.bits * into.lanes {
            return Err("narrow integer bitcast requires the same total bit width".into());
        }
        let word = if let Some(word) = self.word { word } else {
            let word = self.fresh();
            emit(&mut self.declarations, TypeInt, &[word, 32, 0]);
            self.word = Some(word);
            word
        };
        let scalar = Integer { scalar: word, bits: 32, signed: false, lanes: 1 };
        let mut source = Vec::new();
        for lane in 0..from.lanes {
            let component = if from.lanes == 1 { src } else {
                self.instruction(body, CompositeExtract, from.scalar, &[src, lane])
            };
            let bits = self.instruction(body, Bitcast, word, &[component]);
            source.push(self.normalize(body, word, Integer { bits: from.bits, ..scalar }, bits, false));
        }
        // SPIR-V packs the first vector component in the least significant bits.
        let mut target = Vec::new();
        for lane in 0..into.lanes {
            let start = lane * into.bits;
            let mut bits = source[(start / from.bits) as usize];
            if from.bits < into.bits {
                for shift in (from.bits..into.bits).step_by(from.bits as usize) {
                    let part = source[((start + shift) / from.bits) as usize];
                    let shift = self.constant(word, scalar, shift);
                    let part = self.instruction(body, ShiftLeftLogical, word, &[part, shift]);
                    bits = self.instruction(body, BitwiseOr, word, &[bits, part]);
                }
            } else if start % from.bits != 0 {
                let shift = self.constant(word, scalar, start % from.bits);
                bits = self.instruction(body, ShiftRightLogical, word, &[bits, shift]);
            }
            let value = self.instruction(body, Bitcast, into.scalar, &[bits]);
            let shape = Integer { lanes: 1, ..into };
            target.push(self.normalize(body, into.scalar, shape, value, into.signed));
        }
        Ok(if into.lanes == 1 { target[0] } else { self.instruction(body, CompositeConstruct, dst, &target) })
    }
}

pub(super) fn lower(words: &[u32]) -> Result<Cow<'_, [u32]>, String> {
    let mut rest = words.get(5..).ok_or("missing SPIR-V header")?;
    let type_int = (4 << 16) | TypeInt as u32;
    if !rest.windows(4).any(|inst| inst[0] == type_int && matches!(inst[2], 8 | 16)) {
        return Ok(Cow::Borrowed(words));
    }
    let mut insts = Vec::new();
    while let Some(&header) = rest.first() {
        let len = (header >> 16) as usize;
        if len == 0 || len > rest.len() { return Err("invalid SPIR-V instruction in integer lowering".into()); }
        let (raw, tail) = rest.split_at(len);
        insts.push((Op::from_u32(header & 0xffff), &raw[1..], raw));
        rest = tail;
    }
    let explicit_workgroup_layout = insts.iter().any(|&(op, args, _)| op == Some(Capability) &&
        args.first().is_some_and(|&cap| cap == Capability::WorkgroupMemoryExplicitLayoutKHR as u32));
    let mut integers = BTreeMap::<u32, Integer>::new();
    // Only bitcasts may reinterpret a float as a word. Do not admit float
    // operands into the arithmetic or integer-conversion paths.
    let mut floats = BTreeMap::<u32, Integer>::new();
    let mut pointees = BTreeMap::new();
    let mut narrow = BTreeSet::new();
    let mut glsl = BTreeSet::new();
    for &(op, args, _) in &insts {
        match (op, args) {
            (Some(ExtInstImport), [id, name @ ..]) if name.iter().flat_map(|word| word.to_le_bytes())
                .take_while(|&byte| byte != 0).eq(b"GLSL.std.450".iter().copied()) => { glsl.insert(*id); },
            (Some(TypeFloat), &[id, 32]) => {
                floats.insert(id, Integer { scalar: id, bits: 32, signed: false, lanes: 1 });
            },
            (Some(TypeVector), &[id, component, lanes]) if floats.contains_key(&component) => {
                floats.insert(id, Integer { lanes, ..floats[&component] });
            },
            (Some(TypeInt), &[id, bits @ (8 | 16 | 32), signed]) => {
                integers.insert(id, Integer { scalar: id, bits, signed: signed != 0, lanes: 1 });
                if bits < 32 { narrow.insert(id); }
            },
            (Some(TypeVector), &[id, component, lanes]) if integers.contains_key(&component) => {
                integers.insert(id, Integer { lanes, ..integers[&component] });
                if narrow.contains(&component) { narrow.insert(id); }
            },
            (Some(TypeArray | TypeRuntimeArray), &[id, element, ..]) if narrow.contains(&element) => {
                narrow.insert(id);
            },
            (Some(TypePointer), &[id, _, element]) if narrow.contains(&element) => {
                narrow.insert(id);
                pointees.insert(id, element);
            },
            (Some(TypeStruct), [id, members @ ..]) if members.iter().any(|ty| narrow.contains(ty)) => {
                narrow.insert(*id);
            },
            (Some(Variable), &[ty, _, class, ..]) if narrow.contains(&ty) => match StorageClass::from_u32(class) {
                Some(StorageClass::Private | StorageClass::Function) => (),
                Some(StorageClass::Workgroup) if !explicit_workgroup_layout => (),
                Some(StorageClass::Input | StorageClass::Output) if pointees.get(&ty).and_then(|ty| integers.get(ty))
                    .is_some_and(|shape| shape.bits == 16) => (),
                _ => return Ok(Cow::Borrowed(words)),
            },
            _ => (),
        }
    }
    if narrow.is_empty() { return Ok(Cow::Borrowed(words)); }

    let mut in_function = false;
    let types: BTreeMap<_, _> = insts.iter().filter_map(|&(op, args, _)| {
        in_function |= op == Some(Function);
        let [ty, id, ..] = args else { return None; };
        ((integers.contains_key(ty) || floats.contains_key(ty)) && (in_function || matches!(op, Some(Undef | Constant |
            ConstantComposite | ConstantNull | SpecConstant | SpecConstantComposite | SpecConstantOp))))
            .then_some((*id, *ty))
    }).collect();
    let word = integers.values().find(|ty| ty.bits == 32 && !ty.signed && ty.lanes == 1).map(|ty| ty.scalar);
    let mut values = Values { next: words[3], word, constants: BTreeMap::new(), declarations: Vec::new() };
    let mut globals = words[..5].to_vec();
    let mut body = Vec::new();
    let mut in_function = false;
    for (op, args, raw) in insts {
        in_function |= op == Some(Function);
        let out = if in_function { &mut body } else { &mut globals };
        match (op, args) {
            (Some(Capability), [cap]) if matches!(Capability::from_u32(*cap), Some(Capability::Int8 | Capability::Int16 |
                Capability::StorageBuffer8BitAccess | Capability::UniformAndStorageBuffer8BitAccess |
                Capability::StoragePushConstant8)) => (),
            (Some(Extension), name) if name.iter().flat_map(|w| w.to_le_bytes()).take_while(|&b| b != 0)
                .eq(b"SPV_KHR_8bit_storage".iter().copied()) => (),
            // The only remaining aggregates with widened integers are local
            // values. Their old Vulkan byte layout applies to the raw buffer accessors.
            (Some(Decorate), [ty, kind, ..]) if narrow.contains(ty) &&
                matches!(Decoration::from_u32(*kind), Some(Decoration::ArrayStride | Decoration::Block | Decoration::BufferBlock)) => (),
            (Some(MemberDecorate), [ty, _, kind, ..]) if narrow.contains(ty) && *kind == Decoration::Offset as u32 => (),
            (Some(TypeInt), [id, 8 | 16, signed]) => emit(out, TypeInt, &[*id, 32, *signed]),
            (Some(Constant | SpecConstant), [ty, id, bits]) if integers.get(ty).is_some_and(|shape| shape.narrow()) =>
                emit(out, op.unwrap(), &[*ty, *id, integers[ty].literal(*bits)]),
            (Some(ExtInst), [ty, id, set, op, operands @ ..]) if glsl.contains(set) &&
                integers.get(ty).is_some_and(|shape| shape.narrow()) && matches!(GlslStd450Op::from_u32(*op),
                    Some(GlslStd450Op::SAbs | GlslStd450Op::SSign | GlslStd450Op::SMin | GlslStd450Op::UMin |
                        GlslStd450Op::SMax | GlslStd450Op::UMax | GlslStd450Op::SClamp | GlslStd450Op::UClamp)) =>
            {
                let shape = integers[ty];
                let mut inputs = vec![*set, *op];
                inputs.extend_from_slice(operands);
                let result = values.instruction(out, ExtInst, *ty, &inputs);
                let result = values.normalize(out, *ty, shape, result, shape.signed);
                emit(out, CopyObject, &[*ty, *id, result]);
            },
            (Some(op @ (SLessThan | SLessThanEqual | SGreaterThan | SGreaterThanEqual)), [ty, id, a, b])
                if types.get(a).and_then(|t| integers.get(t)).is_some_and(|shape| shape.narrow() && !shape.signed) =>
            {
                // Flipping the sign bit maps signed ordering to unsigned ordering.
                let source = types[a];
                let shape = integers[&source];
                let sign = values.constant(source, shape, 1 << (shape.bits - 1));
                let a = values.instruction(out, BitwiseXor, source, &[*a, sign]);
                let b = values.instruction(out, BitwiseXor, source, &[*b, sign]);
                let compare = match op {
                    SLessThan => ULessThan, SLessThanEqual => ULessThanEqual,
                    SGreaterThan => UGreaterThan, _ => UGreaterThanEqual,
                };
                emit(out, compare, &[*ty, *id, a, b]);
            },
            (Some(op @ (SMulExtended | UMulExtended)), [pair, id, a, b])
                if types.get(a).and_then(|ty| integers.get(ty)).is_some_and(|shape| shape.narrow()) =>
            {
                // A widened lane holds both halves of the original product.
                // Extract each half before normalizing to its declared type.
                let ty = types[a];
                let shape = integers[&ty];
                let signed = op == SMulExtended;
                let lhs = values.normalize(out, ty, shape, *a, signed);
                let rhs = values.normalize(out, ty, shape, *b, signed);
                let product = values.instruction(out, IMul, ty, &[lhs, rhs]);
                let shift = values.constant(ty, shape, shape.bits);
                let upper = values.instruction(out, ShiftRightLogical, ty, &[product, shift]);
                let low = values.normalize(out, ty, shape, product, shape.signed);
                let high = values.normalize(out, ty, shape, upper, shape.signed);
                emit(out, CompositeConstruct, &[*pair, *id, low, high]);
            },
            (Some(ShiftRightArithmetic), [ty, id, value, shift])
                if integers.get(ty).is_some_and(|shape| shape.narrow() && !shape.signed) =>
            {
                let shape = integers[ty];
                let sign = values.constant(*ty, shape, 1 << (shape.bits - 1));
                let biased = values.instruction(out, BitwiseXor, *ty, &[*value, sign]);
                let high = values.instruction(out, ShiftRightLogical, *ty, &[biased, *shift]);
                let bias = values.instruction(out, ShiftRightLogical, *ty, &[sign, *shift]);
                let shifted = values.instruction(out, ISub, *ty, &[high, bias]);
                let result = values.normalize(out, *ty, shape, shifted, false);
                emit(out, CopyObject, &[*ty, *id, result]);
            },
            (Some(op @ (SConvert | UConvert)), [ty, id, src])
                if integers.get(ty).is_some_and(|shape| shape.narrow()) ||
                    types.get(src).and_then(|ty| integers.get(ty)).is_some_and(|src| src.narrow()) =>
            {
                let src_ty = *types.get(src).ok_or("unsupported narrow integer conversion source")?;
                let from = *integers.get(&src_ty).ok_or("noninteger narrow conversion source")?;
                let target = *integers.get(ty).ok_or("unsupported narrow integer conversion destination")?;
                let signed = op == SConvert;
                let from_value = if signed == from.signed { *src } else { values.normalize(out, src_ty, from, *src, signed) };
                let wide = values.instruction(out, Bitcast, *ty, &[from_value]);
                let value = values.normalize(out, *ty, target, wide, target.signed);
                emit(out, CopyObject, &[*ty, *id, value]);
            },
            (Some(Bitcast), [ty, id, src]) if narrow.contains(ty) ||
                types.get(src).is_some_and(|ty| narrow.contains(ty)) =>
            {
                let into = *integers.get(ty).or_else(|| floats.get(ty)).ok_or("unsupported narrow bitcast result")?;
                let from = *types.get(src).and_then(|ty| integers.get(ty).or_else(|| floats.get(ty))).ok_or("unsupported narrow bitcast source")?;
                let value = values.bitcast(out, *ty, into, *src, from)?;
                emit(out, CopyObject, &[*ty, *id, value]);
            },
            (Some(op @ (BitCount | BitReverse)), [ty, id, src])
                if narrow.contains(ty) || types.get(src).is_some_and(|ty| narrow.contains(ty)) =>
            {
                let source = *types.get(src).ok_or("missing bit operand type")?;
                let from = *integers.get(&source).ok_or("noninteger bit operand")?;
                let into = *integers.get(ty).ok_or("noninteger bit result")?;
                if from.lanes != into.lanes || op == BitReverse && from.bits != into.bits {
                    return Err("bit operation shape mismatch".into());
                }
                let raw = values.normalize(out, source, from, *src, false);
                let mut bits = values.instruction(out, op, source, &[raw]);
                if op == BitReverse && from.narrow() {
                    let shift = values.constant(source, from, 32 - from.bits);
                    bits = values.instruction(out, ShiftRightLogical, source, &[bits, shift]);
                }
                let wide = values.instruction(out, Bitcast, *ty, &[bits]);
                let value = values.normalize(out, *ty, into, wide, into.signed);
                emit(out, CopyObject, &[*ty, *id, value]);
            },
            (Some(op @ (IAdd | ISub | IMul | SDiv | UDiv | SRem | SMod | UMod | SNegate |
                ShiftLeftLogical | ShiftRightLogical | ShiftRightArithmetic | BitwiseOr | BitwiseXor |
                BitwiseAnd | Not | ConvertFToS | ConvertFToU)),
                [ty, id, operands @ ..]) if integers.get(ty).is_some_and(|shape| shape.narrow()) =>
            {
                let shape = integers[ty];
                let mut operands = operands.to_vec();
                if matches!(op, ShiftRightLogical | ShiftRightArithmetic) {
                    operands[0] = values.normalize(out, *ty, shape, operands[0], op == ShiftRightArithmetic);
                }
                let result = values.instruction(out, op, *ty, &operands);
                let result = values.normalize(out, *ty, shape, result, shape.signed);
                emit(out, CopyObject, &[*ty, *id, result]);
            },
            (Some(op), [ty, _, ..]) if in_function && integers.get(ty).is_some_and(|shape| shape.narrow()) &&
                !matches!(op, Function | FunctionParameter | FunctionCall | Load | CopyObject |
                    CompositeConstruct | CompositeExtract | CompositeInsert | VectorShuffle |
                    VectorExtractDynamic | VectorInsertDynamic | Select | Phi) =>
                return Err(format!("unsupported narrow integer graphics instruction Op{op:?}")),
            _ => out.extend_from_slice(raw),
        }
    }
    globals[3] = values.next;
    globals.extend(values.declarations);
    globals.extend(body);
    Ok(Cow::Owned(globals))
}
