//! Rasterize the real geometry before replaying the fragment side effects.
//! Each physical compute lane calls the guest once with fresh Private state.
use naga::{Binding, BuiltIn, Expression, Function, FunctionArgument, FunctionResult, Handle, Interpolation,
    Module, Sampling, ScalarKind, ShaderStage, Span, Statement, Type, TypeInner};

pub const FLAG: u32 = 1 << 18;
pub const EARLY_DEPTH: u32 = 1 << 20;

fn attribute(binding: Option<Binding>) -> Result<String, String> {
    Ok(match binding {
        Some(Binding::BuiltIn(BuiltIn::Position { .. })) => "@builtin(position)".into(),
        Some(Binding::BuiltIn(BuiltIn::SampleIndex)) => "@builtin(sample_index)".into(),
        Some(Binding::BuiltIn(BuiltIn::SampleMask)) => "@builtin(sample_mask)".into(),
        Some(Binding::BuiltIn(BuiltIn::FrontFacing)) => "@builtin(front_facing)".into(),
        Some(Binding::Location { location, interpolation, sampling, per_primitive: false, blend_src: None }) => {
            let mode = match interpolation {
                Some(Interpolation::Flat) => "flat",
                Some(Interpolation::Linear) => "linear",
                Some(Interpolation::Perspective) => "perspective",
                None => return Ok(format!("@location({location})")),
                _ => return Err("unsupported fragment interpolation".into()),
            };
            let sampling = match sampling {
                None => "", Some(Sampling::Center) => ", center", Some(Sampling::Centroid) => ", centroid",
                Some(Sampling::Sample) => ", sample", Some(Sampling::First) => ", first", Some(Sampling::Either) => ", either",
            };
            format!("@location({location}) @interpolate({mode}{sampling})")
        }
        _ => return Err("unsupported ordered fragment raster input".into()),
    })
}

struct Color {
    location: u32,
    element: &'static str,
    width: u32,
    value: String,
}

// Access structure members in Naga IR, where they have stable indices even
// when the WGSL writer has to rename an identifier from SPIR-V.
fn colors(module: &mut Module, ty: Handle<Type>, binding: Option<Binding>) -> Result<Vec<Color>, String> {
    let members = match (&binding, &module.types[ty].inner) {
        (None, TypeInner::Struct { members, .. }) => members.iter().enumerate()
            .map(|(i, m)| (m.ty, m.binding.clone(), Some(i as u32))).collect(),
        _ => vec![(ty, binding, None)],
    };
    let mut outputs = Vec::new();
    for (member_ty, binding, index) in members {
        let location = match binding {
            Some(Binding::Location { location, blend_src: None, .. }) => location,
            Some(Binding::BuiltIn(BuiltIn::SampleMask)) => u32::MAX,
            _ => return Err("ordered replay needs a color or sample mask output".into()),
        };
        let (scalar, width) = match module.types[member_ty].inner {
            TypeInner::Scalar(s) => (s, 1),
            TypeInner::Vector { scalar, size } => (scalar, size as u32),
            _ => return Err("unsupported ordered color output type".into()),
        };
        let element = match (scalar.kind, scalar.width) {
            (ScalarKind::Float, 4) => "f32", (ScalarKind::Sint, 4) => "i32", (ScalarKind::Uint, 4) => "u32",
            _ => return Err("unsupported ordered color output scalar".into()),
        };
        let value = if let Some(index) = index {
            let name = format!("vx_location_{location}_color");
            let mut f = Function { name: Some(name.clone()), result: Some(FunctionResult { ty: member_ty, binding: None }),
                arguments: vec![FunctionArgument { name: None, ty, binding: None }], ..Default::default() };
            let span = Span::UNDEFINED;
            let base = f.expressions.append(Expression::FunctionArgument(0), span);
            let field = f.expressions.append(Expression::AccessIndex { base, index }, span);
            f.body.push(Statement::Emit(naga::Range::new_from_bounds(field, field)), span);
            f.body.push(Statement::Return { value: Some(field) }, span);
            module.functions.append(f, span);
            format!("{name}(color)")
        } else { "color".into() };
        outputs.push(Color { location, element, width, value });
    }
    Ok(outputs)
}

