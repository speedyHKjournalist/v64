//! Integer significands keep exceptional results out of WGSL floating-point
//! operations. The low three significand bits carry guard, round and sticky.

use super::float_controls2::emit;
use spirv::Op::{self, *};
use std::collections::BTreeMap;

#[derive(Clone, Copy)]
pub(super) struct Format {
    pub fraction: u32,
    pub exponent: u32,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Operation {
    Add,
    Multiply,
    Divide,
    Convert,
    FusedMultiplyAdd,
    SquareRoot,
    InverseSquareRoot,
    Remainder,
    Modulo,
    Trunc,
    Floor,
    Ceil,
    RoundEven,
    Fract,
    ScaleByPowerOfTwo,
    Sign,
    Radians,
    Degrees,
    Step,
    SmoothStep,
    Mix,
}

impl Operation {
    pub fn arity(self) -> usize {
        match self {
            Self::Convert | Self::SquareRoot | Self::InverseSquareRoot | Self::Trunc | Self::Floor
            | Self::Ceil | Self::RoundEven | Self::Fract | Self::Sign | Self::Radians | Self::Degrees => 1,
            Self::FusedMultiplyAdd | Self::SmoothStep | Self::Mix => 3,
            _ => 2,
        }
    }
}

impl Format {
    pub fn sign(self) -> u32 {
        1 << (self.fraction + self.exponent)
    }
    pub fn infinity(self) -> u32 {
        self.sign() - (1 << self.fraction)
    }
    fn bias(self) -> u32 {
        (1 << (self.exponent - 1)) - 1
    }
}

struct Arithmetic<'a> {
    uint: u32,
    boolean: u32,
    block: u32,
    format: Format,
    fresh: &'a mut dyn FnMut() -> u32,
    code: &'a mut Vec<u32>,
    declarations: &'a mut Vec<u32>,
    constants: &'a mut BTreeMap<u32, u32>,
}

struct Number {
    sign: u32,
    magnitude: u32,
    exponent: u32,
    mantissa: u32,
}

#[derive(Clone, Copy)]
struct Wide {
    low: u32,
    high: u32,
}

// Offset normalized exponents so even the product of two subnormals can
// use unsigned comparisons and avoid wrapping below zero.
const OFFSET: u32 = 256;
const MIN_EXPONENT: u32 = OFFSET + 1;

