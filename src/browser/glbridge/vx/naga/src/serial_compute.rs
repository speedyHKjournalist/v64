//! The entry wrapper for Venus's experimental memory model.
//! The device model has checked and specialized the SPIR-V before translation.

use alloc::{format, string::String, vec::Vec};
use naga::{AddressSpace, Binding, Block, BuiltIn, Expression, Function, Module, ShaderStage, Span, Statement};

pub(super) fn contains_control_barrier(block: &Block) -> bool {
    block.iter().any(|statement| match statement {
        Statement::ControlBarrier(_) => true,
        Statement::Block(body) => contains_control_barrier(body),
        Statement::If { accept, reject, .. } => contains_control_barrier(accept) || contains_control_barrier(reject),
        Statement::Switch { cases, .. } => cases.iter().any(|case| contains_control_barrier(&case.body)),
        Statement::Loop { body, continuing, .. } => contains_control_barrier(body) || contains_control_barrier(continuing),
        _ => false,
    })
}

// A break inside a nested selection may bypass the next barrier. A
// loop or nested switch owns its own breaks, so stop at those boundaries.
fn breaks_case(body: &Block) -> bool {
    body.iter().any(|statement| match statement {
        Statement::Break => true,
        Statement::Block(block) => breaks_case(block),
        Statement::If { accept, reject, .. } => breaks_case(accept) || breaks_case(reject),
        _ => false,
    })
}

#[derive(Clone, Copy)]
struct StateTypes {
    boolean: naga::Handle<naga::Type>,
    signed: naga::Handle<naga::Type>,
    unsigned: naga::Handle<naga::Type>,
}

fn split_phases(body: &Block, shader: &mut Function, types: StateTypes) -> Result<Vec<Block>, String> {
    let mut phases = vec![Block::new()];
    for (statement, span) in body.span_iter() {
        let parts = match statement {
            Statement::ControlBarrier(_) => {
                phases.push(Block::new());
                continue;
            }
            Statement::Block(inner) => split_phases(inner, shader, types)?,
            Statement::If { condition, accept, reject } if contains_control_barrier(accept) || contains_control_barrier(reject) => {
                // The device model proves that every lane takes the same arm.
                // Save its actual decision: the condition can reference SSA
                // expressions emitted only in the first phase.
                let flag = shader.local_variables.append(naga::LocalVariable { name: None, ty: types.boolean, init: None }, *span);
                let pointer = shader.expressions.append(Expression::LocalVariable(flag), *span);
                phases.last_mut().unwrap().push(Statement::Store { pointer, value: *condition }, *span);
                let yes = split_phases(accept, shader, types)?;
                let no = split_phases(reject, shader, types)?;
                let count = yes.len().max(no.len());
                let (mut yes, mut no) = (yes.into_iter(), no.into_iter());
                let mut parts = Vec::new();
                for phase in 0..count {
                    let mut part = Block::new();
                    let test = if phase == 0 { *condition } else {
                        let test = shader.expressions.append(Expression::Load { pointer }, *span);
                        part.push(Statement::Emit(naga::Range::new_from_bounds(test, test)), *span);
                        test
                    };
                    part.push(Statement::If { condition: test, accept: yes.next().unwrap_or_default(),
                        reject: no.next().unwrap_or_default() }, *span);
                    parts.push(part);
                }
                parts
            }
            Statement::Loop { body, continuing, .. } if contains_control_barrier(body) || contains_control_barrier(continuing) =>
                return Err("workgroup replay does not support barriers in loops".into()),
            Statement::Switch { selector, cases } if cases.iter().any(|case| contains_control_barrier(&case.body)) => {
                // The selector is SSA and may depend on values from phase zero.
                // Capture it once, exactly like the condition of a uniform if.
                let ty = cases.iter().find_map(|case| match case.value {
                    naga::SwitchValue::I32(_) => Some(types.signed),
                    naga::SwitchValue::U32(_) => Some(types.unsigned),
                    naga::SwitchValue::Default => None,
                });
                let Some(ty) = ty else {
                    // A default-only switch has no branch decision to save.
                    let mut block = cases[0].body.clone();
                    if matches!(block.last(), Some(Statement::Break)) { block.cull(block.len() - 1..); }
                    if breaks_case(&block) { return Err("early switch break before replay barrier".into()); }
                    let mut parts = split_phases(&block, shader, types)?.into_iter();
                    phases.last_mut().unwrap().extend_block(parts.next().unwrap());
                    phases.extend(parts);
                    continue;
                };
                let slot = shader.local_variables.append(naga::LocalVariable { name: None, ty, init: None }, *span);
                let pointer = shader.expressions.append(Expression::LocalVariable(slot), *span);
                phases.last_mut().unwrap().push(Statement::Store { pointer, value: *selector }, *span);
                let mut arms = Vec::new();
                let mut count = 1;
                for case in cases {
                    if case.fall_through && !case.body.is_empty() {
                        return Err("nonempty switch fallthrough across replay barriers".into());
                    }
                    let mut block = case.body.clone();
                    if matches!(block.last(), Some(Statement::Break)) { block.cull(block.len() - 1..); }
                    if breaks_case(&block) { return Err("early switch break before replay barrier".into()); }
                    let blocks = split_phases(&block, shader, types)?;
                    count = count.max(blocks.len());
                    arms.push(blocks.into_iter());
                }
                let mut parts = Vec::new();
                for phase in 0..count {
                    let mut part = Block::new();
                    let selector = if phase == 0 { *selector } else {
                        let id = shader.expressions.append(Expression::Load { pointer }, *span);
                        part.push(Statement::Emit(naga::Range::new_from_bounds(id, id)), *span);
                        id
                    };
                    let cases = cases.iter().zip(&mut arms).map(|(case, arm)| naga::SwitchCase {
                        value: case.value, body: arm.next().unwrap_or_default(), fall_through: case.fall_through,
                    }).collect();
                    part.push(Statement::Switch { selector, cases }, *span);
                    parts.push(part);
                }
                parts
            }
            _ => {
                phases.last_mut().unwrap().push(statement.clone(), *span);
                continue;
            }
        };
        let mut parts = parts.into_iter();
        phases.last_mut().unwrap().extend_block(parts.next().unwrap());
        phases.extend(parts);
    }
    Ok(phases)
}

