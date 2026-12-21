//! WGSL forbids overlapping pointer arguments, including a parameter
//! aliasing a private global accessed by the callee. Inline straight-line
//! load/store helpers that explicitly allow aliasing in SPIR-V.
use super::float_controls2::emit;
use spirv::{Decoration, Op::{self, *}};
use std::{borrow::Cow, collections::{BTreeMap, BTreeSet}};

pub(super) fn lower(words: &[u32]) -> Cow<'_, [u32]> {
    if !words.windows(3).any(|w| w[0] == (3 << 16 | Decorate as u32) && w[2] == Decoration::Aliased as u32) {
        return Cow::Borrowed(words);
    }
    let mut instructions = Vec::new();
    let mut aliased = BTreeSet::new();
    let mut functions = BTreeMap::new();
    let mut start = None;
    let mut rest = &words[5..];
    while let Some(&head) = rest.first() {
        let n = (head >> 16) as usize;
        if n == 0 || n > rest.len() { return Cow::Borrowed(words); }
        let (raw, tail) = rest.split_at(n);
        let op = Op::from_u32(head & 65535);
        match (op, &raw[1..]) {
            (Some(Decorate), [id, kind]) if *kind == Decoration::Aliased as u32 => { aliased.insert(*id); }
            (Some(Function), [_, id, ..]) => start = Some((*id, instructions.len() + 1)),
            (Some(FunctionEnd), _) => if let Some((id, first)) = start.take() {
                functions.insert(id, first..instructions.len());
            },
            _ => (),
        }
        instructions.push((op, raw));
        rest = tail;
    }
    let mut out = words[..5].to_vec();
    let mut bound = words[3];
    for &(op, raw) in &instructions {
        let (Some(FunctionCall), [ty, result, callee, args @ ..]) = (op, &raw[1..]) else {
            out.extend_from_slice(raw);
            continue;
        };
        let Some(range) = functions.get(callee) else { out.extend_from_slice(raw); continue; };
        let body = &instructions[range.clone()];
        if body.len() < args.len() + 2 || body[args.len()].0 != Some(Label) ||
            !body[..args.len()].iter().all(|(op, w)| *op == Some(FunctionParameter) && w.len() == 3) ||
            !body[..args.len()].iter().any(|(_, w)| aliased.contains(&w[2])) ||
            body.last().unwrap().0 != Some(ReturnValue) ||
            !body[args.len()+1..body.len()-1].iter().all(|(op, _)| matches!(op, Some(Load | Store))) {
            out.extend_from_slice(raw);
            continue;
        }
        let mut ids: BTreeMap<_, _> = body.iter().zip(args).map(|((_, w), arg)| (w[2], *arg)).collect();
        for &(op, w) in &body[args.len()+1..] {
            let mut a = w[1..].to_vec();
            let resolve = |id| *ids.get(&id).unwrap_or(&id);
            match op {
                Some(Load) => {
                    a[2] = resolve(a[2]);
                    ids.insert(a[1], bound);
                    a[1] = bound;
                    bound += 1;
                    emit(&mut out, Load, &a);
                },
                Some(Store) => {
                    a[0] = resolve(a[0]);
                    a[1] = resolve(a[1]);
                    emit(&mut out, Store, &a);
                },
                Some(ReturnValue) => emit(&mut out, CopyObject, &[*ty, *result, resolve(a[0])]),
                _ => unreachable!(),
            }
        }
    }
    out[3] = bound;
    Cow::Owned(out)
}
