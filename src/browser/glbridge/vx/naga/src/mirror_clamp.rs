//! Normalized 2D, array and 3D samples fold the chosen coordinates around zero and use
//! WebGPU's clamp-to-edge filter on the reflected sides. Implicit LOD uses
//! the gradients from before the fold, including across the zero boundary.

use alloc::vec::Vec;
use naga::{DerivativeAxis, DerivativeControl, Expression, Function, ImageDimension, MathFunction, Module, SampleLevel, ScalarKind, Span, TypeInner};

// The wraps list also contains ordinary integer image and border color keys.
pub const SAMPLER_KEY: u32 = 0x4000_0000;

pub fn lower(module: &mut Module, wraps: &[(u32, u32)]) -> Result<Vec<u32>, &'static str> {
    let mut samplers = Vec::new();
    for (_, f) in module.functions.iter_mut() {
        lower_function(&module.global_variables, &module.types, f, wraps, &mut samplers)?;
    }
    for entry in &mut module.entry_points {
        lower_function(&module.global_variables, &module.types, &mut entry.function, wraps, &mut samplers)?;
    }
    samplers.sort_unstable();
    samplers.dedup();
    Ok(samplers)
}

fn lower_function(globals: &naga::Arena<naga::GlobalVariable>, types: &naga::UniqueArena<naga::Type>, f: &mut Function,
    wraps: &[(u32, u32)], samplers: &mut Vec<u32>) -> Result<(), &'static str>
{
    let mut samples = Vec::new();
    for (handle, expr) in f.expressions.iter() {
        let Expression::ImageSample { image, sampler, coordinate, offset: None, gather: None,
            depth_ref: None, level, .. } = *expr else { continue; };
        if !matches!(level, SampleLevel::Exact(_) | SampleLevel::Zero | SampleLevel::Auto | SampleLevel::Gradient { .. }) { continue; }
        let (Expression::GlobalVariable(image), Expression::GlobalVariable(sampler)) = (&f.expressions[image], &f.expressions[sampler])
            else { continue; };
        let TypeInner::Image { dim, class: naga::ImageClass::Sampled { kind: ScalarKind::Float, multi: false }, .. }
            = types[globals[*image].ty].inner else { continue; };
        let size = match dim {
            ImageDimension::D2 => naga::VectorSize::Bi,
            ImageDimension::D3 => naga::VectorSize::Tri,
            _ => continue,
        };
        let Some(binding) = globals[*sampler].binding else { continue; };
        let key = binding.group << 16 | crate::wgsl_binding(binding.binding);
        samplers.push(key);
        if let Some(&(_, modes)) = wraps.iter().find(|(entry, _)| *entry == SAMPLER_KEY | key) {
            samples.push((handle, coordinate, modes, level, size));
        }
    }
    if samples.is_empty() { return Ok(()); }
    let mut moved = Vec::new();
    for (handle, coordinate, modes, level, size) in samples {
        let dimensions = u32::from(size as u8);
        if !(0..dimensions).any(|axis| modes >> (axis * 4) & 15 == 4) { continue; }
        let vector = types.iter().find(|(_, ty)| ty.inner == TypeInner::Vector { size, scalar: naga::Scalar::F32 })
            .ok_or("sampling coordinate type missing")?.0;
        let lod = if level == SampleLevel::Auto {
            let mut derivative = |axis| {
                let grad = f.expressions.append(Expression::Derivative { axis, ctrl: DerivativeControl::None, expr: coordinate }, Span::UNDEFINED);
                moved.push((grad, handle));
                grad
            };
            SampleLevel::Gradient { x: derivative(DerivativeAxis::X), y: derivative(DerivativeAxis::Y) }
        } else { level };
        let mut components = Vec::new();
        for index in 0..dimensions {
            let axis = f.expressions.append(Expression::AccessIndex { base: coordinate, index }, Span::UNDEFINED);
            moved.push((axis, handle));
            let value = if modes >> (index * 4) & 15 == 4 {
                let abs = f.expressions.append(Expression::Math { fun: MathFunction::Abs, arg: axis, arg1: None, arg2: None, arg3: None }, Span::UNDEFINED);
                moved.push((abs, handle));
                abs
            } else { axis };
            components.push(value);
        }
        let folded = f.expressions.append(Expression::Compose { ty: vector, components }, Span::UNDEFINED);
        moved.push((folded, handle));
        if let Expression::ImageSample { coordinate, level, .. } = &mut f.expressions[handle] {
            *coordinate = folded;
            *level = lod;
        }
    }
    if crate::remap::place(f, &moved) { Ok(()) } else { Err("cannot insert mirror-clamp sampling coordinates") }
}