impl Arithmetic<'_> {
    fn c(&mut self, bits: u32) -> u32 {
        *self.constants.entry(bits).or_insert_with(|| {
            let id = (self.fresh)();
            emit(self.declarations, Constant, &[self.uint, id, bits]);
            id
        })
    }

    fn inst(&mut self, op: Op, ty: u32, operands: &[u32]) -> u32 {
        let id = (self.fresh)();
        let mut args = vec![ty, id];
        args.extend_from_slice(operands);
        emit(self.code, op, &args);
        id
    }

    fn bin(&mut self, op: Op, a: u32, b: u32) -> u32 {
        let ty = match op {
            IEqual | INotEqual | ULessThan | UGreaterThan | UGreaterThanEqual | LogicalAnd
            | LogicalOr => self.boolean,
            _ => self.uint,
        };
        self.inst(op, ty, &[a, b])
    }

    fn imm(&mut self, op: Op, a: u32, bits: u32) -> u32 {
        let b = self.c(bits);
        self.bin(op, a, b)
    }

    fn select(&mut self, condition: u32, yes: u32, no: u32) -> u32 {
        self.inst(Select, self.uint, &[condition, yes, no])
    }

    fn select_imm(&mut self, condition: u32, yes: u32, no: u32) -> u32 {
        let no = self.c(no);
        self.select(condition, yes, no)
    }

    fn decompose(&mut self, bits: u32) -> Number {
        let sign = self.imm(BitwiseAnd, bits, self.format.sign());
        let magnitude = self.imm(BitwiseAnd, bits, self.format.sign() - 1);
        let e = self.imm(ShiftRightLogical, magnitude, self.format.fraction);
        let normal = self.imm(INotEqual, e, 0);
        let implicit_bit = 1 << self.format.fraction;
        let hidden = self.c(implicit_bit);
        let leading = self.select_imm(normal, hidden, 0);
        let fraction = self.imm(BitwiseAnd, magnitude, implicit_bit - 1);
        let mantissa = self.bin(BitwiseOr, leading, fraction);
        let exponent = self.select_imm(normal, e, 1);
        let exponent = self.imm(IAdd, exponent, OFFSET);
        Number {
            sign,
            magnitude,
            exponent,
            mantissa,
        }
    }

    fn integral(&mut self, bits: u32, operation: Operation) -> u32 {
        let fraction = self.format.fraction;
        let bias = self.format.bias();
        let one = bias << fraction;
        let sign = self.imm(BitwiseAnd, bits, self.format.sign());
        let magnitude = self.imm(BitwiseAnd, bits, self.format.sign() - 1);
        let exponent = self.imm(ShiftRightLogical, magnitude, fraction);
        let small = self.imm(ULessThan, exponent, bias);
        let integral = self.imm(UGreaterThanEqual, exponent, bias + fraction);
        let shift = self.c(bias + fraction);
        let shift = self.bin(ISub, shift, exponent);
        // The discarded paths also need a defined shift and a nonzero unit.
        let one_bit = self.c(1);
        let shift = self.select(integral, one_bit, shift);
        let shift = self.select(small, one_bit, shift);
        let unit = self.bin(ShiftLeftLogical, one_bit, shift);
        let mask = self.imm(ISub, unit, 1);
        let remainder = self.bin(BitwiseAnd, magnitude, mask);
        let truncated = self.bin(ISub, magnitude, remainder);
        let rounded_up = self.bin(IAdd, truncated, unit);
        let encoded_one = self.c(one);
        let (round_up, small_up) = match operation {
            Operation::Floor | Operation::Ceil | Operation::Fract => {
                let sign_test = if operation == Operation::Ceil { IEqual } else { INotEqual };
                let direction = self.imm(sign_test, sign, 0);
                let fractional = self.imm(INotEqual, remainder, 0);
                let nonzero = self.imm(INotEqual, magnitude, 0);
                (self.bin(LogicalAnd, direction, fractional), self.bin(LogicalAnd, direction, nonzero))
            },
            Operation::RoundEven => {
                let half = self.imm(ShiftRightLogical, unit, 1);
                let above = self.bin(UGreaterThan, remainder, half);
                let tie = self.bin(IEqual, remainder, half);
                let whole = self.bin(ShiftRightLogical, truncated, shift);
                let odd = self.imm(BitwiseAnd, whole, 1);
                let odd = self.imm(INotEqual, odd, 0);
                let round_tie = self.bin(LogicalAnd, tie, odd);
                (self.bin(LogicalOr, above, round_tie), self.imm(UGreaterThan, magnitude, (bias - 1) << fraction))
            },
            Operation::Trunc => {
                let never = self.imm(INotEqual, one_bit, 1);
                (never, never)
            },
            _ => unreachable!(),
        };
        let small_result = self.select_imm(small_up, encoded_one, 0);
        let rounded = self.select(round_up, rounded_up, truncated);
        let rounded = self.select(small, small_result, rounded);
        let rounded = self.select(integral, magnitude, rounded);
        let result = self.bin(BitwiseOr, sign, rounded);
        if operation == Operation::Fract {
            let negative_floor = self.imm(BitwiseXor, result, self.format.sign());
            self.add(bits, negative_floor)
        } else {
            result
        }
    }

    fn scale(&mut self, bits: u32, delta: u32) -> u32 {
        let value = self.decompose(bits);
        let fraction = self.format.fraction;
        let (mantissa, exponent) = self.normalize(value.mantissa, value.exponent, fraction, OFFSET - fraction);
        let signed_order = self.imm(BitwiseXor, delta, 0x8000_0000);
        let below = self.imm(ULessThan, signed_order, 0x8000_0000 - 512);
        let above = self.imm(UGreaterThan, signed_order, 0x8000_0000 + 128);
        let least = self.c((-512i32) as u32);
        let most = self.c(128);
        let delta = self.select(below, least, delta);
        let delta = self.select(above, most, delta);
        // Offset the addition before saturating its unsigned exponent.
        let delta = self.imm(IAdd, delta, 512);
        let sum = self.bin(IAdd, exponent, delta);
        let nonnegative = self.imm(UGreaterThanEqual, sum, 512);
        let exponent = self.imm(ISub, sum, 512);
        let exponent = self.select_imm(nonnegative, exponent, 0);
        let mantissa = self.imm(ShiftLeftLogical, mantissa, 3);
        let result = self.round(value.sign, mantissa, exponent);
        let zero = self.imm(IEqual, value.magnitude, 0);
        let exceptional = self.imm(UGreaterThanEqual, value.magnitude, self.format.infinity());
        let unchanged = self.bin(LogicalOr, zero, exceptional);
        self.select(unchanged, bits, result)
    }

    fn sign(&mut self, bits: u32) -> u32 {
        let sign = self.imm(BitwiseAnd, bits, self.format.sign());
        let magnitude = self.imm(BitwiseAnd, bits, self.format.sign() - 1);
        let nonzero = self.imm(INotEqual, magnitude, 0);
        let one = self.c(self.format.bias() << self.format.fraction);
        let result = self.select_imm(nonzero, one, 0);
        self.bin(BitwiseOr, result, sign)
    }

    fn positive_integer(&mut self, value: u32) -> u32 {
        // Constants 1, 2 and 3 are representable at both precisions.
        let one = self.format.bias() << self.format.fraction;
        let bits = if value == 1 { one } else { one + (value << (self.format.fraction - 1)) };
        self.c(bits)
    }

    fn subtract(&mut self, a: u32, b: u32) -> u32 {
        let negative = self.imm(BitwiseXor, b, self.format.sign());
        self.add(a, negative)
    }

    fn ordered_compare(&mut self, op: Op, a: u32, b: u32) -> u32 {
        let sign = self.format.sign();
        let mut ordered_key = |a| {
            let magnitude = self.imm(BitwiseAnd, a, sign - 1);
            let nonzero = self.imm(INotEqual, magnitude, 0);
            let bits = self.select_imm(nonzero, a, 0);
            let reverse = self.imm(BitwiseXor, bits, sign | (sign - 1));
            let forward = self.imm(BitwiseXor, bits, sign);
            let negative = self.imm(UGreaterThanEqual, bits, sign);
            let key = self.select(negative, reverse, forward);
            let limit = self.c(self.format.infinity());
            let ordered = self.bin(UGreaterThanEqual, limit, magnitude);
            (key, ordered)
        };
        let (a, valid_a) = ordered_key(a);
        let (b, valid_b) = ordered_key(b);
        let ordered = self.bin(LogicalAnd, valid_a, valid_b);
        let comparison = self.bin(op, a, b);
        self.bin(LogicalAnd, ordered, comparison)
    }

    fn step(&mut self, edge: u32, value: u32) -> u32 {
        let below = self.ordered_compare(ULessThan, value, edge);
        let one = self.positive_integer(1);
        let zero = self.c(0);
        self.select(below, zero, one)
    }

    fn smooth_step(&mut self, low: u32, high: u32, value: u32) -> u32 {
        let delta = self.subtract(value, low);
        let span = self.subtract(high, low);
        let t = self.mul_div(FDiv, delta, span);
        let one = self.positive_integer(1);
        let two = self.positive_integer(2);
        let three = self.positive_integer(3);
        let zero = self.c(0);
        let below = self.ordered_compare(ULessThan, t, zero);
        let above = self.ordered_compare(ULessThan, one, t);
        let t = self.select(below, zero, t);
        let t = self.select(above, one, t);
        let squared = self.mul_div(FMul, t, t);
        let doubled = self.mul_div(FMul, two, t);
        let curve = self.subtract(three, doubled);
        let result = self.mul_div(FMul, squared, curve);
        let below = self.ordered_compare(UGreaterThanEqual, low, value);
        let above = self.ordered_compare(UGreaterThanEqual, value, high);
        let result = self.select(below, zero, result);
        self.select(above, one, result)
    }

    fn mix(&mut self, a: u32, b: u32, weight: u32) -> u32 {
        let one = self.positive_integer(1);
        let inverse = self.subtract(one, weight);
        let left = self.mul_div(FMul, a, inverse);
        let right = self.mul_div(FMul, b, weight);
        self.add(left, right)
    }

    fn shift_right_jam(&mut self, value: u32, shift: u32) -> u32 {
        let long = self.imm(UGreaterThan, shift, 31);
        let max_shift = self.c(31);
        let safe = self.select(long, max_shift, shift);
        let down = self.bin(ShiftRightLogical, value, safe);
        let zero = self.c(0);
        let down = self.select(long, zero, down);
        let back = self.bin(ShiftLeftLogical, down, safe);
        let lost = self.bin(INotEqual, value, back);
        let one = self.c(1);
        let sticky = self.select_imm(lost, one, 0);
        self.bin(BitwiseOr, down, sticky)
    }

    fn normalize(
        &mut self,
        mut value: u32,
        mut exponent: u32,
        high_bit: u32,
        floor: u32,
    ) -> (u32, u32) {
        for shift in [16, 8, 4, 2, 1] {
            if shift > high_bit {
                continue;
            }
            let small = self.imm(ULessThan, value, 1 << (high_bit + 1 - shift));
            let allowed = self.imm(UGreaterThanEqual, exponent, floor + shift);
            let use_shift = self.bin(LogicalAnd, small, allowed);
            let raised = self.imm(ShiftLeftLogical, value, shift);
            let exp = self.imm(ISub, exponent, shift);
            value = self.select(use_shift, raised, value);
            exponent = self.select(use_shift, exp, exponent);
        }
        (value, exponent)
    }

    fn carry(&mut self, value: u32, exponent: u32) -> (u32, u32) {
        let carry = self.imm(UGreaterThanEqual, value, 1 << (self.format.fraction + 4));
        let one = self.c(1);
        let raised = self.imm(IAdd, exponent, 1);
        let adjusted = self.shift_right_jam(value, one);
        (
            self.select(carry, adjusted, value),
            self.select(carry, raised, exponent),
        )
    }

    fn round(&mut self, sign: u32, value: u32, exponent: u32) -> u32 {
        let low = self.imm(ULessThan, exponent, MIN_EXPONENT);
        let minimum = self.c(MIN_EXPONENT);
        let deficit = self.bin(ISub, minimum, exponent);
        let shift = self.select_imm(low, deficit, 0);
        let significand = self.shift_right_jam(value, shift);
        let exponent = self.select(low, minimum, exponent);
        let parity = self.imm(ShiftRightLogical, significand, 3);
        let parity = self.imm(BitwiseAnd, parity, 1);
        let adjusted = self.bin(IAdd, significand, parity);
        let adjusted = self.imm(IAdd, adjusted, 3);
        let rounded = self.imm(ShiftRightLogical, adjusted, 3);
        let hidden = 1 << self.format.fraction;
        let carry = self.imm(UGreaterThanEqual, rounded, hidden * 2);
        let shifted = self.imm(ShiftRightLogical, rounded, 1);
        let mantissa = self.select(carry, shifted, rounded);
        let raised = self.imm(IAdd, exponent, 1);
        let exponent = self.select(carry, raised, exponent);
        let overflow = self.imm(
            UGreaterThanEqual,
            exponent,
            OFFSET + (1 << self.format.exponent) - 1,
        );
        let normal = self.imm(UGreaterThanEqual, mantissa, hidden);
        let exponent_bits = self.imm(ISub, exponent, OFFSET);
        let exponent_bits = self.imm(ShiftLeftLogical, exponent_bits, self.format.fraction);
        let exponent_bits = self.select_imm(normal, exponent_bits, 0);
        let fraction = self.imm(BitwiseAnd, mantissa, hidden - 1);
        let finite = self.bin(BitwiseOr, exponent_bits, fraction);
        let infinity = self.c(self.format.infinity());
        let magnitude = self.select(overflow, infinity, finite);
        self.bin(BitwiseOr, sign, magnitude)
    }

    fn add(&mut self, a: u32, b: u32) -> u32 {
        let left = self.decompose(a);
        let right = self.decompose(b);
        let swap = self.bin(ULessThan, left.magnitude, right.magnitude);
        let widest = self.select(swap, right.magnitude, left.magnitude);
        let other = self.select(swap, left.magnitude, right.magnitude);
        let exponent = self.select(swap, right.exponent, left.exponent);
        let least_exp = self.select(swap, left.exponent, right.exponent);
        let sign = self.select(swap, right.sign, left.sign);
        let equal_signs = self.bin(IEqual, left.sign, right.sign);
        let first = self.select(swap, right.mantissa, left.mantissa);
        let second = self.select(swap, left.mantissa, right.mantissa);
        let first = self.imm(ShiftLeftLogical, first, 3);
        let second = self.imm(ShiftLeftLogical, second, 3);
        let distance = self.bin(ISub, exponent, least_exp);
        let second = self.shift_right_jam(second, distance);
        let sum = self.bin(IAdd, first, second);
        let difference = self.bin(ISub, first, second);
        let (sum, sum_exp) = self.carry(sum, exponent);
        let (difference, diff_exp) =
            self.normalize(difference, exponent, self.format.fraction + 3, MIN_EXPONENT);
        let value = self.select(equal_signs, sum, difference);
        let exponent = self.select(equal_signs, sum_exp, diff_exp);
        let result = self.round(sign, value, exponent);
        let equal = self.bin(IEqual, widest, other);
        let different_signs = self.bin(INotEqual, left.sign, right.sign);
        let cancellation = self.bin(LogicalAnd, equal, different_signs);
        let zero = self.c(0);
        let result = self.select(cancellation, zero, result);
        let infinity = self.format.infinity();
        let infinite = self.imm(IEqual, widest, infinity);
        let inf_bits = self.imm(BitwiseOr, sign, infinity);
        let result = self.select(infinite, inf_bits, result);
        let invalid = self.bin(LogicalAnd, infinite, cancellation);
        let nan = self.imm(UGreaterThan, widest, infinity);
        let nan = self.bin(LogicalOr, nan, invalid);
        let qnan = self.c(infinity | (1 << (self.format.fraction - 1)));
        self.select(nan, qnan, result)
    }

    fn product(&mut self, a: u32, b: u32) -> Wide {
        if self.format.fraction < 12 {
            return Wide {
                low: self.bin(IMul, a, b),
                high: self.c(0),
            };
        }
        // Full 48-bit product, using 12-bit limbs so intermediates fit u32.
        let a0 = self.imm(BitwiseAnd, a, 4095);
        let a1 = self.imm(ShiftRightLogical, a, 12);
        let b0 = self.imm(BitwiseAnd, b, 4095);
        let b1 = self.imm(ShiftRightLogical, b, 12);
        let low = self.bin(IMul, a0, b0);
        let cross_a = self.bin(IMul, a1, b0);
        let cross_b = self.bin(IMul, a0, b1);
        let cross = self.bin(IAdd, cross_a, cross_b);
        let carry = self.imm(ShiftRightLogical, low, 12);
        let middle = self.bin(IAdd, cross, carry);
        let high = self.bin(IMul, a1, b1);
        let carry = self.imm(ShiftRightLogical, middle, 12);
        let high = self.bin(IAdd, high, carry);
        let mid = self.imm(BitwiseAnd, middle, 4095);
        let mid = self.imm(ShiftLeftLogical, mid, 12);
        let upper = self.imm(ShiftLeftLogical, high, 24);
        let tail = self.imm(BitwiseAnd, low, 4095);
        let low = self.bin(BitwiseOr, mid, tail);
        Wide {
            low: self.bin(BitwiseOr, upper, low),
            high: self.imm(ShiftRightLogical, high, 8),
        }
    }

    fn multiply_significands(&mut self, a: u32, b: u32) -> u32 {
        let product = self.product(a, b);
        let shift = self.format.fraction - 3;
        let high = self.imm(ShiftLeftLogical, product.high, 32 - shift);
        let low = self.imm(ShiftRightLogical, product.low, shift);
        let value = self.bin(BitwiseOr, high, low);
        let remainder = self.imm(ShiftLeftLogical, product.low, 32 - shift);
        let lost = self.imm(INotEqual, remainder, 0);
        let one = self.c(1);
        let sticky = self.select_imm(lost, one, 0);
        self.bin(BitwiseOr, value, sticky)
    }

    fn divide_significands(&mut self, a: u32, b: u32, smaller: u32) -> u32 {
        let double = self.imm(ShiftLeftLogical, a, 1);
        let mut remainder = self.select(smaller, double, a);
        let mut quotient = self.c(0);
        for _ in 0..(self.format.fraction + 4) {
            let enough = self.bin(UGreaterThanEqual, remainder, b);
            let difference = self.bin(ISub, remainder, b);
            remainder = self.select(enough, difference, remainder);
            remainder = self.imm(ShiftLeftLogical, remainder, 1);
            let one = self.c(1);
            let bit = self.select_imm(enough, one, 0);
            quotient = self.imm(ShiftLeftLogical, quotient, 1);
            quotient = self.bin(BitwiseOr, quotient, bit);
        }
        let lost = self.imm(INotEqual, remainder, 0);
        let one = self.c(1);
        let sticky = self.select_imm(lost, one, 0);
        self.bin(BitwiseOr, quotient, sticky)
    }

    fn mul_div(&mut self, op: Op, a: u32, b: u32) -> u32 {
        let a = self.decompose(a);
        let b = self.decompose(b);
        let sign = self.bin(BitwiseXor, a.sign, b.sign);
        let bit = self.format.fraction;
        let (left, left_exp) = self.normalize(a.mantissa, a.exponent, bit, OFFSET - bit);
        let (right, right_exp) = self.normalize(b.mantissa, b.exponent, bit, OFFSET - bit);
        let bias = (1 << (self.format.exponent - 1)) - 1;
        let (value, exponent) = if op == FMul {
            let value = self.multiply_significands(left, right);
            let sum = self.bin(IAdd, left_exp, right_exp);
            let exponent = self.imm(ISub, sum, OFFSET + bias);
            self.carry(value, exponent)
        } else {
            let smaller = self.bin(ULessThan, left, right);
            let value = self.divide_significands(left, right, smaller);
            let shifted = self.imm(IAdd, left_exp, bias + OFFSET);
            let exponent = self.bin(ISub, shifted, right_exp);
            let lowered = self.imm(ISub, exponent, 1);
            (value, self.select(smaller, lowered, exponent))
        };
        let result = self.round(sign, value, exponent);
        let limit = self.format.infinity();
        let a_inf = self.imm(IEqual, a.magnitude, limit);
        let b_inf = self.imm(IEqual, b.magnitude, limit);
        let a_zero = self.imm(IEqual, a.magnitude, 0);
        let b_zero = self.imm(IEqual, b.magnitude, 0);
        let a_nan = self.imm(UGreaterThan, a.magnitude, limit);
        let b_nan = self.imm(UGreaterThan, b.magnitude, limit);
        let nan = self.bin(LogicalOr, a_nan, b_nan);
        let (zero, infinity, indeterminate) = if op == FMul {
            let zero = self.bin(LogicalOr, a_zero, b_zero);
            let infinity = self.bin(LogicalOr, a_inf, b_inf);
            let indeterminate = self.bin(LogicalAnd, zero, infinity);
            (zero, infinity, indeterminate)
        } else {
            let zero = self.bin(LogicalOr, a_zero, b_inf);
            let infinity = self.bin(LogicalOr, a_inf, b_zero);
            let indeterminate = self.bin(LogicalAnd, zero, infinity);
            (zero, infinity, indeterminate)
        };
        let result = self.select(zero, sign, result);
        let inf_bits = self.imm(BitwiseOr, sign, limit);
        let result = self.select(infinity, inf_bits, result);
        let nan = self.bin(LogicalOr, nan, indeterminate);
        let qnan = self.c(limit | (1 << (bit - 1)));
        self.select(nan, qnan, result)
    }

    fn square_root(&mut self, bits: u32, inverse: bool) -> u32 {
        let value = self.decompose(bits);
        let fraction = self.format.fraction;
        let bias = (1 << (self.format.exponent - 1)) - 1;
        let (mantissa, exponent) = self.normalize(value.mantissa, value.exponent, fraction, OFFSET - fraction);
        let exponent = self.imm(IAdd, exponent, OFFSET - bias);
        let odd = self.imm(BitwiseAnd, exponent, 1);
        let mantissa = self.bin(ShiftLeftLogical, mantissa, odd);
        let exponent = self.imm(ShiftRightLogical, exponent, 1);
        let (radicand, fraction_lost, exponent) = if inverse {
            // The scaled reciprocal root is sqrt(2^(3*fraction + 8) / mantissa).
            // Retain the remainder of both integer operations for rounding.
            let (quotient, lost) = self.divide_root_radicand(mantissa);
            let normalized_exponent = self.c(2 * OFFSET + bias - 1);
            let exponent = self.bin(ISub, normalized_exponent, exponent);
            (quotient, lost, exponent)
        } else {
            let shift = fraction + 6;
            let high = self.imm(ShiftRightLogical, mantissa, 32 - shift);
            let low = self.imm(ShiftLeftLogical, mantissa, shift);
            (Wide { high, low }, self.c(0), self.imm(IAdd, exponent, bias))
        };
        let (root, remainder) = self.integer_square_root(radicand);
        let remainder = self.bin(BitwiseOr, remainder, fraction_lost);
        let lost = self.imm(INotEqual, remainder, 0);
        let one = self.c(1);
        let sticky = self.select_imm(lost, one, 0);
        let root = self.bin(BitwiseOr, root, sticky);
        let zero = self.c(0);
        let finite = self.round(zero, root, exponent);

        let infinity = self.format.infinity();
        let nan = self.imm(UGreaterThan, value.magnitude, infinity);
        let negative = self.imm(INotEqual, value.sign, 0);
        let invalid = self.bin(LogicalOr, nan, negative);
        let qnan = self.c(infinity | (1 << (fraction - 1)));
        let infinite = self.imm(IEqual, value.magnitude, infinity);
        let infinity_result = if inverse { zero } else { bits };
        let result = self.select(infinite, infinity_result, finite);
        let result = self.select(invalid, qnan, result);
        let zero_result = if inverse { self.imm(BitwiseOr, value.sign, infinity) } else { bits };
        let is_zero = self.imm(IEqual, value.magnitude, 0);
        self.select(is_zero, zero_result, result)
    }

    fn divide_root_radicand(&mut self, mantissa: u32) -> (Wide, u32) {
        let fraction = self.format.fraction;
        let one = self.c(1);
        let valid = self.imm(INotEqual, mantissa, 0);
        let divisor = self.select(valid, mantissa, one);
        // The denominator has at least fraction + 1 bits. Skip the leading
        // zero quotient bits while bringing down the sole nonzero input bit.
        let remainder = self.c(1 << (fraction - 1));
        let zero = self.c(0);
        let steps = self.c(2 * fraction + 9);
        let [remainder, low, high] = self.loop_values(steps, [remainder, zero, zero], |a, _, [remainder, low, high]| {
            let doubled = a.imm(ShiftLeftLogical, remainder, 1);
            let fits = a.bin(UGreaterThanEqual, doubled, divisor);
            let rest = a.bin(ISub, doubled, divisor);
            let remainder = a.select(fits, rest, doubled);
            let carry = a.imm(ShiftRightLogical, low, 31);
            let high = a.imm(ShiftLeftLogical, high, 1);
            let low = a.imm(ShiftLeftLogical, low, 1);
            let bit = a.select_imm(fits, one, 0);
            [remainder, a.bin(BitwiseOr, low, bit), a.bin(BitwiseOr, high, carry)]
        });
        (Wide { low, high }, remainder)
    }

    fn integer_square_root(&mut self, radicand: Wide) -> (u32, u32) {
        // Two input bits produce one root bit, including guard and round.
        let zero = self.c(0);
        let steps = self.c(self.format.fraction + 5);
        let [root, remainder] = self.loop_values(steps, [zero, zero], |a, bit, [root, remainder]| {
            let place = a.imm(ShiftLeftLogical, bit, 1);
            let high = a.imm(UGreaterThanEqual, place, 32);
            let word = a.select(high, radicand.high, radicand.low);
            let shift = a.imm(BitwiseAnd, place, 31);
            let pair = a.bin(ShiftRightLogical, word, shift);
            let pair = a.imm(BitwiseAnd, pair, 3);
            let remainder = a.imm(ShiftLeftLogical, remainder, 2);
            let remainder = a.bin(BitwiseOr, remainder, pair);
            let trial = a.imm(ShiftLeftLogical, root, 2);
            let trial = a.imm(BitwiseOr, trial, 1);
            let fits = a.bin(UGreaterThanEqual, remainder, trial);
            let rest = a.bin(ISub, remainder, trial);
            let remainder = a.select(fits, rest, remainder);
            let one = a.c(1);
            let next = a.select_imm(fits, one, 0);
            let root = a.imm(ShiftLeftLogical, root, 1);
            [a.bin(BitwiseOr, root, next), remainder]
        });
        (root, remainder)
    }

    fn loop_values<const N: usize>(&mut self, steps: u32, initial: [u32; N],
        body: impl FnOnce(&mut Self, u32, [u32; N]) -> [u32; N]) -> [u32; N] {
        let entry = self.block;
        let header = (self.fresh)();
        let inner = (self.fresh)();
        let continuing = (self.fresh)();
        let merge = (self.fresh)();
        let state = std::array::from_fn(|_| (self.fresh)());
        let next: [u32; N] = std::array::from_fn(|_| (self.fresh)());
        let remaining = (self.fresh)();
        let count = (self.fresh)();
        emit(self.code, Branch, &[header]);
        emit(self.code, Label, &[header]);
        for i in 0..N {
            emit(self.code, Phi, &[self.uint, state[i], initial[i], entry, next[i], continuing]);
        }
        emit(self.code, Phi, &[self.uint, remaining, steps, entry, count, continuing]);
        let more = self.imm(INotEqual, remaining, 0);
        emit(self.code, LoopMerge, &[merge, continuing, 0]);
        emit(self.code, BranchConditional, &[more, inner, merge]);
        emit(self.code, Label, &[inner]);
        let one = self.c(1);
        emit(self.code, ISub, &[self.uint, count, remaining, one]);
        let result = body(self, count, state);
        emit(self.code, Branch, &[continuing]);
        emit(self.code, Label, &[continuing]);
        for i in 0..N { emit(self.code, CopyObject, &[self.uint, next[i], result[i]]); }
        emit(self.code, Branch, &[header]);
        emit(self.code, Label, &[merge]);
        self.block = merge;
        state
    }

    fn remainder(&mut self, left: u32, right: u32, modulo: bool) -> u32 {
        let a = self.decompose(left);
        let b = self.decompose(right);
        let fraction = self.format.fraction;
        let (x, x_exp) = self.normalize(a.mantissa, a.exponent, fraction, OFFSET - fraction);
        let (y, y_exp) = self.normalize(b.mantissa, b.exponent, fraction, OFFSET - fraction);
        let smaller = self.bin(ULessThan, x_exp, y_exp);
        let shift = self.bin(ISub, x_exp, y_exp);
        let zero = self.c(0);
        let shift = self.select(smaller, zero, shift);
        let nonzero = self.imm(INotEqual, y, 0);
        let one = self.c(1);
        let divisor = self.select(nonzero, y, one);
        let initial = self.bin(UMod, x, divisor);
        let [reduced] = self.loop_values(shift, [initial], |a, _, [remainder]| {
            let doubled = a.imm(ShiftLeftLogical, remainder, 1);
            let fits = a.bin(UGreaterThanEqual, doubled, divisor);
            let reduced = a.bin(ISub, doubled, divisor);
            [a.select(fits, reduced, doubled)]
        });
        let significand = self.imm(ShiftLeftLogical, reduced, 3);
        let (significand, exponent) = self.normalize(significand, y_exp, fraction + 3, MIN_EXPONENT);
        let magnitude = self.round(a.sign, significand, exponent);
        let remainder = self.select(smaller, left, magnitude);
        let result = if modulo {
            let signs_differ = self.bin(INotEqual, a.sign, b.sign);
            let absolute = self.imm(BitwiseAnd, remainder, self.format.sign() - 1);
            let nonzero = self.imm(INotEqual, absolute, 0);
            let adjust = self.bin(LogicalAnd, signs_differ, nonzero);
            let adjusted = self.add(right, remainder);
            let signed = self.bin(BitwiseOr, b.sign, absolute);
            self.select(adjust, adjusted, signed)
        } else { remainder };
        let infinity = self.format.infinity();
        let left_invalid = self.imm(UGreaterThanEqual, a.magnitude, infinity);
        let right_nan = self.imm(UGreaterThan, b.magnitude, infinity);
        let right_zero = self.imm(IEqual, b.magnitude, 0);
        let invalid = self.bin(LogicalOr, left_invalid, right_nan);
        let invalid = self.bin(LogicalOr, invalid, right_zero);
        let qnan = self.c(infinity | (1 << (fraction - 1)));
        self.select(invalid, qnan, result)
    }

    fn wide_select(&mut self, condition: u32, yes: Wide, no: Wide) -> Wide {
        Wide {
            low: self.select(condition, yes.low, no.low),
            high: self.select(condition, yes.high, no.high),
        }
    }

    fn wide_left(&mut self, value: Wide, shift: u32) -> Wide {
        if shift >= 32 {
            let high = self.imm(ShiftLeftLogical, value.low, shift - 32);
            return Wide {
                low: self.c(0),
                high,
            };
        }
        let low = self.imm(ShiftLeftLogical, value.low, shift);
        let cross = self.imm(ShiftRightLogical, value.low, 32 - shift);
        let high = self.imm(ShiftLeftLogical, value.high, shift);
        Wide {
            low,
            high: self.bin(BitwiseOr, high, cross),
        }
    }

    fn wide_right_jam(&mut self, value: Wide, shift: u32) -> Wide {
        let bits = self.imm(BitwiseAnd, shift, 31);
        // Negation modulo 32 yields the cross-word shift. When zero, the
        // cross-word contribution must be discarded.
        let zero = self.c(0);
        let inverse = self.bin(ISub, zero, bits);
        let inverse = self.imm(BitwiseAnd, inverse, 31);
        let crosses_word = self.imm(UGreaterThanEqual, shift, 32);
        let all_lost = self.imm(UGreaterThanEqual, shift, 64);
        let nonzero_bits = self.imm(INotEqual, bits, 0);
        let low = self.bin(ShiftRightLogical, value.low, bits);
        let high = self.bin(ShiftRightLogical, value.high, bits);
        let cross = self.bin(ShiftLeftLogical, value.high, inverse);
        let cross = self.select_imm(nonzero_bits, cross, 0);
        let small_low = self.bin(BitwiseOr, low, cross);
        let small_back = self.bin(ShiftLeftLogical, low, bits);
        let large_back = self.bin(ShiftLeftLogical, high, bits);
        let small_lost = self.bin(INotEqual, small_back, value.low);
        let high_lost = self.bin(INotEqual, large_back, value.high);
        let low_nonzero = self.imm(INotEqual, value.low, 0);
        let high_nonzero = self.imm(INotEqual, value.high, 0);
        let large_lost = self.bin(LogicalOr, low_nonzero, high_lost);
        let total_lost = self.bin(LogicalOr, low_nonzero, high_nonzero);
        let one = self.c(1);
        let small_sticky = self.select_imm(small_lost, one, 0);
        let large_sticky = self.select_imm(large_lost, one, 0);
        let total_sticky = self.select_imm(total_lost, one, 0);
        let small = self.bin(BitwiseOr, small_low, small_sticky);
        let large = self.bin(BitwiseOr, high, large_sticky);
        let low = self.select(crosses_word, large, small);
        Wide {
            low: self.select(all_lost, total_sticky, low),
            high: self.select(crosses_word, zero, high),
        }
    }

    fn wide_normalize(&mut self, mut value: Wide, mut exponent: u32) -> (Wide, u32) {
        for step in [32, 16, 8, 4, 2, 1] {
            let small = if step == 32 {
                let high_zero = self.imm(IEqual, value.high, 0);
                let low_fits = self.imm(ULessThan, value.low, 1 << 31);
                self.bin(LogicalAnd, high_zero, low_fits)
            } else {
                self.imm(ULessThan, value.high, 1 << (31 - step))
            };
            let allowed = self.imm(UGreaterThanEqual, exponent, MIN_EXPONENT + step);
            let use_shift = self.bin(LogicalAnd, small, allowed);
            let raised = self.wide_left(value, step);
            let exp = self.imm(ISub, exponent, step);
            value = self.wide_select(use_shift, raised, value);
            exponent = self.select(use_shift, exp, exponent);
        }
        (value, exponent)
    }

    fn fused(&mut self, a: u32, b: u32, c: u32) -> u32 {
        let a = self.decompose(a);
        let b = self.decompose(b);
        let c = self.decompose(c);
        let fraction = self.format.fraction;
        let (x, x_exp) = self.normalize(a.mantissa, a.exponent, fraction, OFFSET - fraction);
        let (y, y_exp) = self.normalize(b.mantissa, b.exponent, fraction, OFFSET - fraction);
        let (z, z_exp) = self.normalize(c.mantissa, c.exponent, fraction, OFFSET - fraction);
        let bias = (1 << (self.format.exponent - 1)) - 1;
        let exp_sum = self.bin(IAdd, x_exp, y_exp);
        let product_exp = self.imm(ISub, exp_sum, OFFSET + bias);
        let product = self.product(x, y);
        let product = self.wide_left(product, 62 - 2 * fraction);
        let carry = self.imm(UGreaterThanEqual, product.high, 1 << 31);
        let one = self.c(1);
        let reduced = self.wide_right_jam(product, one);
        let product = self.wide_select(carry, reduced, product);
        let raised = self.imm(IAdd, product_exp, 1);
        let product_exp = self.select(carry, raised, product_exp);
        let addend = Wide {
            low: z,
            high: self.c(0),
        };
        let addend = self.wide_left(addend, 62 - fraction);
        let product_sign = self.bin(BitwiseXor, a.sign, b.sign);

        let a_zero = self.imm(IEqual, a.magnitude, 0);
        let b_zero = self.imm(IEqual, b.magnitude, 0);
        let c_zero = self.imm(IEqual, c.magnitude, 0);
        let product_zero = self.bin(LogicalOr, a_zero, b_zero);
        let zero = self.c(0);
        let product_exp = self.select(product_zero, zero, product_exp);
        let z_exp = self.select(c_zero, zero, z_exp);
        let smaller_exp = self.bin(ULessThan, product_exp, z_exp);
        let equal_exp = self.bin(IEqual, product_exp, z_exp);
        let smaller_high = self.bin(ULessThan, product.high, addend.high);
        let equal_high = self.bin(IEqual, product.high, addend.high);
        let smaller_low = self.bin(ULessThan, product.low, addend.low);
        let tail_smaller = self.bin(LogicalAnd, equal_high, smaller_low);
        let fraction_smaller = self.bin(LogicalOr, smaller_high, tail_smaller);
        let same_exp_and_smaller = self.bin(LogicalAnd, equal_exp, fraction_smaller);
        let swap = self.bin(LogicalOr, smaller_exp, same_exp_and_smaller);
        let first = self.wide_select(swap, addend, product);
        let other = self.wide_select(swap, product, addend);
        let exponent = self.select(swap, z_exp, product_exp);
        let other_exp = self.select(swap, product_exp, z_exp);
        let distance = self.bin(ISub, exponent, other_exp);
        let other = self.wide_right_jam(other, distance);
        let sign = self.select(swap, c.sign, product_sign);
        let subtract = self.bin(INotEqual, product_sign, c.sign);
        let sum_low = self.bin(IAdd, first.low, other.low);
        let sum_high = self.bin(IAdd, first.high, other.high);
        let carry = self.bin(ULessThan, sum_low, first.low);
        let carry = self.select_imm(carry, one, 0);
        let sum = Wide {
            low: sum_low,
            high: self.bin(IAdd, sum_high, carry),
        };
        let diff_low = self.bin(ISub, first.low, other.low);
        let diff_high = self.bin(ISub, first.high, other.high);
        let borrow = self.bin(ULessThan, first.low, other.low);
        let borrow = self.select_imm(borrow, one, 0);
        let diff = Wide {
            low: diff_low,
            high: self.bin(ISub, diff_high, borrow),
        };
        let significand = self.wide_select(subtract, diff, sum);
        let carry = self.imm(UGreaterThanEqual, significand.high, 1 << 31);
        let reduced = self.wide_right_jam(significand, one);
        let significand = self.wide_select(carry, reduced, significand);
        let raised = self.imm(IAdd, exponent, 1);
        let exponent = self.select(carry, raised, exponent);
        let (significand, exponent) = self.wide_normalize(significand, exponent);
        let shift = self.c(62 - fraction - 3);
        let significand = self.wide_right_jam(significand, shift).low;
        let zero_significand = self.imm(IEqual, significand, 0);
        let cancelled = self.bin(LogicalAnd, zero_significand, subtract);
        let sign = self.select(cancelled, zero, sign);
        let result = self.round(sign, significand, exponent);

        let limit = self.format.infinity();
        let a_inf = self.imm(IEqual, a.magnitude, limit);
        let b_inf = self.imm(IEqual, b.magnitude, limit);
        let c_inf = self.imm(IEqual, c.magnitude, limit);
        let product_inf = self.bin(LogicalOr, a_inf, b_inf);
        let any_inf = self.bin(LogicalOr, product_inf, c_inf);
        let inf_sign = self.select(product_inf, product_sign, c.sign);
        let inf_bits = self.imm(BitwiseOr, inf_sign, limit);
        let result = self.select(any_inf, inf_bits, result);
        let zero_times_inf = self.bin(LogicalAnd, product_inf, product_zero);
        let both_inf = self.bin(LogicalAnd, product_inf, c_inf);
        let opposite_inf = self.bin(LogicalAnd, both_inf, subtract);
        let invalid = self.bin(LogicalOr, zero_times_inf, opposite_inf);
        let a_nan = self.imm(UGreaterThan, a.magnitude, limit);
        let b_nan = self.imm(UGreaterThan, b.magnitude, limit);
        let c_nan = self.imm(UGreaterThan, c.magnitude, limit);
        let nan = self.bin(LogicalOr, a_nan, b_nan);
        let nan = self.bin(LogicalOr, nan, c_nan);
        let nan = self.bin(LogicalOr, nan, invalid);
        let qnan = self.c(limit | (1 << (fraction - 1)));
        self.select(nan, qnan, result)
    }

    fn convert(&mut self, bits: u32) -> u32 {
        let target = self.format;
        let source = if target.fraction == 10 {
            Format {
                fraction: 23,
                exponent: 8,
            }
        } else {
            Format {
                fraction: 10,
                exponent: 5,
            }
        };
        self.format = source;
        let number = self.decompose(bits);
        let (mantissa, exponent) = self.normalize(
            number.mantissa,
            number.exponent,
            source.fraction,
            OFFSET - source.fraction,
        );
        self.format = target;
        let source_bias = (1 << (source.exponent - 1)) - 1;
        let target_bias = (1 << (target.exponent - 1)) - 1;
        let exponent = self.imm(IAdd, exponent, target_bias);
        let exponent = self.imm(ISub, exponent, source_bias);
        let sign = if target.fraction == 10 {
            self.imm(ShiftRightLogical, number.sign, 16)
        } else {
            self.imm(ShiftLeftLogical, number.sign, 16)
        };
        let significand = if target.fraction == 10 {
            let shift = self.c(source.fraction - target.fraction - 3);
            self.shift_right_jam(mantissa, shift)
        } else {
            self.imm(
                ShiftLeftLogical,
                mantissa,
                target.fraction - source.fraction + 3,
            )
        };
        let finite = self.round(sign, significand, exponent);
        let zero = self.imm(IEqual, number.magnitude, 0);
        let finite = self.select(zero, sign, finite);
        let infinite = self.imm(IEqual, number.magnitude, source.infinity());
        let inf_bits = self.imm(BitwiseOr, sign, target.infinity());
        let result = self.select(infinite, inf_bits, finite);
        let nan = self.imm(UGreaterThan, number.magnitude, source.infinity());
        let qnan = self.c(target.infinity() | (1 << (target.fraction - 1)));
        self.select(nan, qnan, result)
    }
}

