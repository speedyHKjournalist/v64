//! SPIR-V to WGSL for VX, the renderer of virtio-gpu's Venus contexts
//! (src/browser/glbridge/vx/vx_executor.js), with naga. Built to
//! build/glbridge/vx_naga.wasm by tools/build_glbridge.mjs.
//!
//! What it changes on the way:
//! - combined image samplers become an image and a sampler (split.rs)
//! - NaN and infinity tests become bit tests (relational.rs: WGSL has none);
//!   negations of unsigned integers subtractions from zero, GLSL's `%` of
//!   signed integers WGSL's (negate.rs)
//! - samples of integer images become fetches (intsample.rs: WGSL samples
//!   float textures only); samples of images clamped to the border choose
//!   the border color outside the image (border.rs)
//! - input attachments become textures read at the fragment's position
//!   (subpass.rs)
//! - matrices of laid out blocks naga cannot read (std140's 2-row ones, row
//!   major ones) become arrays of vectors (layout.rs)
//! - entry point inputs and outputs of matrices, arrays and structs at a
//!   location become their vectors at consecutive locations (io.rs; a struct
//!   output's members get their locations first, structio.rs)
//! - an array image's size has its layer count (layers.rs: naga's SPIR-V
//!   front end leaves it out)
//! - outer products become matrices of columns, modf's and frexp's results
//!   naga's special types (math.rs)
//! - switch cases that fall through get the next ones' statements (switches.rs)
//! - bindings: Vulkan's binding b of a set is WGSL's binding 2b of the same
//!   group, and 2b + 1 for the sampler of a combined image sampler; a
//!   descriptor array of blocks becomes a block each (blockarrays.rs), its
//!   element e > 0 at 300 + 12b + e
//! - push constants (naga's immediates) become a read-only storage buffer
//!   at the group and binding the caller says
//! - uniform buffers whose layout WGSL's uniform rules refuse are storage too,
//!   and so are those the caller names (a stage has 12 uniform buffers in
//!   WebGPU, Vulkan's devices report more: the rest are read-only storage)
//! - Y of the position is flipped (naga's default for SPIR-V: Vulkan's
//!   clip space has Y down, WebGPU's up)
//! - a vertex shader's gl_PointSize is dropped (WGSL has none: WebGPU's
//!   points are one pixel); a capturing draw's compute shader keeps it
//! - gl_SampleMask and gl_SampleMaskIn, GLSL's int arrays, become WGSL's
//!   u32 sample mask (samplemask.rs); centroid and sample interpolation
//!   naga's front end drops are put back (sampling.rs)
//! - a geometry shader becomes a compute shader (geometry.rs:
//!   vx_translate_geometry), a vertex shader's capture of every output its
//!   input (xfb.rs); so do the tessellation shaders (tessellation.rs:
//!   vx_translate_tessellation)
//!
//! It answers in JSON: the WGSL, and per entry point the bindings it uses
//! and their kind; the overrides (specialization constants) by id.

extern crate alloc;

mod atomics;
mod counters;
mod compute_lowering;
mod constant_branches;
mod descriptor_bindings;
mod imagecubes;
mod intsample;
mod io;
mod layers;
mod layout;
mod math;
mod mirror_clamp;
mod negate;
mod relational;
mod remap;
mod strong_cas;
mod blockarrays;
mod border;
mod cubes;
mod fetches;
mod depth;
mod demote;
mod helper_query;
mod geometry;
mod sampled_arrays;
mod specialization;
mod nonfinite;
mod robust_buffers;
mod private_arrays;
mod point_coord;
mod robust_images;
mod null_bindings;
mod subgroup;
mod composites;
mod spirv_metadata;
mod workgroup_init;
mod workgroup_atomics;
mod integer_dot;
mod samplemask;
mod sizes;
mod tessellation;
mod sampling;
mod serial_compute;
mod split;
mod structio;
mod subpass;
mod switches;
pub mod xfb;

use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;
use naga::{AddressSpace, ImageClass, ImageDimension, ResourceBinding, ShaderStage, StorageAccess, TypeInner};

pub use split::SAMPLER_BINDING;

/// Where push constants go; whether Vulkan's clip space stays as it is
pub struct Options {
    pub immediates_group: u32,
    pub immediates_binding: u32,
    /// (WebGPU's y is Vulkan's flipped, and naga flips the vertex position
    /// to make up for it; a draw with a viewport of a negative height,
    /// Vulkan's own flip, which WebGPU's viewports cannot do, keeps it as
    /// it is: ANGLE draws GL's frames so)
    pub keep_coordinate_space: bool,
    /// The uniform buffers to make read-only storage buffers, by their
    /// group and WGSL binding, `group << 16 | binding`
    pub storage_uniforms: Vec<u32>,
    /// a fragment shader's depth output dropped (a pipeline with no depth
    /// attachment); a vertex shader's depth reversed (a viewport with its
    /// depths reversed): depth.rs
    pub drop_frag_depth: bool,
    pub reverse_depth: bool,
    /// GL's clip space: a vertex shader's depth from -w to w made WebGPU's 0 to w (depth.rs; the GLES host)
    pub gl_depth: bool,
    /// The address modes of the samplers of integer images (whose samples
    /// are fetches, intsample.rs), by their group and WGSL binding
    /// (`group << 16 | binding`): VkSamplerAddressMode u | v << 4 | w << 8;
    /// clamp to edge for the others
    pub int_wraps: Vec<(u32, u32)>,
}

fn quote(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('"');
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// A resource's kind, as the bind groups need it
fn kind(module: &naga::Module, var: &naga::GlobalVariable) -> &'static str {
    match var.space {
        AddressSpace::Uniform => "uniform",
        AddressSpace::Storage { access } => if access.contains(StorageAccess::STORE) { "storage-rw" } else { "storage" },
        AddressSpace::Handle => match module.types[var.ty].inner {
            TypeInner::Sampler { comparison } => if comparison { "sampler-comparison" } else { "sampler" },
            TypeInner::Image { class, dim, .. } => match class {
                ImageClass::Storage { .. } => "storage-texture",
                ImageClass::Depth { multi: true } => "texture-depth-ms",
                ImageClass::Depth { .. } => "texture-depth",
                ImageClass::Sampled { multi: true, .. } => "texture-ms",
                // (an integer cube's faces, cubes.rs)
                ImageClass::Sampled { kind, .. } if var.name.as_deref() == Some(cubes::FACES) => match kind {
                    naga::ScalarKind::Uint => "texture-uint-faces",
                    _ => "texture-sint-faces",
                },
                ImageClass::Sampled { kind, .. } => match kind {
                    naga::ScalarKind::Uint => "texture-uint",
                    naga::ScalarKind::Sint => "texture-sint",
                    _ => if dim == ImageDimension::D1 { "texture-1d" } else { "texture" },
                },
                _ => "texture",
            },
            _ => "other",
        },
        _ => "other",
    }
}

