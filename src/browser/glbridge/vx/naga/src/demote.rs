//! Preserve SPIR-V's non-terminating demote through Naga. Naga's Kill
//! terminates a block, while WGSL discard continues as a helper invocation.
use spirv::{BuiltIn, Capability, Decoration, Op};
use std::{borrow::Cow, collections::HashSet};

fn opcode(words: &[u32]) -> Option<Op> {
    Op::from_u32(words[0] & 0xffff)
}

fn emit(out: &mut Vec<u32>, opcode: Op, operands: &[u32]) {
    out.push((operands.len() as u32 + 1) << 16 | opcode as u32);
    out.extend_from_slice(operands);
}

fn spirv_string(words: &[u32]) -> Vec<u8> {
    words.iter().flat_map(|word| word.to_le_bytes()).take_while(|&byte| byte != 0).collect()
}

fn extension_or_capability(op: Option<Op>, args: &[u32]) -> bool {
    match (op, args) {
        (Some(Op::Capability), [capability]) => *capability == Capability::DemoteToHelperInvocation as u32,
        (Some(Op::Extension), _) => spirv_string(args) == b"SPV_EXT_demote_to_helper_invocation",
        _ => false,
    }
}

/// Replace demote sites with calls to a dedicated no-op function. Its final
/// shader performs discard. Retaining an ordinary call during Naga validation
/// also keeps valid derivative operations in uniform control flow.
pub(super) fn lower(words: &[u32]) -> Result<(Cow<'_, [u32]>, Option<String>), String> {
    let mut instructions = Vec::new();
    let mut rest = words.get(5..).ok_or("invalid SPIR-V header")?;
    let mut has_demote = false;
    let mut has_extension = false;
    while let Some(&head) = rest.first() {
        let count = (head >> 16) as usize;
        if count == 0 || count > rest.len() {
            return Err("invalid SPIR-V instruction size".into());
        }
        let (instruction, next) = rest.split_at(count);
        rest = next;
        let op = opcode(instruction);
        let args = &instruction[1..];
        match (op, args) {
            (Some(Op::IsHelperInvocationEXT), _) => {
                return Err("SPIR-V helper invocation query is unsupported".into());
            }
            (Some(Op::Decorate), [_, decoration, builtin]) |
            (Some(Op::MemberDecorate), [_, _, decoration, builtin])
                if *decoration == Decoration::BuiltIn as u32 && *builtin == BuiltIn::HelperInvocation as u32 => {
                return Err("SPIR-V helper invocation query is unsupported".into());
            }
            (Some(Op::DemoteToHelperInvocation), []) => has_demote = true,
            _ => has_extension |= extension_or_capability(op, args),
        }
        instructions.push(instruction);
    }
    if !has_demote && !has_extension {
        return Ok((Cow::Borrowed(words), None));
    }
    let mut out = words[..5].to_vec();
    if !has_demote {
        for instruction in instructions {
            if !extension_or_capability(opcode(instruction), &instruction[1..]) {
                out.extend_from_slice(instruction);
            }
        }
        return Ok((Cow::Owned(out), None));
    }

    let mut bound = words[3];
    let mut fresh = || -> Result<u32, String> {
        let id = bound;
        bound = bound.checked_add(1).ok_or("SPIR-V id overflow")?;
        Ok(id)
    };
    let helper = fresh()?;
    let label = fresh()?;
    let names: HashSet<_> = instructions.iter().filter_map(|w| {
        match opcode(w) {
            Some(Op::Name) => w.get(2..),
            Some(Op::MemberName | Op::EntryPoint) => w.get(3..),
            _ => None,
        }.map(spirv_string)
    }).collect();
    let mut name = format!("vx_demote_helper_{helper}_call");
    while names.contains(name.as_bytes()) {
        name.push('x');
    }
    let mut named = false;
    let mut defined = false;
    let mut void = None;
    let mut signature = None;
    for instruction in instructions {
        let op = opcode(instruction);
        if !named && matches!(instruction[0] & 0xffff, 19..=39 | 71..=75) {
            let mut operands = vec![helper];
            operands.extend(crate::geometry::string_words(&name));
            emit(&mut out, Op::Name, &operands);
            named = true;
        }
        match (op, &instruction[1..]) {
            (Some(Op::TypeVoid), [ty]) => void = Some(*ty),
            (Some(Op::TypeFunction), [id, ty]) if Some(*ty) == void => signature = Some(*id),
            (Some(Op::Function), _) if !defined => {
                let ty = void.ok_or("demote module has no void type")?;
                let signature = signature.ok_or("demote module has no void function signature")?;
                emit(&mut out, Op::Function, &[ty, helper, 0, signature]);
                emit(&mut out, Op::Label, &[label]);
                emit(&mut out, Op::Return, &[]);
                emit(&mut out, Op::FunctionEnd, &[]);
                defined = true;
            }
            (Some(Op::DemoteToHelperInvocation), []) if defined => {
                let id = fresh()?;
                emit(&mut out, Op::FunctionCall, &[void.unwrap(), id, helper]);
                continue;
            }
            _ => {}
        }
        if !extension_or_capability(op, &instruction[1..]) {
            out.extend_from_slice(instruction);
        }
    }
    if !named || !defined {
        return Err("invalid SPIR-V demote function".into());
    }
    out[3] = bound;
    Ok((Cow::Owned(out), Some(name)))
}

/// WGSL discard has the helper-invocation behavior Vulkan demote needs.
/// Change only the generated, empty helper function.
pub(super) fn finish(wgsl: &mut String, name: &str) -> Result<(), String> {
    let marker = format!("fn {name}() {{");
    let start = wgsl.find(&marker).ok_or("missing WGSL demote helper")? + marker.len();
    let end = start + wgsl[start..].find('}').ok_or("unterminated WGSL demote helper")?;
    if !matches!(wgsl[start..end].trim(), "" | "return;") {
        return Err("unexpected WGSL demote helper body".into());
    }
    wgsl.replace_range(start..end, "\n    discard;\n");
    Ok(())
}
