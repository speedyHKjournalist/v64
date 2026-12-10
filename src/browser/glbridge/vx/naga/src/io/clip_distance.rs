//! Keep WebGPU's native vertex clipping and pass its distances separately
//! to fragment shaders that read Vulkan's ClipDistance built-in.

use alloc::string::String;
use alloc::vec::Vec;
use naga::{ArraySize, Binding, BuiltIn, Expression, Function, FunctionArgument, FunctionResult, Handle,
    Interpolation, Module, Sampling, Scalar, ShaderStage, Span, Statement, StructMember, Type, TypeInner, VectorSize};

pub const REFLECT: u32 = 2048;

#[derive(Default)]
pub struct Interface {
    pub count: u32,
    pub fragment_builtins: usize,
    pub user_locations: Vec<u32>,
    pub reflection_slots: Vec<u32>,
}

const CLIP: Option<Binding> = Some(Binding::BuiltIn(BuiltIn::ClipDistances));

pub fn lower(module: &mut Module, reflect: bool, slots: &[u32]) -> Result<Vec<Interface>, String> {
    let mut interfaces = Vec::new();
    for index in 0..module.entry_points.len() {
        let entry = &module.entry_points[index];
        let mut info = Interface::default();
        if entry.stage == ShaderStage::Vertex {
            if let Some(result) = &entry.function.result {
                if reflect { locations(module, result.ty, &result.binding, &mut info.user_locations); }
                if let TypeInner::Struct { members, .. } = &module.types[result.ty].inner {
                    if let Some(clip) = members.iter().position(|member| member.binding == CLIP) {
                        info.count = count(module, members[clip].ty)?;
                        if !slots.is_empty() {
                            add_vertex_outputs(module, index, clip, info.count, slots)?;
                        }
                    }
                }
            }
        } else if entry.stage == ShaderStage::Fragment {
            if reflect {
                for argument in &entry.function.arguments {
                    locations(module, argument.ty, &argument.binding, &mut info.user_locations);
                }
            }
            info.fragment_builtins = entry.function.arguments.iter().filter(|argument| matches!(argument.binding,
                Some(Binding::BuiltIn(BuiltIn::FrontFacing | BuiltIn::SampleIndex | BuiltIn::SampleMask |
                    BuiltIn::PrimitiveIndex | BuiltIn::SubgroupInvocationId | BuiltIn::SubgroupSize)))).count();
            if let Some(clip) = entry.function.arguments.iter().position(|argument| argument.binding == CLIP) {
                info.count = count(module, entry.function.arguments[clip].ty)?;
                let locations = if reflect {
                    // This translation is used only for reflection. Its temporary locations
                    // must be distinct from the shader's real interface even at the device limit.
                    info.reflection_slots.extend((0..).filter(|slot| !info.user_locations.contains(slot))
                        .take(info.count.div_ceil(4) as usize));
                    &info.reflection_slots
                } else {
                    slots
                };
                add_fragment_inputs(module, index, clip, info.count, locations)?;
            }
        }
        interfaces.push(info);
    }
    Ok(interfaces)
}

fn locations(module: &Module, ty: Handle<Type>, binding: &Option<Binding>, used: &mut Vec<u32>) {
    if let Some(Binding::Location { location, .. }) = binding {
        used.push(*location);
    } else if let (None, TypeInner::Struct { members, .. }) = (binding, &module.types[ty].inner) {
        for member in members { locations(module, member.ty, &member.binding, used); }
    }
}

fn count(module: &Module, ty: Handle<Type>) -> Result<u32, String> {
    match module.types[ty].inner {
        TypeInner::Array { base, size: ArraySize::Constant(n), .. } if n.get() <= 8 &&
            module.types[base].inner == TypeInner::Scalar(Scalar::F32) => Ok(n.get()),
        _ => Err("ClipDistance requires an array of one to eight f32 values".into()),
    }
}

fn packed_type(module: &mut Module, count: u32, locations: &[u32]) -> Result<Handle<Type>, String> {
    if locations.len() != count.div_ceil(4) as usize {
        return Err("ClipDistance fragment input requires linked vertex outputs".into());
    }
    Ok(module.types.insert(Type { name: None,
        inner: TypeInner::Vector { size: VectorSize::Quad, scalar: Scalar::F32 } }, Span::UNDEFINED))
}

fn location(location: u32) -> Option<Binding> {
    Some(Binding::Location { location, interpolation: Some(Interpolation::Perspective), sampling: Some(Sampling::Center),
        blend_src: None, per_primitive: false })
}

