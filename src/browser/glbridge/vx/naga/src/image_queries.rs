//! Specialize texture queries against the bound Vulkan view and sampler.
//! WebGPU lacks both textureQueryLod and multisampled array bindings.
use super::float_controls2::emit;
use spirv::{GlslStd450Op as G, Op};
use std::collections::BTreeMap;

struct Code {
    next: u32,
    glsl: u32,
    scalar: u32,
    globals: Vec<u32>,
    body: Vec<u32>,
}
impl Code {
    fn id(&mut self) -> u32 {
        let n = self.next;
        self.next += 1;
        n
    }
    fn number(&mut self, n: f32) -> u32 {
        let id = self.id();
        emit(
            &mut self.globals,
            Op::Constant,
            &[self.scalar, id, n.to_bits()],
        );
        id
    }
    fn op(&mut self, op: Op, args: &[u32]) -> u32 {
        let id = self.id();
        let mut a = vec![self.scalar, id];
        a.extend_from_slice(args);
        emit(&mut self.body, op, &a);
        id
    }
    fn math(&mut self, op: G, args: &[u32]) -> u32 {
        let mut a = vec![self.glsl, op as u32];
        a.extend_from_slice(args);
        self.op(Op::ExtInst, &a)
    }
    fn lod(
        &mut self,
        packed: bool,
        gradients: Option<[u32; 2]>,
        extra_bias: Option<u32>,
        coord: u32,
        dim: u32,
        view: &[u32; 14],
        sampler: &[u32; 14],
    ) -> Result<(u32, u32), String> {
        use Op::*;
        let n = match dim {
            0 => 1,
            1 => 2,
            2 | 3 => 3,
            _ => return Err("invalid textureQueryLod dimension".into()),
        };
        let mut c = Vec::new();
        for i in 0..n {
            c.push(if n == 1 && !packed { coord } else { self.op(CompositeExtract, &[coord, i]) });
        }
        // On a cube face the major coordinate divided by its magnitude
        // is constant. The other two derivatives are in [-1,1] face space.
        let mut divisor = None;
        let mut major_derivative = [self.number(0.); 2];
        if dim == 3 {
            let mut major = self.number(f32::MIN_POSITIVE);
            for &x in &c {
                let a = self.math(G::FAbs, &[x]);
                major = self.math(G::FMax, &[major, a]);
            }
            divisor = Some(major);
            for x in &mut c {
                *x = self.op(FDiv, &[*x, major]);
            }
            // Explicit gradients are in direction space. Differentiate
            // abs(major) on the selected face, preferring Z then Y on ties.
            if let Some(g) = gradients {
                let one = self.number(1.);
                for (axis, &x) in c.iter().enumerate() {
                    let mag = self.math(G::FAbs, &[x]);
                    let selected = self.math(G::Step, &[one, mag]);
                    for i in 0..2 {
                        let d = self.op(CompositeExtract, &[g[i], axis as u32]);
                        let signed = self.op(FMul, &[x, d]);
                        major_derivative[i] =
                            self.math(G::FMix, &[major_derivative[i], signed, selected]);
                    }
                }
            }
        }
        let mut lengths = [self.number(0.0); 2];
        for (axis, x) in c.into_iter().enumerate() {
            let scale =
                self.number(if dim == 3 { view[2] as f32 * 0.5 } else { view[2 + axis] as f32 });
            for (i, (sum, derivative)) in lengths.iter_mut().zip([DPdx, DPdy]).enumerate() {
                let d = if let Some(g) = gradients {
                    let component =
                        if n == 1 { g[i] } else { self.op(CompositeExtract, &[g[i], axis as u32]) };
                    if let Some(major) = divisor {
                        // d(p/m) = (dp - (p/m) dm) / m.
                        let radial = self.op(FMul, &[x, major_derivative[i]]);
                        let tangent = self.op(FSub, &[component, radial]);
                        self.op(FDiv, &[tangent, major])
                    } else {
                        component
                    }
                } else {
                    self.op(derivative, &[x])
                };
                let scaled = self.op(FMul, &[d, scale]);
                let squared = self.op(FMul, &[scaled, scaled]);
                *sum = self.op(FAdd, &[*sum, squared]);
            }
        }
        let rho2 = self.math(G::FMax, &lengths);
        let tiny = self.number(f32::MIN_POSITIVE);
        let safe = self.math(G::FMax, &[rho2, tiny]);
        let log = self.math(G::Log2, &[safe]);
        let half = self.number(0.5);
        let lod = self.op(FMul, &[log, half]);
        let lod = if let Some(bias) = extra_bias { self.op(FAdd, &[lod, bias]) } else { lod };
        Ok(self.clamped(lod, view, sampler))
    }
    // Apply the texel offset at the chosen mip *before* address modes.
    // Mirror-once folds around zero, including offsets crossing a face edge.
    fn offset(
        &mut self,
        coord: u32,
        ty: u32,
        lanes: u32,
        spatial: u32,
        offset: Option<u32>,
        raw_lod: u32,
        int: u32,
        lod: u32,
        view: &[u32; 14],
        sampler: &[u32; 14],
        shadow: bool,
        floating: bool,
    ) -> (u32, Option<u32>) {
        use Op::*;
        let modes = sampler[13];
        let mut coverage = None;
        // The nearest mip is already integral. An approximate exp2 can
        // round up, shrinking an even extent by one texel after floor.
        let level = self.id();
        emit(&mut self.body, ConvertFToS, &[int, level, lod]);
        let one = self.number(1.);
        let mut components = Vec::new();
        for k in 0..lanes {
            let x = if lanes == 1 { coord } else { self.op(CompositeExtract, &[coord, k]) };
            if k >= spatial {
                components.push(x);
                continue;
            }
            let size = self.id();
            emit(
                &mut self.globals,
                Constant,
                &[int, size, view[2 + k as usize]],
            );
            let extent = self.id();
            emit(
                &mut self.body,
                ShiftRightLogical,
                &[int, extent, size, level],
            );
            let scaled = self.op(ConvertSToF, &[extent]);
            let width = self.math(G::FMax, &[scaled, one]);
            let value = if let Some(offset) = offset {
                let part = if spatial == 1 {
                    offset
                } else {
                    let part = self.id();
                    emit(&mut self.body, CompositeExtract, &[int, part, offset, k]);
                    part
                };
                let delta = self.op(ConvertSToF, &[part]);
                let shift = self.op(FDiv, &[delta, width]);
                self.op(FAdd, &[x, shift])
            } else {
                x
            };
            let mode = modes >> (4 * k) & 15;
            if mode == 3 && (shadow || floating && sampler[12] == 1) {
                // border.rs normalizes the actual sample later. Coverage
                // needs normalized coordinates here as well.
                let value = if modes & (1 << 26) != 0 {
                    self.op(FDiv, &[value, width])
                } else {
                    value
                };
                // The host clamps to edge. For linear filtering the fraction
                // of the footprint inside the image factors over its axes.
                let zero = self.number(0.);
                let weight = if shadow {
                    let below = self.math(G::Step, &[zero, value]);
                    let above = self.math(G::Step, &[one, value]);
                    self.op(FSub, &[below, above])
                } else {
                    let right = self.op(FSub, &[one, value]);
                    let edge = self.math(G::FMin, &[value, right]);
                    let texels = self.op(FMul, &[edge, width]);
                    let half = self.number(0.5);
                    let weight = self.op(FAdd, &[texels, half]);
                    let linear = self.math(G::FClamp, &[weight, zero, one]);
                    // Addressing precedes filtering. Select the footprint
                    // before rounding lambda to the nearest mip.
                    match modes >> 24 & 3 {
                        filters @ (1 | 2) => {
                            let below = self.math(G::Step, &[zero, value]);
                            let above = self.math(G::Step, &[one, value]);
                            let nearest = self.op(FSub, &[below, above]);
                            let mag = self.math(G::Step, &[raw_lod, zero]);
                            let (min, max) =
                                if filters == 1 { (nearest, linear) } else { (linear, nearest) };
                            self.math(G::FMix, &[min, max, mag])
                        },
                        _ => linear,
                    }
                };
                coverage = Some(self.op(FMul, &[coverage.unwrap_or(one), weight]));
            }
            components.push(if mode == 4 { self.math(G::FAbs, &[value]) } else { value });
        }
        if lanes == 1 {
            return (components[0], coverage);
        }
        let result = self.id();
        let mut args = vec![ty, result];
        args.extend(components);
        emit(&mut self.body, CompositeConstruct, &args);
        (result, coverage)
    }
    fn border_channel(&mut self, value: u32, weight: u32, color: u32, channel: u32, view: u32) -> u32 {
        // Old query descriptors have no channel map and use identity RGBA.
        let source = if view & (1 << 27) == 0 {
            if channel == 3 { 3 } else { 2 }
        } else {
            (view >> (12 + channel) & 1) | (view >> (20 + channel) & 1) << 1
        };
        let one = match source { 1 => true, 2 => color >= 4, 3 => color >= 2, _ => false };
        let border = self.number(if one { 1. } else { 0. });
        self.math(G::FMix, &[border, value, weight])
    }
    fn clamped(&mut self, lod: u32, view: &[u32; 14], sampler: &[u32; 14]) -> (u32, u32) {
        use Op::*;
        let half = self.number(0.5);
        let bias = self.number(f32::from_bits(sampler[9]));
        let raw = self.op(FAdd, &[lod, bias]);
        let last = view[5].saturating_sub(1) as f32;
        let lo = self.number(f32::from_bits(sampler[7]).clamp(0., last));
        let hi = self.number(f32::from_bits(sampler[8]).clamp(0., last));
        let mut level = self.math(G::FClamp, &[raw, lo, hi]);
        if sampler[10] == 0 {
            let offset = self.op(FSub, &[level, half]);
            level = self.math(G::Ceil, &[offset]);
        }
        (level, raw)
    }
}

