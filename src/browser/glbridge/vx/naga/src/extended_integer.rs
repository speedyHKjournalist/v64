//! SPIR-V extended arithmetic returns a pair of words per component.
//! Keep all products in 32 bits, carrying between two 16-bit halves.
use spirv::Op;
use std::collections::BTreeMap;

fn emit(out: &mut Vec<u32>, op: Op, args: &[u32]) {
    out.push(((args.len() + 1) as u32) << 16 | op as u32);
    out.extend_from_slice(args);
}

pub(super) fn lower(words: &[u32]) -> Vec<u32> {
    use Op::*;
    if !words[5..].iter().any(|&w| w == (6 << 16 | BitFieldSExtract as u32) || w == (5 << 16 | ShiftRightArithmetic as u32) || w >= (5 << 16 | IAddCarry as u32) && w <= (5 << 16 | SMulExtended as u32)) {
        return words.to_vec();
    }
    let mut rest = &words[5..];
    let mut output = words[..5].to_vec();
    let mut bound = words[3];
    let mut fresh = || {
        let id = bound;
        bound += 1;
        id
    };
    let mut declarations = Vec::new();
    let mut first = None;
    let mut types = BTreeMap::new();
    let mut signed = BTreeMap::new();
    let mut pairs = BTreeMap::new();
    let mut cache = BTreeMap::new();
    while let Some(&head) = rest.first() {
        let n = (head >> 16) as usize;
        if n == 0 || n > rest.len() {
            return words.to_vec();
        }
        let (raw, tail) = rest.split_at(n);
        rest = tail;
        match (Op::from_u32(head & 0xffff), &raw[1..]) {
            (Some(TypeInt), [id, 32, sign]) => {
                if *sign == 1 { signed.insert(1, *id); }
                types.insert(*id, (*id, 1));
            },
            (Some(TypeVector), [id, base, count @ 2..=4]) if types.contains_key(base) => {
                if signed.get(&1) == Some(base) { signed.insert(*count, *id); }
                types.insert(*id, (*base, *count));
            },
            (Some(TypeStruct), [id, a, b]) if a == b && types.contains_key(a) => {
                pairs.insert(*id, *a);
            },
            (Some(Function), _) => {
                first.get_or_insert(output.len());
            },
            (Some(op @ (BitFieldSExtract | ShiftRightArithmetic)), [ty, id, value, operands @ ..]) if types.contains_key(ty) => {
                // SPIR-V chooses signedness by opcode. WGSL uses the operand type.
                let (word, lanes) = types[ty];
                let base = *signed.entry(1).or_insert_with(|| {
                    let id = fresh();
                    emit(&mut declarations, TypeInt, &[id, 32, 1]);
                    id
                });
                let signed_ty = *signed.entry(lanes).or_insert_with(|| {
                    let id = fresh();
                    emit(&mut declarations, TypeVector, &[id, base, lanes]);
                    id
                });
                let input = if word == base { *value } else {
                    let v = fresh();
                    emit(&mut output, Bitcast, &[signed_ty, v, *value]);
                    v
                };
                let result = if word == base { *id } else { fresh() };
                if op == ShiftRightArithmetic {
                    let [amount] = operands else { return words.to_vec() };
                    emit(&mut output, op, &[signed_ty, result, input, *amount]);
                    if result != *id { emit(&mut output, Bitcast, &[*ty, *id, result]); }
                    continue;
                }
                let [offset, count] = operands else { return words.to_vec() };
                // Some Metal backends sign extend a zero-width field. A valid
                // width is 0..=32, so -width >> 31 masks only empty fields.
                let shift = *cache.entry((base, 31)).or_insert_with(|| {
                    let c = fresh();
                    emit(&mut declarations, Constant, &[base, c, 31]);
                    c
                });
                let (width, negative, mask, extracted) = (fresh(), fresh(), fresh(), fresh());
                emit(&mut output, Bitcast, &[base, width, *count]);
                emit(&mut output, SNegate, &[base, negative, width]);
                emit(&mut output, ShiftRightArithmetic, &[base, mask, negative, shift]);
                let mask = if lanes == 1 {
                    mask
                } else {
                    let vector = fresh();
                    let mut args = vec![signed_ty, vector];
                    args.resize(2 + lanes as usize, mask);
                    emit(&mut output, CompositeConstruct, &args);
                    vector
                };
                emit(&mut output, BitFieldSExtract, &[signed_ty, extracted, input, *offset, *count]);
                emit(&mut output, BitwiseAnd, &[signed_ty, result, extracted, mask]);
                if result != *id { emit(&mut output, Bitcast, &[*ty, *id, result]); }
                continue;
            },
            (
                Some(op @ (IAddCarry | ISubBorrow | SMulExtended | UMulExtended)),
                [result, id, a, b],
            ) if pairs.contains_key(result) => {
                let ty = pairs[result];
                let (base, lanes) = types[&ty];
                let mut constant = |value| {
                    *cache.entry((ty, value)).or_insert_with(|| {
                        let scalar = fresh();
                        emit(&mut declarations, Constant, &[base, scalar, value]);
                        if lanes == 1 {
                            return scalar;
                        }
                        let vector = fresh();
                        let mut args = vec![ty, vector];
                        args.resize(2 + lanes as usize, scalar);
                        emit(&mut declarations, ConstantComposite, &args);
                        vector
                    })
                };
                let mask = constant(65535);
                let shift = constant(16);
                let sign = constant(31);
                let mut binary = |op, a, b| {
                    let id = fresh();
                    emit(&mut output, op, &[ty, id, a, b]);
                    id
                };
                let (lo, hi) = if matches!(op, IAddCarry | ISubBorrow) {
                    // Subtraction is a + ~b + 1. Detect borrow from the
                    // sign bit of (~a & b) | (~(a ^ b) & difference).
                    let sub = op == ISubBorrow;
                    let low = binary(if sub { ISub } else { IAdd }, *a, *b);
                    let either = binary(BitwiseXor, *a, *b);
                    let common = binary(BitwiseAnd, if sub { either } else { *a }, *b);
                    let propagated = if sub {
                        let different = binary(BitwiseAnd, either, low);
                        binary(BitwiseXor, low, different)
                    } else {
                        let kept = binary(BitwiseAnd, either, low);
                        binary(BitwiseXor, either, kept)
                    };
                    let carry = binary(BitwiseOr, common, propagated);
                    (low, binary(ShiftRightLogical, carry, sign))
                } else {
                    let high_shift =
                        if op == SMulExtended { ShiftRightArithmetic } else { ShiftRightLogical };
                    let al = binary(BitwiseAnd, *a, mask);
                    let bl = binary(BitwiseAnd, *b, mask);
                    let ah = binary(high_shift, *a, shift);
                    let bh = binary(high_shift, *b, shift);
                    let ll = binary(IMul, al, bl);
                    // The low halves are unsigned even for signed operands.
                    // Keep exactly their 16 carry bits after a signed WGSL shift.
                    let carry = binary(high_shift, ll, shift);
                    let carry = if op == SMulExtended { binary(BitwiseAnd, carry, mask) } else { carry };
                    let lh = binary(IMul, al, bh);
                    let middle = binary(IAdd, lh, carry);
                    let upper = binary(high_shift, middle, shift);
                    let lower = binary(BitwiseAnd, middle, mask);
                    let hl = binary(IMul, ah, bl);
                    let mid = binary(IAdd, hl, lower);
                    let carry = binary(high_shift, mid, shift);
                    let hh = binary(IMul, ah, bh);
                    let high = binary(IAdd, hh, upper);
                    (binary(IMul, *a, *b), binary(IAdd, high, carry))
                };
                emit(&mut output, CompositeConstruct, &[*result, *id, lo, hi]);
                continue;
            },
            _ => (),
        }
        output.extend_from_slice(raw);
    }
    if let Some(at) = first {
        output.splice(at..at, declarations);
        output[3] = bound;
    }
    output
}
