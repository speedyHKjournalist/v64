//! GLSL's gl_SampleMaskIn and gl_SampleMask are arrays of int (one element
//! for up to 32 samples), WGSL's sample_mask a u32. naga's SPIR-V front end
//! keeps GLSL's type for the entry point's argument and result member, and
//! gives the output's private variable a u32 initializer (all samples):
//! the validator refuses both. Here the argument and the result member are
//! u32, bit casts of the private arrays' element 0, and the initializer an
//! array of all ones.

use alloc::vec::Vec;
use naga::{ArraySize, Binding, Block, BuiltIn, Expression, Handle, Literal, Scalar, ScalarKind, Span, Statement, Type, TypeInner};

fn is_mask(module: &naga::Module, ty: Handle<Type>) -> bool {
    match module.types[ty].inner {
        TypeInner::Array { base, size: ArraySize::Constant(n), .. } => n.get() == 1 && module.types[base].inner == TypeInner::Scalar(Scalar::I32),
        _ => false,
    }
}

pub fn lower(module: &mut naga::Module, coverage: Option<u32>) {
    let masks: Vec<Handle<naga::GlobalVariable>> = module.global_variables.iter()
        .filter(|(_, v)| is_mask(module, v.ty) && v.init.is_some_and(|i| matches!(module.global_expressions[i], Expression::Literal(Literal::U32(_)))))
        .map(|(h, _)| h).collect();
    for h in masks {
        let ty = module.global_variables[h].ty;
        let one = module.global_expressions.append(Expression::Literal(Literal::I32(-1)), Span::UNDEFINED);
        let init = module.global_expressions.append(Expression::Compose { ty, components: Vec::from([one]) }, Span::UNDEFINED);
        module.global_variables[h].init = Some(init);
    }
    let u32_ty = module.types.insert(Type { name: None, inner: TypeInner::Scalar(Scalar::U32) }, Span::UNDEFINED);
    for e in 0..module.entry_points.len() {
        // the argument: its store into the private array a compose of its bit cast
        let arguments: Vec<(usize, Handle<Type>)> = module.entry_points[e].function.arguments.iter().enumerate()
            .filter(|(_, a)| matches!(a.binding, Some(Binding::BuiltIn(BuiltIn::SampleMask))) && is_mask(module, a.ty))
            .map(|(i, a)| (i, a.ty)).collect();
        for (index, array_ty) in arguments {
            let f = &mut module.entry_points[e].function;
            f.arguments[index].ty = u32_ty;
            let Some((argument, _)) = f.expressions.iter().find(|(_, x)| matches!(x, Expression::FunctionArgument(i) if *i as usize == index)) else { continue };
            let mut i = 0;
            while i < f.body.len() {
                if let Statement::Store { value, .. } = &mut f.body[i] {
                    if *value == argument {
                        let mask = coverage.map(|bits| f.expressions.append(Expression::Literal(Literal::U32(bits)), Span::UNDEFINED));
                        let first = f.expressions.len();
                        let covered = mask.map_or(argument, |right| f.expressions.append(Expression::Binary {
                            op: naga::BinaryOperator::And, left: argument, right,
                        }, Span::UNDEFINED));
                        let cast = f.expressions.append(Expression::As { expr: covered, kind: ScalarKind::Sint, convert: None }, Span::UNDEFINED);
                        *value = f.expressions.append(Expression::Compose { ty: array_ty, components: Vec::from([cast]) }, Span::UNDEFINED);
                        let emit = Statement::Emit(f.expressions.range_from(first));
                        f.body.splice(i..i, Block::from_vec(Vec::from([emit])));
                        i += 1;
                    }
                }
                i += 1;
            }
        }
        // the result's member: element 0 of the array the wrapper loads, bit cast
        let Some(result) = module.entry_points[e].function.result.clone() else { continue };
        if matches!(result.binding, Some(Binding::BuiltIn(BuiltIn::SampleMask))) && is_mask(module, result.ty) {
            let f = &mut module.entry_points[e].function;
            f.result.as_mut().unwrap().ty = u32_ty;
            returns(&mut f.body, &mut f.expressions, u32_ty, None);
            continue;
        }
        let (members, span) = match &module.types[result.ty].inner {
            TypeInner::Struct { members, span } => (members.clone(), *span),
            _ => continue,
        };
        let Some(index) = members.iter().position(|m| matches!(m.binding, Some(Binding::BuiltIn(BuiltIn::SampleMask))) && is_mask(module, m.ty)) else { continue };
        // (a struct of its own: the wrapper's compose of the old one stays valid, unused)
        let mut changed = members.clone();
        changed[index].ty = u32_ty;
        let new_ty = module.types.insert(Type { name: None, inner: TypeInner::Struct { members: changed, span } }, Span::UNDEFINED);
        let f = &mut module.entry_points[e].function;
        f.result.as_mut().unwrap().ty = new_ty;
        returns(&mut f.body, &mut f.expressions, new_ty, Some(index));
    }
}

