//! Transform feedback (VK_EXT_transform_feedback) for VX: WebGPU's vertex
//! stage cannot write storage buffers, so a draw that captures runs its
//! vertex shader again as a compute shader first, one invocation a vertex,
//! which reads the vertex attributes from the vertex buffers itself (as
//! storage buffers of u32) and writes the outputs the SPIR-V decorates with
//! XfbBuffer, XfbStride and Offset into the transform feedback buffers.
//!
//! The vertex entry point stays as it is; a copy of it becomes an ordinary
//! function (vx_vs: its arguments without their bindings, its result the
//! entry point's output struct, whose members get the names vx_o0m, ...), and
//! the compute entry point vx_xfb (WGSL appended to naga's) calls it. Its
//! resources, in the group the caller gives (one the vertex shader does not
//! use):
//! - binding 960: the parameters (uniform, VxXfbParams): first vertex,
//!   vertex count (an instance's), first instance, instance count, the
//!   capture's first vertex (its place in the buffers), the vertices to
//!   capture (those of the primitives that fit), then each transform feedback
//!   buffer's offset in bytes, and each vertex buffer slot's;
//! - 961 + slot: vertex buffer `slot`'s memory (read-only storage, whole);
//! - 969: a slice of the index buffer, used by vx_xfb_indexed when taking
//!   primitive-expansion records. Its relative byte offset and index size
//!   occupy the parameter padding, and first_vertex is the signed base;
//! - 970 + buffer: transform feedback buffer `buffer` (read-write storage).
//!
//! Positions are as Vulkan's (the caller translates with the clip space
//! kept), so that what is captured is what Vulkan's would be.

use alloc::collections::BTreeMap;
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;
use naga::{Binding, BuiltIn, Handle, ScalarKind, TypeInner, VectorSize};

/// What a captured output is (by its binding) and where it goes
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Output {
    Location(u32),
    Block(u32, u32),
    Instance(u32, u32, u32),
    Position,
    PointSize,
}
#[derive(Clone, Copy, Debug)]
pub struct Capture {
    pub output: Output,
    pub buffer: u32,
    pub offset: u32,
}

/// A vertex attribute of the pipeline: its location, buffer slot, VkFormat and offset
#[derive(Clone, Copy, Debug)]
pub struct Attribute {
    pub location: u32,
    pub slot: u32,
    pub format: u32,
    pub offset: u32,
}
/// A vertex buffer slot of the pipeline: its stride and input rate (1: per instance)
#[derive(Clone, Copy, Debug)]
pub struct Slot {
    pub slot: u32,
    pub stride: u32,
    pub instance: bool,
}

const OP_EXECUTION_MODE: u32 = 16;
const OP_DECORATE: u32 = 71;
const OP_MEMBER_DECORATE: u32 = 72;
const OP_VARIABLE: u32 = 59;
const OP_TYPE_POINTER: u32 = 32;
const EXECUTION_MODE_XFB: u32 = 11;
const DECORATION_BUILTIN: u32 = 11;
const DECORATION_LOCATION: u32 = 30;
const DECORATION_COMPONENT: u32 = 31;
const DECORATION_OFFSET: u32 = 35;
const DECORATION_XFB_BUFFER: u32 = 36;
const DECORATION_XFB_STRIDE: u32 = 37;
const BUILTIN_POSITION: u32 = 0;
const BUILTIN_POINT_SIZE: u32 = 1;
const STORAGE_OUTPUT: u32 = 3;

