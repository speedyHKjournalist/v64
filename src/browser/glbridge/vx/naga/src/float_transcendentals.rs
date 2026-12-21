//! Keep zero, infinities and NaNs out of native WGSL transcendental calls.
//! Branch on the original bits, since native math may drop a zero's sign or
//! fold an operation on a non-finite operand before the result is inspected.
use super::float_arithmetic::Format;
use super::float_controls2::{emit, HalfBitcasts};
use spirv::{
    GlslStd450Op::*,
    Op::{self, *},
};
use std::collections::BTreeMap;

pub(super) struct Transcendental {
    zero: u32,
    positive: u32,
    negative: u32,
    safe: u32,
    quiet_nan: u32,
}

impl Transcendental {
    pub fn new(instruction: u32, format: Format) -> Option<Self> {
        let sign = format.sign();
        let infinity = format.infinity();
        let quiet_nan = infinity | (1 << (format.fraction - 1));
        let one = sign / 2 - (1 << format.fraction);
        let half_pi = if format.fraction == 10 { 0x3e48 } else { 0x3fc90fdb };
        // A sentinel distinct from every supported result means preserve ±0.
        let signed = u32::MAX;
        let (zero, positive, negative, safe) = match spirv::GlslStd450Op::from_u32(instruction)? {
            Sin | Tan => (signed, quiet_nan, quiet_nan, 0),
            Cos => (one, quiet_nan, quiet_nan, 0),
            Asin | Atanh => (signed, quiet_nan, quiet_nan, 0),
            Acos => (half_pi, quiet_nan, quiet_nan, 0),
            Atan2 | Pow => (0, infinity, quiet_nan, one),
            Atan => (signed, half_pi, sign | half_pi, 0),
            Sinh | Asinh => (signed, infinity, sign | infinity, 0),
            Cosh => (one, infinity, infinity, 0),
            Tanh => (signed, one, sign | one, 0),
            Acosh => (quiet_nan, infinity, quiet_nan, one),
            Exp | Exp2 => (one, infinity, 0, 0),
            Log | Log2 => (sign | infinity, infinity, quiet_nan, one),
            _ => return None,
        };
        Some(Self {
            zero,
            positive,
            negative,
            safe,
            quiet_nan,
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn lower(
        &self,
        args: &[u32],
        scalar: u32,
        lanes: u32,
        format: Format,
        uint: u32,
        boolean: u32,
        native_float: u32,
        half: Option<&HalfBitcasts>,
        declarations: &mut Vec<u32>,
        constants: &mut BTreeMap<u32, u32>,
        output: &mut Vec<u32>,
        fresh: &mut dyn FnMut() -> u32,
    ) {
        let [ty, result, set, instruction, input, more @ ..] = args else {
            unreachable!()
        };
        let mut constant = |value| {
            *constants.entry(value).or_insert_with(|| {
                let id = fresh();
                emit(declarations, Constant, &[uint, id, value]);
                id
            })
        };
        let mask = constant(format.sign() - 1);
        let infinity = constant(format.infinity());
        let zero = constant(0);
        let safe = constant(self.safe);
        let positive = constant(self.positive);
        let negative = constant(self.negative);
        let nan = constant(self.quiet_nan);
        let one = constant(format.sign() / 2 - (1 << format.fraction));
        let negative_infinity = constant(format.sign() | format.infinity());
        let at_zero = (self.zero != u32::MAX).then(|| constant(self.zero));
        let angles = (*instruction == Atan2 as u32).then(|| {
            use std::f32::consts::{FRAC_PI_2, FRAC_PI_4, PI};
            [PI, FRAC_PI_2, FRAC_PI_4, 3.0 * FRAC_PI_4].map(|angle| {
                constant(if format.fraction == 10 {
                    half::f16::from_f32(angle).to_bits() as u32
                } else {
                    angle.to_bits()
                })
            })
        });
        let mut values = vec![*ty, *result];
        for lane in 0..lanes {
            let mut inst = |op: Op, ty, args: &[u32]| {
                let id = fresh();
                let mut operands = vec![ty, id];
                operands.extend_from_slice(args);
                emit(output, op, &operands);
                id
            };
            let cast = |inst: &mut dyn FnMut(Op, u32, &[u32]) -> u32, encode, id| {
                let target = if encode { uint } else { scalar };
                if let Some(half) = half {
                    let function = if encode { half.encode.0 } else { half.decode.0 };
                    inst(FunctionCall, target, &[function, id])
                } else {
                    inst(Bitcast, target, &[id])
                }
            };
            let value =
                if lanes == 1 { *input } else { inst(CompositeExtract, scalar, &[*input, lane]) };
            let bits = cast(&mut inst, true, value);
            let magnitude = inst(BitwiseAnd, uint, &[bits, mask]);
            let is_zero = inst(IEqual, boolean, &[magnitude, zero]);
            let special = inst(UGreaterThanEqual, boolean, &[magnitude, infinity]);
            let signed = inst(INotEqual, boolean, &[bits, magnitude]);
            if let [rhs] = more {
                let right =
                    if lanes == 1 { *rhs } else { inst(CompositeExtract, scalar, &[*rhs, lane]) };
                let rbits = cast(&mut inst, true, right);
                let rmag = inst(BitwiseAnd, uint, &[rbits, mask]);
                let rnegative = inst(INotEqual, boolean, &[rbits, rmag]);
                let rzero = inst(IEqual, boolean, &[rmag, zero]);
                let rinf = inst(IEqual, boolean, &[rmag, infinity]);
                let left_nan = inst(UGreaterThan, boolean, &[magnitude, infinity]);
                let right_nan = inst(UGreaterThan, boolean, &[rmag, infinity]);
                let invalid = inst(LogicalOr, boolean, &[left_nan, right_nan]);
                let rspecial = inst(UGreaterThanEqual, boolean, &[rmag, infinity]);
                let a = inst(Select, uint, &[special, one, bits]);
                let b = inst(Select, uint, &[rspecial, one, rbits]);
                let mut a = cast(&mut inst, false, a);
                let mut b = cast(&mut inst, false, b);
                if half.is_some() {
                    a = inst(FConvert, native_float, &[a]);
                    b = inst(FConvert, native_float, &[b]);
                }
                let mut value = inst(ExtInst, native_float, &[*set, *instruction, a, b]);
                if half.is_some() {
                    value = inst(FConvert, scalar, &[value]);
                }
                let native = cast(&mut inst, true, value);
                let answer = if let Some([pi, half_pi, quarter, three_quarters]) = angles {
                    // atan2(y,x): choose the quadrant before restoring the
                    // sign of y. This distinguishes +0 and -0 on the cut.
                    let axis = inst(Select, uint, &[rnegative, pi, zero]);
                    let diagonal = inst(Select, uint, &[rnegative, three_quarters, quarter]);
                    let vertical = inst(Select, uint, &[rinf, diagonal, half_pi]);
                    let horizontal = inst(LogicalOr, boolean, &[is_zero, rinf]);
                    let vertical_input = inst(LogicalOr, boolean, &[special, rzero]);
                    let mag = inst(BitwiseAnd, uint, &[native, mask]);
                    let mag = inst(Select, uint, &[horizontal, axis, mag]);
                    let mag = inst(Select, uint, &[vertical_input, vertical, mag]);
                    let origin = inst(LogicalAnd, boolean, &[rzero, is_zero]);
                    let mag = inst(Select, uint, &[origin, axis, mag]);
                    let sign = inst(BitwiseXor, uint, &[bits, magnitude]);
                    let angle = inst(BitwiseOr, uint, &[mag, sign]);
                    inst(Select, uint, &[invalid, nan, angle])
                } else {
                    let below = inst(ULessThan, boolean, &[magnitude, one]);
                    let decay = inst(LogicalNotEqual, boolean, &[below, rnegative]);
                    let limit = inst(Select, uint, &[decay, zero, infinity]);
                    let base_limit = inst(LogicalOr, boolean, &[special, is_zero]);
                    let exceptional = inst(LogicalOr, boolean, &[base_limit, rspecial]);
                    let answer = inst(Select, uint, &[exceptional, limit, native]);
                    let answer = inst(Select, uint, &[invalid, nan, answer]);
                    let unit = inst(IEqual, boolean, &[bits, one]);
                    let identity = inst(LogicalOr, boolean, &[unit, rzero]);
                    inst(Select, uint, &[identity, one, answer])
                };
                values.push(cast(&mut inst, false, answer));
                continue;
            }
            let domain = match spirv::GlslStd450Op::from_u32(*instruction) {
                Some(Asin | Acos) => Some(inst(UGreaterThan, boolean, &[magnitude, one])),
                Some(Atanh) => Some(inst(UGreaterThanEqual, boolean, &[magnitude, one])),
                Some(Acosh) => {
                    let small = inst(ULessThan, boolean, &[magnitude, one]);
                    Some(inst(LogicalOr, boolean, &[small, signed]))
                },
                Some(Log | Log2) => Some(signed),
                _ => None,
            };
            let substitute = inst(LogicalOr, boolean, &[is_zero, special]);
            let substitute = if let Some(invalid) = domain {
                inst(LogicalOr, boolean, &[substitute, invalid])
            } else {
                substitute
            };
            let finite = inst(Select, uint, &[substitute, safe, bits]);
            let operand = cast(&mut inst, false, finite);
            // Naga expands some builtins with f32 constants. Widen only the
            // sanitized operand and round back before selecting result bits.
            let operand =
                if half.is_some() { inst(FConvert, native_float, &[operand]) } else { operand };
            let native = inst(ExtInst, native_float, &[*set, *instruction, operand]);
            let native = if half.is_some() { inst(FConvert, scalar, &[native]) } else { native };
            let ordinary = cast(&mut inst, true, native);
            let ordinary = if let Some(invalid) = domain {
                let fallback = if *instruction == Atanh as u32 {
                    let pole = inst(IEqual, boolean, &[magnitude, one]);
                    let limit = inst(Select, uint, &[signed, negative_infinity, infinity]);
                    inst(Select, uint, &[pole, limit, nan])
                } else {
                    nan
                };
                inst(Select, uint, &[invalid, fallback, ordinary])
            } else {
                ordinary
            };
            let limit = inst(Select, uint, &[signed, negative, positive]);
            let is_nan = inst(UGreaterThan, boolean, &[magnitude, infinity]);
            let exceptional = inst(Select, uint, &[is_nan, nan, limit]);
            let nonzero = inst(Select, uint, &[special, exceptional, ordinary]);
            let answer = inst(Select, uint, &[is_zero, at_zero.unwrap_or(bits), nonzero]);
            values.push(cast(&mut inst, false, answer));
        }
        emit(
            output,
            if lanes == 1 { CopyObject } else { CompositeConstruct },
            &values,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn translate_scalar_and_vector_math() {
        for width in [16, 32] {
            for vector in [false, true] {
                let mut words = vec![0x07230203, 0x00010300, 0, 64, 0];
                emit(&mut words, Capability, &[spirv::Capability::Shader as u32]);
                if width == 16 {
                    emit(&mut words, Capability, &[spirv::Capability::Float16 as u32]);
                }
                emit(
                    &mut words,
                    Capability,
                    &[spirv::Capability::FloatControls2 as u32],
                );
                emit(
                    &mut words,
                    ExtInstImport,
                    &[1, 0x4c534c47, 0x6474732e, 0x3035342e, 0],
                );
                emit(&mut words, MemoryModel, &[0, 1]);
                emit(&mut words, EntryPoint, &[5, 2, 0x6e69616d, 0]);
                emit(&mut words, ExecutionMode, &[2, 17, 1, 1, 1]);
                emit(&mut words, TypeVoid, &[3]);
                emit(&mut words, TypeFunction, &[4, 3]);
                emit(&mut words, TypeFloat, &[5, width]);
                emit(&mut words, TypeVector, &[6, 5, 3]);
                let ty = if vector { 6 } else { 5 };
                emit(&mut words, TypePointer, &[7, 7, ty]);
                emit(&mut words, Function, &[3, 2, 0, 4]);
                emit(&mut words, Label, &[8]);
                emit(&mut words, Variable, &[7, 9, 7]);
                emit(&mut words, Load, &[ty, 10, 9]);
                for (index, op) in [
                    Sin, Cos, Tan, Asin, Acos, Atan, Sinh, Cosh, Tanh, Asinh, Acosh, Atanh, Exp,
                    Log, Exp2, Log2,
                ]
                .into_iter()
                .enumerate()
                {
                    let id = index as u32 + 11;
                    emit(&mut words, ExtInst, &[ty, id, 1, op as u32, 10]);
                    emit(&mut words, Store, &[9, id]);
                }
                emit(&mut words, ExtInst, &[5, 27, 1, Length as u32, 10]);
                emit(&mut words, ExtInst, &[5, 28, 1, Distance as u32, 10, 10]);
                emit(&mut words, ExtInst, &[ty, 29, 1, Normalize as u32, 10]);
                emit(&mut words, ExtInst, &[ty, 30, 1, Reflect as u32, 29, 10]);
                if vector {
                    emit(&mut words, ExtInst, &[ty, 31, 1, Cross as u32, 30, 10]);
                    emit(&mut words, Store, &[9, 31]);
                }
                emit(&mut words, Return, &[]);
                emit(&mut words, FunctionEnd, &[]);
                let input = words
                    .into_iter()
                    .flat_map(u32::to_le_bytes)
                    .collect::<Vec<_>>();
                let shader = crate::translate(
                    &input,
                    &crate::Options {
                        immediates_group: 3,
                        immediates_binding: 998,
                        keep_coordinate_space: false,
                        storage_uniforms: vec![],
                        drop_frag_depth: false,
                        reverse_depth: false,
                        gl_depth: false,
                        int_wraps: vec![],
                    },
                )
                .unwrap();
                assert!(
                    shader.contains("select(")
                        && shader.contains("sin(")
                        && shader.contains("log2(")
                );
            }
        }
    }
}