fn add_vertex_outputs(module: &mut Module, index: usize, clip: usize, count: u32, slots: &[u32]) -> Result<(), String> {
    let packed = packed_type(module, count, slots)?;
    let mut shader = core::mem::take(&mut module.entry_points[index].function);
    let result = shader.result.as_ref().unwrap();
    let TypeInner::Struct { mut members, span } = module.types[result.ty].inner.clone() else { unreachable!() };
    let native_members = members.len();
    let mut offset = span.next_multiple_of(16);
    for &slot in slots {
        members.push(StructMember { name: None, ty: packed, binding: location(slot), offset });
        offset += 16;
    }
    let ty = module.types.insert(Type { name: None, inner: TypeInner::Struct { members, span: offset } }, Span::UNDEFINED);
    let mut wrapper = Function { arguments: shader.arguments.clone(), result: Some(FunctionResult { ty, binding: None }),
        ..Default::default() };
    let args = (0..wrapper.arguments.len()).map(|i| append(&mut wrapper, Expression::FunctionArgument(i as u32))).collect();
    let zero = append(&mut wrapper, Expression::Literal(naga::Literal::F32(0.0)));
    let value = call(module, &mut wrapper, &mut shader, args).unwrap();
    let first = wrapper.expressions.len();
    let mut values: Vec<_> = (0..native_members)
        .map(|member| access(&mut wrapper, value, member as u32)).collect();
    let distances = values[clip];
    for group in 0..slots.len() as u32 {
        let start = group * 4;
        let components = (start..start + 4).map(|i| {
            if i < count { access(&mut wrapper, distances, i) } else { zero }
        }).collect();
        values.push(append(&mut wrapper, Expression::Compose { ty: packed, components }));
    }
    let value = append(&mut wrapper, Expression::Compose { ty, components: values });
    emit(&mut wrapper, first);
    wrapper.body.push(Statement::Return { value: Some(value) }, Span::UNDEFINED);
    module.entry_points[index].function = wrapper;
    Ok(())
}

fn add_fragment_inputs(module: &mut Module, index: usize, clip: usize, count: u32, slots: &[u32]) -> Result<(), String> {
    let packed = packed_type(module, count, slots)?;
    let mut shader = core::mem::take(&mut module.entry_points[index].function);
    let arg_count = shader.arguments.len();
    let mut wrapper = Function { arguments: shader.arguments.clone(), result: shader.result.clone(), ..Default::default() };
    wrapper.arguments[clip] = FunctionArgument { name: None, ty: packed, binding: location(slots[0]) };
    for &slot in &slots[1..] {
        wrapper.arguments.push(FunctionArgument { name: None, ty: packed, binding: location(slot) });
    }
    let mut args: Vec<_> = (0..wrapper.arguments.len())
        .map(|i| append(&mut wrapper, Expression::FunctionArgument(i as u32))).collect();
    let first = wrapper.expressions.len();
    let components = (0..count).map(|i| {
        let group = if i < 4 { clip } else { arg_count };
        access(&mut wrapper, args[group], i % 4)
    }).collect();
    args[clip] = append(&mut wrapper, Expression::Compose { ty: shader.arguments[clip].ty, components });
    args.truncate(arg_count);
    emit(&mut wrapper, first);
    let value = call(module, &mut wrapper, &mut shader, args);
    wrapper.body.push(Statement::Return { value }, Span::UNDEFINED);
    module.entry_points[index].function = wrapper;
    Ok(())
}

fn call(module: &mut Module, wrapper: &mut Function, shader: &mut Function,
    arguments: Vec<Handle<Expression>>) -> Option<Handle<Expression>> {
    for argument in &mut shader.arguments { argument.binding = None; }
    if let Some(result) = &mut shader.result { result.binding = None; }
    let returns_value = shader.result.is_some();
    let function = module.functions.append(core::mem::take(shader), Span::UNDEFINED);
    let result = returns_value.then(|| append(wrapper, Expression::CallResult(function)));
    wrapper.body.push(Statement::Call { function, arguments, result }, Span::UNDEFINED);
    result
}

fn append(function: &mut Function, expression: Expression) -> Handle<Expression> {
    function.expressions.append(expression, Span::UNDEFINED)
}

fn access(function: &mut Function, base: Handle<Expression>, index: u32) -> Handle<Expression> {
    append(function, Expression::AccessIndex { base, index })
}

fn emit(function: &mut Function, first: usize) {
    function.body.push(Statement::Emit(function.expressions.range_from(first)), Span::UNDEFINED);
}
