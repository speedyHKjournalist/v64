//! Lower PointCoord to the varying written by the point expansion shader.

use spirv::{BuiltIn, Decoration, Op};
use std::borrow::Cow;

pub(super) const ZERO_FLAG: u32 = 1 << 15;
// This internal location is removed before validation and reflection.
pub(super) const ZERO_LOCATION: u32 = 255;

pub(super) fn lower(words: &[u32], location: u32) -> Result<Cow<'_, [u32]>, String> {
    builtin_location(words, location, BuiltIn::PointCoord)
}

pub(super) fn builtin_location(words: &[u32], location: u32, kind: BuiltIn) -> Result<Cow<'_, [u32]>, String> {
    let mut offset = 5;
    let mut patched: Option<Vec<u32>> = None;
    while let Some(&head) = words.get(offset) {
        let len = (head >> 16) as usize;
        if len == 0 || len > words.len() - offset {
            return Err("invalid SPIR-V fragment input instruction".into());
        }
        let operands = &words[offset + 1..offset + len];
        let matches_kind = |decoration, builtin| decoration == Decoration::BuiltIn as u32 && builtin == kind as u32;
        match (Op::from_u32(head & 0xffff), operands) {
            (Some(Op::Decorate), [_, decoration, builtin]) if matches_kind(*decoration, *builtin) => {
                let output = patched.get_or_insert_with(|| words.to_vec());
                output[offset + 2] = Decoration::Location as u32;
                output[offset + 3] = location;
            },
            (Some(Op::MemberDecorate), [_, _, decoration, builtin]) if matches_kind(*decoration, *builtin) => {
                return Err(format!("{kind:?} in a fragment input block is unsupported"));
            },
            _ => {},
        }
        offset += len;
    }
    Ok(patched.map_or_else(|| Cow::Borrowed(words), Cow::Owned))
}

/// PointCoord is unspecified for non-point primitives. DXVK's pixel shaders
/// still declare it so the same shader can be used with point sprites.
pub(super) fn use_zero(module: &mut naga::Module) {
    for entry in &mut module.entry_points {
        if entry.stage != naga::ShaderStage::Fragment { continue; }
        let function = &mut entry.function;
        let Some(index) = function.arguments.iter().position(|argument| {
            matches!(argument.binding, Some(naga::Binding::Location { location: ZERO_LOCATION, .. }))
        }) else { continue; };
        let ty = function.arguments.remove(index).ty;
        let index = index as u32;
        for (_, expression) in function.expressions.iter_mut() {
            if let naga::Expression::FunctionArgument(argument) = expression {
                if *argument == index {
                    *expression = naga::Expression::ZeroValue(ty);
                } else if *argument > index {
                    *argument -= 1;
                }
            }
        }
    }
}
