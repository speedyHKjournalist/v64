//! Fold Vulkan shader specialization before Naga reads array lengths,
//! constant composites and workgroup dimensions.
use half::f16;
use spirv::{BuiltIn, Decoration, ExecutionMode, ExecutionModel, Op};
use std::{collections::{HashMap, HashSet}, rc::Rc};

type Result<T> = std::result::Result<T, String>;
type Constant = Rc<Value>;

#[derive(Clone)]
enum Data {
    Bits(u64),
    Composite(Vec<Constant>),
    Zero,
}

struct Value {
    ty: u32,
    id: Option<u32>,
    data: Data,
}

#[derive(Clone, Copy)]
enum Type<'a> {
    Bool,
    Number(u32, bool),
    Vector(u32, usize),
    Array(u32, u32),
    Matrix(u32, usize),
    Struct(&'a [u32]),
}

fn constant(ty: u32, data: Data) -> Constant {
    Rc::new(Value { ty, id: None, data })
}

fn mask(width: u32) -> u64 {
    u64::MAX >> (64 - width)
}

fn signed(bits: u64, width: u32) -> i64 {
    ((bits << (64 - width)) as i64) >> (64 - width)
}

fn literal(words: &[u32]) -> Result<u64> {
    match words {
        [lo] => Ok(u64::from(*lo)),
        [lo, hi] => Ok(u64::from(*lo) | u64::from(*hi) << 32),
        _ => Err("invalid specialization literal".into()),
    }
}

fn emit(out: &mut Vec<u32>, op: Op, operands: &[u32]) -> Result<()> {
    let size = u16::try_from(1 + operands.len()).map_err(|_| "large specialization instruction")?;
    out.push(u32::from(size) << 16 | op as u32);
    out.extend_from_slice(operands);
    Ok(())
}

fn number(value: &Value) -> Result<u64> {
    match value.data {
        Data::Bits(bits) => Ok(bits),
        Data::Zero => Ok(0),
        Data::Composite(_) => Err("expected scalar specialization operand".into()),
    }
}

struct Module<'a> {
    types: HashMap<u32, Type<'a>>,
    values: HashMap<u32, Constant>,
    next_id: u32,
}

impl<'a> Module<'a> {
    fn get(&self, id: u32) -> Result<Constant> {
        self.values.get(&id).cloned().ok_or_else(|| format!("missing SPIR-V constant %{id}"))
    }