/// The captured outputs a vertex shader's SPIR-V declares (an Xfb execution
/// mode, outputs with XfbBuffer and Offset), and each buffer's stride; none
/// when it captures nothing
pub fn captures(words: &[u32]) -> Option<(Vec<Capture>, [u32; 4])> {
    use alloc::collections::BTreeMap;
    let mut xfb = false;
    let mut arrays = BTreeMap::new();
    let mut constants = BTreeMap::new();
    // decorations by id, and by (struct type, member)
    let mut decorations: BTreeMap<u32, Vec<(u32, u32)>> = BTreeMap::new();
    let mut members: BTreeMap<(u32, u32), Vec<(u32, u32)>> = BTreeMap::new();
    let mut pointers: BTreeMap<u32, u32> = BTreeMap::new();
    let mut outputs: Vec<(u32, u32)> = Vec::new();
    let mut at = 5;
    while at < words.len() {
        let count = (words[at] >> 16) as usize;
        let op = words[at] & 0xFFFF;
        if count == 0 || at + count > words.len() {
            return None;
        }
        let w = &words[at..at + count];
        match op {
            28 if count == 4 => { arrays.insert(w[1], (w[2], w[3])); },
            43 if count == 4 => { constants.insert(w[2], w[3]); },
            OP_EXECUTION_MODE if count >= 3 && w[2] == EXECUTION_MODE_XFB => xfb = true,
            OP_DECORATE if count >= 3 => decorations.entry(w[1]).or_default().push((w[2], *w.get(3).unwrap_or(&0))),
            OP_MEMBER_DECORATE if count >= 4 => members.entry((w[1], w[2])).or_default().push((w[3], *w.get(4).unwrap_or(&0))),
            OP_TYPE_POINTER if count >= 4 => {
                pointers.insert(w[1], w[3]);
            },
            OP_VARIABLE if count >= 4 && w[3] == STORAGE_OUTPUT => outputs.push((w[2], w[1])),
            _ => {},
        }
        at += count;
    }
    if !xfb {
        return None;
    }
    let find = |list: &Vec<(u32, u32)>, d: u32| list.iter().find(|(k, _)| *k == d).map(|(_, v)| *v);
    let mut strides = [0u32; 4];
    let mut captures = Vec::new();
    for (var, pointer) in outputs {
        let empty = Vec::new();
        let decorated = decorations.get(&var).unwrap_or(&empty);
        let buffer = find(decorated, DECORATION_XFB_BUFFER);
        if let Some(stride) = find(decorated, DECORATION_XFB_STRIDE) {
            if let Some(b) = buffer {
                strides[b as usize & 3] = stride;
            }
        }
        // a block's members (gl_PerVertex's position)
        let ty = pointers.get(&pointer).copied().unwrap_or(0);
        let instance = arrays.get(&ty).copied();
        let ty = instance.map_or(ty, |(inner, _)| inner);
        for ((t, member), list) in members.range((ty, 0)..=(ty, u32::MAX)) {
            let _ = t;
            // Interface block offsets are on the members. An array of
            // blocks uses consecutive feedback buffers, one per instance.
            if let (Some(base), Some(b), Some(offset)) = (find(decorated, DECORATION_LOCATION),
                find(list, DECORATION_XFB_BUFFER).or(buffer), find(list, DECORATION_OFFSET)) {
                if let Some((_, size)) = instance {
                    let count = *constants.get(&size)?;
                    if b.checked_add(count)? > 4 { return None; }
                    for i in 0..count {
                        strides[(b+i) as usize] = strides[b as usize];
                        captures.push(Capture { output: Output::Instance(base, i, *member), buffer: b+i, offset });
                    }
                } else {
                    captures.push(Capture { output: Output::Block(base, *member), buffer: b, offset });
                }
                continue;
            }
            let (Some(builtin), Some(offset)) = (find(list, DECORATION_BUILTIN), find(list, DECORATION_OFFSET))
            else {
                continue;
            };
            let Some(b) = find(list, DECORATION_XFB_BUFFER).or(buffer)
            else {
                continue;
            };
            if let Some(stride) = find(list, DECORATION_XFB_STRIDE) {
                strides[b as usize & 3] = stride;
            }
            if builtin == BUILTIN_POSITION {
                captures.push(Capture { output: Output::Position, buffer: b, offset });
            }
            else if builtin == BUILTIN_POINT_SIZE {
                captures.push(Capture { output: Output::PointSize, buffer: b, offset });
            }
        }
        let (Some(b), Some(offset)) = (buffer, find(decorated, DECORATION_OFFSET))
        else {
            continue;
        };
        if let Some(location) = find(decorated, DECORATION_LOCATION) {
            let component = find(decorated, DECORATION_COMPONENT).unwrap_or(0);
            if component > 3 { return None; }
            let location = super::components::marked_location(location, component);
            captures.push(Capture { output: Output::Location(location), buffer: b, offset });
        }
        else if find(decorated, DECORATION_BUILTIN) == Some(BUILTIN_POSITION) {
            captures.push(Capture { output: Output::Position, buffer: b, offset });
        }
        else if find(decorated, DECORATION_BUILTIN) == Some(BUILTIN_POINT_SIZE) {
            captures.push(Capture { output: Output::PointSize, buffer: b, offset });
        }
    }
    if captures.is_empty() {
        return None;
    }
    Some((captures, strides))
}

