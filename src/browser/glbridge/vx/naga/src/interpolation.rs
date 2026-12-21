//! A noperspective varying is affine in framebuffer coordinates. Reconstruct
//! its value at a sample or pixel offset from the pixel-center derivatives.
use spirv::{Decoration, GlslStd450Op, Op};
use std::{borrow::Cow, collections::{BTreeMap, BTreeSet}};

const OFFSETS: [[f32; 4]; 2] = [
    [-0.125, 0.375, -0.375, 0.125],
    [-0.375, -0.125, 0.125, 0.375],
];

pub(super) fn lower(words: &[u32], four: bool) -> Result<Cow<'_, [u32]>, String> {
    let mut glsl = None;
    let mut linear = BTreeSet::new();
    let mut noncenter = BTreeMap::new();
    let mut float = 0;
    let mut float4 = None;
    let mut first_function = None;
    let mut uses = Vec::new();
    let mut sample_id = None;
    let mut indices = BTreeSet::new();
    let mut sampled = BTreeSet::new();
    let mut ordinary = BTreeSet::new();
    let mut roots = BTreeMap::new();
    let mut centroid = BTreeSet::new();
    let mut offsets = BTreeSet::new();
    let mut arrays = BTreeMap::new();
    let mut constants = BTreeMap::new();
    let mut pointees = BTreeMap::new();
    let mut variables = BTreeMap::new();
    let mut accesses = BTreeMap::new();
    let mut integer_types = BTreeSet::new();
    let mut integers = BTreeMap::new();
    let mut boolean = None;
    let mut coord = None;
    let mut coord_ptr = None;
    let mut at = 5;
    while let Some(&head) = words.get(at) {
        let len = (head >> 16) as usize;
        if len == 0 || len > words.len() - at {
            return Err("invalid interpolation instruction".into());
        }
        let args = &words[at + 1..at + len];
        let op = Op::from_u32(head & 0xffff);
        match (op, args) {
            (Some(Op::TypeBool), [id]) => boolean = Some(*id),
            (Some(Op::TypeInt), [id, 32, _]) => { integer_types.insert(*id); },
            (Some(Op::Constant), [_, id, value]) => { constants.insert(*id, *value); },
            (Some(Op::TypeArray), [ty, _, len]) => { arrays.insert(*ty, *len); },
            (Some(Op::TypePointer), [ty, 1, base]) => { pointees.insert(*ty, *base); },
            (Some(Op::Variable), [ty, id, 1, ..]) => { variables.insert(*id, *ty); },
            (Some(Op::AccessChain | Op::InBoundsAccessChain), [ty, ptr, root, index, tail @ ..])
                if !constants.contains_key(index) && tail.iter().all(|id| constants.contains_key(id)) => {
                accesses.insert(*ptr, (*ty, *root, *index, tail));
            },
            (_, [ty, id, ..]) if integer_types.contains(ty) => { integers.insert(*id, *ty); },
            _ => (),
        }
        match (op, args) {
            (Some(Op::ExtInstImport), [id, name @ ..])
                if name
                    .iter()
                    .flat_map(|w| w.to_le_bytes())
                    .take_while(|&c| c != 0)
                    .eq(b"GLSL.std.450".iter().copied()) =>
            {
                glsl = Some(*id)
            },
            (Some(Op::Decorate), [id, d, value]) if *d == Decoration::BuiltIn as u32 && *value == spirv::BuiltIn::SampleId as u32 => {
                sample_id = Some(*id);

            },
            (Some(Op::Load), [_, id, ptr, ..]) => {
                ordinary.insert(*roots.get(ptr).unwrap_or(ptr));
                if Some(*ptr) == sample_id { indices.insert(*id); }
            },
            (Some(Op::AccessChain | Op::InBoundsAccessChain | Op::CopyObject), [_, id, ptr, ..]) => {
                roots.insert(*id, *roots.get(ptr).unwrap_or(ptr));
            },
            (Some(Op::Decorate), [id, d, builtin]) if *d == Decoration::BuiltIn as u32 &&
                *builtin == spirv::BuiltIn::FragCoord as u32 => coord = Some(*id),
            (Some(Op::TypePointer), [ty, class, base]) if *class == spirv::StorageClass::Input as u32 &&
                Some(*base) == float4 => coord_ptr = Some(*ty),
            (Some(Op::Decorate), [id, d]) if *d == Decoration::NoPerspective as u32 => {
                linear.insert(*id);
            },
            (Some(Op::Decorate), [id, d])
                if *d == Decoration::Sample as u32 || *d == Decoration::Centroid as u32 =>
            {
                noncenter.insert(*id, *d);
            },
            (Some(Op::TypeFloat), [id, 32]) => float = *id,
            (Some(Op::TypeVector), [id, scalar, 4]) if *scalar == float => float4 = Some(*id),
            (Some(Op::Function), _) => {
                first_function.get_or_insert(at);
            },
            (Some(Op::ExtInst), [ty, id, set, op, ptr, args @ ..]) if Some(*set) == glsl => {
                let root = *roots.get(ptr).unwrap_or(ptr);
                let sample = *op == GlslStd450Op::InterpolateAtSample as u32;
                match args {
                    [] if *op == GlslStd450Op::InterpolateAtCentroid as u32 => {
                        centroid.insert(root);
                        uses.push((at, *ty, *id, *ptr, root, false, None));
                    }
                    [arg] if sample || *op == GlslStd450Op::InterpolateAtOffset as u32 => {
                        if sample && indices.contains(arg) { sampled.insert(root); }
                        else { offsets.insert(root); }
                        uses.push((at, *ty, *id, *ptr, root, sample, Some(*arg)));
                    }
                    _ => (),
                }
            },
            _ => (),
        }
        at += len;
    }
    // A perspective varying used exclusively at the current sample can
    // use native sample interpolation, preserving the perspective divide.
    if uses.is_empty() { return Ok(Cow::Borrowed(words)); }
    // An ordinary load already uses the declared interpolation point.
    // Explicitly requesting that same point must preserve the value
    // exactly, including when the varying is also loaded normally.
    let compatible = |ptr: &u32, kind: Decoration| {
        !ordinary.contains(ptr) || noncenter.get(ptr) == Some(&(kind as u32))
    };
    sampled.retain(|ptr| compatible(ptr, Decoration::Sample) && !centroid.contains(ptr) && !offsets.contains(ptr));
    centroid.retain(|ptr| compatible(ptr, Decoration::Centroid) && !offsets.contains(ptr));
    uses.retain(|&(_, _, _, _, root, _, arg)| {
        if arg.is_none() { centroid.contains(&root) }
        else { sampled.contains(&root) || !noncenter.contains_key(&root) || !ordinary.contains(&root) && !centroid.contains(&root) }
    });
    if uses.is_empty() { return Ok(Cow::Borrowed(words)); }
    let perspective = uses.iter().any(|&(_, _, _, _, root, sample, arg)|
        arg.is_some() && !(sample && (!four || sampled.contains(&root))) && !linear.contains(&root));
    let mut cursor = first_function.ok_or("missing interpolation function")?;
    let mut out = words[..5].to_vec();
    let mut bound = words[3];
    let mut fresh = || {
        let id = bound;
        bound += 1;
        id
    };
    let new_coord = perspective && coord.is_none();
    if new_coord { coord = Some(fresh()); }
    // Change sampling on the input variable, never on a pointer to a
    // vector component. Remove its old, mutually exclusive qualifier.
    let mut at = 5;
    let mut decorated = false;
    while at < cursor {
        let n = (words[at] >> 16) as usize;
        let op = Op::from_u32(words[at] & 65535);
        let raw = &words[at..at+n];
        if !decorated && op == Some(Op::Decorate) {
            decorated = true;
            for (set, kind) in [(&centroid, Decoration::Centroid), (&sampled, Decoration::Sample)] {
                if four || kind == Decoration::Centroid {
                    for ptr in set { out.extend([3 << 16 | Op::Decorate as u32, *ptr, kind as u32]); }
                }
            }
            if new_coord {
                out.extend([4 << 16 | Op::Decorate as u32, coord.unwrap(), Decoration::BuiltIn as u32, spirv::BuiltIn::FragCoord as u32]);
            }
        }
        if new_coord && op == Some(Op::EntryPoint) && raw[1] == spirv::ExecutionModel::Fragment as u32 {
            out.push(words[at] + (1 << 16));
            out.extend_from_slice(&raw[1..]);
            out.push(coord.unwrap());
        } else if !(op == Some(Op::Decorate) && n == 3 &&
            (raw[2] == Decoration::Centroid as u32 || raw[2] == Decoration::Sample as u32) &&
            uses.iter().any(|u| u.4 == raw[1])) {
            out.extend_from_slice(raw);
        }
        at += n;
    }
    let mut emit = |op: Op, args: &[u32]| {
        out.push(((args.len() + 1) as u32) << 16 | op as u32);
        out.extend_from_slice(args);
    };
    let mut axes = [0; 2];
    if new_coord {
        let vector = *float4.get_or_insert_with(|| {
            let id = fresh();
            emit(Op::TypeVector, &[id, float, 4]);
            id
        });
        let input = spirv::StorageClass::Input as u32;
        let pointer = coord_ptr.unwrap_or_else(|| {
            let id = fresh();
            emit(Op::TypePointer, &[id, input, vector]);
            id
        });
        emit(Op::Variable, &[pointer, coord.unwrap(), input]);
    }
    if four && uses.iter().any(|u| u.5 && !sampled.contains(&u.4)) {
        let vec4 = float4.unwrap_or_else(|| {
            let id = fresh();
            emit(Op::TypeVector, &[id, float, 4]);
            id
        });
        for (axis, offsets) in axes.iter_mut().zip(OFFSETS) {
            let c = offsets.map(|v| {
                let id = fresh();
                emit(Op::Constant, &[float, id, v.to_bits()]);
                id
            });
            *axis = fresh();
            emit(
                Op::ConstantComposite,
                &[vec4, *axis, c[0], c[1], c[2], c[3]],
            );
        }
    }
    // Adjacent invocations can choose unrelated elements. Differentiate
    // each fixed element before selecting a slope with the dynamic index.
    let mut indexed = BTreeMap::new();
    let mut literals = BTreeMap::new();
    for &(_, _, _, ptr, _, _, _) in &uses {
        let Some(&(pointer, root, index, tail)) = accesses.get(&ptr) else { continue };
        let Some(&int) = integers.get(&index) else { continue };
        let Some(&count) = variables.get(&root).and_then(|t| pointees.get(t))
            .and_then(|t| arrays.get(t)).and_then(|len| constants.get(len)) else { continue };
        if !(2..=32).contains(&count) { continue; }
        let bool_ty = *boolean.get_or_insert_with(|| {
            let id = fresh();
            emit(Op::TypeBool, &[id]);
            id
        });
        let ids = (0..count).map(|i| *literals.entry((int, i)).or_insert_with(|| {
            let id = fresh();
            emit(Op::Constant, &[int, id, i]);
            id
        })).collect::<Vec<_>>();
        indexed.insert(ptr, (pointer, root, index, tail, bool_ty, ids));
    }
    drop(emit);
    for (at, ty, result, ptr, root, sample, arg) in uses {
        out.extend_from_slice(&words[cursor..at]);
        cursor = at + (words[at] >> 16) as usize;
        let mut emit = |op: Op, args: &[u32]| {
            out.push(((args.len() + 1) as u32) << 16 | op as u32);
            out.extend_from_slice(args);
        };
        if arg.is_none() || sample && (!four || sampled.contains(&root)) {
            emit(Op::Load, &[ty, result, ptr]);
            continue;
        }
        let center = fresh();
        emit(Op::Load, &[ty, center, ptr]);
        let arg = arg.unwrap();
        // Interpolate the affine numerator and reciprocal W separately.
        let mul = if ty == float { Op::FMul } else { Op::VectorTimesScalar };
        let mut denominator = None;
        let mut value = center;
        if !linear.contains(&root) {
            let (position, w, numerator) = (fresh(), fresh(), fresh());
            emit(Op::Load, &[float4.unwrap(), position, coord.unwrap()]);
            emit(Op::CompositeExtract, &[float, w, position, 3]);
            emit(mul, &[ty, numerator, center, w]);
            denominator = Some((w, w));
            value = numerator;
        }
        let mut candidates = Vec::new();
        if let Some(&(pointer, base, index, tail, bool_ty, ref ids)) = indexed.get(&ptr) {
            for &literal in ids {
                let (address, field, condition) = (fresh(), fresh(), fresh());
                let mut path = vec![pointer, address, base, literal];
                path.extend_from_slice(tail);
                emit(Op::AccessChain, &path);
                emit(Op::Load, &[ty, field, address]);
                emit(Op::IEqual, &[bool_ty, condition, index, literal]);
                let numerator = if let Some((w, _)) = denominator {
                    let id = fresh();
                    emit(mul, &[ty, id, field, w]);
                    id
                } else { field };
                candidates.push((condition, numerator));
            }
        }
        let origin = value;
        for (i, derivative) in [Op::DPdx, Op::DPdy].into_iter().enumerate() {
            let (delta, slope, product) = (fresh(), fresh(), fresh());
            if sample {
                emit(Op::VectorExtractDynamic, &[float, delta, axes[i], arg]);
            } else {
                emit(Op::CompositeExtract, &[float, delta, arg, i as u32]);
            }
            if let Some(&(_, first)) = candidates.first() {
                let mut previous = fresh();
                emit(derivative, &[ty, previous, first]);
                for (j, &(condition, field)) in candidates.iter().enumerate().skip(1) {
                    let partial = fresh();
                    let selected = if j + 1 == candidates.len() { slope } else { fresh() };
                    emit(derivative, &[ty, partial, field]);
                    emit(Op::Select, &[ty, selected, condition, partial, previous]);
                    previous = selected;
                }
            } else {
                emit(derivative, &[ty, slope, origin]);
            }
            emit(
                if ty == float { Op::FMul } else { Op::VectorTimesScalar },
                &[ty, product, slope, delta],
            );
            if let Some((w, sum)) = denominator {
                let (dw, step, next) = (fresh(), fresh(), fresh());
                emit(derivative, &[float, dw, w]);
                emit(Op::FMul, &[float, step, dw, delta]);
                emit(Op::FAdd, &[float, next, sum, step]);
                denominator = Some((w, next));
            }
            let next = if i == 1 && denominator.is_none() { result } else { fresh() };
            emit(Op::FAdd, &[ty, next, value, product]);
            value = next;
        }
        if let Some((_, w)) = denominator {
            // Use division for the exact homogeneous denominator.
            let divisor = if ty == float { w } else {
                let width = words.windows(4).find(|a| a[0] == (4 << 16 | Op::TypeVector as u32) && a[1] == ty)
                    .ok_or("missing interpolation vector")?[3];
                if !(2..=4).contains(&width) { return Err("invalid interpolation width".into()); }
                let id = fresh();
                let mut args = vec![ty, id];
                args.resize(width as usize + 2, w);
                emit(Op::CompositeConstruct, &args);
                id
            };
            emit(Op::FDiv, &[ty, result, value, divisor]);
        }
    }
    out.extend_from_slice(&words[cursor..]);
    out[3] = bound;
    Ok(Cow::Owned(out))
}