// A dynamically uniform path may reach a barrier even when the path
// bypassing it diverges. WGSL requires static uniformity. For a single
// barrier in a selection, save the branch decisions and reconverge before
// executing it. The extra barrier in bypassing workgroups is harmless.
// Leave unsupported control flow and SSA values crossing scopes untouched.
pub(super) fn reconverge(module: &mut Module) {
    fn visit(body: &Block, barrier: &mut Option<naga::Barrier>) -> bool {
        body.iter().all(|statement| match statement {
            Statement::ControlBarrier(flags) => barrier.replace(*flags).is_none(),
            Statement::If { accept, reject, .. } => visit(accept, barrier) && visit(reject, barrier),
            Statement::Block(inner) => visit(inner, barrier),
            Statement::Return { .. } | Statement::Loop { .. } | Statement::Switch { .. } => false,
            _ => true,
        })
    }
    let mut types = None;
    for (_, function) in module.functions.iter_mut() {
        if !function.body.iter().any(|s| matches!(s, Statement::If { accept, reject, .. }
            if contains_control_barrier(accept) || contains_control_barrier(reject))) { continue; }
        let mut candidate = function.clone();
        let mut output = Block::new();
        for (statement, span) in function.body.span_iter() {
            if matches!(statement, Statement::If { .. }) {
                let block = Block::from_vec(vec![statement.clone()]);
                let mut barrier = None;
                if visit(&block, &mut barrier) {
                    if let Some(flags) = barrier {
                        let types = *types.get_or_insert_with(|| {
                            let mut scalar = |kind| module.types.insert(naga::Type { name: None,
                                inner: naga::TypeInner::Scalar(kind) }, Span::UNDEFINED);
                            StateTypes { boolean: scalar(naga::Scalar::BOOL), signed: scalar(naga::Scalar::I32),
                                unsigned: scalar(naga::Scalar::U32) }
                        });
                        let mut parts = split_phases(&block, &mut candidate, types).unwrap().into_iter();
                        output.extend_block(parts.next().unwrap());
                        output.push(Statement::ControlBarrier(flags), *span);
                        output.extend_block(parts.next().unwrap());
                        continue;
                    }
                }
            }
            output.push(statement.clone(), *span);
        }
        candidate.body = output;
        *function = candidate;
    }
}