/// The SPIR-V without what naga refuses of transform feedback (the Xfb
/// execution mode; the TransformFeedback capability, the XfbBuffer,
/// XfbStride and Stream decorations, and the Offset of outputs, which naga
/// has no use for): `captures` has read them first
pub fn strip(words: &[u32]) -> Vec<u32> {
    const OP_CAPABILITY: u32 = 17;
    const CAPABILITY_TRANSFORM_FEEDBACK: u32 = 53;
    const DECORATION_STREAM: u32 = 29;
    let mut outputs = alloc::collections::BTreeSet::new();
    let mut pointees = alloc::collections::BTreeMap::new();
    let mut blocks = alloc::collections::BTreeSet::new();
    let mut feedback = false;
    let mut at = 5;
    while at < words.len() {
        let count = (words[at] >> 16) as usize;
        if count == 0 || at + count > words.len() {
            return words.to_vec();
        }
        let op = words[at] & 0xFFFF;
        if op == OP_EXECUTION_MODE && count >= 3 && words[at + 2] == EXECUTION_MODE_XFB {
            feedback = true;
        }
        if feedback && count >= 4 {
            match op {
                28 => { pointees.insert(words[at + 1], words[at + 2]); },
                OP_TYPE_POINTER => { pointees.insert(words[at + 1], words[at + 3]); },
                OP_VARIABLE if words[at + 3] == STORAGE_OUTPUT => {
                    outputs.insert(words[at + 2]);
                    if let Some(&ty) = pointees.get(&words[at + 1]) {
                        blocks.insert(pointees.get(&ty).copied().unwrap_or(ty));
                    }
                },
                _ => (),
            }
        }
        at += count;
    }
    let mut out = words[..5.min(words.len())].to_vec();
    let mut at = 5;
    while at < words.len() {
        let count = (words[at] >> 16) as usize;
        let op = words[at] & 0xFFFF;
        let w = &words[at..at + count];
        let drop = match op {
            OP_EXECUTION_MODE => count >= 3 && w[2] == EXECUTION_MODE_XFB,
            OP_CAPABILITY => count >= 2 && w[1] == CAPABILITY_TRANSFORM_FEEDBACK,
            OP_DECORATE => count >= 3 && (matches!(w[2], DECORATION_XFB_BUFFER | DECORATION_XFB_STRIDE | DECORATION_STREAM)
                || w[2] == DECORATION_OFFSET && outputs.contains(&w[1])),
            // Xfb offsets describe the destination buffer. They do not
            // constrain the private WGSL struct that computes the values.
            OP_MEMBER_DECORATE => count >= 4 && (matches!(w[3], DECORATION_XFB_BUFFER | DECORATION_XFB_STRIDE | DECORATION_STREAM)
                || w[3] == DECORATION_OFFSET && blocks.contains(&w[1])),
            _ => false,
        };
        if !drop {
            out.extend_from_slice(w);
        }
        at += count;
    }
    out
}

/// A scalar or vector type in WGSL
fn wgsl_type(module: &naga::Module, ty: Handle<naga::Type>) -> Option<String> {
    let scalar = |s: naga::Scalar| match (s.kind, s.width) {
        (ScalarKind::Float, 4) => Some("f32"),
        (ScalarKind::Sint, 4) => Some("i32"),
        (ScalarKind::Uint, 4) => Some("u32"),
        (ScalarKind::Bool, _) => Some("bool"),
        _ => None,
    };
    match module.types[ty].inner {
        TypeInner::Scalar(s) => scalar(s).map(String::from),
        TypeInner::Vector { size, scalar: s } => scalar(s).map(|n| format!("vec{}<{}>", size as u8, n)),
        _ => None,
    }
}

/// The scalars of a value of type `ty` named `name` (WGSL expressions) and
/// whether they are floats, in the order transform feedback writes them
fn scalars(module: &mut naga::Module, ty: Handle<naga::Type>, name: &str, out: &mut Vec<(String, ScalarKind)>) -> bool {
    match module.types[ty].inner {
        TypeInner::Scalar(s) => {
            out.push((String::from(name), s.kind));
            true
        },
        TypeInner::Vector { size, scalar } => {
            for i in 0..size as usize {
                out.push((format!("{}[{}]", name, i), scalar.kind));
            }
            true
        },
        TypeInner::Matrix { columns, rows, scalar } => {
            for c in 0..columns as usize {
                for r in 0..rows as usize {
                    out.push((format!("{}[{}][{}]", name, c, r), scalar.kind));
                }
            }
            true
        },
        TypeInner::Struct { .. } => {
            // A structure nested inside a captured array is a private
            // value. Give the appended WGSL stable names for its fields.
            let mut block = module.types[ty].clone();
            let TypeInner::Struct { members, .. } = &mut block.inner else { unreachable!() };
            for (index, field) in members.iter_mut().enumerate() {
                let key = format!("vx_nested{}m", index);
                if !scalars(module, field.ty, &format!("{name}.{key}"), out) { return false; }
                field.name = Some(key);
            }
            if module.types[ty] != block {
                while module.types.get(&block).is_some() {
                    block.name.get_or_insert_with(|| format!("VxNested{}", ty.index())).push('_');
                }
                module.types.replace(ty, block);
            }
            true
        },
        TypeInner::Array { base, size: naga::ArraySize::Constant(n), .. } => {
            (0..n.get()).all(|i| scalars(module, base, &format!("{}[{}]", name, i), out))
        },
        _ => false,
    }
}

