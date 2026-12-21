//! WGSL initializes freshly allocated workgroup memory to zero before any
//! invocation starts. A SPIR-V Workgroup initializer can only be OpConstantNull.
use spirv::{Op, StorageClass};

pub(super) fn lower(words: &[u32]) -> Vec<u32> {
    let mut out = words[..5].to_vec();
    let mut zeroes = std::collections::BTreeSet::new();
    // The SPIR-V reader supplies built-in defaults for output globals.
    // Materialize explicit initializers after the entry block's local variables.
    let mut entries = std::collections::BTreeMap::new();
    let mut outputs = std::collections::BTreeMap::new();
    let mut entry: Option<&[u32]> = None;
    let mut in_block = false;
    let mut rest = &words[5..];
    while let Some(&head) = rest.first() {
        let count = (head >> 16) as usize;
        if count == 0 || count > rest.len() { return words.to_vec(); }
        let (w, next) = rest.split_at(count);
        rest = next;
        let op = Op::from_u32(head & 0xffff);
        if in_block && !matches!(op, Some(Op::Variable | Op::Line | Op::NoLine)) {
            for id in entry.take().into_iter().flatten() {
                if let Some(&init) = outputs.get(id) {
                    out.extend([3 << 16 | Op::Store as u32, *id, init]);
                }
            }
            in_block = false;
        }
        match (op, &w[1..]) {
            (Some(Op::EntryPoint), [_, id, name_and_ids @ ..]) => {
                if let Some(end) = name_and_ids.iter().position(|word| word.to_le_bytes().contains(&0)) {
                    entries.insert(*id, &name_and_ids[end + 1..]);
                }
            }
            (Some(Op::Function), [_, id, ..]) => entry = entries.get(id).copied(),
            (Some(Op::Label), _) if entry.is_some() => in_block = true,
            (Some(Op::Variable), &[ty, id, class, init]) if class == StorageClass::Output as u32 => {
                outputs.insert(id, init);
                out.extend([4 << 16 | Op::Variable as u32, ty, id, class]);
                continue;
            }
            (Some(Op::ConstantNull), &[_, id]) => { zeroes.insert(id); }
            (Some(Op::Variable), &[ty, id, class, init])
                if class == StorageClass::Workgroup as u32 && zeroes.contains(&init) => {
                    out.extend([4 << 16 | Op::Variable as u32, ty, id, class]);
                    continue;
                }
            _ => (),
        }
        out.extend_from_slice(w);
    }
    out
}

/// Resolve immutable private pointer initializers to the original workgroup
/// object. Preserve actual pointer variables if they escape or are assigned.
pub(super) fn private_aliases(words: &[u32]) -> Vec<u32> {
    use std::collections::{BTreeMap, BTreeSet};
    use Op::*;
    let mut code = Vec::new();
    let mut groups = BTreeMap::new();
    let mut aliases = BTreeMap::new();
    let mut void = BTreeSet::new();
    let mut rest = &words[5..];
    while let Some(&head) = rest.first() {
        let count = (head >> 16) as usize;
        if count == 0 || count > rest.len() { return words.to_vec(); }
        let (raw, tail) = rest.split_at(count);
        let op = Op::from_u32(head & 65535);
        match (op, &raw[1..]) {
            (Some(TypeVoid), &[id]) => { void.insert(id); }
            (Some(Variable), &[ty, id, class, ..]) if class == StorageClass::Workgroup as u32 => {
                groups.insert(id, ty);
            }
            (Some(Variable), &[_, id, class, target]) if class == StorageClass::Private as u32 && groups.contains_key(&target) => {
                aliases.insert(id, target);
            }
            _ => (),
        }
        code.push((op, raw));
        rest = tail;
    }
    aliases.retain(|id, _| code.iter().all(|&(op, raw)| !super::blockarrays::names(raw, *id) ||
        op == Some(Variable) && raw[2] == *id || op == Some(Load) && raw.len() == 4 && raw[3] == *id ||
        op == Some(EntryPoint)));
    let mut unused: BTreeSet<_> = code.iter().filter_map(|&(op, raw)| match (op, &raw[1..]) {
        (Some(Variable), [ty, id, ..]) if aliases.contains_key(id) => Some(*ty),
        _ => None,
    }).collect();
    unused.retain(|ty| code.iter().all(|&(op, raw)| !super::blockarrays::names(raw, *ty) ||
        op == Some(Variable) && aliases.contains_key(&raw[2])));
    let mut out = words[..5].to_vec();
    let mut declarations = Vec::new();
    let mut first_function = None;
    let mut result = None;
    let mut zeros = BTreeMap::new();
    for (op, raw) in code {
        match (op, &raw[1..]) {
            (Some(TypePointer), [id, ..]) if unused.contains(id) => continue,
            (Some(Variable), [_, id, ..]) if aliases.contains_key(id) => continue,
            (Some(Load), &[ty, id, ptr]) if aliases.contains_key(&ptr) => {
                super::float_controls2::emit(&mut out, CopyObject, &[ty, id, aliases[&ptr]]);
                continue;
            }
            (Some(Name | Decorate), [id, ..]) if aliases.contains_key(id) || unused.contains(id) => continue,
            (Some(EntryPoint), [_, _, name @ ..]) if !aliases.is_empty() => {
                if let Some(end) = name.iter().position(|w| w.to_le_bytes().contains(&0)) {
                    let mut args = raw[1..4+end].to_vec();
                    args.extend(name[end+1..].iter().filter(|id| !aliases.contains_key(id)));
                    super::float_controls2::emit(&mut out, EntryPoint, &args);
                    continue;
                }
            }
            (Some(Extension), name) if !aliases.is_empty() && name.iter().flat_map(|v| v.to_le_bytes())
                .take_while(|b| *b != 0).eq(b"SPV_KHR_variable_pointers".iter().copied()) => continue,
            (Some(Function), [ty, ..]) => {
                first_function.get_or_insert(out.len());
                result = (!void.contains(ty)).then_some(*ty);
            }
            // WGSL needs a syntactic return even on the unreachable
            // default and merge paths of an exhaustive SPIR-V switch.
            (Some(Unreachable), _) if result.is_none() => {
                super::float_controls2::emit(&mut out, Return, &[]);
                continue;
            }
            (Some(Unreachable), _) if result.is_some() => {
                let ty = result.unwrap();
                let value = *zeros.entry(ty).or_insert_with(|| {
                    let id = out[3];
                    out[3] += 1;
                    super::float_controls2::emit(&mut declarations, ConstantNull, &[ty, id]);
                    id
                });
                super::float_controls2::emit(&mut out, ReturnValue, &[value]);
                continue;
            }
            _ => (),
        }
        out.extend_from_slice(raw);
    }
    if let Some(at) = first_function { out.splice(at..at, declarations); }
    out
}