fn phase_functions(module: &mut Module, invoke: Function, size: [u32; 3], serialize_lanes: bool) -> Result<Vec<String>, String> {
    // The SPIR-V frontend builds an entry wrapper that copies the builtins into
    // private globals before calling the shader body. Split that callee and
    // repeat the wrapper's builtin stores for each virtual lane in each phase.
    let mut callee = None;
    if serialize_lanes {
        for statement in invoke.body.iter() {
            if let Statement::Call { function, arguments, result } = statement {
                if callee.is_some() || !arguments.is_empty() || result.is_some() {
                    return Err("unexpected serial entry wrapper".into());
                }
                callee = Some(*function);
            }
        }
        if callee.is_none() { return Err("missing serial shader body".into()); }
    }
    let Some(callee) = callee.filter(|h| contains_control_barrier(&module.functions[*h].body)) else {
        module.functions.append(invoke, Span::UNDEFINED);
        return Ok(vec!["vx_serial_invoke".into()]);
    };
    let mut shader = module.functions[callee].clone();
    let body = core::mem::take(&mut shader.body);
    let bool_ty = module.types.insert(naga::Type { name: None, inner: naga::TypeInner::Scalar(naga::Scalar::BOOL) }, Span::UNDEFINED);
    let signed = module.types.insert(naga::Type { name: None, inner: naga::TypeInner::Scalar(naga::Scalar::I32) }, Span::UNDEFINED);
    let unsigned = module.types.insert(naga::Type { name: None, inner: naga::TypeInner::Scalar(naga::Scalar::U32) }, Span::UNDEFINED);
    let blocks = split_phases(&body, &mut shader, StateTypes { boolean: bool_ty, signed, unsigned })?;

    let span = Span::UNDEFINED;
    let lanes = core::num::NonZeroU32::new(size.iter().product()).ok_or("empty serialized workgroup")?;
    let u32_type = unsigned;
    let mut layouter = naga::proc::Layouter::default();
    layouter.update(module.to_ctx()).map_err(|error| format!("workgroup state layout: {error}"))?;
    let mut state = Vec::new();
    let mut state_bytes = 0u64;
    for (local, var) in shader.local_variables.iter() {
        state_bytes += u64::from(layouter[var.ty].to_stride().max(4)) * u64::from(lanes.get());
        if state_bytes > 16384 { return Err("workgroup replay locals exceed the private state budget".into()); }
        let ty = module.types.insert(naga::Type { name: None, inner: naga::TypeInner::Array {
            base: var.ty, size: naga::ArraySize::Constant(lanes), stride: layouter[var.ty].to_stride(),
        } }, span);
        let global = module.global_variables.append(naga::GlobalVariable { name: None, space: AddressSpace::Private,
            binding: None, ty, init: None, memory_decorations: Default::default() }, span);
        state.push((local, global));
    }

    let count = blocks.len();
    let mut names = Vec::new();
    for (phase, mut block) in blocks.into_iter().enumerate() {
        let mut function = shader.clone();
        function.name = None;
        let lane_arg = function.arguments.len() as u32;
        function.arguments.push(naga::FunctionArgument { name: None, ty: u32_type, binding: None });
        let lane = function.expressions.append(Expression::FunctionArgument(lane_arg), span);
        let mut restore = Block::new();
        let mut save = Block::new();
        for &(local, global) in &state {
            let local = function.expressions.append(Expression::LocalVariable(local), span);
            let global = function.expressions.append(Expression::GlobalVariable(global), span);
            let slot = function.expressions.append(Expression::Access { base: global, index: lane }, span);
            if phase > 0 {
                let value = function.expressions.append(Expression::Load { pointer: slot }, span);
                restore.push(Statement::Emit(naga::Range::new_from_bounds(slot, value)), span);
                restore.push(Statement::Store { pointer: local, value }, span);
            }
            if phase + 1 < count {
                let value = function.expressions.append(Expression::Load { pointer: local }, span);
                if phase == 0 {
                    save.push(Statement::Emit(naga::Range::new_from_bounds(slot, value)), span);
                } else {
                    save.push(Statement::Emit(naga::Range::new_from_bounds(value, value)), span);
                }
                save.push(Statement::Store { pointer: slot, value }, span);
            }
        }
        restore.append(&mut block);
        restore.append(&mut save);
        function.body = restore;
        // Replace the original shader. Even an uncalled function containing
        // a barrier guarded by a private builtin can fail WGSL uniformity.
        let target = if phase == 0 {
            module.functions[callee] = function;
            callee
        } else { module.functions.append(function, span) };
        let mut wrapper = invoke.clone();
        let name = format!("vx_serial_phase_{phase}_invoke");
        wrapper.name = Some(name.clone());
        let index = wrapper.arguments.len() as u32;
        wrapper.arguments.push(naga::FunctionArgument { name: None, ty: u32_type, binding: None });
        let lane = wrapper.expressions.append(Expression::FunctionArgument(index), span);
        for statement in wrapper.body.iter_mut() {
            if let Statement::Call { function, arguments, .. } = statement {
                *function = target;
                arguments.push(lane);
            }
        }
        module.functions.append(wrapper, span);
        names.push(name);
    }
    Ok(names)
}

