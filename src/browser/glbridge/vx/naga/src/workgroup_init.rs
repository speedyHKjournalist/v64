//! WGSL initializes freshly allocated workgroup memory to zero before any
//! invocation starts. A SPIR-V Workgroup initializer can only be OpConstantNull.
use spirv::{Op, StorageClass};

pub(super) fn lower(words: &[u32]) -> Vec<u32> {
    let mut out = words[..5].to_vec();
    let mut zeroes = std::collections::BTreeSet::new();
    let mut rest = &words[5..];
    while let Some(&head) = rest.first() {
        let count = (head >> 16) as usize;
        if count == 0 || count > rest.len() { return words.to_vec(); }
        let (w, next) = rest.split_at(count);
        rest = next;
        match (Op::from_u32(head & 0xffff), &w[1..]) {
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
