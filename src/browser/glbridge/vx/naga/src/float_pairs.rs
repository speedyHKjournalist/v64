//! Keep the built-in frexp/modf pair local to the expression. WGSL's
//! predeclared result is distinct from a SPIR-V user-defined block type.
use super::float_controls2::emit;
use spirv::Op::{self, *};
use std::{borrow::Cow, collections::BTreeMap};

pub(super) fn lower(words: &[u32]) -> Cow<'_, [u32]> {
    let mut code = Vec::new();
    let mut set = None;
    let mut rest = &words[5..];
    while let Some(&h) = rest.first() {
        let count = (h >> 16) as usize;
        if count == 0 || count > rest.len() {
            return Cow::Borrowed(words);
        }
        let (raw, tail) = rest.split_at(count);
        rest = tail;
        let op = Op::from_u32(h & 65535);
        if let (Some(ExtInstImport), &[id, 0x4c534c47, 0x6474732e, 0x3035342e, 0]) = (op, &raw[1..])
        {
            set = Some(id);
        }
        code.push((op, &raw[1..], raw));
    }
    let Some(set) = set else {
        return Cow::Borrowed(words);
    };
    if !code
        .iter()
        .any(|&(op, a, _)| matches!((op,a), (Some(ExtInst), [_,_,s,35|36|51|52,..]) if *s == set))
    {
        return Cow::Borrowed(words);
    }
    let mut pairs = BTreeMap::new();
    let mut pointers = BTreeMap::new();
    let mut pointee = BTreeMap::new();
    let mut floats = BTreeMap::new();
    let mut uint = None;
    let mut boolean = None;
    for &(op, a, _) in &code {
        match (op, a) {
            (Some(TypeStruct), &[id, a, b]) => {
                pairs.insert(id, (a, b));
            },
            (Some(TypePointer), &[id, _, ty]) => {
                pointers.insert(id, ty);
            },
            (Some(TypeFloat), &[id, width]) => {
                floats.insert(id, width);
            },
            (Some(TypeBool), &[id]) => boolean = Some(id),
            (Some(TypeInt), &[id, 32, 0]) => uint = Some(id),
            (_, &[ty, id, ..]) if pointers.contains_key(&ty) => {
                pointee.insert(id, pointers[&ty]);
            },
            _ => (),
        }
    }
    let mut next = words[3];
    let mut fresh = || {
        next += 1;
        next - 1
    };
    let mut out = words[..5].to_vec();
    let mut extra = Vec::new();
    let mut at = None;
    let mut structs = BTreeMap::new();
    let u = uint.unwrap_or_else(|| {
        let t = fresh();
        emit(&mut extra, TypeInt, &[t, 32, 0]);
        t
    });
    let b = boolean.unwrap_or_else(|| {
        let t = fresh();
        emit(&mut extra, TypeBool, &[t]);
        t
    });
    let [sign_mask, mag_mask, inf, zero] = [0x80000000, 0x7fffffff, 0x7f800000, 0].map(|value| {
        let v = fresh();
        emit(&mut extra, Constant, &[u, v, value]);
        v
    });
    let mut half_zeros = BTreeMap::new();
    for (op, a, raw) in code {
        if op == Some(Function) {
            at.get_or_insert(out.len());
        }
        let (Some(ExtInst), &[ty, id, s, opcode @ (35 | 36 | 51 | 52), arg, ref tail @ ..]) =
            (op, a)
        else {
            out.extend_from_slice(raw);
            continue;
        };
        if s != set {
            out.extend_from_slice(raw);
            continue;
        }
        let (first, second) = match (opcode, tail) {
            (35 | 51, [ptr]) if pointee.contains_key(ptr) => (ty, pointee[ptr]),
            (36 | 52, []) if pairs.contains_key(&ty) => pairs[&ty],
            _ => {
                out.extend_from_slice(raw);
                continue;
            },
        };
        let pair = *structs.entry((first, second)).or_insert_with(|| {
            let t = fresh();
            emit(&mut extra, TypeStruct, &[t, first, second]);
            t
        });
        let half_zero = (opcode >= 51 && floats.get(&first) == Some(&16)).then(|| {
            *half_zeros.entry(first).or_insert_with(|| {
                let v = fresh();
                emit(&mut extra, Constant, &[first, v, 0]);
                v
            })
        });
        let mut inst = |op, ty, args: &[u32]| {
            let v = fresh();
            let mut operands = vec![ty, v];
            operands.extend_from_slice(args);
            emit(&mut out, op, &operands);
            v
        };
        let result = inst(ExtInst, pair, &[s, opcode + (opcode & 1), arg]);
        let mut frac = inst(CompositeExtract, first, &[result, 0]);
        let mut other = inst(CompositeExtract, second, &[result, 1]);
        if let Some(zero) = half_zero {
            // Widened frexp may canonicalize -0. Keep the input bits on zero.
            let is_zero = inst(FOrdEqual, b, &[arg, zero]);
            frac = inst(Select, first, &[is_zero, arg, frac]);
        }
        if floats.get(&first) == Some(&32) {
            // Restore the sign of an exact zero and avoid inf - inf in modf.
            let bits = inst(Bitcast, u, &[arg]);
            let sign = inst(BitwiseAnd, u, &[bits, sign_mask]);
            let abs = inst(BitwiseAnd, u, &[bits, mag_mask]);
            let infinite = inst(IEqual, b, &[abs, inf]);
            let mut signed = |value| {
                let v = inst(Bitcast, u, &[value]);
                let m = inst(BitwiseAnd, u, &[v, mag_mask]);
                let exact = inst(IEqual, b, &[m, zero]);
                inst(Select, u, &[exact, sign, v])
            };
            let f = signed(frac);
            let (f, o) = if opcode <= 36 {
                let o = signed(other);
                (
                    inst(Select, u, &[infinite, sign, f]),
                    Some(inst(Select, u, &[infinite, bits, o])),
                )
            } else {
                (f, None)
            };
            frac = inst(Bitcast, first, &[f]);
            if let Some(o) = o {
                other = inst(Bitcast, second, &[o]);
            }
        }
        if let [ptr] = tail {
            emit(&mut out, Store, &[*ptr, other]);
            emit(&mut out, CopyObject, &[ty, id, frac]);
        } else {
            emit(&mut out, CompositeConstruct, &[ty, id, frac, other]);
        }
    }
    if let Some(at) = at {
        out.splice(at..at, extra);
    }
    out[3] = next;
    Cow::Owned(out)
}