/// WGSL's binding of a SPIR-V binding: Vulkan's b is 2b, a split sampler's
/// 2b + 1; element e > 0 of a descriptor array (blockarrays.rs) is
/// ELEMENTS + 2 (16b + e), its split sampler's one more (vx_executor.js's
/// descriptorKey reads them back)
pub(crate) fn wgsl_binding(binding: u32) -> u32 {
    if binding >= blockarrays::ELEMENT_BINDING + SAMPLER_BINDING {
        ELEMENTS + (binding - blockarrays::ELEMENT_BINDING - SAMPLER_BINDING) * 2 + 1
    }
    else if binding >= blockarrays::ELEMENT_BINDING {
        ELEMENTS + (binding - blockarrays::ELEMENT_BINDING) * 2
    }
    else if binding >= SAMPLER_BINDING {
        (binding - SAMPLER_BINDING) * 2 + 1
    }
    else {
        binding * 2
    }
}

const ELEMENTS: u32 = 300;

fn rebind(module: &mut naga::Module, options: &Options) {
    for (_, var) in module.global_variables.iter_mut() {
        if let AddressSpace::Storage { access } = &mut var.space {
            // SPIR-V NonReadable allows a store-only buffer. WGSL needs
            // read_write for writable buffers, even if the shader never reads.
            if access.contains(StorageAccess::STORE) {
                access.insert(StorageAccess::LOAD);
            }
        }
        if let (AddressSpace::Uniform, Some(b)) = (var.space, var.binding.as_ref()) {
            if options.storage_uniforms.contains(&(b.group << 16 | wgsl_binding(b.binding))) {
                var.space = AddressSpace::Storage { access: StorageAccess::LOAD };
            }
        }
        if matches!(var.space, AddressSpace::Immediate) {
            var.space = AddressSpace::Storage { access: StorageAccess::LOAD };
            var.binding = Some(ResourceBinding { group: options.immediates_group, binding: options.immediates_binding });
            continue;
        }
        if let Some(b) = var.binding.as_mut() {
            b.binding = wgsl_binding(b.binding);
        }
    }
}

/// Function `f`'s values of struct type `from` made of `to` instead: its
/// result, and its Compose (of the members `keep` says) and ZeroValue
/// expressions
pub(crate) fn retype(f: &mut naga::Function, from: naga::Handle<naga::Type>, to: naga::Handle<naga::Type>, keep: Option<&[bool]>) {
    if let Some(r) = f.result.as_mut() {
        if r.ty == from {
            r.ty = to;
        }
    }
    for (_, e) in f.expressions.iter_mut() {
        match e {
            naga::Expression::Compose { ty, components } if *ty == from => {
                *ty = to;
                if let Some(keep) = keep {
                    let mut i = 0;
                    components.retain(|_| {
                        i += 1;
                        keep.get(i - 1).copied().unwrap_or(true)
                    });
                }
            },
            naga::Expression::ZeroValue(ty) if *ty == from => *ty = to,
            _ => {},
        }
    }
}

/// Remove an unsupported vertex output and unbind it in every remaining
/// structure, including private interface blocks that WGSL still prints.
fn drop_vertex_output(module: &mut naga::Module, builtin: naga::BuiltIn, output_type: &str) {
    let removed = |m: &naga::StructMember| m.binding == Some(naga::Binding::BuiltIn(builtin));
    for ep in module.entry_points.iter_mut() {
        if ep.stage != ShaderStage::Vertex {
            continue;
        }
        let Some(old) = ep.function.result.as_ref().map(|r| r.ty) else { continue };
        let (members, span) = match &module.types[old].inner {
            TypeInner::Struct { members, span } => (members.clone(), *span),
            _ => continue,
        };
        let keep: Vec<bool> = members.iter().map(|m| !removed(m)).collect();
        if keep.iter().all(|k| *k) {
            continue;
        }
        let kept = members.into_iter().zip(&keep).filter(|(_, k)| **k).map(|(m, _)| m).collect();
        let new = module.types.insert(naga::Type { name: Some(String::from(output_type)), inner: TypeInner::Struct { members: kept, span } },
            naga::Span::UNDEFINED);
        retype(&mut ep.function, old, new, Some(&keep));
    }
    let results: Vec<naga::Handle<naga::Type>> = module.entry_points.iter().filter_map(|ep| ep.function.result.as_ref().map(|r| r.ty)).collect();
    let unbind: Vec<naga::Handle<naga::Type>> = module.types.iter().filter(|(handle, ty)| !results.contains(handle) && match &ty.inner {
        TypeInner::Struct { members, .. } => members.iter().any(removed),
        _ => false,
    }).map(|(handle, _)| handle).collect();
    for handle in unbind {
        let mut ty = module.types[handle].clone();
        if let TypeInner::Struct { members, .. } = &mut ty.inner {
            for m in members.iter_mut() {
                if removed(m) {
                    m.binding = None;
                }
            }
        }
        module.types.replace(handle, ty);
    }
}

fn validate(module: &naga::Module) -> Result<naga::valid::ModuleInfo, String> {
    naga::valid::Validator::new(naga::valid::ValidationFlags::all(), naga::valid::Capabilities::all())
        .validate(module)
        .map_err(|e| format!("{:?}", e.into_inner()))
}

/// A WGSL implementation exposing uniform_buffer_standard_layout applies the
/// storage layout rules to uniform buffers. Check those rules on every buffer
/// before using Naga's module info with the original uniform bindings.
fn validate_layout(module: &naga::Module, standard_layout: bool) -> Result<(naga::valid::ModuleInfo, bool), String> {
    match validate(module) {
        Ok(info) => Ok((info, false)),
        Err(error) if standard_layout => {
            let mut check = module.clone();
            for (_, var) in check.global_variables.iter_mut() {
                if var.space == AddressSpace::Uniform { var.space = AddressSpace::Storage { access: StorageAccess::LOAD }; }
            }
            validate(&check).map_err(|_| error)?;
            let flags = naga::valid::ValidationFlags::all() - naga::valid::ValidationFlags::STRUCT_LAYOUTS;
            naga::valid::Validator::new(flags, naga::valid::Capabilities::all()).validate(module)
                .map(|info| (info, true)).map_err(|e| format!("{:?}", e.into_inner()))
        }
        Err(error) => Err(error),
    }
}

