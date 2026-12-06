//! The entry wrapper for Venus's experimental storage-only memory model.
//! The device model has checked and specialized the SPIR-V before translation.

use alloc::{format, string::String, vec::Vec};
use naga::{AddressSpace, Binding, BuiltIn, ShaderStage, Span};

pub(super) fn write(input: &naga::Module, group: u32, binding: u32) -> Result<String, String> {
    let mut module = input.clone();
    if module.entry_points.len() != 1 || !module.overrides.is_empty() ||
        module.global_variables.iter().any(|(_, var)| !matches!(var.space, AddressSpace::Private | AddressSpace::Storage { .. })) {
        return Err("invalid specialized storage-only compute module".into());
    }
    let entry = module.entry_points.pop().unwrap();
    if entry.stage != ShaderStage::Compute || entry.function.result.is_some() || entry.workgroup_size_overrides.is_some() {
        return Err("invalid virtual compute entry point".into());
    }
    let [x, y, z] = entry.workgroup_size;
    let mut invoke = entry.function;
    let mut args = Vec::new();
    for arg in &mut invoke.arguments {
        let value = match arg.binding.take() {
            Some(Binding::BuiltIn(BuiltIn::GlobalInvocationId)) => "global_id",
            Some(Binding::BuiltIn(BuiltIn::LocalInvocationId)) => "global_id % workgroup_size",
            Some(Binding::BuiltIn(BuiltIn::LocalInvocationIndex)) => "local_id.x + workgroup_size.x * (local_id.y + workgroup_size.y * local_id.z)",
            Some(Binding::BuiltIn(BuiltIn::WorkGroupId)) => "global_id / workgroup_size",
            Some(Binding::BuiltIn(BuiltIn::NumWorkGroups)) => "vx_serial_groups",
            _ => return Err("unsupported virtual compute builtin".into()),
        };
        args.push(value);
    }
    invoke.name = Some("vx_serial_invoke".into());
    module.functions.append(invoke, Span::UNDEFINED);
    let info = super::validate(&module)?;
    let mut wgsl = naga::back::wgsl::write_string(&module, &info, naga::back::wgsl::WriterFlags::empty())
        .map_err(|e| format!("WGSL: {e:?}"))?;
    if !wgsl.contains("fn vx_serial_invoke(") {
        return Err("virtual compute function was renamed".into());
    }
    super::explicit_layout(&module, &mut wgsl);

    // Every Vulkan invocation finishes in shader program order before the
    // next begins. Compiler/GPU storage ordering across invocation bodies is
    // enforced by a barrier executed by the only physical invocation.
    wgsl.push_str(&format!(r#"
@group({group}) @binding({binding}) var<uniform> vx_serial_groups: vec3<u32>;
@compute @workgroup_size(1)
fn vx_serial_main() {{
    let workgroup_size = vec3<u32>({x}u, {y}u, {z}u);
    let grid = vx_serial_groups * workgroup_size;
    let plane = grid.x * grid.y;
    for (var i = 0u; i < plane * grid.z; i += 1u) {{
        let global_id = vec3<u32>(i % grid.x, (i / grid.x) % grid.y, i / plane);
        let local_id = global_id % workgroup_size;
        vx_serial_invoke({args});
        storageBarrier();
    }}
}}
"#, args = args.join(", ")));
    Ok(wgsl)
}