    fn ty(&self, id: u32) -> Result<Type<'a>> {
        self.types.get(&id).copied().ok_or_else(|| format!("unsupported SPIR-V constant type %{id}"))
    }

    fn width(&self, ty: u32) -> Result<u32> {
        match self.ty(ty)? {
            Type::Bool => Ok(1),
            Type::Number(width @ (8 | 16 | 32 | 64), _) => Ok(width),
            _ => Err("unsupported specialization scalar type".into()),
        }
    }

    fn member_count(&self, ty: u32) -> Result<usize> {
        match self.ty(ty)? {
            Type::Vector(_, count) | Type::Matrix(_, count) => Ok(count),
            Type::Array(_, count) => usize::try_from(number(self.get(count)?.as_ref())?)
                .map_err(|_| "large specialization array".into()),
            Type::Struct(types) => Ok(types.len()),
            _ => Err("expected composite specialization operand".into()),
        }
    }

    fn member(&self, value: &Value, index: usize) -> Result<Constant> {
        if let Data::Composite(members) = &value.data {
            return members.get(index).cloned().ok_or_else(|| "specialization index out of range".into());
        }
        if index >= self.member_count(value.ty)? {
            return Err("specialization index out of range".into());
        }
        let ty = match self.ty(value.ty)? {
            Type::Vector(ty, _) | Type::Array(ty, _) | Type::Matrix(ty, _) => ty,
            Type::Struct(types) => types[index],
            _ => return Err("expected composite specialization operand".into()),
        };
        Ok(constant(ty, Data::Zero))
    }

    fn insert(&self, composite: &Value, object: Constant, indices: &[u32]) -> Result<Constant> {
        let Some((&head, tail)) = indices.split_first() else { return Ok(object); };
        let index = head as usize;
        let child = self.member(composite, index)?;
        let replacement = self.insert(&child, object, tail)?;
        let count = self.member_count(composite.ty)?;
        if count > u16::MAX as usize - 3 {
            return Err("large specialization composite".into());
        }
        let mut members = (0..count).map(|i| self.member(composite, i)).collect::<Result<Vec<_>>>()?;
        members[index] = replacement;
        Ok(constant(composite.ty, Data::Composite(members)))
    }

    fn evaluate(&self, ty: u32, op: Op, args: &[u32]) -> Result<Constant> {
        match (op, args) {
            (Op::CompositeExtract, [source, indices @ ..]) => {
                indices.iter().try_fold(self.get(*source)?, |v, &i| self.member(&v, i as usize))
            }
            (Op::CompositeInsert, [object, source, indices @ ..]) => {
                if indices.len() > 255 {
                    return Err("too many specialization insert indices".into());
                }
                self.insert(self.get(*source)?.as_ref(), self.get(*object)?, indices)
            }
            (Op::VectorShuffle, [a, b, selectors @ ..]) => {
                let a = self.get(*a)?;
                let b = self.get(*b)?;
                let Type::Vector(component, _) = self.ty(ty)? else { return Err("invalid shuffle type".into()); };
                let length = self.member_count(a.ty)?;
                let parts = selectors.iter().map(|&i| {
                    if i == u32::MAX {
                        Ok(constant(component, Data::Zero))
                    } else if (i as usize) < length {
                        self.member(&a, i as usize)
                    } else {
                        self.member(&b, i as usize - length)
                    }
                }).collect::<Result<Vec<_>>>()?;
                Ok(constant(ty, Data::Composite(parts)))
            }
            (Op::Select, [condition, yes, no]) => {
                let condition = self.get(*condition)?;
                let yes = self.get(*yes)?;
                let no = self.get(*no)?;
                if let Type::Vector(_, length) = self.ty(condition.ty)? {
                    let members = (0..length).map(|i| {
                        let flag = self.member(&condition, i)?;
                        self.member(if number(&flag)? != 0 { &yes } else { &no }, i)
                    }).collect::<Result<Vec<_>>>()?;
                    Ok(constant(ty, Data::Composite(members)))
                } else {
                    Ok(if number(&condition)? != 0 { yes } else { no })
                }
            }
            _ => {
                let operands = args.iter().map(|&id| self.get(id)).collect::<Result<Vec<_>>>()?;
                if let Type::Vector(component, length) = self.ty(ty)? {
                    let members = (0..length).map(|i| {
                        let lane = operands.iter().map(|v| self.member(v, i)).collect::<Result<Vec<_>>>()?;
                        self.evaluate_scalar(component, op, &lane)
                    }).collect::<Result<Vec<_>>>()?;
                    Ok(constant(ty, Data::Composite(members)))
                } else {
                    self.evaluate_scalar(ty, op, &operands)
                }
            }
        }
    }

    fn evaluate_scalar(&self, ty: u32, op: Op, args: &[Constant]) -> Result<Constant> {
        use Op::*;
        let x = args.first().ok_or("missing specialization operand")?;
        let width = self.width(x.ty)?;
        let a = number(x)? & mask(width);
        let sa = signed(a, width);
        let value = match (op, args) {
            (SConvert | SNegate | Not | LogicalNot | UConvert | FConvert | QuantizeToF16, [_]) => match op {
                SConvert => sa as u64,
                SNegate => a.wrapping_neg(),
                Not => !a,
                LogicalNot => u64::from(a == 0),
                UConvert => a,
                FConvert => {
                    let value = match width {
                        16 => f16::from_bits(a as u16).to_f64(),
                        32 => f32::from_bits(a as u32) as f64,
                        64 => f64::from_bits(a),
                        _ => return Err("unsupported specialization float input".into()),
                    };
                    match self.width(ty)? {
                        16 => u64::from(f16::from_f64(value).to_bits()),
                        32 => u64::from((value as f32).to_bits()),
                        64 => value.to_bits(),
                        _ => return Err("unsupported specialization float result".into()),
                    }
                }
                QuantizeToF16 => {
                    let v = f32::from_bits(a as u32);
                    let q = if v.abs() < f16::MIN_POSITIVE.to_f32() {
                        0.0f32.copysign(v)
                    } else if v.abs() > f16::MAX.to_f32() {
                        f32::INFINITY.copysign(v)
                    } else {
                        f16::from_f32(v).to_f32()
                    };
                    u64::from(q.to_bits())
                }
                _ => unreachable!(),
            },
            (_, [_, y]) => {
                let y_width = self.width(y.ty)?;
                let b = number(y)? & mask(y_width);
                let sb = signed(b, y_width);
                // Undefined division, remainder or shift has a deterministic
                // zero result. In-range integer operations wrap at the result width.
                let shift = u32::try_from(b).unwrap_or(u32::MAX);
                match op {
                    IAdd => a.wrapping_add(b),
                    ISub => a.wrapping_sub(b),
                    IMul => a.wrapping_mul(b),
                    UDiv => a.checked_div(b).unwrap_or(0),
                    SDiv => sa.checked_div(sb).unwrap_or(0) as u64,
                    UMod => a.checked_rem(b).unwrap_or(0),
                    SRem => sa.checked_rem(sb).unwrap_or(0) as u64,
                    SMod => match sa.checked_rem(sb) {
                        Some(r) if r != 0 && (r < 0) != (sb < 0) => r.wrapping_add(sb) as u64,
                        r => r.unwrap_or(0) as u64,
                    },
                    ShiftRightLogical if shift < width => a >> shift,
                    ShiftRightArithmetic if shift < width => (sa >> shift) as u64,
                    ShiftLeftLogical if shift < width => a << shift,
                    ShiftRightLogical | ShiftRightArithmetic | ShiftLeftLogical => 0,
                    BitwiseOr => a | b,
                    BitwiseXor => a ^ b,
                    BitwiseAnd => a & b,
                    LogicalOr => u64::from(a != 0 || b != 0),
                    LogicalAnd => u64::from(a != 0 && b != 0),
                    IEqual | LogicalEqual => u64::from(a == b),
                    INotEqual | LogicalNotEqual => u64::from(a != b),
                    ULessThan => u64::from(a < b),
                    SLessThan => u64::from(sa < sb),
                    UGreaterThan => u64::from(a > b),
                    SGreaterThan => u64::from(sa > sb),
                    ULessThanEqual => u64::from(a <= b),
                    SLessThanEqual => u64::from(sa <= sb),
                    UGreaterThanEqual => u64::from(a >= b),
                    SGreaterThanEqual => u64::from(sa >= sb),
                    _ => return Err(format!("unsupported specialization operation {op:?}")),
                }
            }
            _ => return Err(format!("invalid specialization operation {op:?}")),
        };
        Ok(constant(ty, Data::Bits(value & mask(self.width(ty)?))))
    }

    fn emit_constant(&mut self, out: &mut Vec<u32>, value: &Value, id: u32) -> Result<()> {
        let mut operands = vec![value.ty, id];
        let op = match &value.data {
            Data::Zero => Op::ConstantNull,
            Data::Bits(bits) => match self.ty(value.ty)? {
                Type::Bool if *bits == 0 => Op::ConstantFalse,
                Type::Bool => Op::ConstantTrue,
                Type::Number(width, is_signed) => {
                    let bits = bits & mask(self.width(value.ty)?);
                    // SPIR-V sign-extends subword signed integer literals.
                    operands.push(if is_signed { signed(bits, width) as u32 } else { bits as u32 });
                    if width == 64 {
                        operands.push((bits >> 32) as u32);
                    }
                    Op::Constant
                }
                _ => return Err("invalid specialization result literal type".into()),
            },
            Data::Composite(members) => {
                for child in members {
                    let child_id = match child.id {
                        Some(id) => id,
                        None => {
                            let id = self.next_id;
                            self.next_id = id.checked_add(1).ok_or("SPIR-V id overflow")?;
                            self.emit_constant(out, child, id)?;
                            id
                        }
                    };
                    operands.push(child_id);
                }
                Op::ConstantComposite
            }
        };
        emit(out, op, &operands)
    }

    fn local_size(&self, ids: impl IntoIterator<Item = Constant>) -> Result<[u32; 3]> {
        let dims = ids.into_iter().map(|v| u32::try_from(number(&v)?).map_err(|_| "invalid workgroup dimension".into()));
        let dims: [u32; 3] = dims.collect::<Result<Vec<_>>>()?.try_into().map_err(|_| "invalid workgroup dimensions")?;
        if dims.contains(&0) {
            return Err("workgroup dimension is zero".into());
        }
        Ok(dims)
    }

    fn instruction(&mut self, out: &mut Vec<u32>, inst: &'a [u32], override_value: Option<u64>) -> Result<()> {
        let opcode = Op::from_u32(inst[0] & 0xffff);
        let data = match (opcode, &inst[1..]) {
            (Some(Op::TypeBool), [id]) => Some((*id, Type::Bool)),
            (Some(Op::TypeInt), [id, width, sign]) => Some((*id, Type::Number(*width, *sign != 0))),
            (Some(Op::TypeFloat), [id, width, ..]) => Some((*id, Type::Number(*width, false))),
            (Some(Op::TypeVector), [id, ty, count @ (2 | 3 | 4)]) => Some((*id, Type::Vector(*ty, *count as usize))),
            (Some(Op::TypeMatrix), [id, ty, count]) => Some((*id, Type::Matrix(*ty, *count as usize))),
            (Some(Op::TypeArray), [id, ty, count]) => Some((*id, Type::Array(*ty, *count))),
            (Some(Op::TypeStruct), [id, members @ ..]) => Some((*id, Type::Struct(members))),
            _ => None,
        };
        if let Some((id, ty)) = data {
            self.types.insert(id, ty);
        }
        let specialized = match (opcode, &inst[1..]) {
            (Some(Op::Constant | Op::SpecConstant), [ty, id, words @ ..]) => {
                Some((*ty, *id, Data::Bits(override_value.unwrap_or(literal(words)?))))
            }
            (Some(Op::ConstantTrue | Op::SpecConstantTrue | Op::ConstantFalse | Op::SpecConstantFalse), [ty, id]) => {
                let default = matches!(opcode, Some(Op::ConstantTrue | Op::SpecConstantTrue));
                Some((*ty, *id, Data::Bits(u64::from(override_value.unwrap_or(u64::from(default)) != 0))))
            }
            (Some(Op::ConstantComposite | Op::SpecConstantComposite), [ty, id, members @ ..]) => {
                let parts = members.iter().map(|&id| self.get(id)).collect::<Result<Vec<_>>>()?;
                Some((*ty, *id, Data::Composite(parts)))
            }
            (Some(Op::SpecConstantOp), [ty, id, op, args @ ..]) => {
                let op = Op::from_u32(*op).ok_or_else(|| format!("unknown specialization operation {op}"))?;
                let value = self.evaluate(*ty, op, args)?;
                Some((*ty, *id, value.data.clone()))
            }
            (Some(Op::ConstantNull | Op::Undef), [ty, id]) => Some((*ty, *id, Data::Zero)),
            _ => None,
        };
        if let Some((ty, id, data)) = specialized {
            let value = Rc::new(Value { ty, id: Some(id), data });
            if matches!(opcode, Some(Op::SpecConstant | Op::SpecConstantTrue | Op::SpecConstantFalse |
                Op::SpecConstantComposite | Op::SpecConstantOp)) {
                self.emit_constant(out, &value, id)?;
                self.values.insert(id, value);
                return Ok(());
            }
            self.values.insert(id, value);
        }
        out.extend_from_slice(inst);
        Ok(())
    }
}

