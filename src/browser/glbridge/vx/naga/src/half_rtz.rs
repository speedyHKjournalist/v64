//! Round binary32 values toward zero on the binary16 grid before FConvert.
//! Every finite result is exactly representable by the native conversion.
use super::float_controls2::emit;
use spirv::{Decoration, Op::{self, *}};
use std::collections::{BTreeMap, BTreeSet};

pub(super) fn lower(words: &[u32], instructions: &[(Option<Op>, &[u32], &[u32])]) -> Option<Vec<u32>> {
    let rtz = |op, a: &[u32]| op == Some(Decorate) && matches!(a, [_, kind, 1] if *kind == Decoration::FPRoundingMode as u32);
    let ids: BTreeSet<_> = instructions.iter().filter_map(|&(op, a, _)|
        rtz(op, a).then(|| a[0])).collect();
    let quantized = instructions.iter().filter(|i| i.0 == Some(QuantizeToF16)).count();
    if ids.is_empty() && quantized == 0 { return None; }
    let mut shapes = BTreeMap::new();
    let mut types = BTreeMap::new();
    let mut uint = None;
    let mut boolean = None;
    for &(op, a, _) in instructions {
        match (op, a) {
            (Some(TypeFloat), &[id, width]) => { shapes.insert(id, (id, width, 1)); }
            (Some(TypeVector), &[id, scalar, lanes]) if shapes.contains_key(&scalar) => {
                shapes.insert(id, (scalar, shapes[&scalar].1, lanes));
            }
            (Some(TypeInt), &[id, 32, 0]) => uint = Some(id),
            (Some(TypeBool), &[id]) => boolean = Some(id),
            (_, &[ty, id, ..]) if shapes.contains_key(&ty) => { types.insert(id, ty); }
            _ => (),
        }
    }
    let mut next = words[3];
    let mut fresh = || { next += 1; next - 1 };
    let mut out = words[..5].to_vec();
    let mut extra = Vec::new();
    let uint = uint.unwrap_or_else(|| {
        let id = fresh();
        emit(&mut extra, TypeInt, &[id, 32, 0]);
        id
    });
    let boolean = boolean.unwrap_or_else(|| {
        let id = fresh();
        emit(&mut extra, TypeBool, &[id]);
        id
    });
    let mut constants = BTreeMap::new();
    for value in [0, 1, 13, 23, 103, 113, 126, 4095, 0xffffe000, 0x477fe000, 0x7f800000, 0x7fffffff, 0x80000000] {
        let id = fresh();
        constants.insert(value, id);
        emit(&mut extra, Constant, &[uint, id, value]);
    }
    let mut lowered = 0;
    for &(op, a, raw) in instructions {
        if rtz(op, a) { continue; }
        if op == Some(Function) { out.append(&mut extra); }
        let (Some(FConvert | QuantizeToF16), &[ty, id, arg]) = (op, a) else { out.extend_from_slice(raw); continue; };
        let quantize = op == Some(QuantizeToF16);
        if !quantize && !ids.contains(&id) { out.extend_from_slice(raw); continue; }
        let source = *types.get(&arg)?;
        let &(scalar, 32, lanes) = shapes.get(&source)? else { return None; };
        if !quantize && shapes.get(&ty)?.1 != 16 { return None; }
        let mut inst = |op, result_type, operands: &[u32]| {
            let v = fresh();
            let mut a = vec![result_type, v];
            a.extend_from_slice(operands);
            emit(&mut out, op, &a);
            v
        };
        let mut components = Vec::new();
        let c = &constants;
        for lane in 0..lanes {
            let f = if lanes == 1 { arg } else { inst(CompositeExtract, scalar, &[arg, lane]) };
            let bits = inst(Bitcast, uint, &[f]);
            let sign = inst(BitwiseAnd, uint, &[bits, c[&0x80000000]]);
            let abs = inst(BitwiseAnd, uint, &[bits, c[&0x7fffffff]]);
            let exponent = inst(ShiftRightLogical, uint, &[abs, c[&23]]);
            // Subnormals lose another bit for each exponent below -14.
            let small = inst(ULessThan, boolean, &[exponent, c[&113]]);
            if quantize {
                // Round the retained mantissa to nearest even, flushing
                // binary16 subnormals and preserving the sign of zero.
                let high = inst(ShiftRightLogical, uint, &[abs, c[&13]]);
                let odd = inst(BitwiseAnd, uint, &[high, c[&1]]);
                let bias = inst(IAdd, uint, &[odd, c[&4095]]);
                let biased = inst(IAdd, uint, &[abs, bias]);
                let rounded = inst(BitwiseAnd, uint, &[biased, c[&0xffffe000]]);
                let overflow = inst(UGreaterThan, boolean, &[abs, c[&0x477fe000]]);
                let nan = inst(UGreaterThan, boolean, &[abs, c[&0x7f800000]]);
                let magnitude = inst(Select, uint, &[overflow, c[&0x7f800000], rounded]);
                let magnitude = inst(Select, uint, &[small, c[&0], magnitude]);
                let magnitude = inst(Select, uint, &[nan, abs, magnitude]);
                let value = inst(BitwiseOr, uint, &[sign, magnitude]);
                components.push(inst(Bitcast, scalar, &[value]));
                continue;
            }
            let tiny = inst(ULessThan, boolean, &[exponent, c[&103]]);
            let shift = inst(ISub, uint, &[c[&126], exponent]);
            let shift = inst(Select, uint, &[small, shift, c[&13]]);
            let shift = inst(Select, uint, &[tiny, c[&23], shift]);
            let high = inst(ShiftRightLogical, uint, &[abs, shift]);
            let truncated = inst(ShiftLeftLogical, uint, &[high, shift]);
            let finite = inst(ULessThan, boolean, &[abs, c[&0x7f800000]]);
            let overflow = inst(UGreaterThan, boolean, &[abs, c[&0x477fe000]]);
            let clamped = inst(Select, uint, &[overflow, c[&0x477fe000], truncated]);
            let magnitude = inst(Select, uint, &[tiny, c[&0], clamped]);
            let magnitude = inst(Select, uint, &[finite, magnitude, abs]);
            let rounded = inst(BitwiseOr, uint, &[sign, magnitude]);
            components.push(inst(Bitcast, scalar, &[rounded]));
        }
        let input = if lanes == 1 { components[0] } else { inst(CompositeConstruct, source, &components) };
        emit(&mut out, if quantize { CopyObject } else { FConvert }, &[ty, id, input]);
        lowered += 1;
    }
    if lowered != ids.len() + quantized { return None; }
    out[3] = next;
    Some(out)
}