// Map block termination to Naga's Kill terminator. The WGSL backend
// discards observable writes after this point, including fragment outputs.
fn terminate_invocation(words: &[u32]) -> Vec<u32> {
    use spirv::Op;
    let mut out = words[..5].to_vec();
    let mut rest = &words[5..];
    while let Some(&head) = rest.first() {
        let n = (head >> 16) as usize;
        if n == 0 || n > rest.len() { return words.to_vec(); }
        let (w, next) = rest.split_at(n);
        rest = next;
        if head & 0xffff == Op::Extension as u32 {
            let name: Vec<_> = w[1..].iter().flat_map(|w| w.to_le_bytes()).take_while(|&b| b != 0).collect();
            if name == b"SPV_KHR_terminate_invocation" { continue; }
        }
        if n == 1 && head & 0xffff == Op::TerminateInvocation as u32 {
            out.push(1 << 16 | Op::Kill as u32);
        } else {
            out.extend_from_slice(w);
        }
    }
    out
}

/// VX's passes on the SPIR-V, in order; VX_SKIP (a list of their names, in
/// a native build's environment: debugging) leaves some out
/// (`wraps`: the address modes of integer images' samplers, intsample.rs;
/// `sampled`: the integer images it made fetches of)
fn strip_nops(words: &[u32]) -> Vec<u32> {
    let Some(mut rest) = words.get(5..) else { return words.to_vec(); };
    let mut result = words[..5].to_vec();
    while let Some(&header) = rest.first() {
        let count = (header >> 16) as usize;
        if count == 0 || count > rest.len() {
            return words.to_vec();
        }
        let (instruction, tail) = rest.split_at(count);
        if header != 1 << 16 { // OpNop has no operands.
            result.extend_from_slice(instruction);
        }
        rest = tail;
    }
    result
}

fn passes(words: &[u32], wraps: &[(u32, u32)], sampled: &mut Vec<u32>) -> Vec<u32> {
    let skip = std::env::var("VX_SKIP").unwrap_or_default();
    let list: [(&str, fn(&[u32]) -> Vec<u32>); 15] = [("blockarrays", blockarrays::lower), ("counters", counters::lower), ("imagecubes", imagecubes::lower), ("split", split::split), ("coordinates", intsample::coordinate_types), ("subpass", subpass::lower),
        ("relational", relational::lower), ("fetches", fetches::lower), ("layout", layout::lower), ("atomics", atomics::values), ("structio", structio::lower),
        ("negate", negate::lower), ("workgroup_atomics", workgroup_atomics::lower), ("workgroup_init", workgroup_init::lower), ("terminate_invocation", terminate_invocation)];
    let mut words = strip_nops(words);
    for (name, pass) in list {
        // (clamp to border after split: the images' own loads, border.rs)
        if name == "coordinates" && !skip.split(',').any(|s| s == "border") {
            words = border::lower(&words, wraps);
        }
        // (intsample after subpass; sizes before it: the shader's own size queries, not intsample's)
        if name == "relational" && !skip.split(',').any(|s| s == "sizes") {
            words = sizes::lower(&words);
        }
        if name == "relational" && !skip.split(',').any(|s| s == "intsample") {
            words = intsample::lower(&words, wraps, sampled);
        }
        if !skip.split(',').any(|s| s == name) {
            words = pass(&words);
        }
    }
    words
}

/// The module naga reads of SPIR-V (bytes), after VX's passes on the SPIR-V
/// (examples/dump.rs)
pub fn parse_for_debugging(bytes: &[u8]) -> Result<naga::Module, String> {
    let words: Vec<u32> = bytes.chunks_exact(4).map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect();
    let words = spirv_metadata::strip(&words)?;
    let words = passes(&words, &[], &mut Vec::new());
    let data: Vec<u8> = xfb::strip(&words).iter().flat_map(|w| w.to_le_bytes()).collect();
    let spv = naga::front::spv::Options { adjust_coordinate_space: true, strict_capabilities: false, block_ctx_dump_prefix: None };
    naga::front::spv::parse_u8_slice(&data, &spv).map_err(|e| format!("SPIR-V: {:?}", e))
}

/// The SPIR-V (bytes) after VX's passes on it (examples/dump.rs)
pub fn passes_for_debugging(bytes: &[u8]) -> Vec<u8> {
    let words: Vec<u32> = bytes.chunks_exact(4).map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect();
    passes(&words, &[], &mut Vec::new()).iter().flat_map(|w| w.to_le_bytes()).collect()
}

/// SPIR-V (bytes) to the JSON answer
pub fn translate(bytes: &[u8], options: &Options) -> Result<String, String> { translate_with(bytes, options, Mode::Shader) }

/// What a capturing draw's compute shader needs (xfb.rs): the pipeline's
/// vertex input and the group of its own resources
pub struct XfbInput {
    pub attributes: Vec<xfb::Attribute>,
    pub slots: Vec<xfb::Slot>,
    pub group: u32,
    /// every output captured into buffer 0 as a geometry shader's input
    /// record (geometry.rs) rather than those the SPIR-V decorates
    pub all: bool,
}