/// `overrides` contains pairs (Vulkan SpecId, raw value bits).
pub fn specialize(words: &[u32], overrides: &[(u32, u64)]) -> Result<Vec<u32>> {
    if words.len() < 5 || words[0] != 0x07230203 {
        return Err("invalid SPIR-V header".into());
    }
    let mut instructions = Vec::new();
    let mut decorations = HashMap::new();
    let mut other_decorations = HashSet::new();
    let mut groups = Vec::new();
    let mut entrypoints = Vec::new();
    let mut at = 5;
    while at < words.len() {
        let size = (words[at] >> 16) as usize;
        if size == 0 || size > words.len() - at {
            return Err("invalid SPIR-V instruction size".into());
        }
        let inst = &words[at..at + size];
        at += size;
        match (Op::from_u32(inst[0] & 0xffff), &inst[1..]) {
            (Some(Op::Decorate), [target, decoration, operand])
                if *decoration == Decoration::SpecId as u32 ||
                    *decoration == Decoration::BuiltIn as u32 && *operand == BuiltIn::WorkgroupSize as u32 => {
                decorations.insert(*target, (*decoration, *operand));
            }
            (Some(Op::GroupDecorate), [group, targets @ ..]) => groups.push((*group, targets)),
            (Some(Op::Decorate | Op::DecorateId | Op::DecorateString), [target, ..]) => {
                other_decorations.insert(*target);
            }
            (Some(Op::EntryPoint), [model, id, ..]) if *model == ExecutionModel::GLCompute as u32 => {
                entrypoints.push(*id);
            }
            _ => {}
        }
        instructions.push(inst);
    }
    for &(group, targets) in &groups {
        if let Some(&decoration) = decorations.get(&group) {
            decorations.extend(targets.iter().map(|&id| (id, decoration)));
        }
    }
    let mut folded_groups = HashSet::new();
    for (group, _) in groups {
        if decorations.remove(&group).is_some() && !other_decorations.contains(&group) {
            folded_groups.insert(group);
        }
    }
    let workgroup_constants = decorations.iter().filter_map(|(&target, &(kind, _))|
        (kind == Decoration::BuiltIn as u32).then_some(target)).collect::<Vec<_>>();
    let overrides: HashMap<_, _> = overrides.iter().copied().collect();
    let mut module = Module { types: HashMap::new(), values: HashMap::new(), next_id: words[3] };
    let mut out = words[..5].to_vec();
    let mut modes = Vec::new();
    let mut mode_insert_at = out.len();
    for inst in instructions {
        match (Op::from_u32(inst[0] & 0xffff), &inst[1..]) {
            (Some(Op::Decorate), [_, decoration, operand])
                if *decoration == Decoration::SpecId as u32 ||
                    *decoration == Decoration::BuiltIn as u32 && *operand == BuiltIn::WorkgroupSize as u32 => {}
            (Some(Op::DecorationGroup | Op::GroupDecorate | Op::Name), [group, ..])
                if folded_groups.contains(group) => {}
            (Some(Op::ExecutionModeId), [entry, mode, x, y, z]) if *mode == ExecutionMode::LocalSizeId as u32 => {
                modes.push((*entry, [*x, *y, *z], true));
                mode_insert_at = mode_insert_at.max(out.len());
            }
            (Some(Op::ExecutionMode), [entry, mode, x, y, z]) if *mode == ExecutionMode::LocalSize as u32 => {
                modes.push((*entry, [*x, *y, *z], false));
                mode_insert_at = mode_insert_at.max(out.len());
            }
            (Some(Op::EntryPoint), _) => {
                out.extend_from_slice(inst);
                mode_insert_at = out.len();
            }
            (_, args) => {
                let value = args.get(1).and_then(|id| decorations.get(id))
                    .filter(|&&(kind, _)| kind == Decoration::SpecId as u32)
                    .and_then(|&(_, spec_id)| overrides.get(&spec_id)).copied();
                module.instruction(&mut out, inst, value)?;
            }
        }
    }
    let mut size_from_builtin = None;
    for id in workgroup_constants {
        let workgroup = module.get(id)?;
        let values = (0..3).map(|i| module.member(&workgroup, i)).collect::<Result<Vec<_>>>()?;
        let dims = module.local_size(values)?;
        if size_from_builtin.replace(dims).is_some_and(|previous| previous != dims) {
            return Err("multiple SPIR-V WorkgroupSize constants with different sizes".into());
        }
    }
    if size_from_builtin.is_some() {
        for entry in entrypoints {
            if !modes.iter().any(|&(id, _, _)| id == entry) {
                modes.push((entry, [0; 3], false));
            }
        }
    }
    let mut size_modes = Vec::new();
    for (entry, dims, indirect) in modes {
        let [x, y, z] = if let Some(workgroup) = size_from_builtin {
            workgroup
        } else if indirect {
            let values = dims.iter().map(|&id| module.get(id)).collect::<Result<Vec<_>>>()?;
            module.local_size(values)?
        } else {
            dims
        };
        emit(&mut size_modes, Op::ExecutionMode, &[entry, ExecutionMode::LocalSize as u32, x, y, z])?;
    }
    out.splice(mode_insert_at..mode_insert_at, size_modes);
    out[3] = module.next_id;
    Ok(out)
}