fn returns(block: &mut Block, expressions: &mut naga::Arena<Expression>, ty: Handle<Type>, index: Option<usize>) {
    let mut i = 0;
    while i < block.len() {
        let mut insert = None;
        match &mut block[i] {
            Statement::Return { value: Some(value) } => {
                if let Some(index) = index {
                    if let Expression::Compose { ref components, .. } = expressions[*value] {
                        if components.len() <= index { return; }
                        let mut parts = components.clone();
                        let first = expressions.len();
                        let element = expressions.append(Expression::AccessIndex { base: parts[index], index: 0 }, Span::UNDEFINED);
                        parts[index] = expressions.append(Expression::As { expr: element, kind: ScalarKind::Uint, convert: None }, Span::UNDEFINED);
                        *value = expressions.append(Expression::Compose { ty, components: parts }, Span::UNDEFINED);
                        insert = Some(Statement::Emit(expressions.range_from(first)));
                    }
                }
                else {
                    let first = expressions.len();
                    let element = expressions.append(Expression::AccessIndex { base: *value, index: 0 }, Span::UNDEFINED);
                    *value = expressions.append(Expression::As { expr: element, kind: ScalarKind::Uint, convert: None }, Span::UNDEFINED);
                    insert = Some(Statement::Emit(expressions.range_from(first)));
                }
            },
            Statement::Block(b) => returns(b, expressions, ty, index),
            Statement::If { accept, reject, .. } => {
                returns(accept, expressions, ty, index);
                returns(reject, expressions, ty, index);
            },
            _ => {},
        }
        if let Some(emit) = insert {
            block.splice(i..i, Block::from_vec(Vec::from([emit])));
            i += 1;
        }
        i += 1;
    }
}

// Internal location consumed before emitting the fragment interface.
pub(super) const POSITION: u32 = 254;

fn is_position(arg: &naga::FunctionArgument) -> bool {
    matches!(arg.binding, Some(Binding::Location { location: POSITION, .. }))
}

pub(super) fn single_position(module: &mut naga::Module) {
    for entry in &mut module.entry_points {
        if entry.stage != naga::ShaderStage::Fragment { continue; }
        let f = &mut entry.function;
        let Some(index) = f.arguments.iter().position(is_position) else { continue };
        let ty = f.arguments.remove(index).ty;
        let half = module.global_expressions.append(Expression::Literal(Literal::F32(0.5)), Span::UNDEFINED);
        let init = module.global_expressions.append(Expression::Compose { ty, components: vec![half, half] }, Span::UNDEFINED);
        let center = module.constants.append(naga::Constant { name: None, ty, init }, Span::UNDEFINED);
        for (_, expression) in f.expressions.iter_mut() {
            if let Expression::FunctionArgument(id) = expression {
                if *id == index as u32 { *expression = Expression::Constant(center); }
                else if *id > index as u32 { *id -= 1; }
            }
        }
    }
}

