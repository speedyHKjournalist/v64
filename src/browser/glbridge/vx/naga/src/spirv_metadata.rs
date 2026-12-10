//! Remove non-semantic extended instruction sets before semantic parsing.
//! SPIR-V guarantees that their result IDs are only consumed by other
//! non-semantic instructions. Keep the original module for guest capture.

use spirv::Op;
use std::{borrow::Cow, collections::BTreeSet};

fn string(words: &[u32]) -> impl Iterator<Item = u8> + '_ {
    words
        .iter()
        .flat_map(|word| word.to_le_bytes())
        .take_while(|&byte| byte != 0)
}

pub(super) fn strip(words: &[u32]) -> Result<Cow<'_, [u32]>, String> {
    let mut rest = words.get(5..).ok_or("invalid SPIR-V header")?;
    let mut metadata_sets = BTreeSet::new();
    let mut output: Option<Vec<u32>> = None;
    while let Some(&header) = rest.first() {
        let count = (header >> 16) as usize;
        if count == 0 || count > rest.len() {
            return Err("invalid SPIR-V metadata instruction length".into());
        }
        let (instruction, next) = rest.split_at(count);
        let omit = match (Op::from_u32(header & 0xffff), &instruction[1..]) {
            (Some(Op::ExtInstImport), [id, name @ ..])
                if string(name).take(12).eq(b"NonSemantic.".iter().copied()) =>
            {
                metadata_sets.insert(*id);
                true
            },
            (Some(Op::ExtInst | Op::ExtInstWithForwardRefsKHR), [_, _, set, ..]) => {
                metadata_sets.contains(set)
            },
            (Some(Op::Extension), name) => {
                string(name).eq(b"SPV_KHR_non_semantic_info".iter().copied())
                    || string(name).eq(b"SPV_KHR_relaxed_extended_instruction".iter().copied())
            },
            _ => false,
        };
        if omit {
            output.get_or_insert_with(|| words[..words.len() - rest.len()].to_vec());
        } else if let Some(output) = output.as_mut() {
            output.extend_from_slice(instruction);
        }
        rest = next;
    }
    Ok(output.map_or_else(|| Cow::Borrowed(words), Cow::Owned))
}