/// A vertex format's WGSL decoding of the attribute at byte address `a` of
/// slot `s` into `ty`: (components, bytes each, kind); kinds: f float, n
/// unorm, s snorm, u uint, i sint, U uscaled, S sscaled
fn format_info(format: u32) -> Option<(u32, u32, char)> {
    Some(match format {
        // 8-bit: R8 9-15, R8G8 16-22, R8G8B8 23-29, R8G8B8A8 37-43 (UNORM, SNORM, USCALED, SSCALED, UINT, SINT, SRGB)
        9..=14 => (1, 1, ['n', 's', 'U', 'S', 'u', 'i'][(format - 9) as usize]),
        16..=21 => (2, 1, ['n', 's', 'U', 'S', 'u', 'i'][(format - 16) as usize]),
        23..=28 => (3, 1, ['n', 's', 'U', 'S', 'u', 'i'][(format - 23) as usize]),
        37..=42 => (4, 1, ['n', 's', 'U', 'S', 'u', 'i'][(format - 37) as usize]),
        44 => (4, 1, 'n'), // B8G8R8A8_UNORM
        51..=56 => (4, 1, ['n', 's', 'U', 'S', 'u', 'i'][(format - 51) as usize]),
        // 16-bit: R16 70-76, R16G16 77-83, R16G16B16 84-90, R16G16B16A16 91-97 (UNORM, SNORM, USCALED, SSCALED, UINT, SINT, SFLOAT)
        70..=76 => (1, 2, ['n', 's', 'U', 'S', 'u', 'i', 'h'][(format - 70) as usize]),
        77..=83 => (2, 2, ['n', 's', 'U', 'S', 'u', 'i', 'h'][(format - 77) as usize]),
        84..=90 => (3, 2, ['n', 's', 'U', 'S', 'u', 'i', 'h'][(format - 84) as usize]),
        91..=97 => (4, 2, ['n', 's', 'U', 'S', 'u', 'i', 'h'][(format - 91) as usize]),
        // 32-bit: R32 98-100, R32G32 101-103, R32G32B32 104-106, R32G32B32A32 107-109 (UINT, SINT, SFLOAT)
        98..=100 => (1, 4, ['u', 'i', 'f'][(format - 98) as usize]),
        101..=103 => (2, 4, ['u', 'i', 'f'][(format - 101) as usize]),
        104..=106 => (3, 4, ['u', 'i', 'f'][(format - 104) as usize]),
        107..=109 => (4, 4, ['u', 'i', 'f'][(format - 107) as usize]),
        _ => return None,
    })
}

/// One component of a format (a WGSL f32, i32 or u32 expression, as the kind
/// gives) at the byte address in `a` of vertex buffer slot `s`
fn component(s: u32, a: &str, bytes: u32, kind: char) -> String {
    let raw = match bytes {
        1 => format!("vx_byte{}({})", s, a),
        2 => format!("(vx_byte{s}({a}) | (vx_byte{s}({a} + 1u) << 8u))"),
        _ => format!("vx_word{}({})", s, a),
    };
    let bits = bytes * 8;
    // (WGSL chains no shifts, and mixes them with nothing unparenthesized)
    let signed = format!("((i32({}) << {}u) >> {}u)", raw, 32 - bits, 32 - bits);
    match kind {
        'f' => format!("bitcast<f32>({})", raw),
        'h' => format!("unpack2x16float({}).x", raw),
        'n' => format!("(f32({}) / {}.0)", raw, (1u64 << bits) - 1),
        's' => format!("max(f32({}) / {}.0, -1.0)", signed, (1u64 << (bits - 1)) - 1),
        'U' => format!("f32({})", raw),
        'S' => format!("f32({})", signed),
        'u' => raw,
        _ => if bits == 32 { format!("bitcast<i32>({})", raw) } else { signed },
    }
}

/// The components of a value of type `ty` named `name` from `location`, a
/// location each scalar, vector or matrix column: (expression, kind,
/// location, component); how many locations they take
fn location_scalars(module: &naga::Module, ty: Handle<naga::Type>, name: &str, location: u32, out: &mut Vec<(String, ScalarKind, u32, u32)>) -> Option<u32> {
    match module.types[ty].inner {
        TypeInner::Scalar(s) => {
            out.push((String::from(name), s.kind, location, 0));
            Some(1)
        },
        TypeInner::Vector { size, scalar } => {
            for i in 0..size as u32 {
                out.push((format!("{}[{}]", name, i), scalar.kind, location, i));
            }
            Some(1)
        },
        TypeInner::Matrix { columns, rows, scalar } => {
            for c in 0..columns as u32 {
                for r in 0..rows as u32 {
                    out.push((format!("{}[{}][{}]", name, c, r), scalar.kind, location + c, r));
                }
            }
            Some(columns as u32)
        },
        TypeInner::Array { base, size: naga::ArraySize::Constant(n), .. } => {
            let mut used = 0;
            for i in 0..n.get() {
                used += location_scalars(module, base, &format!("{}[{}]", name, i), location + used, out)?;
            }
            Some(used)
        },
        _ => None,
    }
}