/// Combine shader coverage with alpha coverage without changing invocation frequency.
pub fn apply_coverage(module: &mut naga::Module, per_sample: bool, alpha_to_coverage: bool, four: bool, replay: bool, coverage: Option<u32>) -> Result<(), &'static str> {
    let uint = module.types.insert(Type { name: None, inner: TypeInner::Scalar(Scalar::U32) }, Span::UNDEFINED);
    let float4 = module.types.insert(Type { name: None, inner: TypeInner::Vector { size: naga::VectorSize::Quad, scalar: Scalar::F32 } }, Span::UNDEFINED);
    for entry in 0..module.entry_points.len() {
        if module.entry_points[entry].stage != naga::ShaderStage::Fragment { continue; }
        let mut shader = core::mem::take(&mut module.entry_points[entry].function);
        let mut wrapper = naga::Function { arguments: shader.arguments.clone(), ..Default::default() };
        wrapper.arguments.retain(|arg| !is_position(arg));
        let sample_index = if !per_sample { 0 } else { wrapper.arguments.iter().position(|argument| argument.binding == Some(Binding::BuiltIn(BuiltIn::SampleIndex)))
            .unwrap_or_else(|| {
                wrapper.arguments.push(naga::FunctionArgument { name: None, ty: uint, binding: Some(Binding::BuiltIn(BuiltIn::SampleIndex)) });
                wrapper.arguments.len() - 1
            }) };
        let inputs: Vec<_> = (0..wrapper.arguments.len())
            .map(|index| append(&mut wrapper, Expression::FunctionArgument(index as u32))).collect();
        let one = append(&mut wrapper, Expression::Literal(Literal::U32(1)));
        let zero = append(&mut wrapper, Expression::Literal(Literal::U32(0)));
        let half = append(&mut wrapper, Expression::Literal(Literal::F32(0.5)));
        let quarter = append(&mut wrapper, Expression::Literal(Literal::F32(0.25)));
        let positions = shader.arguments.iter().any(|argument| is_position(argument) || matches!(argument.binding, Some(Binding::BuiltIn(BuiltIn::Position { .. }))))
            .then(|| [[0.375, 0.875, 0.125, 0.625], [0.125, 0.375, 0.625, 0.875]]
                .map(|axis| axis.map(|offset| append(&mut wrapper, Expression::Literal(Literal::F32(offset))))));
        let coverage = coverage.map(|mask| append(&mut wrapper, Expression::Literal(Literal::U32(mask))));
        let thresholds = (four && !per_sample).then(|| [(0.125, 1), (0.375, 3), (0.625, 7), (0.875, 15)].map(|(t, bits)| (
            append(&mut wrapper, Expression::Literal(Literal::F32(t))),
            append(&mut wrapper, Expression::Literal(Literal::U32(bits))),
        )));
        let first = wrapper.expressions.len();
        let bit = if per_sample {
            binary(&mut wrapper, naga::BinaryOperator::ShiftLeft, one, inputs[sample_index])
        } else { zero };
        let mut args = Vec::with_capacity(shader.arguments.len());
        let mut supplied = inputs.iter();
        for argument in &mut shader.arguments {
            if is_position(argument) {
                argument.binding = None;
                let components = positions.unwrap().into_iter().map(|offsets| {
                    let axis = append(&mut wrapper, Expression::Compose { ty: float4, components: Vec::from(offsets) });
                    append(&mut wrapper, Expression::Access { base: axis, index: inputs[sample_index] })
                }).collect();
                args.push(append(&mut wrapper, Expression::Compose { ty: argument.ty, components }));
                continue;
            }
            let input = supplied.next().unwrap();
            let value = match argument.binding.take() {
                Some(Binding::BuiltIn(BuiltIn::SampleMask)) if per_sample => binary(&mut wrapper, naga::BinaryOperator::And, *input, bit),
                Some(Binding::BuiltIn(BuiltIn::Position { .. })) if per_sample =>
                    sample_position(&mut wrapper, float4, *input, inputs[sample_index], positions.unwrap()),
                _ => *input,
            };
            args.push(value);
        }
        emit(&mut wrapper, first);

        if let Some(mask) = coverage.filter(|_| per_sample) {
            let first = wrapper.expressions.len();
            let enabled = binary(&mut wrapper, naga::BinaryOperator::And, bit, mask);
            let disabled = binary(&mut wrapper, naga::BinaryOperator::Equal, enabled, zero);
            emit(&mut wrapper, first);
            wrapper.body.push(Statement::If { condition: disabled,
                accept: Block::from_vec(vec![Statement::Kill]), reject: Block::new() }, Span::UNDEFINED);
        }
        let (mut members, span, single) = match &mut shader.result {
            Some(result) => match result.binding.take() {
                Some(binding) => (Vec::from([naga::StructMember { name: None, ty: result.ty, binding: Some(binding), offset: 0 }]),
                    module.types[result.ty].inner.size(module.to_ctx()), true),
                None => match &module.types[result.ty].inner {
                    TypeInner::Struct { members, span } => (members.clone(), *span, false),
                    _ => return Err("unbound fragment result in sample shading"),
                },
            },
            None => (Vec::new(), 0, false),
        };
        let returns_value = shader.result.is_some();
        let shader = module.functions.append(shader, Span::UNDEFINED);
        let result = returns_value.then(|| append(&mut wrapper, Expression::CallResult(shader)));
        wrapper.body.push(Statement::Call { function: shader, arguments: args, result }, Span::UNDEFINED);
        // Attachmentless replay records the sample index in its coverage
        // buffer. There is no color pass to consume a synthesized mask.
        if replay && !returns_value {
            wrapper.body.push(Statement::Return { value: None }, Span::UNDEFINED);
            module.entry_points[entry].function = wrapper;
            continue;
        }
        let first = wrapper.expressions.len();
        let mut values: Vec<_> = result.into_iter().flat_map(|value| (0..members.len()).map(move |index| (index, value)))
            .map(|(index, value)| if single { value } else { access(&mut wrapper, value, index as u32) }).collect();

        let mut mask = bit;
        if alpha_to_coverage {
            let color = members.iter().position(|member| matches!(member.binding,
                Some(Binding::Location { location: 0, blend_src: None | Some(0), .. })));
            if let Some(color) = color {
                if module.types[members[color].ty].inner == module.types[float4].inner {
                    // WebGPU prohibits native alpha-to-coverage with a shader mask. Vulkan allows
                    // a proportional coverage mapping, so divide the alpha interval into four thresholds.
                    let alpha = access(&mut wrapper, values[color], 3);
                    if !per_sample && !four {
                        let covered = binary(&mut wrapper, naga::BinaryOperator::GreaterEqual, alpha, half);
                        mask = append(&mut wrapper, Expression::Select { condition: covered, accept: one, reject: zero });
                    } else if let Some(thresholds) = thresholds {
                        for (threshold, bits) in thresholds {
                            let covered = binary(&mut wrapper, naga::BinaryOperator::GreaterEqual, alpha, threshold);
                            mask = append(&mut wrapper, Expression::Select { condition: covered, accept: bits, reject: mask });
                        }
                    } else {
                        let sample = append(&mut wrapper, Expression::As { expr: inputs[sample_index], kind: ScalarKind::Float, convert: Some(4) });
                        let midpoint = binary(&mut wrapper, naga::BinaryOperator::Add, sample, half);
                        let threshold = binary(&mut wrapper, naga::BinaryOperator::Multiply, midpoint, quarter);
                        let covered = binary(&mut wrapper, naga::BinaryOperator::GreaterEqual, alpha, threshold);
                        mask = append(&mut wrapper, Expression::Select { condition: covered, accept: mask, reject: zero });
                    }
                }
            }
        }
        let mask_binding = Some(Binding::BuiltIn(BuiltIn::SampleMask));
        let span = if let Some(index) = members.iter().position(|member| member.binding == mask_binding) {
            values[index] = binary(&mut wrapper, naga::BinaryOperator::And, values[index], mask);
            span
        } else {
            let offset = span.next_multiple_of(4);
            members.push(naga::StructMember { name: None, ty: uint, binding: mask_binding, offset });
            values.push(mask);
            (offset + 4).next_multiple_of(16)
        };
        let output = module.types.insert(Type { name: None, inner: TypeInner::Struct { members, span } }, Span::UNDEFINED);
        wrapper.result = Some(naga::FunctionResult { ty: output, binding: None });
        let value = append(&mut wrapper, Expression::Compose { ty: output, components: values });
        emit(&mut wrapper, first);
        wrapper.body.push(Statement::Return { value: Some(value) }, Span::UNDEFINED);
        module.entry_points[entry].function = wrapper;
    }
    Ok(())
}

