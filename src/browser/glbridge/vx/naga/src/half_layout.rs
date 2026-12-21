//! Preserve guest matrix pitches across the SPIR-V reader. Naga represents
//! matrices with a native column pitch only. Software half reads the buffer
//! as words and uses the original pitch, including inside arrays of structs.
use naga::{Handle, Module, Type, TypeInner};
use spirv::{Decoration, Op};
use std::collections::BTreeMap;

pub fn prepare(words: &mut Vec<u32>) -> Result<BTreeMap<String, u32>, String> {
    let mut half = std::collections::BTreeSet::new();
    let mut columns = BTreeMap::new();
    let mut matrices = BTreeMap::new();
    let mut members = BTreeMap::new();
    let mut pitches = BTreeMap::new();
    let mut rows = BTreeMap::new();
    let mut used = std::collections::BTreeSet::new();
    let mut declarations = Vec::new();
    let mut insert = None;
    let mut i = 5;
    while i < words.len() {
        let end = i + (words[i] >> 16) as usize;
        if end <= i || end > words.len() {
            return Err("invalid instruction size".into());
        }
        let op = Op::from_u32(words[i] & 65535);
        let args = &words[i + 1..end];
        match (op, args) {
            (Some(Op::TypeFloat), &[id, 16]) => {
                half.insert(id);
            },
            (Some(Op::TypeVector), &[id, scalar, n]) if half.contains(&scalar) => {
                columns.insert(id, if n == 2 { 4 } else { 8 });
            },
            (Some(Op::TypeMatrix | Op::TypeArray | Op::TypeRuntimeArray), &[id, base, ..]) => {
                if let Some(&pitch) = columns.get(&base).or_else(|| matrices.get(&base)) {
                    matrices.insert(id, pitch);
                }
            },
            (Some(Op::TypeStruct), &[id, ref fields @ ..]) => {
                for (n, ty) in fields.iter().enumerate() {
                    if let Some(&pitch) = matrices.get(ty) {
                        members.insert((id, n as u32), pitch);
                    }
                }
            },
            (Some(Op::MemberDecorate), &[id, member, dec, pitch])
                if dec == Decoration::MatrixStride as u32 =>
            {
                pitches.insert((id, member), (i, pitch));
            },
            (Some(Op::MemberDecorate), &[id, member, dec])
                if dec == Decoration::RowMajor as u32 =>
            {
                rows.insert((id, member), ());
            },
            (Some(Op::MemberName), &[id, member, ..]) => {
                used.insert(
                    args[2..]
                        .iter()
                        .flat_map(|w| w.to_le_bytes())
                        .take_while(|b| *b != 0)
                        .collect::<Vec<_>>(),
                );
                declarations.push((id, member, i, end));
            },
            _ => {},
        }
        if matches!(op, Some(Op::Decorate | Op::MemberDecorate | Op::TypeVoid)) {
            insert.get_or_insert(i);
        }
        i = end;
    }
    pitches.retain(|key, (_, pitch)| members.get(key).is_some_and(|native| native != pitch));
    let mut result = BTreeMap::new();
    let mut names = Vec::new();
    for (&(id, member), &(at, pitch)) in &pitches {
        if rows.contains_key(&(id, member)) {
            continue;
        }
        let mut name = format!("vx_pitch_{id}_{member}");
        while used.contains(name.as_bytes()) {
            name.push('x');
        }
        let size = (name.len() + 1).div_ceil(4);
        names.extend([
            ((size as u32 + 3) << 16) | Op::MemberName as u32,
            id,
            member,
        ]);
        let mut bytes = name.as_bytes().to_vec();
        bytes.resize(size * 4, 0);
        names.extend(
            bytes
                .chunks_exact(4)
                .map(|c| u32::from_le_bytes(c.try_into().unwrap())),
        );
        result.insert(name, pitch);
        words[at..at + 5].fill(1 << 16);
    }
    for (id, member, start, end) in declarations {
        if pitches.contains_key(&(id, member)) && !rows.contains_key(&(id, member)) {
            words[start..end].fill(1 << 16);
        }
    }
    if let Some(at) = insert {
        words.splice(at..at, names);
        *words = super::strip_nops(words);
    }
    Ok(result)
}

pub fn fields(module: &Module, ty: Handle<Type>, pitches: &BTreeMap<String, u32>) -> String {
    let TypeInner::Struct { ref members, .. } = module.types[ty].inner else {
        return "null".into();
    };
    let fields: Vec<_> = members
        .iter()
        .map(|m| {
            let (base, stride) = match module.types[m.ty].inner {
                TypeInner::Array { base, stride, .. } => (base, stride),
                _ => (m.ty, 0),
            };
            let pitch = m
                .name
                .as_ref()
                .and_then(|n| pitches.get(n))
                .copied()
                .unwrap_or(0);
            if pitch == 0 && !matches!(module.types[base].inner, TypeInner::Struct { .. }) {
                return format!("[{},{stride}]", m.offset);
            }
            format!(
                "[{},{stride},{pitch},{}]",
                m.offset,
                fields(module, base, pitches)
            )
        })
        .collect();
    format!("[{}]", fields.join(","))
}
