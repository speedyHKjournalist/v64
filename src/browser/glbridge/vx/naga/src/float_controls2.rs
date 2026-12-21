//! Preserve IEEE floating-point semantics when
//! translating float-controls shaders to WGSL.

use super::float_arithmetic::{self, Format, Operation};
use spirv::Op;
use std::{
    borrow::Cow,
    collections::{BTreeMap, BTreeSet},
};

pub(super) fn emit(output: &mut Vec<u32>, op: Op, operands: &[u32]) {
    output.push((operands.len() as u32 + 1) << 16 | op as u32);
    output.extend_from_slice(operands);
}

fn string(words: &[u32]) -> impl Iterator<Item = u8> + '_ {
    words
        .iter()
        .flat_map(|word| word.to_le_bytes())
        .take_while(|&byte| byte != 0)
}

fn comparison(op: Op) -> Option<(Op, bool)> {
    use Op::*;
    Some(match op {
        FOrdEqual => (IEqual, false),
        FUnordEqual => (IEqual, true),
        FOrdNotEqual => (INotEqual, false),
        FUnordNotEqual => (INotEqual, true),
        FOrdLessThan => (ULessThan, false),
        FUnordLessThan => (ULessThan, true),
        FOrdLessThanEqual => (ULessThanEqual, false),
        FUnordLessThanEqual => (ULessThanEqual, true),
        FOrdGreaterThan => (UGreaterThan, false),
        FUnordGreaterThan => (UGreaterThan, true),
        FOrdGreaterThanEqual => (UGreaterThanEqual, false),
        FUnordGreaterThanEqual => (UGreaterThanEqual, true),
        _ => return None,
    })
}

// Naga's SPIR-V frontend cannot represent a bitcast that changes both
// component width and vector length. Keep typed calls through validation
// and replace the two bodies with WGSL's f16 packing bitcasts afterwards.
pub(super) struct HalfBitcasts {
    pub(super) encode: (u32, String),
    pub(super) decode: (u32, String),
    pub(super) raw_bits: bool,
}

impl HalfBitcasts {
    pub fn finish(&self, wgsl: &mut String, module: &naga::Module) -> Result<(), String> {
        // Numerical operations only need the half value. Every finite half
        // is exactly representable as f32. Avoid shape-changing bitcasts
        // here because Naga 30 reads them with the source vector width.
        // Explicit SPIR-V bitcasts must also preserve NaN payload bits.
        let (encode, decode) = if self.raw_bits {
            ("bitcast<u32>(vec2<f16>(value, 0.0h))", "bitcast<vec2<f16>>(value).x")
        } else {
            ("pack2x16float(vec2<f32>(f32(value), 0.0))", "f16(unpack2x16float(value).x)")
        };
        for ((_, name), expression) in [(&self.encode, encode), (&self.decode, decode)] {
            if !module
                .functions
                .iter()
                .any(|(_, f)| f.name.as_deref() == Some(name))
            {
                continue;
            }
            let pattern = format!("fn {name}(");
            let start = wgsl
                .find(&pattern)
                .ok_or("missing WGSL f16 bitcast helper")?
                + pattern.len();
            let separator = wgsl[start..]
                .find(':')
                .ok_or("missing f16 bitcast parameter")?
                + start;
            let body = wgsl[separator..]
                .find('{')
                .ok_or("missing f16 bitcast body")?
                + separator
                + 1;
            let end = wgsl[body..]
                .find('}')
                .ok_or("unterminated f16 bitcast body")?
                + body;
            let expression = expression.replace("value", &wgsl[start..separator]);
            wgsl.replace_range(body..end, &format!("\n    return {expression};\n"));
        }
        Ok(())
    }
}

#[derive(Clone, Copy)]
struct Shape {
    original: u32,
    scalar: u32,
    integer: u32,
    uint: u32,
    count: u32,
}

impl Shape {
    fn repack(
        self,
        output: &mut Vec<u32>,
        fresh: &mut dyn FnMut() -> u32,
        helper: Option<u32>,
        encode: bool,
        result: u32,
        value: u32,
    ) {
        let (source, destination, whole) = if encode {
            (self.scalar, self.uint, self.integer)
        } else {
            (self.uint, self.scalar, self.original)
        };
        let Some(helper) = helper else {
            emit(output, Op::Bitcast, &[whole, result, value]);
            return;
        };
        if self.count == 1 {
            emit(
                output,
                Op::FunctionCall,
                &[destination, result, helper, value],
            );
            return;
        }
        let mut constituents = vec![whole, result];
        for lane in 0..self.count {
            let (before, after) = (fresh(), fresh());
            emit(output, Op::CompositeExtract, &[source, before, value, lane]);
            emit(
                output,
                Op::FunctionCall,
                &[destination, after, helper, before],
            );
            constituents.push(after);
        }
        emit(output, Op::CompositeConstruct, &constituents);
    }
}

