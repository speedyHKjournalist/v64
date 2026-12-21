//! SPIR-V chooses integer signedness by opcode, independently of the
//! declared result and operand signedness. WGSL resolves overloaded functions
//! from their argument types instead.
use super::float_controls2::emit;
use spirv::Op::{self, *};
use std::collections::{BTreeMap, BTreeSet};

pub(super) fn lower(words: &[u32]) -> Vec<u32> {
    let mut rest = &words[5..];
    let mut out = words[..5].to_vec();
    let mut next = words[3];
    let mut fresh = || {
        next += 1;
        next - 1
    };
    let mut integers = BTreeMap::new();
    let mut shapes = BTreeMap::new();
    let mut glsl = BTreeSet::new();
    let mut boolean = None;
    let mut relaxed = None;
    let mut declarations = Vec::new();
    let mut functions = None;
    let mut label = 0;
    let mut exits = BTreeMap::new();
    let mut phis = Vec::new();
    while let Some(&header) = rest.first() {
        let size = (header >> 16) as usize;
        if size == 0 || size > rest.len() {
            return words.to_vec();
        }
        let (raw, tail) = rest.split_at(size);
        rest = tail;
        let op = Op::from_u32(header & 65535);
        let a = &raw[1..];
        let operation = match (op, a) {
            (Some(TypeBool), &[id]) => {
                boolean = Some(id);
                None
            },
            (Some(TypeInt), &[id, 32, sign]) => {
                integers.insert((sign, 1), id);
                shapes.insert(id, (sign, 1));
                None
            },
            (Some(TypeVector), &[id, base, n @ 2..=4]) if shapes.contains_key(&base) => {
                let sign = shapes[&base].0;
                integers.insert((sign, n), id);
                shapes.insert(id, (sign, n));
                None
            },
            (Some(ExtInstImport), &[id, 0x4c534c47, 0x6474732e, 0x3035342e, 0]) => {
                glsl.insert(id);
                None
            },
            (Some(Function), _) => {
                functions.get_or_insert(out.len());
                None
            },
            (Some(Label), &[id]) => {
                label = id;
                None
            },
            (Some(Phi), _) => {
                phis.extend((out.len() + 4..out.len() + size).step_by(2));
                None
            },
            (Some(ExtInst), [_, _, set, code, ..]) if glsl.contains(set) => match code {
                5 | 7 | 39 | 42 | 45 | 74 => Some((1, 4)),
                38 | 41 | 44 | 75 => Some((0, 4)),
                _ => None,
            },
            (Some(SDiv | SRem | SMod | ShiftRightArithmetic), [_, _, _, _]) => Some((1, 2)),
            (Some(BitFieldUExtract), [_, _, _, _, _]) => Some((0, 2)),
            (Some(UDiv | UMod | ShiftRightLogical), [_, _, _, _]) => Some((0, 2)),
            (Some(AtomicSMin | AtomicSMax), [_, _, _, _, _, _]) => Some((1, 5)),
            (Some(AtomicUMin | AtomicUMax), [_, _, _, _, _, _]) => Some((0, 5)),
            _ => None,
        };
        let Some((sign, first)) = operation else {
            out.extend_from_slice(raw);
            continue;
        };
        let (ty, id) = (a[0], a[1]);
        let Some(&(original, lanes)) = shapes.get(&ty) else {
            out.extend_from_slice(raw);
            continue;
        };
        if original == sign {
            out.extend_from_slice(raw);
            continue;
        }
        let base = *integers.entry((sign, 1)).or_insert_with(|| {
            let t = fresh();
            emit(&mut declarations, TypeInt, &[t, 32, sign]);
            t
        });
        let target = *integers.entry((sign, lanes)).or_insert_with(|| {
            let t = fresh();
            emit(&mut declarations, TypeVector, &[t, base, lanes]);
            t
        });
        if first == 5 {
            // Atomic extrema cannot cast the underlying pointer. Compare in
            // the opcode's domain and retry the exchange on contention.
            let (ptr, scope, semantics, value) = (a[2], a[3], a[4], a[5]);
            let b = *boolean.get_or_insert_with(|| {
                let t = fresh();
                emit(&mut declarations, TypeBool, &[t]);
                t
            });
            let zero = *relaxed.get_or_insert_with(|| {
                let c = fresh();
                emit(&mut declarations, Constant, &[ty, c, 0]);
                c
            });
            let (head, body, retry, done) = (fresh(), fresh(), fresh(), fresh());
            let (lhs, rhs, test, replacement, old, success) =
                (fresh(), fresh(), fresh(), fresh(), fresh(), fresh());
            let compare = match op.unwrap() {
                AtomicSMin => SLessThan,
                AtomicSMax => SGreaterThan,
                AtomicUMin => ULessThan,
                _ => UGreaterThan,
            };
            emit(&mut out, Bitcast, &[target, lhs, value]);
            emit(&mut out, Branch, &[head]);
            emit(&mut out, Label, &[head]);
            emit(&mut out, LoopMerge, &[done, retry, 0]);
            emit(&mut out, Branch, &[body]);
            emit(&mut out, Label, &[body]);
            emit(&mut out, AtomicLoad, &[ty, id, ptr, scope, zero]);
            emit(&mut out, Bitcast, &[target, rhs, id]);
            emit(&mut out, compare, &[b, test, lhs, rhs]);
            emit(&mut out, Select, &[ty, replacement, test, value, id]);
            emit(
                &mut out,
                AtomicCompareExchange,
                &[ty, old, ptr, scope, semantics, zero, replacement, id],
            );
            emit(&mut out, IEqual, &[b, success, old, id]);
            emit(&mut out, BranchConditional, &[success, done, retry]);
            emit(&mut out, Label, &[retry]);
            emit(&mut out, Branch, &[head]);
            emit(&mut out, Label, &[done]);
            exits.insert(label, done);
            continue;
        }
        let result = fresh();
        let mut args = vec![target, result];
        args.extend_from_slice(&a[2..first]);
        for (i, &input) in a[first..].iter().enumerate() {
            if i > 0 && matches!(op, Some(ShiftRightArithmetic | ShiftRightLogical | BitFieldUExtract)) {
                args.push(input);
                continue;
            }
            let cast = fresh();
            emit(&mut out, Bitcast, &[target, cast, input]);
            args.push(cast);
        }
        emit(&mut out, op.unwrap(), &args);
        emit(&mut out, Bitcast, &[ty, id, result]);
    }
    for at in phis {
        if let Some(&end) = exits.get(&out[at]) {
            out[at] = end;
        }
    }
    if let Some(at) = functions {
        out.splice(at..at, declarations);
    }
    out[3] = next;
    out
}
