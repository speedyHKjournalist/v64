//! Apply Vulkan sampler bias using the actual bound sampler's state.

use naga::{BinaryOperator, Expression, Function, Literal, MathFunction, Module, SampleLevel, Span};

pub const SAMPLER_KEY: u32 = 0x2000_0000;
const MAX_BIAS: f32 = 14.0;

pub fn lower(module: &mut Module, wraps: &[(u32, u32)]) -> Result<(), &'static str> {
    if !wraps.iter().any(|&(key, _)| key & 0xe000_0000 == SAMPLER_KEY) {
        return Ok(());
    }
    for (_, function) in module.functions.iter_mut() {
        lower_function(&module.global_variables, function, wraps)?;
    }
    for entry in &mut module.entry_points {
        lower_function(&module.global_variables, &mut entry.function, wraps)?;
    }
    Ok(())
}

fn lower_function(globals: &naga::Arena<naga::GlobalVariable>, function: &mut Function,
    wraps: &[(u32, u32)]) -> Result<(), &'static str>
{
    let mut samples = Vec::new();
    for (handle, expression) in function.expressions.iter() {
        let Expression::ImageSample { sampler, gather: None, depth_ref: None, level, .. } = *expression
            else { continue; };
        let Expression::GlobalVariable(sampler) = function.expressions[sampler] else { continue; };
        let Some(binding) = globals[sampler].binding else { continue; };
        let key = SAMPLER_KEY | binding.group << 16 | crate::wgsl_binding(binding.binding);
        let Some(&(_, bits)) = wraps.iter().find(|(entry, _)| *entry == key) else { continue; };
        let bias = f32::from_bits(bits).clamp(-MAX_BIAS, MAX_BIAS);
        if bias != 0.0 || matches!(level, SampleLevel::Bias(_)) {
            samples.push((handle, level, bias));
        }
    }
    if samples.is_empty() { return Ok(()); }

    let mut moved = Vec::new();
    for (handle, level, bias) in samples {
        let mut append = |expr| {
            let new = function.expressions.append(expr, Span::UNDEFINED);
            moved.push((new, handle));
            new
        };
        let literal = |value| Expression::Literal(Literal::F32(value));
        let bias_value = append(literal(bias));
        let level = match level {
            SampleLevel::Auto => SampleLevel::Bias(bias_value),
            SampleLevel::Zero => SampleLevel::Exact(bias_value),
            SampleLevel::Exact(lod) => SampleLevel::Exact(append(Expression::Binary {
                op: BinaryOperator::Add, left: lod, right: bias_value,
            })),
            SampleLevel::Bias(lod) => {
                let sum = if bias == 0.0 { lod } else { append(Expression::Binary {
                    op: BinaryOperator::Add, left: lod, right: bias_value,
                }) };
                let min = append(literal(-MAX_BIAS));
                let max = append(literal(MAX_BIAS));
                SampleLevel::Bias(append(Expression::Math {
                    fun: MathFunction::Clamp, arg: sum, arg1: Some(min), arg2: Some(max), arg3: None,
                }))
            }
            SampleLevel::Gradient { x, y } => {
                // LOD is logarithmic. Scaling both gradients preserves their ratio.
                let scale = append(literal(bias.exp2()));
                let mut scaled = |gradient| append(Expression::Binary {
                    op: BinaryOperator::Multiply, left: gradient, right: scale,
                });
                SampleLevel::Gradient { x: scaled(x), y: scaled(y) }
            }
        };
        if let Expression::ImageSample { level: target, .. } = &mut function.expressions[handle] {
            *target = level;
        }
    }
    if crate::remap::place(function, &moved) { Ok(()) } else { Err("cannot insert sampler LOD bias") }
}