pub(super) fn write(input: &naga::Module, group: u32, binding: u32, whole_workgroups: bool, serialize_lanes: bool, poll: bool, replay: bool) -> Result<String, String> {
    let mut module = input.clone();
    if module.entry_points.len() != 1 || !module.overrides.is_empty() ||
        module.global_variables.iter().any(|(_, var)| !matches!(var.space, AddressSpace::Private | AddressSpace::Storage { .. }) &&
            !(replay && var.space == AddressSpace::Uniform) &&
            !(replay && whole_workgroups && var.space == AddressSpace::Handle &&
                matches!(module.types[var.ty].inner, naga::TypeInner::Image { class: naga::ImageClass::Storage { .. }, .. })) &&
            !(whole_workgroups && var.space == AddressSpace::WorkGroup && var.init.is_none())) {
        return Err("invalid specialized serial compute module".into());
    }
    super::strong_cas::lower(&mut module)?;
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
    let phases = phase_functions(&mut module, invoke, [x, y, z], serialize_lanes)?;
    // Phase clones retain atomic result expressions from other phases.
    // Discard those orphan expressions while preserving the callable wrappers.
    if phases.len() > 1 { naga::compact::compact(&mut module, naga::compact::KeepUnused::Yes); }
    let info = super::validate(&module)?;
    let mut wgsl = naga::back::wgsl::write_string(&module, &info, naga::back::wgsl::WriterFlags::empty())
        .map_err(|e| format!("WGSL: {e:?}"))?;
    if phases.iter().any(|name| !wgsl.contains(&format!("fn {name}("))) {
        return Err("virtual compute function was renamed".into());
    }
    super::explicit_layout(&module, &mut wgsl);

    // The storage barrier separates virtual invocations or whole virtual
    // workgroups. The latter share one physical workgroup's native barriers.
    let physical_size = if whole_workgroups && !serialize_lanes { format!("{x}, {y}, {z}") } else { "1".into() };
    let parameters = if whole_workgroups && !serialize_lanes { "@builtin(local_invocation_id) lane: vec3<u32>" } else { "" };
    let grid = if whole_workgroups { "vx_serial_groups" } else { "vx_serial_groups * workgroup_size" };
    let invoke_args = args.join(", ");
    let run = if serialize_lanes {
        let mut run = String::from("\n        let lane_plane = workgroup_size.x * workgroup_size.y;");
        let lane_arg = if phases.len() == 1 { "" } else if invoke_args.is_empty() { "lane" } else { ", lane" };
        for phase in phases {
            run.push_str(&format!(r#"
        for (var lane = 0u; lane < lane_plane * workgroup_size.z; lane += 1u) {{
            let local_id = vec3u(lane % workgroup_size.x, (lane / workgroup_size.x) % workgroup_size.y, lane / lane_plane);
            let global_id = id * workgroup_size + local_id;
            {phase}({invoke_args}{lane_arg});
            storageBarrier();
            workgroupBarrier();
        }}"#));
        }
        run
    } else {
        let global_id = if whole_workgroups { "id * workgroup_size + lane" } else { "id" };
        let image_barrier = if replay && whole_workgroups && module.global_variables.iter().any(|(_, var)|
            var.space == AddressSpace::Handle) { "\n        textureBarrier();" } else { "" };
        let shared_barrier = if whole_workgroups { "\n        workgroupBarrier();" } else { "" };
        format!("\n        let global_id = {global_id};\n        let local_id = global_id % workgroup_size;\n        vx_serial_invoke({invoke_args});\n        storageBarrier();{image_barrier}{shared_barrier}")
    };
    if poll {
        if whole_workgroups || serialize_lanes || !wgsl.contains("var<private> vx_serial_waiting: u32") {
            return Err("missing serial polling state".into());
        }
        // One physical lane services ready invocations. A productive sweep
        // retires at least one invocation. Zero progress is reported to the
        // host instead of leaving the GPU stuck in a spin loop.
        let status = binding + 1;
        wgsl.push_str(&format!(r#"
@group({group}) @binding({binding}) var<uniform> vx_serial_groups: vec3<u32>;
@group({group}) @binding({status}) var<storage, read_write> vx_pending: u32;
var<workgroup> vx_remaining: u32;
@compute @workgroup_size(1)
fn vx_serial_main() {{
    let workgroup_size = vec3u({x}u, {y}u, {z}u);
    let grid = vx_serial_groups * workgroup_size;
    let plane = grid.x * grid.y;
    let count = plane * grid.z;
    var done: array<u32, 8>;
    var remaining = count;
    // The first sweep may publish a release for an earlier waiter even
    // if nobody retires. Subsequent sweeps cannot replay publication.
    var retry = false;
    loop {{
        vx_remaining = remaining;
        for (var i = 0u; i < count; i++) {{
            let word = i >> 5u;
            let bit = 1u << (i & 31u);
            if (done[word] & bit) == 0u {{
                let global_id = vec3u(i % grid.x, (i / grid.x) % grid.y, i / plane);
                let local_id = global_id % workgroup_size;
                vx_serial_waiting = select(0u, 2u, retry);
                vx_serial_invoke({invoke_args});
                if vx_serial_waiting != 1u {{
                    done[word] |= bit;
                    vx_remaining -= 1u;
                }}
            }}
            storageBarrier();
        }}
        let left = workgroupUniformLoad(&vx_remaining);
        if left == 0u || (retry && left == remaining) {{ vx_pending = left; break; }}
        retry = true;
        remaining = left;
    }}
}}
"#));
        return Ok(wgsl);
    }
    // Replay dispatches advance through a flattened grid in command order.
    // Keep NumWorkGroups and all builtin IDs relative to the full dispatch.
    let (uniform, setup, first, end) = if replay {
        ("vx_serial_range: vec4<u32>", "let vx_serial_groups = vx_serial_range.xyz;",
         "vx_serial_range.w", "min(plane * grid.z, vx_serial_range.w + 32768u)")
    } else {
        ("vx_serial_groups: vec3<u32>", "", "0u", "plane * grid.z")
    };
    wgsl.push_str(&format!(r#"
@group({group}) @binding({binding}) var<uniform> {uniform};
@compute @workgroup_size({physical_size})
fn vx_serial_main({parameters}) {{
    {setup}
    let workgroup_size = vec3<u32>({x}u, {y}u, {z}u);
    let grid = {grid};
    let plane = grid.x * grid.y;
    for (var i = {first}; i < {end}; i += 1u) {{
        let id = vec3<u32>(i % grid.x, (i / grid.x) % grid.y, i / plane);{run}
    }}
}}
"#));
    Ok(wgsl)
}

/// In a barrier-delimited loop the shared exit flag is published before
/// entry and before every back edge. Make this uniformity explicit to WGSL
/// without changing the loads in lane-dependent parts of the shader.
pub(super) fn uniform_loop_flags(module: &mut Module) {
    let sync = |s: &Statement| matches!(s, Statement::ControlBarrier(b) if b.contains(naga::Barrier::WORK_GROUP));
    for (_, function) in module.functions.iter_mut() {
        let expr = &mut function.expressions;
        let mut synced = false;
        for statement in function.body.iter_mut() {
            let ready = synced;
            synced = sync(statement);
            let Statement::Loop { body, continuing, break_if: None } = statement else { continue };
            if !ready || !continuing.is_empty() { continue; }
            let Some(Statement::If { condition, accept, reject }) = body.last() else { continue };
            let tail = if matches!(&reject[..], [Statement::Break]) { accept }
                else if matches!(&accept[..], [Statement::Break]) { reject }
                else { continue };
            if !tail.iter().rev().find(|s| !matches!(s, Statement::Continue)).is_some_and(sync) ||
                tail.iter().take(tail.len().saturating_sub(1)).any(|s| matches!(s, Statement::Continue)) {
                continue;
            }
            let flag = match expr[*condition] {
                Expression::Unary { op: naga::UnaryOperator::LogicalNot, expr } => expr,
                _ => *condition,
            };
            let Expression::Load { pointer } = expr[flag] else { continue };
            let Expression::GlobalVariable(global) = expr[pointer] else { continue };
            let var = &module.global_variables[global];
            if var.space != AddressSpace::WorkGroup || module.types[var.ty].inner != naga::TypeInner::Scalar(naga::Scalar::BOOL) {
                continue;
            }
            let Some(Statement::Emit(range)) = body.first() else { continue };
            if range.clone().next() != Some(flag) { continue; }
            let mut rest = range.clone().skip(1);
            let mut prefix = Block::new();
            prefix.push(Statement::WorkGroupUniformLoad { pointer, result: flag }, Span::UNDEFINED);
            if let Some(first) = rest.next() {
                prefix.push(Statement::Emit(naga::Range::new_from_bounds(first, rest.last().unwrap_or(first))), Span::UNDEFINED);
            }
            expr[flag] = Expression::WorkGroupUniformLoadResult { ty: var.ty };
            body.splice(0..1, prefix);
        }
    }
}

/// A workgroup-only barrier in a read-only loop can be moved to the
/// reconvergence point when there is no workgroup memory. Preserve the
/// execution dependency between all the reads and any subsequent stores.
pub(super) fn read_loop_barriers(module: &mut Module, info: &naga::valid::ModuleInfo) {
    use naga::valid::GlobalUse;
    if module.global_variables.iter().any(|(_, v)| v.space == AddressSpace::WorkGroup) { return; }
    // With a single invocation and no workgroup data there is no
    // peer to synchronize. Storage and texture barriers remain intact.
    fn singleton(block: &mut Block) {
        for statement in block.iter_mut() {
            match statement {
                Statement::ControlBarrier(flags) if *flags == naga::Barrier::WORK_GROUP =>
                    *statement = Statement::Block(Block::new()),
                Statement::Block(inner) => singleton(inner),
                Statement::If { accept, reject, .. } => { singleton(accept); singleton(reject); }
                Statement::Switch { cases, .. } => for case in cases { singleton(&mut case.body); },
                Statement::Loop { body, continuing, .. } => { singleton(body); singleton(continuing); }
                _ => (),
            }
        }
    }
    if module.entry_points.iter().all(|e| e.workgroup_size == [1, 1, 1] && e.workgroup_size_overrides.is_none()) {
        for (_, function) in module.functions.iter_mut() { singleton(&mut function.body); }
        return;
    }
    let synchronizing: Vec<_> = module.functions.iter().map(|(_, f)| contains_control_barrier(&f.body)).collect();
    let globals = &module.global_variables;
    for (_, function) in module.functions.iter_mut() {
        let expressions = &function.expressions;
        let safe = |s: &Statement| match s {
            Statement::Emit(_) | Statement::Break | Statement::Continue => true,
            Statement::Store { pointer, .. } => matches!(expressions[*pointer], Expression::LocalVariable(_)),
            Statement::Call { function, .. } => !synchronizing[function.index()] && !globals.iter().any(|(g, _)|
                info[*function][g].intersects(GlobalUse::WRITE | GlobalUse::ATOMIC)),
            _ => false,
        };
        // A prefix with only invocation-local stores cannot publish
        // data to another lane. Coalesce its workgroup barriers at the
        // first uniform point before any externally visible store.
        fn collect(block: &mut Block, safe: &impl Fn(&Statement) -> bool, found: &mut bool) -> bool {
            for statement in block.iter_mut() {
                let ok = match statement {
                    Statement::ControlBarrier(flags) if *flags == naga::Barrier::WORK_GROUP => {
                        *found = true;
                        *statement = Statement::Block(Block::new());
                        true
                    }
                    Statement::If { accept, reject, .. } =>
                        collect(accept, safe, found) && collect(reject, safe, found),
                    Statement::Block(inner) => collect(inner, safe, found),
                    Statement::Loop { body, continuing, .. } =>
                        collect(body, safe, found) && collect(continuing, safe, found),
                    _ => safe(statement),
                };
                if !ok { return false; }
            }
            true
        }
        let mut end = None;
        for (i, statement) in function.body.iter_mut().enumerate() {
            if safe(statement) { continue; }
            if !matches!(statement, Statement::Loop { .. } | Statement::If { .. } | Statement::Block(_)) { break; }
            let mut candidate = Block::from_vec(vec![statement.clone()]);
            let mut found = false;
            if !collect(&mut candidate, &safe, &mut found) { break; }
            if found {
                *statement = candidate[0].clone();
                end = Some(i + 1);
            }
        }
        if let Some(index) = end {
            function.body.splice(index..index, Block::from_vec(vec![Statement::ControlBarrier(naga::Barrier::WORK_GROUP)]));
        }
    }
}