pub fn prepare(module: &mut Module, color: bool, early_depth: bool, msaa: bool) -> Result<(String, u32, u32), String> {
    let [entry] = module.entry_points.as_slice() else {
        return Err("ordered fragment replay needs a single entry point".into());
    };
    if entry.stage != ShaderStage::Fragment || entry.function.result.is_some() != color ||
        module.global_variables.iter().any(|(_, var)| var.binding.is_some_and(|b| b.group == 3)) {
        return Err("ordered fragment replay requires a matching fragment output and a free group 3".into());
    }
    if early_depth && (!color || !matches!(entry.early_depth_test, Some(naga::EarlyDepthTest::Force))) {
        return Err("an ordered depth mask requires EarlyFragmentTests and a color output".into());
    }
    let mut guest = entry.function.clone();
    guest.name = Some("vx_guest_fragment".into());
    let outputs = if let Some(ref mut result) = guest.result {
        colors(module, result.ty, result.binding.take())?
    } else { Vec::new() };
    let sample = guest.arguments.iter().position(|a| matches!(a.binding, Some(Binding::BuiltIn(BuiltIn::SampleIndex))));
    let per_sample = msaa && (sample.is_some() || guest.arguments.iter().any(|a|
        matches!(a.binding, Some(Binding::Location { sampling: Some(Sampling::Sample), .. }))));
    let frequency = if per_sample { 4 } else { 1 };
    let mut position = None;
    let mut inputs = Vec::new();
    let mut writes = Vec::new();
    let mut arguments = Vec::new();
    let mut stride = u32::from(color);
    for (index, arg) in guest.arguments.iter_mut().enumerate() {
        if matches!(arg.binding, Some(Binding::BuiltIn(BuiltIn::Position { .. }))) {
            position = Some(format!("value{index}"));
        }
        let binding = attribute(arg.binding.take())?;
        let (scalar, width) = match module.types[arg.ty].inner {
            TypeInner::Scalar(s) => (s, 1),
            TypeInner::Vector { scalar, size } => (scalar, size as u32),
            _ => return Err("ordered fragment input needs a scalar or vector".into()),
        };
        let element = match (scalar.kind, scalar.width) {
            (ScalarKind::Float, 4) => "f32", (ScalarKind::Sint, 4) => "i32", (ScalarKind::Uint, 4) => "u32",
            (ScalarKind::Bool, _) => "bool", _ => return Err("unsupported ordered fragment scalar type".into()),
        };
        let ty = if width == 1 { element.into() } else { format!("vec{width}<{element}>") };
        inputs.push(format!("{binding} value{index}: {ty}"));
        let mut components = Vec::new();
        for component in 0..width {
            let value = if width == 1 { format!("value{index}") } else { format!("value{index}[{component}]") };
            let word = format!("vx_samples.words[start + {stride}u]");
            if element == "bool" {
                writes.push(format!("{word} = select(0u, 1u, {value});"));
                components.push(format!("{word} != 0u"));
            } else {
                writes.push(format!("{word} = bitcast<u32>({value});"));
                components.push(format!("bitcast<{element}>({word})"));
            }
            stride += 1;
        }
        arguments.push(if width == 1 { components.remove(0) } else { format!("{ty}({})", components.join(", ")) });
    }
    // An unconditional terminal discard preserves earlier side effects and the
    // depth/stencil updates. Suppress only color presentation for that invocation.
    let mut discarded = false;
    if early_depth {
        for stmt in guest.body.iter() {
            if let Statement::Call { function, .. } = stmt {
                let body = &mut module.functions[*function].body;
                if matches!(body.last(), Some(Statement::Kill)) && body.iter().all(|s|
                    matches!(s, Statement::Emit(_) | Statement::Store { .. } | Statement::Atomic { .. } | Statement::Kill)) {
                    *body.last_mut().unwrap() = Statement::Return { value: None };
                    discarded = true;
                }
            }
        }
    }
    module.functions.append(guest, naga::Span::UNDEFINED);
    let call = format!("vx_guest_fragment({})", arguments.join(", "));
    let mut present = String::new();
    let (capture, active, execute) = if color {
        let pos = position.unwrap_or_else(|| {
            inputs.push("@builtin(position) pixel_pos: vec4f".into());
            "pixel_pos".into()
        });
        let mut fields = Vec::new();
        let mut values = Vec::new();
        let mut save = format!("let color = {call};");
        for Color { location, element, width, value } in outputs {
            let ty = if width == 1 { element.into() } else { format!("vec{width}<{element}>") };
            let attr = if location == u32::MAX { "@builtin(sample_mask)".into() } else { format!("@location({location})") };
            fields.push(format!("{attr} c{location}: {ty}"));
            let mut channels = Vec::new();
            save.push_str(&format!("\n            let c{location} = {value};"));
            for i in 0..width {
                let word = format!("vx_samples.words[start + {stride}u]");
                let field = if width == 1 { format!("c{location}") } else { format!("c{location}[{i}]") };
                save.push_str(&format!("\n            {word} = bitcast<u32>({field});"));
                channels.push(format!("bitcast<{element}>({word})"));
                stride += 1;
            }
            values.push(format!("{ty}({})", channels.join(", ")));
        }
        let sample_arg = ", @builtin(sample_index) vx_sample: u32";
        let cover_sample = if per_sample {
            sample.map(|i| format!("value{i}")).unwrap_or_else(|| {
                inputs.push("@builtin(sample_index) vx_sample: u32".into());
                "vx_sample".into()
            })
        } else { "0u".into() };
        let offset = |pos: &str, slot: &str| format!("(((u32({pos}.y) - vx_samples.top) * vx_samples.width + u32({pos}.x) - vx_samples.left) * {frequency}u + {slot}) * {stride}u");
        let mut active = " && vx_samples.words[start] != 0u".to_string();
        let mut reject = String::new();
        if early_depth {
            let slot = if msaa { "i32(vx_sample)" } else { "0" };
            reject = format!("    if textureLoad(vx_visible, vec2i(pos.xy), {slot}).x == 0u {{ discard; }}\n");
            let pixel = format!("(index / {frequency}u)");
            let xy = format!("vec2i(vec2u(vx_samples.left + {pixel} % vx_samples.width, vx_samples.top + {pixel} / vx_samples.width))");
            // Pixel-rate shading runs once if any covered sample passed.
            let visible = (0..if msaa && !per_sample { 4 } else { 1 }).map(|i| {
                let sample = if per_sample { "i32(index % 4u)".into() } else { i.to_string() };
                format!("textureLoad(vx_visible, {xy}, {sample}).x != 0u")
            }).collect::<Vec<_>>().join(" || ");
            active.push_str(&format!(" && ({visible})"));
        }
        if discarded {
            save.push_str("\n            vx_samples.words[start] = 0u;");
            reject.push_str(&format!("    if vx_samples.words[{}] == 0u {{ discard; }}\n",
                offset("pos", if per_sample { "vx_sample" } else { "0u" })));
        }
        let param = if per_sample || msaa && early_depth { sample_arg } else { "" };
        present = format!("struct VxColors {{ {} }}\n@fragment fn vx_present(@builtin(position) pos: vec4f{param}) -> VxColors {{\n{reject}    let start = {};\n    return VxColors({});\n}}\n",
            fields.join(", "), offset("pos", if per_sample { "vx_sample" } else { "0u" }), values.join(", "));
        (format!("let start = {};\n    vx_samples.words[start] = 1u;", offset(&pos, &cover_sample)), active, save)
    } else {
        (format!("let start = atomicAdd(&vx_samples.count, 1u) * {}u;", stride.max(1)), String::new(), format!("{call};"))
    };
    let stride = stride.max(1);
    let texture_barrier = if module.types.iter().any(|(_, t)| matches!(t.inner, TypeInner::Image {
        class: naga::ImageClass::Storage { .. }, .. })) { "textureBarrier();" } else { "" };
    let mask = if early_depth && msaa { "@group(3) @binding(1) var vx_visible: texture_multisampled_2d<u32>;" } else if early_depth { "@group(3) @binding(1) var vx_visible: texture_2d<u32>;" } else { "" };
    let cover_output = if early_depth { " -> @location(0) u32" } else { "" };
    let cover_return = if early_depth { "return 1u;" } else { "" };
    Ok((format!(r#"
struct VxSamples {{
    count: atomic<u32>,
    next_group: atomic<u32>,
    left: u32,
    top: u32,
    width: u32,
    words: array<u32>,
}}
@group(3) @binding(0) var<storage, read_write> vx_samples: VxSamples;
{mask}
var<workgroup> vx_first_sample: u32;
var<workgroup> vx_group_count: u32;
@fragment fn vx_cover({}){cover_output} {{
    {capture}
    {}
    {cover_return}
}}
@compute @workgroup_size(64) fn vx_replay(@builtin(local_invocation_index) lane: u32) {{
    if lane == 0u {{
        let base = atomicAdd(&vx_samples.next_group, 64u);
        let count = atomicLoad(&vx_samples.count);
        vx_first_sample = base;
        vx_group_count = min(64u, count - min(base, count));
    }}
    let turns = workgroupUniformLoad(&vx_group_count);
    let index = vx_first_sample + lane;
    let start = index * {stride}u;
    for (var turn = 0u; turn < turns; turn++) {{
        if turn == lane{active} {{ {execute} }}
        storageBarrier();
        {texture_barrier}
    }}
}}
{present}
"#, inputs.join(", "), writes.join("\n    ")), stride * 4, frequency))
}