pub(super) fn helper(
    operation: Operation,
    format: Format,
    types: [u32; 3],
    function: u32,
    declarations: &mut Vec<u32>,
    code: &mut Vec<u32>,
    constants: &mut BTreeMap<u32, u32>,
    fresh: &mut dyn FnMut() -> u32,
) {
    let [uint, boolean, signature] = types;
    emit(code, Function, &[uint, function, 0, signature]);
    let arguments = (0..operation.arity()).map(|_| fresh()).collect::<Vec<_>>();
    for &argument in &arguments {
        emit(code, FunctionParameter, &[uint, argument]);
    }
    let entry = fresh();
    emit(code, Label, &[entry]);
    let mut builder = Arithmetic {
        uint,
        boolean,
        block: entry,
        format,
        fresh,
        code,
        declarations,
        constants,
    };
    let [a, rest @ ..] = arguments.as_slice() else { unreachable!() };
    let result = match operation {
        Operation::Add => builder.add(*a, rest[0]),
        Operation::Multiply => builder.mul_div(FMul, *a, rest[0]),
        Operation::Divide => builder.mul_div(FDiv, *a, rest[0]),
        Operation::Convert => builder.convert(*a),
        Operation::FusedMultiplyAdd => builder.fused(*a, rest[0], rest[1]),
        Operation::SquareRoot | Operation::InverseSquareRoot =>
            builder.square_root(*a, operation == Operation::InverseSquareRoot),
        Operation::Remainder | Operation::Modulo => builder.remainder(*a, rest[0], operation == Operation::Modulo),
        Operation::Trunc | Operation::Floor | Operation::Ceil | Operation::RoundEven | Operation::Fract =>
            builder.integral(*a, operation),
        Operation::ScaleByPowerOfTwo => builder.scale(*a, rest[0]),
        Operation::Sign => builder.sign(*a),
        Operation::Radians | Operation::Degrees => {
            // pi/180 and 180/pi rounded once to the destination encoding.
            let factor = match (operation, format.fraction) {
                (Operation::Radians, 10) => 0x2478,
                (Operation::Radians, _) => 0x3c8efa35,
                (Operation::Degrees, 10) => 0x5329,
                _ => 0x42652ee1,
            };
            let factor = builder.c(factor);
            builder.mul_div(FMul, *a, factor)
        },
        Operation::Step => builder.step(*a, rest[0]),
        Operation::SmoothStep => builder.smooth_step(*a, rest[0], rest[1]),
        Operation::Mix => builder.mix(*a, rest[0], rest[1]),
    };
    emit(builder.code, ReturnValue, &[result]);
    emit(builder.code, FunctionEnd, &[]);
}
