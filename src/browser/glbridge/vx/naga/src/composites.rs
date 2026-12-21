//! SPIR-V 1.4 permits logical copies across layout decorations and selections
//! of arrays, matrices and structures. Naga's SPIR-V frontend has no
//! OpCopyLogical, and WGSL select accepts only a scalar or vector value.
//! Copy logical components into their destination type before physical layout
//! is applied, and select the leaves of composite values.

use spirv::Op;
use std::borrow::Cow;
use std::collections::BTreeMap;

#[derive(Clone, Copy)]
enum Shape<'a> {
    Struct(&'a [u32]),
    Array { element: u32, length: u32 },
    Matrix { column: u32, length: u32 },
}

impl Shape<'_> {
    fn count(self, lengths: &BTreeMap<u32, u32>) -> Result<u32, String> {
        match self {
            Self::Struct(fields) => Ok(fields.len() as u32),
            Self::Array { length, .. } => lengths.get(&length).copied()
                .ok_or_else(|| "composite SPIR-V array length is not specialized".into()),
            Self::Matrix { length, .. } => Ok(length),
        }
    }

    fn component(self, index: u32) -> u32 {
        match self {
            Self::Struct(fields) => fields[index as usize],
            Self::Array { element, .. } => element,
            Self::Matrix { column, .. } => column,
        }
    }
}

#[derive(Clone, Copy)]
enum Value {
    Copy { source_type: u32, source: u32 },
    Select { condition: u32, accept: u32, reject: u32 },
}

struct Rewrite<'a> {
    shapes: BTreeMap<u32, Shape<'a>>,
    lengths: BTreeMap<u32, u32>,
    output: Vec<u32>,
    bound: u32,
    generated: usize,
}

impl Rewrite<'_> {
    fn emit(&mut self, op: Op, result: u32, ty: u32, args: &[u32]) -> u32 {
        self.output.push(((args.len() + 3) as u32) << 16 | op as u32);
        self.output.extend_from_slice(&[ty, result]);
        self.output.extend_from_slice(args);
        self.generated += args.len() + 3;
        result
    }

    fn fresh(&mut self) -> u32 {
        let id = self.bound;
        self.bound += 1;
        id
    }

    fn extract(&mut self, ty: u32, operand: u32, index: u32) -> u32 {
        let result = self.fresh();
        self.emit(Op::CompositeExtract, result, ty, &[operand, index])
    }

    fn lower(&mut self, result: u32, ty: u32, value: Value, depth: u32) -> Result<(), String> {
        let target = self.shapes.get(&ty).copied();
        let mut source = None;
        match value {
            Value::Copy { source_type, source: operand } if source_type == ty => {
                self.emit(Op::CopyObject, result, ty, &[operand]);
                return Ok(());
            }
            Value::Copy { source_type, .. } => source = self.shapes.get(&source_type).copied(),
            Value::Select { condition, accept, reject } if target.is_none() => {
                self.emit(Op::Select, result, ty, &[condition, accept, reject]);
                return Ok(());
            }
            Value::Select { .. } => (),
        }

        let target = target.ok_or("logical copy has incompatible leaf types")?;
        let count = target.count(&self.lengths)?;
        if let Value::Copy { .. } = value {
            if source.ok_or("logical copy requires a composite source")?.count(&self.lengths)? != count {
                return Err("logical copy has incompatible composite shapes".into());
            }
        }
        if count > u16::MAX as u32 - 3 || depth >= 64 || self.generated > 1 << 20 {
            return Err("SPIR-V composite lowering budget exceeded".into());
        }
        let mut fields = Vec::with_capacity(count as usize);
        for index in 0..count {
            let component = target.component(index);
            let field = match value {
                Value::Copy { source: value, .. } => {
                    let source_type = source.unwrap().component(index);
                    let source = self.extract(source_type, value, index);
                    if source_type == component {
                        source
                    } else {
                        let field = self.fresh();
                        self.lower(field, component, Value::Copy { source_type, source }, depth + 1)?;
                        field
                    }
                }
                Value::Select { condition, accept, reject } => {
                    let accept = self.extract(component, accept, index);
                    let reject = self.extract(component, reject, index);
                    let field = self.fresh();
                    self.lower(field, component, Value::Select { condition, accept, reject }, depth + 1)?;
                    field
                }
            };
            fields.push(field);
        }
        self.emit(Op::CompositeConstruct, result, ty, &fields);
        Ok(())
    }
}

pub(super) fn lower(words: &[u32]) -> Result<Cow<'_, [u32]>, String> {
    if words[1] < 0x0001_0400 {
        return Ok(Cow::Borrowed(words));
    }
    let mut instructions = Vec::new();
    let mut shapes = BTreeMap::new();
    let mut lengths = BTreeMap::new();
    let mut types = BTreeMap::new();
    let mut used = false;
    let mut todo = &words[5..];
    while let Some(&header) = todo.first() {
        let count = (header >> 16) as usize;
        if count == 0 || count > todo.len() { return Err("invalid SPIR-V composite instruction length".into()); }
        let (inst, rest) = todo.split_at(count);
        let op = Op::from_u32(header & 0xFFFF);
        match (op, &inst[1..]) {
            (Some(Op::TypeStruct), [ty, fields @ ..]) => { shapes.insert(*ty, Shape::Struct(fields)); }
            (Some(Op::TypeArray), &[ty, element, length]) => { shapes.insert(ty, Shape::Array { element, length }); }
            (Some(Op::TypeMatrix), &[ty, column, length]) => { shapes.insert(ty, Shape::Matrix { column, length }); }
            (Some(Op::Constant), [_, id, low, high @ ..]) if high.iter().all(|&word| word == 0) => { lengths.insert(*id, *low); }
            (Some(Op::CopyLogical), _) => used = true,
            (Some(Op::Select), [ty, ..]) if shapes.contains_key(ty) => used = true,
            _ => (),
        }
        if let [ty, id, ..] = &inst[1..] {
            // In a valid module, a composite value's defining instruction
            // starts with its type ID and result ID. Ignore annotations,
            // whose first operands may also name composite types.
            if shapes.contains_key(ty) && !matches!(op, Some(Op::Name | Op::Decorate | Op::MemberName | Op::MemberDecorate)) {
                types.insert(*id, *ty);
            }
        }
        instructions.push((op, inst));
        todo = rest;
    }
    if !used {
        return Ok(Cow::Borrowed(words));
    }
    let mut rewrite = Rewrite { shapes, lengths, output: words[..5].to_vec(), bound: words[3], generated: 0 };
    for (op, inst) in instructions {
        match (op, &inst[1..]) {
            (Some(Op::CopyLogical), &[ty, result, source]) => {
                let source_type = *types.get(&source).ok_or("logical copy source type is unknown")?;
                rewrite.lower(result, ty, Value::Copy { source_type, source }, 0)?;
            }
            (Some(Op::Select), &[ty, result, condition, accept, reject]) if rewrite.shapes.contains_key(&ty) => {
                rewrite.lower(result, ty, Value::Select { condition, accept, reject }, 0)?;
            }
            _ => rewrite.output.extend_from_slice(inst),
        }
    }
    rewrite.output[3] = rewrite.bound;
    Ok(Cow::Owned(rewrite.output))
}
