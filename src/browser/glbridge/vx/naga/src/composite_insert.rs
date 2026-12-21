//! Bound the size of nested composite updates. Rebuilding every enclosing
//! aggregate for each insert duplicates the previous expression repeatedly.
//! Materialize each updated value before processing the next SSA instruction.
use super::float_controls2::emit;
use spirv::Op::{self, *};
use std::{borrow::Cow, collections::BTreeMap};

pub(super) fn lower(words: &[u32]) -> Cow<'_, [u32]> {
    if !words
        .iter()
        .any(|&w| w & 65535 == CompositeInsert as u32 && w >> 16 >= 8)
    {
        return Cow::Borrowed(words);
    }
    let mut next = words[3];
    let mut fresh = || {
        next += 1;
        next - 1
    };
    let mut types = BTreeMap::new();
    let mut pointers = BTreeMap::new();
    let mut uint = None;
    let mut indices = BTreeMap::new();
    let mut slots = BTreeMap::new();
    let mut extra = Vec::new();
    let mut declarations = None;
    let mut entry = None;
    let mut locals = Vec::new();
    let mut out = words[..5].to_vec();
    let mut rest = &words[5..];
    let class = spirv::StorageClass::Function as u32;
    while let Some(&header) = rest.first() {
        let len = (header >> 16) as usize;
        if len == 0 || len > rest.len() {
            return Cow::Borrowed(words);
        }
        let (raw, tail) = rest.split_at(len);
        rest = tail;
        let op = Op::from_u32(header & 65535);
        match (op, &raw[1..]) {
            (Some(TypeInt), &[id, 32, 0]) => uint = Some(id),
            (Some(TypePointer), &[id, storage, ty]) if storage == class => {
                pointers.insert(ty, id);
            },
            (Some(TypeStruct | TypeArray | TypeMatrix | TypeVector), [id, members @ ..]) => {
                types.insert(*id, (op, members));
            },
            (Some(Function), _) => {
                declarations.get_or_insert(out.len());
            },
            (Some(Label), _) => {
                entry.get_or_insert(out.len() + len);
            },
            (Some(FunctionEnd), _) => {
                if let Some(pos) = entry.take() {
                    out.splice(pos..pos, locals.drain(..));
                }
                slots.clear();
            },
            (Some(CompositeInsert), &[ty, id, value, base, ref path @ ..]) if path.len() >= 3 => {
                let mut field = ty;
                for &index in path {
                    let Some(&(kind, members)) = types.get(&field) else {
                        return Cow::Borrowed(words);
                    };
                    let i = if kind == Some(TypeStruct) { index as usize } else { 0 };
                    let Some(&child) = members.get(i) else {
                        return Cow::Borrowed(words);
                    };
                    field = child;
                }
                let [root_ptr, field_ptr] = [ty, field].map(|t| {
                    *pointers.entry(t).or_insert_with(|| {
                        let p = fresh();
                        emit(&mut extra, TypePointer, &[p, class, t]);
                        p
                    })
                });
                let slot = *slots.entry(ty).or_insert_with(|| {
                    let s = fresh();
                    emit(&mut locals, Variable, &[root_ptr, s, class]);
                    s
                });
                let u = *uint.get_or_insert_with(|| {
                    let t = fresh();
                    emit(&mut extra, TypeInt, &[t, 32, 0]);
                    t
                });
                let ptr = fresh();
                let mut args = vec![field_ptr, ptr, slot];
                for &i in path {
                    args.push(*indices.entry(i).or_insert_with(|| {
                        let c = fresh();
                        emit(&mut extra, Constant, &[u, c, i]);
                        c
                    }));
                }
                emit(&mut out, Store, &[slot, base]);
                emit(&mut out, AccessChain, &args);
                emit(&mut out, Store, &[ptr, value]);
                emit(&mut out, Load, &[ty, id, slot]);
                continue;
            },
            _ => (),
        }
        out.extend_from_slice(raw);
    }
    if indices.is_empty() {
        return Cow::Borrowed(words);
    }
    let Some(pos) = declarations else {
        return Cow::Borrowed(words);
    };
    out.splice(pos..pos, extra);
    out[3] = next;
    Cow::Owned(out)
}