fn sample_position(function: &mut naga::Function, float4: Handle<Type>, position: Handle<Expression>,
    sample: Handle<Expression>, offsets: [[Handle<Expression>; 4]; 2]) -> Handle<Expression>
{
    // WGSL position.xy identifies the pixel center even in sample-frequency shaders.
    let mut components = Vec::with_capacity(4);
    for (axis, offsets) in offsets.into_iter().enumerate() {
        let coord = access(function, position, axis as u32);
        let pixel = append(function, Expression::Math { fun: naga::MathFunction::Floor, arg: coord, arg1: None, arg2: None, arg3: None });
        let axis_offsets = append(function, Expression::Compose { ty: float4, components: Vec::from(offsets) });
        let offset = append(function, Expression::Access { base: axis_offsets, index: sample });
        components.push(binary(function, naga::BinaryOperator::Add, pixel, offset));
    }
    components.push(access(function, position, 2));
    components.push(access(function, position, 3));
    append(function, Expression::Compose { ty: float4, components })
}

fn append(function: &mut naga::Function, expr: Expression) -> Handle<Expression> {
    function.expressions.append(expr, Span::UNDEFINED)
}

fn access(function: &mut naga::Function, base: Handle<Expression>, index: u32) -> Handle<Expression> {
    append(function, Expression::AccessIndex { base, index })
}

fn binary(function: &mut naga::Function, op: naga::BinaryOperator, left: Handle<Expression>, right: Handle<Expression>) -> Handle<Expression> {
    append(function, Expression::Binary { op, left, right })
}

fn emit(function: &mut naga::Function, first: usize) {
    if function.expressions.len() > first {
        function.body.push(Statement::Emit(function.expressions.range_from(first)), Span::UNDEFINED);
    }
}