pub(super) fn lower(words: &[u32]) -> Result<(Cow<'_, [u32]>, Option<HalfBitcasts>), String> {
    lower_with_half(words, false)
}

pub(super) fn lower_with_half(words: &[u32], software: bool) -> Result<(Cow<'_, [u32]>, Option<HalfBitcasts>), String> {
    use Op::*;
    let controls_extension = |op, args| op == Some(Extension) &&
        (string(args).eq(b"SPV_KHR_float_controls2".iter().copied()) ||
         string(args).eq(b"SPV_KHR_float_controls".iter().copied()));
    let mut instructions = Vec::new();
    let mut rest = words.get(5..).ok_or("invalid SPIR-V header")?;
    let mut active = false;
    while let Some(&header) = rest.first() {
        let count = (header >> 16) as usize;
        if count == 0 || count > rest.len() {
            return Err("invalid SPIR-V float-controls instruction".into());
        }
        let (raw, tail) = rest.split_at(count);
        let op = Op::from_u32(header & 0xffff);
        active |= op == Some(Capability)
            && raw.get(1).is_some_and(|&cap| cap == spirv::Capability::FloatControls2 as u32 ||
                cap == spirv::Capability::SignedZeroInfNanPreserve as u32);
        instructions.push((op, &raw[1..], raw));
        rest = tail;
    }
    if let Some(expanded) = super::half_rtz::lower(words, &instructions) {
        let (code, half) = lower_with_half(&expanded, software)?;
        return Ok((Cow::Owned(code.into_owned()), half));
    }
    // Native f16 cannot be bitcast directly to u32. Use the half packing
    // path for classification. GLSL NMin/NMax/NClamp explicitly select
    // the numeric operand when exactly one argument is NaN.
    let classify = instructions.iter().any(|&(op, _, _)| matches!(op, Some(IsNan | IsInf)));
    active |= (software || classify) && instructions.iter().any(|&(op, args, _)| matches!((op, args), (Some(TypeFloat), [_, 16])));
    active |= instructions.iter().any(|&(op, args, _)| matches!((op, args), (Some(ExtInst), [_, _, _, 79..=81, ..])));
    if active {
        if let Some(expanded) = super::float_products::expand(words, &instructions)? {
            let (code, half) = lower_with_half(&expanded, software)?;
            return Ok((Cow::Owned(code.into_owned()), half));
        }
    }
    // WebGPU has no per-operation NoContraction attribute. Round the
    // decorated arithmetic with the existing integer significand helpers.
    // Keeping the other operations native avoids changing unrelated math.
    let precise: BTreeSet<_> = instructions.iter().filter_map(|&(op, args, _)| match (op, args) {
        (Some(Decorate), [id, decoration]) if *decoration == spirv::Decoration::NoContraction as u32 => Some(*id),
        _ => None,
    }).collect();
    let precise_op = |op, args: &[u32]| matches!(op, Some(FMul | FAdd | FSub | VectorTimesScalar))
        && args.get(1).is_some_and(|id| precise.contains(id));
    if !active && !instructions.iter().any(|&(op, args, _)| precise_op(op, args)) {
        if !instructions.iter().any(|&(op, args, _)| controls_extension(op, args)) &&
            !(instructions.iter().any(|&(op, args, _)| matches!((op, args), (Some(TypeFloat), [_, 16]))) &&
                instructions.iter().any(|&(op, args, _)| op == Some(Bitcast) ||
                    matches!((op, args), (Some(ExtInst), [_, _, _, 36 | 52, _])))) {
            return Ok((Cow::Borrowed(words), None));
        }
        let has_half = instructions.iter().any(|&(op, args, _)| matches!((op, args), (Some(TypeFloat), [_, 16])));
        if !has_half {
            // A linked stage can declare the extension without using it.
            let mut trimmed = words[..5].to_vec();
            for (op, args, raw) in instructions {
                if !controls_extension(op, args) { trimmed.extend_from_slice(raw); }
            }
            return Ok((Cow::Owned(trimmed), None));
        }
    }

    let float_types: BTreeMap<_, _> = instructions
        .iter()
        .filter_map(|&(op, args, _)| match (op, args) {
            (Some(TypeFloat), [id, width @ (16 | 32)]) => Some((*id, *width)),
            _ => None,
        })
        .collect();
    let mut lanes = BTreeMap::new();
    for &id in float_types.keys() {
        lanes.insert(id, 1);
    }
    let mut glsl = BTreeSet::new();
    let mut components: BTreeMap<_, _> = float_types.keys().map(|&ty| (ty, ty)).collect();
    let mut integer_components = BTreeMap::new();
    let mut word_types: BTreeSet<_> = float_types
        .iter()
        .filter_map(|(&ty, &width)| (width == 32).then_some(ty))
        .collect();
    let bool_type = instructions.iter().find_map(|&(op, args, _)| {
        if let (Some(TypeBool), [ty]) = (op, args) {
            Some(*ty)
        } else {
            None
        }
    });
    let mut bool_lanes = BTreeMap::new();
    if let Some(ty) = bool_type {
        bool_lanes.insert(ty, 1);
    }
    let mut uint = None;
    for &(op, args, _) in &instructions {
        match (op, args) {
            (Some(TypeFloat), [_, width]) if active && !matches!(width, 16 | 32) => {
                return Err("float controls currently require 16- or 32-bit values".into())
            },
            (Some(TypeVector), [id, component, count]) if float_types.contains_key(component) => {
                lanes.insert(*id, *count);
                components.insert(*id, *component);
            },
            (Some(TypeVector), [id, component, count]) if Some(*component) == bool_type => {
                bool_lanes.insert(*id, *count);
            },
            (Some(TypeInt), [id, 8 | 16, _]) => {
                integer_components.insert(*id, *id);
            },
            (Some(TypeInt), [id, 32, signed]) => {
                integer_components.insert(*id, *id);
                word_types.insert(*id);
                if *signed == 0 {
                    uint = Some(*id);
                }
            },
            (Some(TypeVector), [id, component, _]) if integer_components.contains_key(component) => {
                integer_components.insert(*id, *component);
                if word_types.contains(component) { word_types.insert(*id); }
            },
            (Some(ExtInstImport), [id, name @ ..])
                if string(name).eq(b"GLSL.std.450".iter().copied()) =>
            {
                glsl.insert(*id);
            },
            _ => (),
        }
    }
    if float_types.is_empty() {
        return Err("float controls shader has no supported floating-point types".into());
    }
    let value_types: BTreeMap<_, _> = instructions
        .iter()
        .filter_map(|(op, args, _)| {
            let &[ty, id, ..] = args else {
                return None;
            };
            (!matches!(
                op,
                Some(
                    Name | MemberName
                        | Decorate
                        | DecorateId
                        | MemberDecorate
                        | GroupDecorate
                        | GroupMemberDecorate
                )
            ) && (components.contains_key(&ty) || integer_components.contains_key(&ty) || word_types.contains(&ty)))
            .then_some((*id, *ty))
        })
        .collect();

    let mut bound = words[3];
    let mut fresh = || {
        let id = bound;
        bound += 1;
        id
    };
    let mut declarations = Vec::new();
    let uint = uint.unwrap_or_else(|| {
        let id = fresh();
        emit(&mut declarations, TypeInt, &[id, 32, 0]);
        id
    });
    let mut int_types = BTreeMap::from([(1, uint)]);
    let mut bool_types: BTreeMap<_, _> =
        bool_lanes.iter().map(|(&ty, &count)| (count, ty)).collect();
    for &(op, args, _) in &instructions {
        if let (Some(TypeVector), [id, component, count]) = (op, args) {
            if *component == uint {
                int_types.insert(*count, *id);
            }
        }
    }
    let mut masks = BTreeMap::new();
    let mut arithmetic = Vec::new();
    let mut native_float = float_types.iter().find_map(|(&ty, &width)| (width == 32).then_some(ty));
    let mut arithmetic_constants = BTreeMap::new();
    let mut arithmetic_functions = BTreeMap::new();
    let mut arithmetic_signatures = BTreeMap::new();
    let mut debug_names = Vec::new();
    let mut half = float_types
        .iter()
        .find(|(_, width)| **width == 16)
        .map(|(&scalar, _)| {
            let names: BTreeSet<_> = instructions
                .iter()
                .filter_map(|(op, args, _)| match op {
                    Some(Name) => args.get(1..),
                    Some(MemberName | EntryPoint) => args.get(2..),
                    _ => None,
                })
                .map(|words| string(words).collect::<Vec<_>>())
                .collect();
            let mut stub = |input, target, label: &str| {
                let id = fresh();
                let mut name = format!("vx_half_{id}_{label}");
                while names.contains(name.as_bytes()) {
                    name.push('x');
                }
                let mut debug = vec![id];
                debug.extend(crate::geometry::string_words(&name));
                emit(&mut debug_names, Name, &debug);
                let (signature, zero, argument, block) = (fresh(), fresh(), fresh(), fresh());
                emit(&mut declarations, TypeFunction, &[signature, target, input]);
                emit(&mut declarations, Constant, &[target, zero, 0]);
                emit(&mut arithmetic, Function, &[target, id, 0, signature]);
                emit(&mut arithmetic, FunctionParameter, &[input, argument]);
                emit(&mut arithmetic, Label, &[block]);
                emit(&mut arithmetic, ReturnValue, &[zero]);
                emit(&mut arithmetic, FunctionEnd, &[]);
                (id, name)
            };
            HalfBitcasts {
                raw_bits: false,
                encode: stub(scalar, uint, "pack"),
                decode: stub(uint, scalar, "unpack"),
            }
        });
    let format_for = |scalar| {
        if float_types[&scalar] == 16 {
            Format {
                fraction: 10,
                exponent: 5,
            }
        } else {
            Format {
                fraction: 23,
                exponent: 8,
            }
        }
    };
    let mut output = words[..5].to_vec();
    let mut functions = None;
    let pairs: BTreeMap<_, _> = instructions.iter().filter_map(|&(op, args, _)| match (op, args) {
        (Some(TypeStruct), [ty, first, second]) => Some((*ty, (*first, *second))),
        _ => None,
    }).collect();
    let mut wide_pairs = BTreeMap::new();
    let mut annotations = None;
    for (op, args, raw) in instructions {
        if op == Some(Function) && functions.is_none() {
            functions = Some(output.len());
        }
        if annotations.is_none()
            && matches!(
                op,
                Some(
                    Decorate
                        | MemberDecorate
                        | DecorateId
                        | DecorationGroup
                        | TypeVoid
                        | TypeBool
                        | TypeInt
                        | TypeFloat
                )
            )
        {
            annotations = Some(output.len());
        }
        match (op, args) {
            (Some(Capability), [cap]) if *cap == spirv::Capability::FloatControls2 as u32 => {
                continue
            },
            // Classification and unordered comparisons use integer bit tests
            // for the advertised signed-zero/Inf/NaN preservation modes.
            (Some(Capability), [cap]) if *cap == spirv::Capability::SignedZeroInfNanPreserve as u32 => continue,
            (Some(ExecutionMode), [_, mode, 16 | 32]) if *mode == spirv::ExecutionMode::SignedZeroInfNanPreserve as u32 => continue,
            (Some(Extension), name) if controls_extension(op, name) => continue,
            (Some(ExecutionModeId), [_, mode, ty, _])
                if active && *mode == spirv::ExecutionMode::FPFastMathDefault as u32 =>
            {
                if !float_types.contains_key(ty) {
                    return Err("unsupported float controls default mode precision".into());
                }
                continue;
            },
            (Some(Decorate), [_, decoration, _])
                if active && *decoration == spirv::Decoration::FPFastMathMode as u32 =>
            {
                continue
            },
            _ => (),
        }
        // WGSL frexp has an i32 exponent, while Naga infers i16 for
        // f16. Both frexp and modf are exact on widened half inputs.
        // Rebuild the original SPIR-V struct to retain its member layout.
        if let (Some(ExtInst), &[ty, id, set, opcode @ (36 | 52), arg]) = (op, args) {
            if let Some(&(first, second)) = pairs.get(&ty).filter(|(a, _)| glsl.contains(&set) &&
                components.get(a).and_then(|c| float_types.get(c)) == Some(&16)) {
                let (wide, pair, other) = *wide_pairs.entry(ty).or_insert_with(|| {
                    let scalar = *native_float.get_or_insert_with(|| {
                        let t = fresh();
                        emit(&mut declarations, TypeFloat, &[t, 32]);
                        t
                    });
                    let wide = if lanes[&first] == 1 { scalar } else {
                        let v = fresh();
                        emit(&mut declarations, TypeVector, &[v, scalar, lanes[&first]]);
                        v
                    };
                    let other = if opcode == 36 { wide } else { second };
                    let pair = fresh();
                    emit(&mut declarations, TypeStruct, &[pair, wide, other]);
                    (wide, pair, other)
                });
                let (x, result, a, b, frac) = (fresh(), fresh(), fresh(), fresh(), fresh());
                emit(&mut output, FConvert, &[wide, x, arg]);
                emit(&mut output, ExtInst, &[pair, result, set, opcode, x]);
                emit(&mut output, CompositeExtract, &[wide, a, result, 0]);
                emit(&mut output, CompositeExtract, &[other, b, result, 1]);
                emit(&mut output, FConvert, &[first, frac, a]);
                let whole = if opcode == 36 {
                    let v = fresh();
                    emit(&mut output, FConvert, &[second, v, b]);
                    v
                } else { b };
                emit(&mut output, CompositeConstruct, &[ty, id, frac, whole]);
                continue;
            }
        }
        if let (Some(Bitcast), &[target, result, value], Some(half)) = (op, args, half.as_mut()) {
            let half2 = |ty| {
                lanes.get(&ty) == Some(&2)
                    && components
                        .get(&ty)
                        .and_then(|component| float_types.get(component))
                        == Some(&16)
            };
            let source = value_types.get(&value).copied().unwrap_or(0);
            let encode = half2(source) && word_types.contains(&target);
            if encode || (half2(target) && word_types.contains(&source)) {
                half.raw_bits = true;
                let shift = *arithmetic_constants.entry(16).or_insert_with(|| {
                    let id = fresh();
                    emit(&mut declarations, Constant, &[uint, id, 16]);
                    id
                });
                let (a, b, shifted) = (fresh(), fresh(), fresh());
                if encode {
                    let (low, high) = (fresh(), fresh());
                    let scalar = components[&source];
                    emit(&mut output, CompositeExtract, &[scalar, a, value, 0]);
                    emit(&mut output, CompositeExtract, &[scalar, b, value, 1]);
                    emit(&mut output, FunctionCall, &[uint, low, half.encode.0, a]);
                    emit(&mut output, FunctionCall, &[uint, high, half.encode.0, b]);
                    emit(&mut output, ShiftLeftLogical, &[uint, shifted, high, shift]);
                    let bits = if target == uint { result } else { fresh() };
                    emit(&mut output, BitwiseOr, &[uint, bits, low, shifted]);
                    if target != uint {
                        emit(&mut output, Bitcast, &[target, result, bits]);
                    }
                } else {
                    let bits = if source == uint {
                        value
                    } else {
                        let bits = fresh();
                        emit(&mut output, Bitcast, &[uint, bits, value]);
                        bits
                    };
                    let scalar = components[&target];
                    emit(
                        &mut output,
                        ShiftRightLogical,
                        &[uint, shifted, bits, shift],
                    );
                    emit(&mut output, FunctionCall, &[scalar, a, half.decode.0, bits]);
                    emit(
                        &mut output,
                        FunctionCall,
                        &[scalar, b, half.decode.0, shifted],
                    );
                    emit(&mut output, CompositeConstruct, &[target, result, a, b]);
                }
                continue;
            }
        }
        if !active && !precise_op(op, args) {
            // Preserve the arithmetic in a stage that only packs the
            // native half values passed through a linked shader interface.
            output.extend_from_slice(raw);
            continue;
        }
        if let (Some(ExtInst), [ty, _, set, instruction, _, rest @ ..]) = (op, args) {
            if let Some(&scalar) = components.get(ty).filter(|_| glsl.contains(set)) {
                let format = format_for(scalar);
                if let Some(math) = super::float_transcendentals::Transcendental::new(*instruction, format) {
                    if rest.len() != usize::from(matches!(*instruction, 25 | 26)) {
                        return Err("wrong transcendental operand count".into());
                    }
                    let boolean = *bool_types.entry(1).or_insert_with(|| {
                        let id = fresh();
                        emit(&mut declarations, TypeBool, &[id]);
                        id
                    });
                    let native = *native_float.get_or_insert_with(|| {
                        let id = fresh();
                        emit(&mut declarations, TypeFloat, &[id, 32]);
                        id
                    });
                    math.lower(
                        args, scalar, lanes[ty], format, uint, boolean, native,
                        half.as_ref().filter(|_| format.fraction == 10),
                        &mut declarations, &mut arithmetic_constants, &mut output, &mut fresh,
                    );
                    continue;
                }
            }
        }
        let float_instruction = match (op, args) {
            (Some(ExtInst), [ty, result, set, instruction, a, rest @ ..])
                if glsl.contains(set) =>
            {
                match spirv::GlslStd450Op::from_u32(*instruction) {
                    Some(spirv::GlslStd450Op::Fma) => Some((ExtInst, Operation::FusedMultiplyAdd, *ty, *result, *a, rest)),
                    Some(spirv::GlslStd450Op::Sqrt) => Some((ExtInst, Operation::SquareRoot, *ty, *result, *a, rest)),
                    Some(spirv::GlslStd450Op::InverseSqrt) => Some((ExtInst, Operation::InverseSquareRoot, *ty, *result, *a, rest)),
                    Some(spirv::GlslStd450Op::Trunc) => Some((ExtInst, Operation::Trunc, *ty, *result, *a, rest)),
                    Some(spirv::GlslStd450Op::Floor) => Some((ExtInst, Operation::Floor, *ty, *result, *a, rest)),
                    Some(spirv::GlslStd450Op::Ceil) => Some((ExtInst, Operation::Ceil, *ty, *result, *a, rest)),
                    Some(spirv::GlslStd450Op::Round | spirv::GlslStd450Op::RoundEven) =>
                        Some((ExtInst, Operation::RoundEven, *ty, *result, *a, rest)),
                    Some(spirv::GlslStd450Op::Fract) => Some((ExtInst, Operation::Fract, *ty, *result, *a, rest)),
                    Some(spirv::GlslStd450Op::FSign) => Some((ExtInst, Operation::Sign, *ty, *result, *a, rest)),
                    Some(spirv::GlslStd450Op::Radians) => Some((ExtInst, Operation::Radians, *ty, *result, *a, rest)),
                    Some(spirv::GlslStd450Op::Degrees) => Some((ExtInst, Operation::Degrees, *ty, *result, *a, rest)),
                    Some(spirv::GlslStd450Op::Step) => Some((ExtInst, Operation::Step, *ty, *result, *a, rest)),
                    Some(spirv::GlslStd450Op::SmoothStep) => Some((ExtInst, Operation::SmoothStep, *ty, *result, *a, rest)),
                    Some(spirv::GlslStd450Op::FMix) => Some((ExtInst, Operation::Mix, *ty, *result, *a, rest)),
                    Some(spirv::GlslStd450Op::Ldexp)
                        if rest.first().and_then(|operand| value_types.get(operand))
                            .is_some_and(|ty| integer_components.contains_key(ty)) =>
                        Some((ExtInst, Operation::ScaleByPowerOfTwo, *ty, *result, *a, rest)),
                    _ => None,
                }
            },
            (
                Some(op @ (FAdd | FSub | FMul | FDiv | FRem | FMod | FConvert | VectorTimesScalar)),
                [ty, result, a, rest @ ..],
            ) => {
                let operation = match op {
                    FAdd | FSub => Operation::Add,
                    FMul | VectorTimesScalar => Operation::Multiply,
                    FDiv => Operation::Divide,
                    FRem => Operation::Remainder,
                    FMod => Operation::Modulo,
                    FConvert => Operation::Convert,
                    _ => unreachable!(),
                };
                Some((op, operation, *ty, *result, *a, rest))
            },
            _ => None,
        };
        if let Some((op, operation, ty, result, a, rest)) = float_instruction {
            let argument_count = operation.arity();
            if rest.len() != argument_count - 1 {
                return Err("invalid float arithmetic operands".into());
            }
            let scalar = *components
                .get(&ty)
                .ok_or("unsupported float arithmetic type")?;
            let count = lanes[&ty];
            let format = format_for(scalar);
            let destination_half = half.as_ref().filter(|_| format.fraction == 10);
            let source = if op == FConvert {
                let source = *value_types
                    .get(&a)
                    .ok_or("missing float conversion input type")?;
                let source_scalar = *components
                    .get(&source)
                    .ok_or("unsupported float conversion source type")?;
                if lanes[&source] != count || float_types[&scalar] == float_types[&source_scalar] {
                    return Err("unsupported float conversion shape".into());
                }
                source_scalar
            } else {
                scalar
            };
            let source_half = half.as_ref().filter(|_| float_types[&source] == 16);
            let boolean = *bool_types.entry(1).or_insert_with(|| {
                let id = fresh();
                emit(&mut declarations, TypeBool, &[id]);
                id
            });
            let signature = *arithmetic_signatures
                .entry(argument_count)
                .or_insert_with(|| {
                    let id = fresh();
                    let mut params = vec![id, uint];
                    params.extend(std::iter::repeat_n(uint, argument_count));
                    emit(&mut declarations, TypeFunction, &params);
                    id
                });
            let function = *arithmetic_functions
                .entry((operation, format.fraction))
                .or_insert_with(|| {
                    let id = fresh();
                    float_arithmetic::helper(
                        operation,
                        format,
                        [uint, boolean, signature],
                        id,
                        &mut declarations,
                        &mut arithmetic,
                        &mut arithmetic_constants,
                        &mut fresh,
                    );
                    id
                });
            let mut values = Vec::new();
            for lane in 0..count {
                let bitcast = |operand,
                               vector: bool,
                               output: &mut Vec<u32>,
                               fresh: &mut dyn FnMut() -> u32| {
                    let value = if !vector {
                        operand
                    } else {
                        let value = fresh();
                        emit(output, CompositeExtract, &[source, value, operand, lane]);
                        value
                    };
                    let bits = fresh();
                    if let Some(half) = source_half {
                        emit(output, FunctionCall, &[uint, bits, half.encode.0, value]);
                    } else {
                        emit(output, Bitcast, &[uint, bits, value]);
                    }
                    bits
                };
                let bits = fresh();
                let mut operands = vec![uint, bits, function, bitcast(a, count > 1, &mut output, &mut fresh)];
                for &operand in rest {
                    let mut value = if operation == Operation::ScaleByPowerOfTwo {
                        let ty = integer_components[&value_types[&operand]];
                        let value = if count == 1 { operand } else {
                            let value = fresh();
                            emit(&mut output, CompositeExtract, &[ty, value, operand, lane]);
                            value
                        };
                        let bits = fresh();
                        // ldexp interprets its exponent as a signed integer.
                        // Widen narrow lanes before passing the 32-bit word.
                        let op = if word_types.contains(&ty) { Bitcast } else { SConvert };
                        emit(&mut output, op, &[uint, bits, value]);
                        bits
                    } else {
                        bitcast(operand, count > 1 && op != VectorTimesScalar, &mut output, &mut fresh)
                    };
                    if op == FSub {
                        let sign_mask = *arithmetic_constants.entry(format.sign()).or_insert_with(|| {
                            let id = fresh();
                            emit(&mut declarations, Constant, &[uint, id, format.sign()]);
                            id
                        });
                        let negative = fresh();
                        emit(&mut output, BitwiseXor, &[uint, negative, value, sign_mask]);
                        value = negative;
                    }
                    operands.push(value);
                }
                emit(&mut output, FunctionCall, &operands);
                let value = if count == 1 { result } else { fresh() };
                if let Some(half) = destination_half {
                    emit(
                        &mut output,
                        FunctionCall,
                        &[scalar, value, half.decode.0, bits],
                    );
                } else {
                    emit(&mut output, Bitcast, &[scalar, value, bits]);
                }
                values.push(value);
            }
            if count > 1 {
                let mut args = vec![ty, result];
                args.extend(values);
                emit(&mut output, CompositeConstruct, &args);
            }
            continue;
        }
        let sign = match (op, args) {
            (Some(FNegate), [_, _, operand]) => Some((*operand, BitwiseXor)),
            (Some(ExtInst), [_, _, set, 4, operand]) if glsl.contains(set) => {
                Some((*operand, BitwiseAnd))
            }, // FAbs
            _ => None,
        };
        let compare = op.and_then(comparison);
        let classification = matches!(op, Some(IsNan | IsInf));
        let bounds = match (op, args) {
            (Some(ExtInst), [_, _, set, operation, ..]) if glsl.contains(set) => match operation {
                37 | 79 => Some(ULessThan),    // FMin, NMin
                40 | 80 => Some(UGreaterThan), // FMax, NMax
                43 | 81 => Some(Nop),          // FClamp, NClamp
                _ => None,
            },
            _ => None,
        };
        if sign.is_some() || compare.is_some() || classification || bounds.is_some() {
            let &[ty, result, ..] = args else {
                return Err("invalid float controls operation".into());
            };
            let count = *(if sign.is_some() || bounds.is_some() {
                lanes.get(&ty)
            } else {
                bool_lanes.get(&ty)
            })
            .ok_or("unsupported float controls result type")?;
            let original = if sign.is_some() || bounds.is_some() {
                ty
            } else {
                *value_types
                    .get(&args[2])
                    .ok_or("missing float controls operand type")?
            };
            let scalar = *components
                .get(&original)
                .ok_or("unsupported float controls operand type")?;
            let format = format_for(scalar);
            let half = half.as_ref().filter(|_| format.fraction == 10);
            let int_type = *int_types.entry(count).or_insert_with(|| {
                let id = fresh();
                emit(&mut declarations, TypeVector, &[id, uint, count]);
                id
            });
            let shape = Shape {
                original,
                scalar,
                integer: int_type,
                uint,
                count,
            };
            let encode = half.map(|h| h.encode.0);
            let decode = half.map(|h| h.decode.0);
            let mut constant = |bits| {
                let scalar = *masks.entry((1, bits)).or_insert_with(|| {
                    let id = fresh();
                    emit(&mut declarations, Constant, &[uint, id, bits]);
                    id
                });
                *masks.entry((count, bits)).or_insert_with(|| {
                    let id = fresh();
                    let mut args = vec![int_type, id];
                    args.extend(std::iter::repeat_n(scalar, count as usize));
                    emit(&mut declarations, ConstantComposite, &args);
                    id
                })
            };
            if let Some((operand, operation)) = sign {
                let bits = if operation == BitwiseXor { format.sign() } else { format.sign() - 1 };
                let mask = constant(bits);
                let (input, result_bits) = (fresh(), fresh());
                shape.repack(&mut output, &mut fresh, encode, true, input, operand);
                emit(
                    &mut output,
                    operation,
                    &[int_type, result_bits, input, mask],
                );
                shape.repack(&mut output, &mut fresh, decode, false, result, result_bits);
                continue;
            }
            let magnitude_mask = constant(format.sign() - 1);
            let infinity = constant(format.infinity());
            if classification {
                let (bits, magnitude) = (fresh(), fresh());
                shape.repack(&mut output, &mut fresh, encode, true, bits, args[2]);
                emit(
                    &mut output,
                    BitwiseAnd,
                    &[int_type, magnitude, bits, magnitude_mask],
                );
                let operation = if op == Some(IsNan) { UGreaterThan } else { IEqual };
                emit(&mut output, operation, &[ty, result, magnitude, infinity]);
                continue;
            }
            let zero = constant(0);
            let sign_bit = constant(format.sign());
            let half_mask = half.map(|_| constant(0xffff));
            let bool_scalar = *bool_types.entry(1).or_insert_with(|| {
                let id = fresh();
                emit(&mut declarations, TypeBool, &[id]);
                id
            });
            let predicate = *bool_types.entry(count).or_insert_with(|| {
                let id = fresh();
                emit(&mut declarations, TypeVector, &[id, bool_scalar, count]);
                id
            });
            let value = |output: &mut Vec<u32>, fresh: &mut dyn FnMut() -> u32, bits| {
                let magnitude = fresh();
                emit(
                    output,
                    BitwiseAnd,
                    &[int_type, magnitude, bits, magnitude_mask],
                );
                let (nan, negative, inverted, positive_key, key) =
                    (fresh(), fresh(), fresh(), fresh(), fresh());
                emit(output, UGreaterThan, &[predicate, nan, magnitude, infinity]);
                emit(
                    output,
                    UGreaterThanEqual,
                    &[predicate, negative, bits, sign_bit],
                );
                // An unsigned ordering key preserves the numeric ordering
                // across signs. Both zero signs use the same key.
                emit(output, Not, &[int_type, inverted, bits]);
                let inverted = if let Some(mask) = half_mask {
                    let id = fresh();
                    emit(output, BitwiseAnd, &[int_type, id, inverted, mask]);
                    id
                } else {
                    inverted
                };
                emit(output, BitwiseOr, &[int_type, positive_key, bits, sign_bit]);
                emit(
                    output,
                    Select,
                    &[int_type, key, negative, inverted, positive_key],
                );
                if compare.is_some() {
                    let (is_zero, normalized) = (fresh(), fresh());
                    emit(output, IEqual, &[predicate, is_zero, magnitude, zero]);
                    emit(
                        output,
                        Select,
                        &[int_type, normalized, is_zero, sign_bit, key],
                    );
                    return (nan, normalized);
                }
                (nan, key)
            };
            if let Some((operation, unordered)) = compare {
                let (a, b) = (fresh(), fresh());
                shape.repack(&mut output, &mut fresh, encode, true, a, args[2]);
                shape.repack(&mut output, &mut fresh, encode, true, b, args[3]);
                let (left_nan, left) = value(&mut output, &mut fresh, a);
                let (right_nan, right) = value(&mut output, &mut fresh, b);
                let (relation, nan) = (fresh(), fresh());
                emit(&mut output, operation, &[ty, relation, left, right]);
                emit(&mut output, LogicalOr, &[ty, nan, left_nan, right_nan]);
                if unordered {
                    emit(&mut output, LogicalOr, &[ty, result, relation, nan]);
                } else {
                    let finite_or_infinite = fresh();
                    emit(&mut output, LogicalNot, &[ty, finite_or_infinite, nan]);
                    emit(
                        &mut output,
                        LogicalAnd,
                        &[ty, result, relation, finite_or_infinite],
                    );
                }
            }
            if let Some(operation) = bounds {
                let (a, b) = (fresh(), fresh());
                shape.repack(&mut output, &mut fresh, encode, true, a, args[4]);
                shape.repack(&mut output, &mut fresh, encode, true, b, args[5]);
                let upper = if operation == Nop {
                    let id = fresh();
                    shape.repack(&mut output, &mut fresh, encode, true, id, args[6]);
                    Some(id)
                } else {
                    None
                };
                let mut pick = |operation, a, b| {
                    let (a_nan, a_key) = value(&mut output, &mut fresh, a);
                    let (b_nan, b_key) = value(&mut output, &mut fresh, b);
                    let (a_number, ordered, preferred, choose_a, bits) =
                        (fresh(), fresh(), fresh(), fresh(), fresh());
                    emit(&mut output, LogicalNot, &[predicate, a_number, a_nan]);
                    emit(&mut output, operation, &[predicate, ordered, a_key, b_key]);
                    emit(
                        &mut output,
                        Select,
                        &[predicate, preferred, a_number, ordered, a_number],
                    );
                    emit(
                        &mut output,
                        Select,
                        &[predicate, choose_a, b_nan, b_nan, preferred],
                    );
                    emit(&mut output, Select, &[int_type, bits, choose_a, a, b]);
                    bits
                };
                let bits = if let Some(upper) = upper {
                    let lower = pick(UGreaterThan, a, b);
                    pick(ULessThan, lower, upper)
                } else {
                    pick(operation, a, b)
                };
                shape.repack(&mut output, &mut fresh, decode, false, result, bits);
            }
        } else {
            let arithmetic = matches!(
                op,
                Some(
                    FAdd | FSub
                        | FMul
                        | FDiv
                        | FRem
                        | FMod
                        | Dot
                        | VectorTimesScalar
                        | MatrixTimesScalar
                        | VectorTimesMatrix
                        | MatrixTimesVector
                        | MatrixTimesMatrix
                        | OuterProduct
                )
            ) || op == Some(ExtInst)
                // Unpacking binary16 bits to f32 is exact, including subnormal
                // half values. The following FConvert handles register precision.
                && args.get(3) != Some(&(spirv::GlslStd450Op::UnpackHalf2x16 as u32))
                && args.get(2).is_some_and(|set| glsl.contains(set))
                && args.first().is_some_and(|ty| lanes.contains_key(ty));
            if arithmetic {
                return Err(format!("float controls arithmetic needs lowering: {op:?}"));
            }
            output.extend_from_slice(raw);
        }
    }
    let at = functions.ok_or("float controls shader has no functions")?;
    declarations.extend(arithmetic);
    output.splice(at..at, declarations);
    if let Some(at) = annotations {
        output.splice(at..at, debug_names);
    }
    output[3] = bound;
    Ok((Cow::Owned(output), half))
}