/// The compute shader for a vertex shader that captures (naga's module of
/// it, its SPIR-V's captures and strides), with the pipeline's vertex input;
/// the WGSL to append to the module's own (which `module` becomes) and the
/// buffers' strides. `all`: every output captured into buffer 0 instead, a
/// record a vertex as a geometry shader reads it (geometry.rs: the position
/// at word 0, the point size at 4, location l at 8 + 4l)
pub fn compute_shader(module: &mut naga::Module, captures: &[Capture], strides: [u32; 4], attributes: &[Attribute], slots: &[Slot], group: u32,
    all: bool, cull: bool, capture_only: bool) -> Result<(String, [u32; 4], String, Option<String>, Vec<u32>), String> {
    let entry = module.entry_points.iter().position(|e| e.stage == naga::ShaderStage::Vertex).ok_or("no vertex entry point")?;
    // the entry point's copy, an ordinary function
    let mut function = module.entry_points[entry].function.clone();
    function.name = Some(String::from("vx_vs"));
    let arguments: Vec<(Option<Binding>, Handle<naga::Type>)> = function.arguments.iter().map(|a| (a.binding.clone(), a.ty)).collect();
    for argument in function.arguments.iter_mut() {
        argument.binding = None;
    }
    let result = function.result.clone().ok_or("the vertex shader has no outputs")?;
    // the output struct's members; the copy's own struct of them, named, and
    // without bindings (an ordinary struct: gl_PointSize too, which WGSL's
    // entry points cannot have)
    let (members, structure) = match &module.types[result.ty].inner {
        TypeInner::Struct { members, span } if result.binding.is_none() => {
            let members = members.clone();
            let plain = members.iter().enumerate().map(|(i, m)| naga::StructMember {
                // (not ending in a digit: naga's namer would add an underscore)
                name: Some(format!("vx_o{}m", i)),
                ty: m.ty,
                binding: None,
                offset: m.offset,
            }).collect();
            let plain = module.types.insert(naga::Type { name: Some(String::from("VxVertexOut")),
                inner: TypeInner::Struct { members: plain, span: *span } }, naga::Span::UNDEFINED);
            crate::retype(&mut function, result.ty, plain, None);
            (members, true)
        },
        _ if result.binding.is_some() => {
            function.result.as_mut().unwrap().binding = None;
            (vec![naga::StructMember { name: None, ty: result.ty, binding: result.binding, offset: 0 }], false)
        },
        _ => return Err(String::from("the vertex shader's output is not a struct")),
    };
    // Vulkan allows the geometry stage to be the first stage that writes
    // Position. WebGPU would reject this unused native vertex entry point.
    let detached_entry = if capture_only || !members.iter().any(|m| matches!(m.binding, Some(Binding::BuiltIn(BuiltIn::Position { .. })))) {
        if module.entry_points.len() != 1 { return Err("detached vertex capture requires one vertex entry point".into()); }
        Some(module.entry_points.remove(entry).name)
    } else { None };
    module.functions.append(function, naga::Span::UNDEFINED);

    let mut wgsl = String::new();
    wgsl.push_str("\nstruct VxXfbParams { first_vertex: u32, vertex_count: u32, first_instance: u32, instance_count: u32, first_capture: u32, \
        limit: u32, ");
    wgsl.push_str(if all { "index_offset: u32, index_size: u32, " } else { "topology: u32, reserved_word: u32, " });
    wgsl.push_str("offsets: vec4<u32>, vb: array<vec4<u32>, 2>");
    if all { wgsl.push_str(", vb_size: array<vec4<u32>, 2>"); }
    wgsl.push_str(" }\n");
    wgsl.push_str(&format!("@group({}) @binding(960) var<uniform> vx_xfb_p: VxXfbParams;\n", group));
    // Auto layouts contain only buffers read by the entry point. A draw
    // may supply extra attributes that the shader does not consume.
    let mut used_slots: Vec<u32> = arguments.iter().filter_map(|(binding, _)| {
        let Some(Binding::Location { location, .. }) = binding else { return None };
        attributes.iter().find(|a| a.location == *location).map(|a| a.slot)
    }).collect();
    used_slots.sort_unstable();
    used_slots.dedup();
    for &s in &used_slots {
        wgsl.push_str(&format!("@group({g}) @binding({b}) var<storage, read> vx_vb{s}: array<u32>;\n\
            fn vx_word{s}(a: u32) -> u32 {{ let w = a >> 2u; let k = (a & 3u) * 8u; if (k == 0u) {{ return vx_vb{s}[w]; }} \
            return (vx_vb{s}[w] >> k) | (vx_vb{s}[w + 1u] << (32u - k)); }}\n\
            fn vx_byte{s}(a: u32) -> u32 {{ return (vx_vb{s}[a >> 2u] >> ((a & 3u) * 8u)) & 0xFFu; }}\n",
            g = group, b = 961 + s, s = s));
    }
    let mut used_buffers: Vec<u32> = if all { vec![0] } else { captures.iter().map(|c| c.buffer).collect() };
    used_buffers.sort_unstable();
    used_buffers.dedup();
    for &b in &used_buffers {
        wgsl.push_str(&format!("@group({}) @binding({}) var<storage, read_write> vx_xfb{}: array<u32>;\n", group, 970 + b, b));
    }
    wgsl.push_str("@compute @workgroup_size(64) fn vx_xfb(@builtin(global_invocation_id) id: vec3u) { vx_xfb_at(id.x); }\n\
        fn vx_xfb_at(n: u32) {\n\
        if (n >= vx_xfb_p.limit) { return; }\n\
        let local = n % vx_xfb_p.vertex_count;\n");
    if all {
        wgsl.push_str("let source = local;\n");
    } else {
        // Convert a captured list index back to the input vertex. Reset the
        // strip parity and fan center independently for each instance.
        wgsl.push_str("var source = local;
            let tri = local / 3u;
            let lane = local % 3u;
            switch vx_xfb_p.topology {
                case 2u: { source = local / 2u + local % 2u; }
                case 4u: { source = tri + select(lane, 3u - lane, (tri & 1u) != 0u && lane != 0u); }
                case 5u: { source = select(tri + 1u + lane, 0u, lane == 2u); }
                default: {}
            }
        ");
    }
    wgsl.push_str("vx_capture_vertex(n, vx_xfb_p.first_vertex + source);\n}\n");
    // A full vertex record uses only output offset 0. Offsets.z counts
    // trailing indices outside the bound range. Offsets.w carries the
    // line strip's restart index, or zero when restart is disabled.
    if all {
        wgsl.push_str(&format!("@group({group}) @binding(969) var<storage, read> vx_indices: array<u32>;\n"));
        wgsl.push_str("@compute @workgroup_size(64) fn vx_xfb_indexed(@builtin(global_invocation_id) id: vec3u) { vx_xfb_indexed_at(id.x); }\n\
            fn vx_xfb_indexed_at(n: u32) {\n\
            if (n >= vx_xfb_p.limit) { return; }\n\
            let element = n % vx_xfb_p.vertex_count;\n\
            if (element >= vx_xfb_p.vertex_count - vx_xfb_p.offsets.z) { vx_capture_vertex(n, vx_xfb_p.first_vertex); return; }\n\
            let addr = vx_xfb_p.index_offset + element * vx_xfb_p.index_size;\n\
            let word = vx_indices[addr >> 2u];\n\
            let half = (word >> ((addr & 2u) * 8u)) & 65535u;\n\
            let byte = (word >> ((addr & 3u) * 8u)) & 255u;\n\
            let index = select(select(half, byte, vx_xfb_p.index_size == 1u), word, vx_xfb_p.index_size == 4u);\n\
            if (vx_xfb_p.offsets.w != 0u && index == vx_xfb_p.offsets.w) { vx_mark_restart(n); return; }\n\
            vx_capture_vertex(n, index + vx_xfb_p.first_vertex);\n}\n");
    }
    if !all {
        // The executor assembles complete primitives between restart markers.
        // Repeat the resulting index stream independently for each instance.
        wgsl.push_str(&format!("@group({group}) @binding(969) var<storage, read> vx_indices: array<u32>;\n"));
        wgsl.push_str("@compute @workgroup_size(64) fn vx_xfb_indexed(@builtin(global_invocation_id) id: vec3u) {
            if (id.x >= vx_xfb_p.limit) { return; }
            let index = vx_indices[id.x % vx_xfb_p.vertex_count];
            vx_capture_vertex(id.x, vx_xfb_p.first_vertex + index);
        }\n");
    }
    if all && capture_only {
        // One virtual vertex per physical lane retains distinct Private state.
        // The storage barrier carries each lane's writes to the next. The
        // renderer submits consecutive groups in distinct compute passes.
        let texture_barrier = if module.types.iter().any(|(_, t)| matches!(t.inner, TypeInner::Image {
            class: naga::ImageClass::Storage { .. }, .. })) { "textureBarrier();" } else { "" };
        for (entry, invoke) in [("vx_serial_vertex", "vx_xfb_at"), ("vx_serial_indexed", "vx_xfb_indexed_at")] {
            wgsl.push_str(&format!("@compute @workgroup_size(64) fn {entry}(@builtin(local_invocation_index) lane: u32) {{\n\
                let base = vx_xfb_p.offsets.y;\n\
                for (var turn = 0u; turn < min(64u, vx_xfb_p.limit - base); turn++) {{\n\
                    if (lane == turn) {{ {invoke}(base + lane); }}\n\
                    storageBarrier(); {texture_barrier}\n\
                }}\n}}\n"));
        }
    }
    wgsl.push_str("fn vx_capture_vertex(n: u32, vertex: u32) {\n\
        let instance = vx_xfb_p.first_instance + n / vx_xfb_p.vertex_count;\n");
    let mut call = Vec::new();
    for (i, (binding, ty)) in arguments.iter().enumerate() {
        let wgsl_ty = wgsl_type(module, *ty).ok_or("a vertex input of a type not done")?;
        let value = match binding {
            Some(Binding::BuiltIn(BuiltIn::VertexIndex)) => format!("{}(vertex)", wgsl_ty),
            Some(Binding::BuiltIn(BuiltIn::InstanceIndex)) => format!("{}(instance)", wgsl_ty),
            Some(Binding::Location { location, .. }) => {
                let a = attributes.iter().find(|a| a.location == *location).ok_or("a vertex input without an attribute")?;
                let slot = slots.iter().find(|s| s.slot == a.slot).ok_or("an attribute without its buffer")?;
                wgsl.push_str(&format!("    let a{i} = vx_xfb_p.vb[{}][{}] + {} * {}u + {}u;\n", a.slot / 4, a.slot % 4,
                    if slot.instance { "instance" } else { "vertex" }, slot.stride, a.offset));
                // Capture binds the whole allocation, which can be larger
                // than the guest vertex range. Check the index before
                // multiplying by the stride, including negative base vertex.
                if all {
                    let index = if slot.instance { "instance" } else { "vertex" };
                    let (count, bytes) = if a.format == 64 { (1, 4) } else {
                        let (count, bytes, _) = format_info(a.format).ok_or_else(|| format!("vertex format {} not done", a.format))?;
                        (count, bytes)
                    };
                    let end = a.offset.checked_add(count * bytes).ok_or("vertex attribute overflow")?;
                    wgsl.push_str(&format!("    let size{i} = vx_xfb_p.vb_size[{}][{}];\n    var input{i}: {wgsl_ty};\n    if (size{i} >= {end}u",
                        a.slot / 4, a.slot % 4));
                    if slot.stride != 0 {
                        wgsl.push_str(&format!(" && {index} <= (size{i} - {end}u) / {}u", slot.stride));
                    }
                    wgsl.push_str(") {\n");
                }
                let parts: Vec<String> = if a.format == 64 {
                    // A2B10G10R10_UNORM_PACK32, red in the low ten bits.
                    wgsl.push_str(&format!("    let packed{i} = vx_word{}(a{i});\n", a.slot));
                    (0..4).map(|k| {
                        let mask = if k == 3 { 3 } else { 1023 };
                        format!("(f32((packed{i} >> {}u) & {mask}u) / {mask}.0)", k * 10)
                    }).collect()
                } else {
                    let (count, bytes, kind) = format_info(a.format).ok_or_else(|| format!("vertex format {} not done", a.format))?;
                    (0..count).map(|k| {
                        let channel = if a.format == 44 && k < 3 { 2 - k } else { k };
                        component(a.slot, &format!("a{} + {}u", i, channel * bytes), bytes, kind)
                    }).collect()
                };
                let count = parts.len() as u32;
                // (the input's type: as many components as it has, the format's missing ones 0, 0, 0, 1)
                let (size, scalar) = match module.types[*ty].inner {
                    TypeInner::Scalar(s) => (1, s),
                    TypeInner::Vector { size, scalar } => (size as u32, scalar),
                    _ => return Err(String::from("a vertex input of a type not done")),
                };
                let base = wgsl_type(module, module.types.iter().find(|(_, t)| t.inner == TypeInner::Scalar(scalar)).map(|(h, _)| h)
                    .unwrap_or(*ty)).unwrap_or_else(|| String::from("f32"));
                let one = if scalar.kind == ScalarKind::Float { "1.0" } else { "1" };
                let values: Vec<String> = (0..size).map(|k| if k < count { format!("{}({})", base, parts[k as usize]) }
                    else if k == 3 { format!("{}({})", base, one) } else { format!("{}(0)", base) }).collect();
                let input = if size == 1 { values[0].clone() } else { format!("{}({})", wgsl_ty, values.join(", ")) };
                if all {
                    wgsl.push_str(&format!("        input{i} = {input};\n    }}\n"));
                    format!("input{i}")
                } else { input }
            },
            _ => return Err(String::from("a vertex input not done")),
        };
        wgsl.push_str(&format!("    let v{} = {};\n", i, value));
        call.push(format!("v{}", i));
    }
    wgsl.push_str(&format!("    let o = vx_vs({});\n    let at = vx_xfb_p.first_capture + n;\n", call.join(", ")));
    if all {
        // (each output's words: as geometry.rs reads them)
        let mut writes: Vec<(String, ScalarKind, u32)> = Vec::new();
        let mut last = 0u32;
        let mut outputs = BTreeMap::new();
        let mut cull_values = Vec::new();
        for (i, m) in members.iter().enumerate() {
            let name = if structure { format!("o.vx_o{}m", i) } else { String::from("o") };
            match m.binding {
                Some(Binding::BuiltIn(BuiltIn::Position { .. })) => {
                    for k in 0..4 {
                        writes.push((format!("{}[{}]", name, k), ScalarKind::Float, k));
                    }
                },
                Some(Binding::BuiltIn(BuiltIn::PointSize)) => writes.push((name, ScalarKind::Float, 4)),
                Some(Binding::BuiltIn(BuiltIn::CullDistance)) if cull => {
                    let TypeInner::Array { base, size: naga::ArraySize::Constant(n), .. } = module.types[m.ty].inner else {
                        return Err("CullDistance requires an array".into());
                    };
                    if n.get() > 8 || module.types[base].inner != TypeInner::Scalar(naga::Scalar::F32) {
                        return Err("CullDistance requires one to eight f32 outputs".into());
                    }
                    cull_values.extend((0..n.get()).map(|k| format!("{}[{}]", name, k)));
                },
                Some(Binding::Location { location, .. }) => {
                    let mut parts = Vec::new();
                    let used = location_scalars(module, m.ty, &name, location, &mut parts).ok_or("an output of a type not done")?;
                    last = last.max(location + used);
                    for (expr, kind, l, k) in parts {
                        writes.push((expr, kind, 8 + 4 * l + k));
                        outputs.insert(l, (kind, k + 1));
                    }
                },
                _ => {},
            }
        }
        let first_cull = 8 + 4 * last;
        let cull_count = cull_values.len() as u32;
        let outputs: Vec<_> = outputs.iter().map(|(location, (kind, width))| {
            let kind = match kind { ScalarKind::Sint => "i", ScalarKind::Uint => "u", _ => "f" };
            format!("[{},\"{}\",{}]", location, kind, width)
        }).collect();
        let mut metadata = format!(",\"recordOutputs\":[{}]", outputs.join(","));
        if cull {
            if cull_values.is_empty() { return Err("a CullDistance shader has no cull distances".into()); }
            // The copied function retains the values in ordinary data. The unused
            // native entry point still supplies reflection but has no WGSL cull binding.
            crate::drop_vertex_output(module, BuiltIn::CullDistance, "VxCullCaptureOutput");
            for (i, expr) in cull_values.into_iter().enumerate() {
                writes.push((expr, ScalarKind::Float, first_cull + i as u32));
            }
            metadata.push_str(&format!(",\"cull\":{{\"offset\":{},\"count\":{}}}", first_cull, cull_count));
        }
        let stride = 4 * (first_cull + cull_count);
        // Word 6 in the captured vertex is only consumed by the line strip
        // expander. The geometry stage assigns its own output primitive IDs.
        wgsl.push_str(&format!("    vx_xfb0[vx_xfb_p.offsets[0] / 4u + at * {}u + 6u] = 0u;\n", stride / 4));
        for (expr, kind, word) in writes {
            let value = if kind == ScalarKind::Uint { expr } else { format!("bitcast<u32>({})", expr) };
            wgsl.push_str(&format!("    vx_xfb0[vx_xfb_p.offsets[0] / 4u + at * {}u + {}u] = {};\n", stride / 4, word, value));
        }
        wgsl.push_str("}\n");
        wgsl.push_str(&format!("fn vx_mark_restart(n: u32) {{ vx_xfb0[vx_xfb_p.offsets[0] / 4u + \
            (vx_xfb_p.first_capture + n) * {}u + 6u] = 1u; }}\n", stride / 4));
        return Ok((wgsl, [stride, 0, 0, 0], metadata, detached_entry, used_slots));
    }
    for c in captures {
        let mut member = members.iter().position(|m| match (&m.binding, c.output) {
            (Some(Binding::Location { location, .. }), Output::Block(l, _) | Output::Instance(l, _, _)) => *location == l,
            (Some(Binding::Location { location, .. }), Output::Location(l)) => *location == l,
            (Some(Binding::BuiltIn(BuiltIn::Position { .. })), Output::Position) => true,
            (Some(Binding::BuiltIn(BuiltIn::PointSize)), Output::PointSize) => true,
            _ => false,
        }).ok_or("a captured output the shader does not write")?;
        if let Output::Block(_, index) = c.output { member += index as usize; }
        let mut ty = members.get(member).ok_or("missing block output")?.ty;
        let mut name = if structure { format!("o.vx_o{}m", member) } else { String::from("o") };
        if let Output::Instance(_, index, field) = c.output {
            let TypeInner::Array { base, .. } = module.types[ty].inner else { return Err("expected block array".into()); };
            let mut block = module.types[base].clone();
            let TypeInner::Struct { members, .. } = &mut block.inner else { return Err("expected feedback block".into()); };
            let field = members.get_mut(field as usize).ok_or("missing feedback member")?;
            ty = field.ty;
            let field_name = format!("vx_field{}m", field.offset);
            name.push_str(&format!("[{index}].{field_name}"));
            if field.name.as_ref() != Some(&field_name) {
                field.name = Some(field_name);
                while module.types.get(&block).is_some() {
                    block.name.get_or_insert_with(|| format!("VxFeedback{}", base.index())).push('_');
                }
                module.types.replace(base, block);
            }
        }
        let mut parts = Vec::new();
        if !scalars(module, ty, &name, &mut parts) {
            return Err(String::from("a captured output of a type not done"));
        }
        let stride = strides[c.buffer as usize & 3];
        for (k, (expr, kind)) in parts.iter().enumerate() {
            let value = if *kind == ScalarKind::Uint { expr.clone() } else { format!("bitcast<u32>({})", expr) };
            wgsl.push_str(&format!("    vx_xfb{b}[(vx_xfb_p.offsets[{b}] + at * {stride}u + {off}u) / 4u] = {v};\n",
                b = c.buffer, stride = stride, off = c.offset + 4 * k as u32, v = value));
        }
    }
    wgsl.push_str("}\n");
    let _ = VectorSize::Bi;
    Ok((wgsl, strides, String::new(), detached_entry, used_slots))
}