/// What translate_with makes: a stage's shader, a capturing draw's compute
/// shader, or a geometry shader's compute shader (its resources' group)
#[derive(Clone, Copy)]
enum Mode<'a> {
    Shader,
    Mapped(&'a descriptor_bindings::Mapping<'a>),
    SerialCompute,
    Xfb(&'a XfbInput),
    XfbCull(&'a XfbInput),
    Geometry(u32, bool),
    Tessellation(tessellation::Stage, u32),
}

/// Struct members whose offsets are not WGSL's own layout's (std140's: a
/// struct or array member 16-aligned, a struct's size rounded to 16) get a
/// `@size` that puts the next one where the module says: naga's WGSL writer
/// writes no layout attributes, and the shader would read the wrong bytes
/// (or, in a uniform buffer, be refused). The structs are written in the
/// type arena's order, the predeclared ones left out, as naga's writer does.
fn explicit_layout(module: &naga::Module, wgsl: &mut String) {
    let mut layouter = naga::proc::Layouter::default();
    if layouter.update(module.to_ctx()).is_err() {
        return;
    }
    let predeclared: Vec<naga::Handle<naga::Type>> = module.special_types.predeclared_types.values().copied().collect();
    // a struct in an array whose stride is more than the struct's size (std140
    // rounds a struct's size to 16): WGSL has no array stride, so the struct's
    // own size becomes the stride
    let mut spans: alloc::collections::BTreeMap<naga::Handle<naga::Type>, u32> = alloc::collections::BTreeMap::new();
    for (_, ty) in module.types.iter() {
        if let TypeInner::Array { base, stride, .. } = ty.inner {
            if let TypeInner::Struct { span, .. } = module.types[base].inner {
                if stride > span {
                    spans.insert(base, stride);
                }
            }
        }
    }
    // for each struct written: the member indices to give a size, and the sizes
    let mut sizes: Vec<Vec<(usize, u32)>> = Vec::new();
    for (handle, ty) in module.types.iter() {
        let TypeInner::Struct { ref members, span } = ty.inner else { continue };
        let span = spans.get(&handle).copied().unwrap_or(span);
        if predeclared.contains(&handle) || Some(handle) == module.special_types.external_texture_params
            || Some(handle) == module.special_types.external_texture_transfer_function {
            continue;
        }
        let mut list = Vec::new();
        let alignment = members.iter().map(|m| layouter[m.ty].alignment.round_up(1)).max().unwrap_or(1);
        for (i, member) in members.iter().enumerate() {
            let layout = layouter[member.ty];
            let natural_end = member.offset + layout.size;
            let next = members.get(i + 1).map(|n| n.offset);
            let target_end = match next {
                Some(offset) => {
                    // (where the next member goes without a size: its alignment after this one's end)
                    if layouter[members[i + 1].ty].alignment.round_up(natural_end) == offset { continue; }
                    offset
                }
                None => {
                    if span == (natural_end + alignment - 1) / alignment * alignment { continue; }
                    span
                }
            };
            if target_end > natural_end {
                list.push((i, target_end - member.offset));
            }
        }
        sizes.push(list);
    }
    if sizes.iter().all(|l| l.is_empty()) {
        return;
    }
    // the written structs, in order: a line "struct name {", members a line each, "}"
    let mut out = String::with_capacity(wgsl.len() + 64);
    let mut which = 0usize;
    let mut member: Option<usize> = None;
    for line in wgsl.split_inclusive('\n') {
        if member.is_none() && line.starts_with("struct ") && line.trim_end().ends_with('{') {
            member = Some(0);
            out.push_str(line);
            continue;
        }
        if let Some(index) = member {
            if line.trim_start().starts_with('}') {
                member = None;
                which += 1;
                out.push_str(line);
                continue;
            }
            if let Some(list) = sizes.get(which) {
                if let Some(&(_, size)) = list.iter().find(|&&(i, _)| i == index) {
                    let indent = line.len() - line.trim_start().len();
                    out.push_str(&line[..indent]);
                    out.push_str(&format!("@size({}) ", size));
                    out.push_str(&line[indent..]);
                    member = Some(index + 1);
                    continue;
                }
            }
            member = Some(index + 1);
        }
        out.push_str(line);
    }
    *wgsl = out;
}

/// The compute shader of a capturing draw (vx_translate_xfb), as JSON
pub fn translate_xfb(bytes: &[u8], options: &Options, input: &XfbInput) -> Result<String, String> { translate_with(bytes, options, Mode::Xfb(input)) }

/// The compute shader of a geometry shader (geometry.rs), its own resources in `group`, as JSON
pub fn translate_geometry(bytes: &[u8], options: &Options, group: u32) -> Result<String, String> {
    translate_with(bytes, options, Mode::Geometry(group, false))
}

/// The compute shader of a tessellation control (`control`) or evaluation shader (tessellation.rs), as JSON
pub fn translate_tessellation(bytes: &[u8], options: &Options, control: bool, group: u32) -> Result<String, String> {
    let stage = if control { tessellation::Stage::Control } else { tessellation::Stage::Evaluation };
    translate_with(bytes, options, Mode::Tessellation(stage, group))
}

fn translate_with(bytes: &[u8], options: &Options, mode: Mode) -> Result<String, String> {
    translate_with_io(bytes, options, mode, 0, &[], [0; 3])
}

fn translate_with_io(bytes: &[u8], options: &Options, mode: Mode, io_flags: u32, link: &[u32], clip: [u32; 3]) -> Result<String, String> {
    if bytes.len() % 4 != 0 || bytes.len() < 20 {
        return Err(String::from("not SPIR-V: not whole words"));
    }
    let words: Vec<u32> = bytes.chunks_exact(4).map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect();
    let words = spirv_metadata::strip(&words)?;
    let standard = translate_naga(&words, options, mode, io_flags, link, clip);
    if !matches!(mode, Mode::Shader | Mode::Mapped(_)) {
        return standard;
    }
    let failure = match &standard {
        Ok(json) if json.contains("enable wgpu_int16;") => "the browser lacks WGSL wgpu_int16",
        Err(reason) if reason.contains("InvalidArrayStride") ||
            reason.contains("Alignment") && (reason.contains("MemberOffset") || reason.contains("ArrayStride")) ||
            compute_lowering::required(&words) => reason,
        _ => return standard,
    };
    if !compute_lowering::is_compute_module(&words) {
        return standard;
    }
    let mapping = match mode { Mode::Mapped(mapping) => Some(mapping), _ => None };
    compute_lowering::lower(&words, mapping).map_err(|err| format!("{failure}; {err}"))
}

fn translate_naga(words: &[u32], options: &Options, mode: Mode, io_flags: u32, link: &[u32], [entry, clip0, clip1]: [u32; 3]) -> Result<String, String> {
    let (geometry_words, geometry) = match mode {
        Mode::Geometry(_, _) => {
            let (words, g) = geometry::prepare(words)?;
            (Some(words), Some(g))
        },
        _ => (None, None),
    };
    let words = geometry_words.as_deref().unwrap_or(words);
    let (tessellation_words, tess) = match mode {
        Mode::Tessellation(stage, _) => {
            let (words, t) = tessellation::prepare(words, stage)?;
            (Some(words), Some(t))
        },
        _ => (None, None),
    };
    let words = tessellation_words.as_deref().unwrap_or(words);
    let composites = composites::lower(words)?;
    let grouped = if io_flags & 128 != 0 { subgroup::singleton(&composites)? } else { std::borrow::Cow::Borrowed(&composites[..]) };
    let mut fixed_lengths = std::collections::BTreeMap::new();
    let shader_mode = matches!(mode, Mode::Shader | Mode::Mapped(_));
    let tails = if shader_mode && io_flags & 8192 != 0 { robust_buffers::runtime_tails(&grouped, &mut fixed_lengths) }
        else { std::borrow::Cow::Borrowed(&grouped[..]) };
    let guarded = if shader_mode { robust_buffers::lower(&tails, &fixed_lengths, io_flags & 8192 != 0) }
        else { std::borrow::Cow::Borrowed(&tails[..]) };
    let dotted = integer_dot::lower(&guarded)?;
    let words = sampled_arrays::lower(&dotted)?;
    let mut sampled = Vec::new();
    let words = passes(&words, &options.int_wraps, &mut sampled);
    let words = if io_flags & 4096 != 0 { robust_images::lower(&words)? }
        else { std::borrow::Cow::Borrowed(&words[..]) };
    let (words, helper_query) = if io_flags & helper_query::FLAG != 0 {
        let (words, query) = helper_query::prepare(&words)?;
        (std::borrow::Cow::Owned(words), Some(query))
    } else { (words, None) };
    // The renderer reserves this location in its point expansion vertex shader.
    let point_location = io_flags >> 24;
    let point_zero = io_flags & point_coord::ZERO_FLAG != 0;
    let words = if point_zero { point_coord::lower(&words, point_coord::ZERO_LOCATION)? }
        else if point_location != 0 { point_coord::lower(&words, point_location - 1)? }
        else { std::borrow::Cow::Borrowed(&words[..]) };
    // (transform feedback's: read by xfb::captures, naga refuses them)
    let (demoted, demote_helper) = demote::lower(&words)?;
    let data: Vec<u8> = xfb::strip(&demoted).iter().flat_map(|w| w.to_le_bytes()).collect();
    let spv = naga::front::spv::Options { adjust_coordinate_space: !options.keep_coordinate_space, strict_capabilities: false, block_ctx_dump_prefix: None };
    let mut module = naga::front::spv::parse_u8_slice(&data, &spv).map_err(|e| format!("SPIR-V: {:?}", e))?;
    if point_zero { point_coord::use_zero(&mut module); }
    if entry > 0 {
        let index = (entry - 1) as usize;
        if index >= module.entry_points.len() { return Err("ClipDistance entry point is absent".into()); }
        let chosen = module.entry_points.remove(index);
        module.entry_points.clear();
        module.entry_points.push(chosen);
    }
    if shader_mode { strong_cas::lower(&mut module)?; }
    sampling::restore(&mut module, &sampling::read(&words));
    let mirror_samplers = mirror_clamp::lower(&mut module, &options.int_wraps)?;
    layers::lower(&mut module);
    samplemask::lower(&mut module);
    cubes::lower(&mut module);
    math::lower(&mut module);
    nonfinite::lower(&mut module)?;
    switches::lower(&mut module);
    rebind(&mut module, options);
    // (transform feedback: the compute shader of a capturing draw, xfb.rs)
    let mut appended = String::new();
    let mut capture_json = String::new();
    let mut finished = None;
    let mut detached_vertex = None;
    if let Mode::Xfb(input) | Mode::XfbCull(input) = mode {
        let (captures, strides, buffers) = if input.all {
            (Vec::new(), [0; 4], vec![0])
        }
        else {
            let (captures, strides) = xfb::captures(&words).ok_or("the vertex shader captures nothing")?;
            let mut buffers: Vec<u32> = captures.iter().map(|c| c.buffer).collect();
            buffers.sort_unstable();
            buffers.dedup();
            (captures, strides, buffers)
        };
        let (wgsl, strides, cull, detached_entry) = xfb::compute_shader(&mut module, &captures, strides, &input.attributes, &input.slots,
            input.group, input.all, matches!(mode, Mode::XfbCull(_)))?;
        detached_vertex = detached_entry;
        appended = wgsl;
        capture_json = format!(",\"xfb\":{{\"strides\":[{},{},{},{}],\"buffers\":{:?},\"slots\":{:?}}}", strides[0], strides[1], strides[2], strides[3],
            buffers, { let mut s: Vec<u32> = input.attributes.iter().map(|a| a.slot).collect(); s.sort_unstable(); s.dedup(); s });
        capture_json.push_str(&cull);
    }
    else if let (Mode::Geometry(group, first_vertex), Some(g)) = (&mode, &geometry) {
        let f = geometry::finish(&mut module, g, *group, *first_vertex)?;
        capture_json = format!(",\"geometry\":{}", f.json);
        finished = Some(f);
    }
    else if let (Mode::Tessellation(_, group), Some(t)) = (&mode, &tess) {
        let f = tessellation::finish(&mut module, t, *group)?;
        capture_json = format!(",\"tessellation\":{}", f.json);
        appended = f.appended;
    }
    else if xfb::captures(&words).is_some() {
        capture_json = String::from(",\"captures\":true");
    }
    drop_vertex_output(&mut module, naga::BuiltIn::PointSize, "VxVertexOutput");
    io::flatten(&mut module, io_flags & 32 != 0)?;
    io::link_vertex(&mut module, link);
    if options.drop_frag_depth {
        depth::drop_frag_depth(&mut module);
    }
    if options.gl_depth {
        depth::gl_depth(&mut module);
    }
    if options.reverse_depth {
        depth::reverse_depth(&mut module);
    }
    if io_flags & 256 != 0 {
        io::split_rgba32_output(&mut module)?;
    }
    if io_flags & 512 != 0 {
        samplemask::per_sample(&mut module, io_flags & 1024 != 0)?;
    }
    let clip_locations: Vec<_> = [clip0, clip1].into_iter().filter_map(|slot| slot.checked_sub(1)).collect();
    let clip_reflect = io_flags & io::clip_distance::REFLECT != 0;
    let clip_interfaces = io::clip_distance::lower(&mut module, clip_reflect, &clip_locations)?;
    if shader_mode { constant_branches::lower(&mut module); }
    let standard_layout = io_flags & 64 != 0;
    let info = match validate_layout(&module, standard_layout) {
        Ok((info, _)) => info,
        Err(first) => {
            // uniform buffers of a layout WGSL's uniforms refuse: as storage
            for (_, var) in module.global_variables.iter_mut() {
                if matches!(var.space, AddressSpace::Uniform) {
                    var.space = AddressSpace::Storage { access: StorageAccess::LOAD };
                }
            }
            validate(&module).map_err(|_| first)?
        }
    };
    // the types nothing uses any more (the arrays blockarrays.rs split, the
    // structs io.rs flattened) gone: naga's WGSL writer writes every type,
    // and enables binding arrays when one is among them
    let _ = info;
    let unused = if io_flags & 8192 != 0 { naga::compact::KeepUnused::No } else { naga::compact::KeepUnused::Yes };
    naga::compact::compact(&mut module, unused);
    if io_flags & 8192 != 0 {
        if private_arrays::lower(&mut module) {
            naga::compact::compact(&mut module, naga::compact::KeepUnused::No);
        }
        robust_buffers::atomic_storage_qualifiers(&mut module);
    }
    let mut clip_interface_offset = 0;
    if let Mode::Mapped(mapping) = mode {
        let entry = if entry > 0 { 0 } else { mapping.entry };
        descriptor_bindings::lower(&mut module, &descriptor_bindings::Mapping { entry, ..*mapping })?;
        clip_interface_offset = entry;
    }
    let (info, needs_standard_layout) = validate_layout(&module, standard_layout)?;
    let mut wgsl = if matches!(mode, Mode::SerialCompute) {
        serial_compute::write(&module, options.immediates_group, options.immediates_binding)?
    } else {
        let mut wgsl = naga::back::wgsl::write_string(&module, &info, naga::back::wgsl::WriterFlags::empty())
            .map_err(|e| format!("WGSL: {:?}", e))?;
        explicit_layout(&module, &mut wgsl);
        if needs_standard_layout { wgsl.insert_str(0, "requires uniform_buffer_standard_layout;\n"); }
        wgsl
    };
    if let Some(f) = &finished {
        geometry::replace_stubs(&mut wgsl, f)?;
        appended = f.appended.clone();
    }
    wgsl.push_str(&appended);
    // Constant branches can remove every call to the generated helper. Only
    // surviving helpers have a WGSL function that needs the demote rewrite.
    let demote_helper = demote_helper.as_deref().filter(|name| module.functions.iter()
        .any(|(_, function)| function.name.as_deref() == Some(*name)));
    if let Some(helper) = demote_helper { demote::finish(&mut wgsl, helper)?; }
    if let Some(query) = &helper_query {
        if module.global_variables.iter().any(|(_, global)| global.binding.is_some_and(|binding|
            binding.group == options.immediates_group && binding.binding == helper_query::BINDING)) {
            return Err("bounded helper storage binding is already occupied".into());
        }
        helper_query::finish(&mut wgsl, query, options.immediates_group, demote_helper)?;
    }
    // Naga writes the shortest decimal that round-trips to f32::MAX. Its
    // mathematical value exceeds WGSL's literal range. Hex spells it exactly.
    const ROUNDED_F32_MAX: &str = "340282350000000000000000000000000000000f";
    if wgsl.contains(ROUNDED_F32_MAX) {
        wgsl = wgsl.replace(ROUNDED_F32_MAX, "0x1.fffffep+127f");
    }

    let mut layouter = naga::proc::Layouter::default();
    let laid = layouter.update(module.to_ctx()).is_ok();
    let mut json = String::from("{\"wgsl\":");
    json.push_str(&quote(&wgsl));
    json.push_str(",\"entries\":[");
    // (a geometry or tessellation shader's compute entry point: the resources its function uses, and the group the caller gave)
    let own_entry = if finished.is_some() { Some((geometry::MAIN, "vx_geometry", "compute")) }
    else if let Some(entry) = detached_vertex.as_deref() { Some(("vx_vs", entry, "vertex")) } else {
        match tess.as_ref().and_then(|t| t.stage) {
            Some(tessellation::Stage::Control) => Some((tessellation::CONTROL_MAIN, "vx_tess_control", "compute")),
            Some(tessellation::Stage::Evaluation) => Some((tessellation::EVALUATION_MAIN, "vx_tess_eval", "compute")),
            None => None,
        }
    };
    if let Some((main, entry_name, stage_name)) = own_entry {
        let (handle, _) = module.functions.iter().find(|(_, f)| f.name.as_deref() == Some(main)).ok_or("the shader's function is gone")?;
        let uses = &info[handle];
        json.push_str(&format!("{{\"name\":{},\"stage\":\"{}\",\"workgroup\":[64,1,1],\"flat\":false,\"bindings\":[", quote(entry_name), stage_name));
        let mut first = true;
        for (h, var) in module.global_variables.iter() {
            let Some(binding) = var.binding else { continue };
            if uses[h].is_empty() { continue; }
            if !first { json.push(','); }
            first = false;
            let size = match var.space {
                AddressSpace::Uniform | AddressSpace::Storage { .. } if laid => layouter[var.ty].size,
                _ => 0,
            };
            json.push_str(&format!("[{},{},\"{}\",{}]", binding.group, binding.binding, kind(&module, var), size));
        }
        json.push_str("]}");
    }
    for (index, entry) in module.entry_points.iter().enumerate() {
        if index > 0 { json.push(','); }
        let stage = match entry.stage {
            ShaderStage::Vertex => "vertex",
            ShaderStage::Fragment => "fragment",
            ShaderStage::Compute => "compute",
            _ => "other",
        };
        // (a vertex shader's outputs flat shaded: the provoking vertex matters, vx_executor.js's provokingLast)
        let flat_binding = |b: &Option<naga::Binding>| matches!(b, Some(naga::Binding::Location { interpolation: Some(naga::Interpolation::Flat), .. }));
        let flat = entry.function.result.as_ref().is_some_and(|r| flat_binding(&r.binding) || match &module.types[r.ty].inner {
            TypeInner::Struct { members, .. } => members.iter().any(|m| flat_binding(&m.binding)),
            _ => false,
        });
        json.push_str(&format!("{{\"name\":{},\"stage\":\"{}\",\"workgroup\":[{},{},{}],\"flat\":{},\"bindings\":[",
            quote(&entry.name), stage, entry.workgroup_size[0], entry.workgroup_size[1], entry.workgroup_size[2], flat));
        let uses = info.get_entry_point(index);
        let mut first = true;
        for (handle, var) in module.global_variables.iter() {
            let Some(binding) = var.binding else { continue };
            if uses[handle].is_empty() { continue; }
            if !first { json.push(','); }
            first = false;
            // (a buffer's: the size WebGPU wants bound at least, its type's: one element of a runtime array)
            let size = match var.space {
                AddressSpace::Uniform | AddressSpace::Storage { .. } if laid => layouter[var.ty].size,
                _ => 0,
            };
            json.push_str(&format!("[{},{},\"{}\",{}]", binding.group, binding.binding, kind(&module, var), size));
        }
        if helper_query.is_some() && entry.stage == ShaderStage::Fragment {
            if !first { json.push(','); }
            json.push_str(&format!("[{},{},\"storage-rw\",20]", options.immediates_group, helper_query::BINDING));
        }
        let clip = &clip_interfaces[clip_interface_offset + index];
        json.push(']');
        if clip_reflect {
            json.push_str(&format!(",\"clipDistances\":{},\"fragmentVaryingBuiltins\":{},\"userLocations\":{:?}",
                clip.count, clip.fragment_builtins, clip.user_locations));
        }
        json.push_str(",\"varyings\":[");
        let mut locations = Vec::new();
        if entry.stage == ShaderStage::Vertex {
            if let Some(result) = &entry.function.result {
                io::varyings(&module, result.ty, &result.binding, &mut locations);
            }
        } else if entry.stage == ShaderStage::Fragment {
            for arg in &entry.function.arguments {
                io::varyings(&module, arg.ty, &arg.binding, &mut locations);
            }
        }
        for (i, [location, width, mode, sampling]) in locations.into_iter().filter(|v| !clip.reflection_slots.contains(&v[0])).enumerate() {
            if i != 0 { json.push(','); }
            json.push_str(&format!("[{location},{width},{mode},{sampling}]"));
        }
        json.push_str("]}");
    }
    json.push_str("],\"overrides\":[");
    let mut first = true;
    for (_, o) in module.overrides.iter() {
        let Some(id) = o.id else { continue };
        let ty = match module.types[o.ty].inner {
            TypeInner::Scalar(s) => match s.kind {
                naga::ScalarKind::Bool => "bool",
                naga::ScalarKind::Sint => "i32",
                naga::ScalarKind::Uint => "u32",
                _ => "f32",
            },
            _ => "other",
        };
        if !first { json.push(','); }
        first = false;
        json.push_str(&format!("[{},\"{}\"]", id, ty));
    }
    json.push(']');
    // (the integer images whose samples are fetches: their samplers' address modes matter, int_wraps)
    sampled.sort_unstable();
    sampled.dedup();
    json.push_str(&format!(",\"intsamples\":{:?}", sampled));
    if !mirror_samplers.is_empty() { json.push_str(&format!(",\"mirrorSamplers\":{:?}", mirror_samplers)); }
    json.push_str(&capture_json);
    json.push('}');
    Ok(json)
}

// ---------------------------------------------------------------------------
// The wasm interface: the caller copies SPIR-V into memory it got from
// vx_alloc, calls vx_translate, reads the answer (a length, then UTF-8 JSON)
// and frees both with vx_free

#[no_mangle]
pub extern "C" fn vx_alloc(len: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(len.max(1));
    let p = v.as_mut_ptr();
    core::mem::forget(v);
    p
}

/// # Safety
/// `ptr` and `len` as vx_alloc gave them
#[no_mangle]
pub unsafe extern "C" fn vx_free(ptr: *mut u8, len: usize) {
    drop(Vec::from_raw_parts(ptr, 0, len.max(1)));
}

/// # Safety
/// `ptr` holds `count` aligned SPIR-V words. `spec` holds `3 * entries` words
/// containing SpecId, low bits and high bits for each pipeline value.
/// The result starts with the byte length, with its high bit set on error.
#[no_mangle]
pub unsafe extern "C" fn vx_specialize(ptr: *const u32, count: usize, spec: *const u32, entries: usize) -> *mut u8 {
    let words = core::slice::from_raw_parts(ptr, count);
    let values = if entries == 0 { &[] } else { core::slice::from_raw_parts(spec, entries * 3) };
    let overrides: Vec<_> = values.chunks_exact(3).map(|p| (p[0], u64::from(p[1]) | u64::from(p[2]) << 32)).collect();
    let (bytes, flag) = match specialization::specialize(words, &overrides) {
        Ok(code) => (code.iter().flat_map(|w| w.to_le_bytes()).collect::<Vec<_>>(), 0),
        Err(message) => (message.into_bytes(), 1u32 << 31),
    };
    let output = vx_alloc(bytes.len() + 4);
    core::ptr::copy_nonoverlapping((bytes.len() as u32 | flag).to_le_bytes().as_ptr(), output, 4);
    core::ptr::copy_nonoverlapping(bytes.as_ptr(), output.add(4), bytes.len());
    output
}

/// The compute shader of a capturing draw (xfb.rs) for the vertex shader in
/// `ptr` (`len` bytes, translated as vx_translate does with Vulkan's clip
/// space kept): `input` holds `input_count` words: the group, the attribute
/// count, each attribute's location, slot, VkFormat and offset, the slot
/// count, each slot's slot, stride and input rate
///
/// # Safety
/// as vx_translate's
#[no_mangle]
pub unsafe extern "C" fn vx_translate_xfb(ptr: *const u8, len: usize, immediates_group: u32, immediates_binding: u32,
    storage: *const u32, storage_count: usize, input: *const u32, input_count: usize) -> *mut u8 {
    let bytes = core::slice::from_raw_parts(ptr, len);
    let storage_uniforms = if storage.is_null() || storage_count == 0 { Vec::new() } else { core::slice::from_raw_parts(storage, storage_count).to_vec() };
    let w = core::slice::from_raw_parts(input, input_count);
    let mut at = 0;
    let mut next = || { let v = w.get(at).copied().unwrap_or(0); at += 1; v };
    let group = next();
    let attributes = (0..next()).map(|_| xfb::Attribute { location: next(), slot: next(), format: next(), offset: next() }).collect();
    let slots = (0..next()).map(|_| xfb::Slot { slot: next(), stride: next(), instance: next() != 0 }).collect();
    let options = Options { immediates_group, immediates_binding, keep_coordinate_space: true, storage_uniforms, drop_frag_depth: false, reverse_depth: false, gl_depth: false,
        int_wraps: Vec::new() };
    // Bit 31 captures all outputs. Bit 30 also captures CullDistance.
    let cull = group & 0x4000_0000 != 0;
    let input = XfbInput { attributes, slots, group: group & 0x3fff_ffff, all: group & 0x8000_0000 != 0 };
    let mode = if cull { Mode::XfbCull(&input) } else { Mode::Xfb(&input) };
    let answer = match translate_with(bytes, &options, mode) {
        Ok(json) => json,
        Err(error) => format!("{{\"error\":{}}}", quote(&error)),
    };
    let out = vx_alloc(answer.len() + 4);
    core::ptr::copy_nonoverlapping((answer.len() as u32).to_le_bytes().as_ptr(), out, 4);
    core::ptr::copy_nonoverlapping(answer.as_ptr(), out.add(4), answer.len());
    out
}

/// The compute shader of the geometry shader in `ptr` (`len` bytes, its
/// clip space kept), its own resources in `group` (geometry.rs)
/// Optional arguments select Vulkan's first provoking vertex and push binding.
///
/// # Safety
/// as vx_translate's
#[no_mangle]
pub unsafe extern "C" fn vx_translate_geometry(ptr: *const u8, len: usize, group: u32, wraps: *const u32, wrap_count: usize,
    first_vertex: u32, immediates_group: u32, immediates_binding: u32) -> *mut u8 {
    let bytes = core::slice::from_raw_parts(ptr, len);
    let int_wraps = if wraps.is_null() || wrap_count == 0 { Vec::new() } else {
        core::slice::from_raw_parts(wraps, wrap_count * 2).chunks_exact(2).map(|p| (p[0], p[1])).collect()
    };
    let options = Options { immediates_group, immediates_binding, keep_coordinate_space: true, storage_uniforms: Vec::new(), drop_frag_depth: false,
        reverse_depth: false, gl_depth: false, int_wraps };
    let answer = match translate_with(bytes, &options, Mode::Geometry(group, first_vertex != 0)) {
        Ok(json) => json,
        Err(error) => format!("{{\"error\":{}}}", quote(&error)),
    };
    let out = vx_alloc(answer.len() + 4);
    core::ptr::copy_nonoverlapping((answer.len() as u32).to_le_bytes().as_ptr(), out, 4);
    core::ptr::copy_nonoverlapping(answer.as_ptr(), out.add(4), answer.len());
    out
}

/// The compute shader of the tessellation control (`control` 1) or
/// evaluation shader in `ptr` (`len` bytes), its own resources in `group`
/// (tessellation.rs)
///
/// # Safety
/// as vx_translate's
#[no_mangle]
pub unsafe extern "C" fn vx_translate_tessellation(ptr: *const u8, len: usize, control: u32, group: u32) -> *mut u8 {
    let bytes = core::slice::from_raw_parts(ptr, len);
    let options = Options { immediates_group: 0, immediates_binding: 0, keep_coordinate_space: true, storage_uniforms: Vec::new(), drop_frag_depth: false,
        reverse_depth: false, gl_depth: false, int_wraps: Vec::new() };
    let answer = match translate_tessellation(bytes, &options, control != 0, group) {
        Ok(json) => json,
        Err(error) => format!("{{\"error\":{}}}", quote(&error)),
    };
    let out = vx_alloc(answer.len() + 4);
    core::ptr::copy_nonoverlapping((answer.len() as u32).to_le_bytes().as_ptr(), out, 4);
    core::ptr::copy_nonoverlapping(answer.as_ptr(), out.add(4), answer.len());
    out
}

/// # Safety
/// `ptr` holds `len` bytes; `flags` bit 0: keep Vulkan's clip space (Options);
/// `flags` bit 4: emit the wrapper for a verified, specialized compute shader.
/// `storage` holds `storage_count` words, the uniform buffers to make
/// storage (Options::storage_uniforms; null when none)
/// `clip_entry`, `clip0`, `clip1` encode the optional entry index and varying locations as value + 1.
#[no_mangle]
pub unsafe extern "C" fn vx_translate(ptr: *const u8, len: usize, immediates_group: u32, immediates_binding: u32, flags: u32,
    storage: *const u32, storage_count: usize, wraps: *const u32, wrap_count: usize, link: *const u32, link_count: usize,
    clip_entry: u32, clip0: u32, clip1: u32) -> *mut u8 {
    let bytes = core::slice::from_raw_parts(ptr, len);
    let storage_uniforms = if storage.is_null() || storage_count == 0 { Vec::new() } else { core::slice::from_raw_parts(storage, storage_count).to_vec() };
    // (pairs: the image's group << 16 | binding, its address modes)
    let int_wraps = if wraps.is_null() || wrap_count == 0 { Vec::new() } else {
        core::slice::from_raw_parts(wraps, wrap_count * 2).chunks_exact(2).map(|p| (p[0], p[1])).collect()
    };
    let options = Options { immediates_group, immediates_binding, keep_coordinate_space: flags & 1 != 0, storage_uniforms,
        drop_frag_depth: flags & 2 != 0, reverse_depth: flags & 4 != 0, gl_depth: flags & 8 != 0, int_wraps };
    let mode = if flags & 16 != 0 { Mode::SerialCompute } else { Mode::Shader };
    let link = if link_count == 0 { &[] } else { core::slice::from_raw_parts(link, link_count * 3) };
    translation_answer(translate_with_io(bytes, &options, mode, flags, link, [clip_entry, clip0, clip1]))
}

/// # Safety
/// `ptr` holds `len` bytes. `slots` holds `3 * count` words.
/// `wraps` holds `2 * wrap_count` words and may be null when empty.
/// The clip interface selection uses the same encoding as `vx_translate`.
#[no_mangle]
pub unsafe extern "C" fn vx_translate_mapped(ptr: *const u8, len: usize, immediates_group: u32, immediates_binding: u32,
    flags: u32, wraps: *const u32, wrap_count: usize, entry: usize, bank: u32, uniform_bank: u32, slots: *const u32,
    count: usize, link: *const u32, link_count: usize, clip_entry: u32, clip0: u32, clip1: u32) -> *mut u8 {
    let bytes = core::slice::from_raw_parts(ptr, len);
    let slots = if count == 0 { &[] } else { core::slice::from_raw_parts(slots, 3 * count) };
    let int_wraps = if wrap_count == 0 { Vec::new() } else {
        core::slice::from_raw_parts(wraps, wrap_count * 2).chunks_exact(2).map(|p| (p[0], p[1])).collect()
    };
    let options = Options { immediates_group, immediates_binding, keep_coordinate_space: flags & 1 != 0,
        storage_uniforms: Vec::new(), drop_frag_depth: flags & 2 != 0, reverse_depth: flags & 4 != 0, gl_depth: flags & 8 != 0, int_wraps };
    let mapping = descriptor_bindings::Mapping {
        entry, slots, bank: ResourceBinding { group: bank >> 16, binding: bank & 0xffff }, uniform_bank: uniform_bank != 0,
    };
    let link = if link_count == 0 { &[] } else { core::slice::from_raw_parts(link, link_count * 3) };
    translation_answer(translate_with_io(bytes, &options, Mode::Mapped(&mapping), flags, link, [clip_entry, clip0, clip1]))
}

/// Replace accesses to explicitly null buffer or image bindings. Zero means the shader
/// is unaffected. A nonzero result has a byte count prefix, with the high bit
/// set for a UTF-8 diagnostic. The caller owns the returned allocation.
///
/// # Safety
/// `ptr` points to `count` aligned SPIR-V words and `slots` to `pairs * 2` words.
#[no_mangle]
pub unsafe extern "C" fn vx_null_resources(ptr: *const u32, count: usize, slots: *const u32, pairs: usize) -> *mut u8 {
    let words = core::slice::from_raw_parts(ptr, count);
    let slots: Vec<_> = core::slice::from_raw_parts(slots, pairs * 2).chunks_exact(2).map(|p| (p[0], p[1])).collect();
    let (bytes, flag) = match null_bindings::specialize(words, &slots) {
        Ok(None) => return core::ptr::null_mut(),
        Ok(Some(code)) => (code.iter().flat_map(|w| w.to_le_bytes()).collect::<Vec<_>>(), 0),
        Err(message) => (message.into_bytes(), 1u32 << 31),
    };
    let output = vx_alloc(bytes.len() + 4);
    core::ptr::copy_nonoverlapping((bytes.len() as u32 | flag).to_le_bytes().as_ptr(), output, 4);
    core::ptr::copy_nonoverlapping(bytes.as_ptr(), output.add(4), bytes.len());
    output
}

fn translation_answer(result: Result<String, String>) -> *mut u8 {
    let answer = match result {
        Ok(json) => json,
        Err(error) => format!("{{\"error\":{}}}", quote(&error)),
    };
    let out = vx_alloc(answer.len() + 4);
    unsafe {
        core::ptr::copy_nonoverlapping((answer.len() as u32).to_le_bytes().as_ptr(), out, 4);
        core::ptr::copy_nonoverlapping(answer.as_ptr(), out.add(4), answer.len());
    }
    out
}