pub(super) fn lower(words: &[u32], slots: &[[u32; 14]]) -> Result<Option<Vec<u32>>, String> {
    use Op::*;
    let mut code = Code {
        next: words[3],
        glsl: 0,
        scalar: 0,
        globals: Vec::new(),
        body: words[..5].to_vec(),
    };
    let mut types = BTreeMap::new();
    let mut images = BTreeMap::new();
    let mut sample_layers = BTreeMap::new();
    let mut int3 = None;
    let mut vectors = BTreeMap::new();
    let split_samples = slots
        .iter()
        .any(|view| view[6] > 1 && view[13] & 0x8000_0000 != 0);
    let mut roots = BTreeMap::new();
    let mut bindings = BTreeMap::new();
    let mut groups = BTreeMap::new();
    let mut first = None;
    let mut lanes = BTreeMap::new();
    let mut values = BTreeMap::new();
    let mut signed = None;
    let mut float4 = None;
    let mut boolean = None;
    let mut float = None;
    let lookup = |groups: &BTreeMap<u32, u32>, bindings: &BTreeMap<u32, u32>, v| {
        slots
            .iter()
            .find(|s| groups.get(&v) == Some(&s[0]) && bindings.get(&v) == Some(&s[1]))
    };
    let mut import = None;
    let mut projected = false;
    let mut rest = &words[5..];
    while let Some(&header) = rest.first() {
        let n = (header >> 16) as usize;
        if n == 0 || n > rest.len() {
            return Err("bad texture query instruction".into());
        }
        let (raw, tail) = rest.split_at(n);
        rest = tail;
        if n >= 3 && lanes.contains_key(&raw[1]) {
            values.insert(raw[2], raw[1]);
        }
        // Normalize the projective operands before inserting a synthetic Y
        // for 1D images or deriving the LOD. The projection divisor follows
        // the spatial coordinates and applies to the depth reference too.
        let mut direct;
        let raw = if (91..=94).contains(&(header & 65535)) && n >= 5 && roots.contains_key(&raw[3])
        {
            let (ty, _, _) = roots[&raw[3]];
            let (dim, _) = *images.get(&ty).ok_or("unknown projected image")?;
            if dim > 2 {
                return Err("invalid projected image dimension".into());
            }
            code.scalar = float.ok_or("missing projection scalar")?;
            let divisor = code.op(CompositeExtract, &[raw[4], dim + 1]);
            let mut parts = Vec::new();
            for i in 0..=dim {
                let part = code.op(CompositeExtract, &[raw[4], i]);
                parts.push(code.op(FDiv, &[part, divisor]));
            }
            direct = raw.to_vec();
            direct[0] -= 4;
            direct[4] = if dim == 0 {
                values.insert(parts[0], code.scalar);
                parts[0]
            } else {
                let ty = lanes
                    .iter()
                    .find_map(|(&ty, &len)| (len == dim + 1).then_some(ty))
                    .unwrap_or_else(|| {
                        let ty = code.id();
                        emit(&mut code.globals, TypeVector, &[ty, code.scalar, dim + 1]);
                        lanes.insert(ty, dim + 1);
                        ty
                    });
                let v = code.id();
                values.insert(v, ty);
                let mut args = vec![ty, v];
                args.extend(parts);
                emit(&mut code.body, CompositeConstruct, &args);
                v
            };
            if matches!(header & 65535, 93 | 94) {
                if n < 6 {
                    return Err("missing projected comparison reference".into());
                }
                direct[5] = code.op(FDiv, &[raw[5], divisor]);
            }
            projected = true;
            direct.as_slice()
        } else {
            raw
        };
        match (Op::from_u32(raw[0] & 65535), &raw[1..]) {
            (Some(ExtInstImport), &[id, 0x4c534c47, 0x6474732e, 0x3035342e, 0]) => code.glsl = id,
            (Some(MemoryModel), _) if code.glsl == 0 => {
                code.glsl = code.id();
                import = Some(code.body.len());
            },
            (Some(Function), _) => {
                first.get_or_insert(code.body.len());
            },
            (Some(Decorate), &[var, 33, b]) => {
                bindings.insert(var, b);
            },
            (Some(Decorate), &[var, 34, g]) => {
                groups.insert(var, g);
            },
            (Some(TypeInt), &[ty, 32, 1]) => signed = Some(ty),
            (Some(TypeBool), &[ty]) => boolean = Some(ty),
            (Some(TypeFloat), &[ty, 32]) => {
                float = Some(ty);
                lanes.insert(ty, 1);
            },
            (Some(TypeVector), &[ty, scalar, len]) => {
                if len == 4 && Some(scalar) == float {
                    float4 = Some(ty);
                }
                if Some(scalar) == float {
                    lanes.insert(ty, len);
                }
                types.insert(ty, scalar);
                vectors.insert((scalar, len), ty);
            },
            (Some(TypeImage), &[ty, _, dim, depth, array, ms, sampled, ..]) => {
                let unpack = dim == 1
                    && depth != 1
                    && ms == 1
                    && sampled == 1
                    && (array != 0 || split_samples);
                images.insert(ty, (dim, unpack || array != 0 && ms != 0));
                if unpack {
                    sample_layers.insert(ty, array != 0);
                    let mut desc = raw.to_vec();
                    desc[5] = 1;
                    desc[6] = 0;
                    code.body.extend(desc);
                    projected = true;
                    continue;
                }
            },
            (Some(TypeSampledImage), &[ty, base]) if images.contains_key(&base) => {
                images.insert(ty, images[&base]);
                if let Some(&array) = sample_layers.get(&base) {
                    sample_layers.insert(ty, array);
                }
            },
            (Some(Load), &[ty, id, var, ..]) => {
                roots.insert(id, (ty, var, var));
            },
            (Some(SampledImage), &[ty, id, a, b])
                if roots.contains_key(&a) && roots.contains_key(&b) =>
            {
                roots.insert(id, (ty, roots[&a].1, roots[&b].1));
            },
            (Some(Image | CopyObject), &[ty, id, a]) if roots.contains_key(&a) => {
                roots.insert(id, (ty, roots[&a].1, roots[&a].2));
            },
            (
                Some(
                    op @ (ImageSampleDrefImplicitLod
                    | ImageSampleDrefExplicitLod
                    | ImageSampleImplicitLod
                    | ImageSampleExplicitLod),
                ),
                &[ty, id, object, coord, ref tail @ ..],
            ) if roots.contains_key(&object) => {
                let (image, var, sampler) = roots[&object];
                let shadow = matches!(op, ImageSampleDrefImplicitLod | ImageSampleDrefExplicitLod);
                if shadow && tail.is_empty() {
                    return Err("missing comparison reference".into());
                }
                let operands = if shadow { &tail[1..] } else { tail };
                let dim = images.get(&image).map(|x| x.0).unwrap_or(99);
                if let (Some(view), Some(samp)) = (
                    lookup(&groups, &bindings, var),
                    lookup(&groups, &bindings, sampler),
                ) {
                    // A nearest comparison at an arbitrary LOD can use a
                    // non-comparison depth sample followed by VkCompareOp.
                    // WGSL textureSampleCompareLevel only accepts level zero.
                    let offset = operands.first().is_some_and(|mask| mask & 24 != 0) && dim <= 2;
                    // Nearest shadow samples must replace the depth texel
                    // before comparison, including implicit LOD without offsets.
                    let border = dim <= 2 && if shadow {
                        samp[10] == 0 && samp[12] == 0 &&
                            (0..=dim).any(|axis| (samp[13] >> (4 * axis)) & 15 == 3)
                    } else {
                        samp[13] & 0x03000000 != 0 && types.get(&ty) == float.as_ref()
                    };
                    if dim <= 3
                        && (border
                            || offset && samp[10] == 0 && (!shadow || samp[12] == 0)
                            || shadow && samp[10] == 0 && samp[12] == 0
                            || !shadow
                                && (dim == 0 || dim == 3 && types.get(&ty) != float.as_ref())
                                && operands.first() == Some(&4))
                    {
                        code.scalar = float.ok_or("missing sampled scalar")?;
                        let coord_ty = values.get(&coord).copied().unwrap_or(code.scalar);
                        let count = lanes.get(&coord_ty).copied().unwrap_or(1);
                        let packed = count > 1;
                        let level = match operands {
                            [] | [0] if border => {
                                Some(code.lod(packed, None, None, coord, dim, view, samp)?)
                            },
                            [8 | 16, _] => {
                                Some(code.lod(packed, None, None, coord, dim, view, samp)?)
                            },
                            [1, b] | [9 | 17, b, _] => {
                                Some(code.lod(packed, None, Some(*b), coord, dim, view, samp)?)
                            },
                            [2, l] | [10 | 18, l, _] => Some(code.clamped(*l, view, samp)),
                            [4, x, y] | [12 | 20, x, y, _] => Some(code.lod(
                                packed,
                                Some([*x, *y]),
                                None,
                                coord,
                                dim,
                                view,
                                samp,
                            )?),
                            _ => None,
                        };
                        if let Some((l, raw_lod)) = level {
                            let color = samp[13] >> 16 & 7;
                            let int = (offset || border).then(|| {
                                *signed.get_or_insert_with(|| {
                                    let int = code.id();
                                    emit(&mut code.globals, TypeInt, &[int, 32, 1]);
                                    int
                                })
                            });
                            let footprint = |code: &mut Code, mip| {
                                if let Some(int) = int {
                                    code.offset(
                                        coord,
                                        coord_ty,
                                        count,
                                        dim + 1,
                                        if offset { operands.last().copied() } else { None },
                                        raw_lod,
                                        int,
                                        mip,
                                        view,
                                        samp,
                                        shadow,
                                        types.get(&ty) == float.as_ref(),
                                    )
                                } else {
                                    (coord, None)
                                }
                            };
                            // Each mip has its own half-texel border and texel offsets.
                            // Blend the corrected taps, not their coverage factors.
                            let trilinear = border && samp[10] == 1 && view[5] > 1;
                            // Sampling mip zero alone chooses the wrong filter
                            // for positive fractional LODs with differing filters.
                            let mixed = trilinear && !offset && (samp[13] >> 24 & 3) != 3;
                            let low = if trilinear { code.math(G::Floor, &[l]) } else { l };
                            let (adjusted, coverage) = footprint(&mut code, low);
                            if !shadow {
                                let sample =
                                    if coverage.is_some() || trilinear { code.id() } else { id };
                                if border && !offset && !trilinear {
                                    let mut args = vec![ty, sample, object, adjusted];
                                    args.extend_from_slice(tail);
                                    emit(&mut code.body, op, &args);
                                } else {
                                    let level = if mixed { l } else { low };
                                    emit(
                                        &mut code.body,
                                        ImageSampleExplicitLod,
                                        &[ty, sample, object, adjusted, 2, level],
                                    );
                                }
                                let second = if trilinear {
                                    let high = code.math(G::Ceil, &[l]);
                                    let (uv, weight) = footprint(&mut code, high);
                                    let other = code.id();
                                    emit(
                                        &mut code.body,
                                        ImageSampleExplicitLod,
                                        &[ty, other, object, uv, 2, high],
                                    );
                                    Some((other, weight, code.op(FSub, &[l, low])))
                                } else {
                                    None
                                };
                                if sample != id {
                                    let mut args = vec![ty, id];
                                    for k in 0..4 {
                                        let channel =
                                            |code: &mut Code, tap, weight: Option<u32>| {
                                                let value = code.op(CompositeExtract, &[tap, k]);
                                                weight.map_or(value, |w| {
                                                    code.border_channel(value, w, color, k, view[13])
                                                })
                                            };
                                        let mut value = channel(&mut code, sample, coverage);
                                        if let Some((other, weight, t)) = second {
                                            let next = channel(&mut code, other, weight);
                                            value = if mixed {
                                                // The first tap already blends both levels
                                                // with low coverage. Correct only the upper
                                                // level's contribution to that blend.
                                                let prev = channel(&mut code, other, coverage);
                                                let delta = code.op(FSub, &[next, prev]);
                                                let correction = code.op(FMul, &[delta, t]);
                                                code.op(FAdd, &[value, correction])
                                            } else {
                                                code.math(G::FMix, &[value, next, t])
                                            };
                                        }
                                        args.push(value);
                                    }
                                    emit(&mut code.body, CompositeConstruct, &args);
                                }
                                continue;
                            }
                            let coord = adjusted;
                            let vec4 = *float4.get_or_insert_with(|| {
                                let v = code.id();
                                emit(&mut code.globals, TypeVector, &[v, ty, 4]);
                                v
                            });
                            let bool_ty = *boolean.get_or_insert_with(|| {
                                let v = code.id();
                                emit(&mut code.globals, TypeBool, &[v]);
                                v
                            });
                            let result = code.id();
                            emit(
                                &mut code.body,
                                ImageSampleExplicitLod,
                                &[vec4, result, object, coord, 2, l],
                            );
                            let depth = code.op(CompositeExtract, &[result, 0]);
                            let depth = coverage.map_or(depth, |weight| {
                                code.border_channel(depth, weight, color, 0, view[13])
                            });
                            let comparison = match samp[11] {
                                1 => FOrdLessThan,
                                2 => FOrdEqual,
                                3 => FOrdLessThanEqual,
                                4 => FOrdGreaterThan,
                                5 => FUnordNotEqual,
                                6 => FOrdGreaterThanEqual,
                                _ => {
                                    let val = code.number(if samp[11] == 7 { 1. } else { 0. });
                                    emit(&mut code.body, CopyObject, &[ty, id, val]);
                                    continue;
                                },
                            };
                            let pred = code.id();
                            emit(&mut code.body, comparison, &[bool_ty, pred, tail[0], depth]);
                            let one = code.number(1.);
                            let zero = code.number(0.);
                            emit(&mut code.body, Select, &[ty, id, pred, one, zero]);
                            continue;
                        }
                    }
                }
            },
            (Some(ImageFetch), &[ty, id, object, coord, mask, sample])
                if mask & !0x3000 == 64 && roots.contains_key(&object) =>
            {
                let (image, var, _) = roots[&object];
                if let Some(&array) = sample_layers.get(&image) {
                    let view = lookup(&groups, &bindings, var).ok_or("missing multisample view")?;
                    let int = signed.ok_or("missing signed integer coordinate type")?;
                    let vec3 = *int3.get_or_insert_with(|| {
                        vectors.get(&(int, 3)).copied().unwrap_or_else(|| {
                            let t = code.id();
                            emit(&mut code.globals, TypeVector, &[t, int, 3]);
                            t
                        })
                    });
                    let zero = code.id();
                    emit(&mut code.globals, Constant, &[int, zero, 0]);
                    let x = code.id();
                    let y = code.id();
                    emit(&mut code.body, CompositeExtract, &[int, x, coord, 0]);
                    emit(&mut code.body, CompositeExtract, &[int, y, coord, 1]);
                    let slice = if array {
                        let layer = code.id();
                        let count = code.id();
                        let offset = code.id();
                        let index = code.id();
                        emit(&mut code.globals, Constant, &[int, count, view[6]]);
                        emit(&mut code.body, CompositeExtract, &[int, layer, coord, 2]);
                        emit(&mut code.body, IMul, &[int, offset, layer, count]);
                        emit(&mut code.body, IAdd, &[int, index, offset, sample]);
                        index
                    } else {
                        sample
                    };
                    let location = code.id();
                    emit(
                        &mut code.body,
                        CompositeConstruct,
                        &[vec3, location, x, y, slice],
                    );
                    emit(
                        &mut code.body,
                        ImageFetch,
                        &[ty, id, object, location, (mask & 0x3000) | 2, zero],
                    );
                    continue;
                }
            },
            (
                Some(op @ (ImageQueryLod | ImageQuerySize | ImageQuerySamples)),
                &[ty, id, object, ref args @ ..],
            ) => {
                if let Some(&(image, var, sampler)) = roots.get(&object) {
                    if let Some(&(dim, ms_array)) = images.get(&image) {
                        if op == ImageQueryLod || ms_array {
                            let lookup = |v| {
                                slots
                                    .iter()
                                    .find(|s| {
                                        groups.get(&v) == Some(&s[0])
                                            && bindings.get(&v) == Some(&s[1])
                                    })
                                    .ok_or("missing bound texture query descriptor")
                            };
                            let view = lookup(var)?;
                            if op == ImageQueryLod {
                                code.scalar =
                                    *types.get(&ty).ok_or("invalid texture query type")?;
                                let (level, raw) = code.lod(
                                    false,
                                    None,
                                    None,
                                    *args.first().ok_or("missing query coordinates")?,
                                    dim,
                                    view,
                                    lookup(sampler)?,
                                )?;
                                emit(&mut code.body, CompositeConstruct, &[ty, id, level, raw]);
                            } else if op == ImageQuerySize {
                                let scalar = *types.get(&ty).ok_or("invalid array size type")?;
                                let mut result = vec![ty, id];
                                let end =
                                    if sample_layers.get(&image) == Some(&false) { 4 } else { 5 };
                                for &value in &view[2..end] {
                                    let value_id = code.id();
                                    emit(&mut code.globals, Constant, &[scalar, value_id, value]);
                                    result.push(value_id);
                                }
                                emit(&mut code.body, CompositeConstruct, &result);
                            } else {
                                let value = code.id();
                                emit(&mut code.globals, Constant, &[ty, value, view[6]]);
                                emit(&mut code.body, CopyObject, &[ty, id, value]);
                            }
                            continue;
                        }
                    }
                }
            },
            _ => (),
        }
        code.body.extend_from_slice(raw);
    }
    if !projected && code.globals.is_empty() {
        return Ok(None);
    }
    let first = first.ok_or("missing shader function")?;
    code.body.splice(first..first, code.globals);
    if let Some(at) = import {
        code.body.splice(
            at..at,
            [
                6 << 16 | ExtInstImport as u32,
                code.glsl,
                0x4c534c47,
                0x6474732e,
                0x3035342e,
                0,
            ],
        );
    }
    code.body[3] = code.next;
    Ok(Some(code.body))
}
