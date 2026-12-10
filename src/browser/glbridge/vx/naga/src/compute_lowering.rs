//! Compute operations that require a different representation in browser WGSL.
//! Storage pointers carry a descriptor choice and a byte offset. Scalar and
//! vector loads use the SPIR-V layout, and subword stores use a masked atomic
//! update so invocations writing separate fields of one word do not interfere.
//! Unsupported instructions and layouts return a translation error.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write;

use spirv::{BuiltIn, Decoration, ExecutionModel, GroupOperation, Op, StorageClass};

use crate::descriptor_bindings::Mapping;

type Result<T> = std::result::Result<T, String>;
type Id = u32;

#[derive(Clone, Copy)]
struct Instruction<'a>(Op, &'a [u32]);

fn instructions(words: &[u32]) -> impl Iterator<Item = Result<Instruction<'_>>> {
    let mut remaining = words.get(5..).unwrap_or_default();
    std::iter::from_fn(move || {
        let &first = remaining.first()?;
        let count = (first >> 16) as usize;
        if count == 0 || count > remaining.len() {
            remaining = &[];
            return Some(Err("invalid instruction length".into()));
        }
        let (inst, rest) = remaining.split_at(count);
        remaining = rest;
        Some(Op::from_u32(first & 0xffff).map(|op| Instruction(op, &inst[1..]))
            .ok_or_else(|| format!("unknown opcode {}", first & 0xffff)))
    })
}

pub(super) fn is_compute_module(words: &[u32]) -> bool {
    let mut found = false;
    for instruction in instructions(words) {
        if let Ok(Instruction(Op::EntryPoint, [model, ..])) = instruction {
            if *model != ExecutionModel::GLCompute as u32 { return false; }
            found = true;
        }
    }
    found
}

pub(super) fn required(words: &[u32]) -> bool {
    let mut storage_pointers = BTreeSet::new();
    instructions(words).any(|instruction| match instruction {
        Ok(Instruction(Op::TypeInt, [_, 8 | 16, _] | [_, 8 | 16, _, ..])) => true,
        Ok(Instruction(Op::TypePointer, [id, class, _])) if *class == StorageClass::StorageBuffer as u32 => {
            storage_pointers.insert(*id);
            false
        },
        Ok(Instruction(Op::Select | Op::Phi | Op::FunctionParameter | Op::PtrAccessChain | Op::InBoundsPtrAccessChain,
            [ty, ..])) => storage_pointers.contains(ty),
        Ok(Instruction(Op::GroupNonUniformRotateKHR, _)) => true,
        Ok(Instruction(Op::GroupNonUniformIAdd | Op::GroupNonUniformFAdd | Op::GroupNonUniformIMul |
            Op::GroupNonUniformFMul | Op::GroupNonUniformSMin | Op::GroupNonUniformUMin |
            Op::GroupNonUniformFMin | Op::GroupNonUniformSMax | Op::GroupNonUniformUMax |
            Op::GroupNonUniformFMax | Op::GroupNonUniformBitwiseAnd | Op::GroupNonUniformBitwiseOr |
            Op::GroupNonUniformBitwiseXor | Op::GroupNonUniformLogicalAnd |
            Op::GroupNonUniformLogicalOr | Op::GroupNonUniformLogicalXor, [_, _, _, group, ..])) =>
            *group == GroupOperation::ClusteredReduce as u32,
        _ => false,
    })
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Scalar {
    Bool,
    Int(u32, bool),
    Float,
}

impl Scalar {
    fn wgsl(self) -> &'static str {
        match self {
            Self::Bool => "bool",
            Self::Int(_, true) => "i32",
            Self::Int(_, false) => "u32",
            Self::Float => "f32",
        }
    }

    fn bytes(self) -> Result<u32> {
        match self {
            Self::Bool => Err("boolean in a storage layout".into()),
            Self::Int(bits, _) => Ok(bits / 8),
            Self::Float => Ok(4),
        }
    }

    /// Preserve the declared width after arithmetic and conversions.
    fn normalize(self, expr: String) -> String {
        match self {
            Self::Int(bits @ (8 | 16), false) => format!("({expr} & {}u)", (1 << bits) - 1),
            Self::Int(bits @ (8 | 16), true) => {
                let shift = 32 - bits;
                format!("(bitcast<i32>(bitcast<u32>({expr}) << {shift}u) >> {shift}u)")
            },
            _ => expr,
        }
    }
}

#[derive(Clone, Copy)]
enum Type<'a> {
    Void,
    Scalar(Scalar),
    Vector(Id, u32),
    Array(Id),
    Struct(&'a [Id]),
    Pointer(StorageClass, Id),
    Function(Id, &'a [Id]),
}

#[derive(Clone)]
struct PlacedPointer {
    roots: BTreeSet<Id>,
    selector: String,
    offset: String,
    /// Remaining guaranteed alignment, bounded by the 4-byte WGSL word.
    alignment: u32,
}

#[derive(Clone)]
enum Value {
    Data(Id, String),
    Storage(Id, PlacedPointer),
    Input(Id, BuiltIn),
    Void,
}

impl Value {
    fn ty(&self) -> Option<Id> {
        match self {
            Self::Data(ty, _) | Self::Storage(ty, _) | Self::Input(ty, _) => Some(*ty),
            Self::Void => None,
        }
    }

    fn data(self) -> Result<(Id, String)> {
        match self {
            Self::Data(ty, expr) => Ok((ty, expr)),
            _ => Err("value is not a scalar or vector".into()),
        }
    }

    fn expect_data(self, expected: Id) -> Result<String> {
        let (ty, expr) = self.data()?;
        if ty != expected { return Err("value has the wrong type".into()); }
        Ok(expr)
    }
}

struct Resource {
    group: u32,
    binding: u32,
    writable: bool,
    readable: bool,
    read: bool,
    written: bool,
    packed: bool,
}

struct Function<'a> {
    result: Id,
    signature: Id,
    body: &'a [Instruction<'a>],
}

#[derive(Default)]
struct Module<'a> {
    types: BTreeMap<Id, Type<'a>>,
    constants: BTreeMap<Id, u32>,
    globals: BTreeMap<Id, Value>,
    resources: BTreeMap<Id, Resource>,
    decorations: BTreeMap<(Id, Decoration), u32>,
    offsets: BTreeMap<(Id, u32), u32>,
    functions: BTreeMap<Id, Function<'a>>,
    entries: Vec<(Id, String)>,
    sizes: BTreeMap<Id, [u32; 3]>,
}

fn literal_string(words: &[u32]) -> Result<String> {
    let bytes = words.iter().flat_map(|word| word.to_le_bytes()).take_while(|&byte| byte != 0).collect();
    String::from_utf8(bytes).map_err(|_| "invalid SPIR-V string".into())
}

impl<'a> Module<'a> {
    fn ty(&self, id: Id) -> Result<Type<'a>> {
        self.types.get(&id).copied().ok_or_else(|| format!("unknown type %{id}"))
    }

    fn pointer(&self, id: Id) -> Result<(StorageClass, Id)> {
        match self.ty(id)? {
            Type::Pointer(class, ty) => Ok((class, ty)),
            _ => Err("expected pointer type".into()),
        }
    }

    fn scalar(&self, ty: Id) -> Result<Scalar> {
        match self.ty(ty)? {
            Type::Scalar(scalar) => Ok(scalar),
            _ => Err("expected scalar type".into()),
        }
    }

    fn shape(&self, ty: Id) -> Result<(Scalar, u32)> {
        match self.ty(ty)? {
            Type::Scalar(scalar) => Ok((scalar, 1)),
            Type::Vector(element, count) => Ok((self.scalar(element)?, count)),
            _ => Err("only scalar and vector values are supported".into()),
        }
    }

    fn wgsl_type(&self, ty: Id) -> Result<String> {
        let (scalar, count) = self.shape(ty)?;
        let name = scalar.wgsl();
        if count == 1 { Ok(name.into()) } else { Ok(format!("vec{count}<{name}>")) }
    }

    fn decoration(&self, id: Id, decoration: Decoration) -> Option<u32> {
        self.decorations.get(&(id, decoration)).copied()
    }

    fn define_global(&mut self, ty: Id, id: Id) -> Result<()> {
        let (class, pointee) = self.pointer(ty)?;
        let value = match class {
            StorageClass::Input => {
                let builtin = self.decoration(id, Decoration::BuiltIn).and_then(BuiltIn::from_u32)
                    .ok_or("input without a supported built-in")?;
                Value::Input(ty, builtin)
            },
            StorageClass::StorageBuffer | StorageClass::Uniform if self.decoration(pointee, Decoration::Block).is_some() ||
                class == StorageClass::Uniform && self.decoration(pointee, Decoration::BufferBlock).is_some() => {
                let group = self.decoration(id, Decoration::DescriptorSet).ok_or("storage descriptor without set")?;
                let binding = self.decoration(id, Decoration::Binding).ok_or("storage descriptor without binding")?;
                if binding >= crate::SAMPLER_BINDING { return Err("storage binding exceeds supported range".into()); }
                let storage = class == StorageClass::StorageBuffer || self.decoration(pointee, Decoration::BufferBlock).is_some();
                self.resources.insert(id, Resource {
                    group, binding: crate::wgsl_binding(binding),
                    writable: storage && self.decoration(id, Decoration::NonWritable).is_none(),
                    readable: self.decoration(id, Decoration::NonReadable).is_none(),
                    read: false, written: false, packed: false,
                });
                Value::Storage(ty, PlacedPointer {
                    roots: BTreeSet::from([id]), selector: format!("{id}u"), offset: "0u".into(), alignment: 4,
                })
            },
            _ => return Err(format!("global storage class {class:?}")),
        };
        self.globals.insert(id, value);
        Ok(())
    }

    fn parse(insts: &'a [Instruction<'a>]) -> Result<Self> {
        use Decoration as D;
        use Op::*;
        let mut module = Self::default();
        let mut at = 0;
        let mut memory_model = false;
        while let Some(&Instruction(op, args)) = insts.get(at) {
            at += 1;
            let declaration = match (op, args) {
                (Capability, [cap]) if matches!(spirv::Capability::from_u32(*cap), Some(
                    spirv::Capability::Shader | spirv::Capability::Int8 | spirv::Capability::Int16 |
                    spirv::Capability::StorageBuffer8BitAccess | spirv::Capability::StorageBuffer16BitAccess |
                    spirv::Capability::VariablePointers | spirv::Capability::VariablePointersStorageBuffer |
                    spirv::Capability::GroupNonUniform | spirv::Capability::GroupNonUniformBallot |
                    spirv::Capability::GroupNonUniformShuffle | spirv::Capability::GroupNonUniformArithmetic |
                    spirv::Capability::GroupNonUniformClustered | spirv::Capability::GroupNonUniformRotateKHR
                )) => continue,
                (Extension, words) if matches!(literal_string(words)?.as_str(), "SPV_KHR_8bit_storage" |
                    "SPV_KHR_16bit_storage" | "SPV_KHR_variable_pointers" | "SPV_KHR_storage_buffer_storage_class" |
                    "SPV_EXT_scalar_block_layout" | "SPV_KHR_subgroup_rotate") => continue,
                (Name | MemberName | Source | SourceExtension | SourceContinued | String | ModuleProcessed | ExtInstImport, _) => continue,
                (MemoryModel, [0, 1]) if !memory_model => { memory_model = true; continue; },
                (EntryPoint, [model, id, name @ ..]) if *model == ExecutionModel::GLCompute as u32 => {
                    let name = literal_string(name)?;
                    let mut chars = name.bytes();
                    if !chars.next().is_some_and(|c| c.is_ascii_alphabetic() || c == b'_') ||
                        !chars.all(|c| c.is_ascii_alphanumeric() || c == b'_') || name == "_" ||
                        name.starts_with("__") || name.starts_with("vx_") {
                        return Err("entry point needs a WGSL identifier outside the reserved vx_ prefix".into());
                    }
                    module.entries.push((*id, name));
                    continue;
                },
                (ExecutionMode, [id, mode, x, y, z]) if *mode == spirv::ExecutionMode::LocalSize as u32 &&
                    [x, y, z].iter().all(|&&axis| axis > 0) => {
                    module.sizes.insert(*id, [*x, *y, *z]);
                    continue;
                },
                (Decorate, [id, dec, rest @ ..]) => {
                    let key = match (D::from_u32(*dec), rest) {
                        (Some(key @ (D::DescriptorSet | D::Binding | D::ArrayStride | D::BuiltIn)), [v]) => (key, *v),
                        (Some(key @ (D::Block | D::BufferBlock | D::NonWritable | D::NonReadable)), []) => (key, 0),
                        _ => return Err(format!("decoration {dec}")),
                    };
                    module.decorations.insert((*id, key.0), key.1);
                    continue;
                },
                (MemberDecorate, [id, member, dec, offset]) if *dec == D::Offset as u32 => {
                    module.offsets.insert((*id, *member), *offset);
                    continue;
                },
                (TypeVoid, [id]) => (*id, Type::Void),
                (TypeBool, [id]) => (*id, Type::Scalar(Scalar::Bool)),
                (TypeInt, [id, bits @ (8 | 16 | 32), signed @ (0 | 1)]) => (*id, Type::Scalar(Scalar::Int(*bits, *signed != 0))),
                (TypeFloat, [id, 32]) => (*id, Type::Scalar(Scalar::Float)),
                (TypeVector, [id, ty, count @ 2..=4]) => (*id, Type::Vector(*ty, *count)),
                (TypeArray, [id, ty, count]) if module.constants.get(count).is_some_and(|&n| n != 0) => (*id, Type::Array(*ty)),
                (TypeRuntimeArray, [id, ty]) => (*id, Type::Array(*ty)),
                (TypeStruct, [id, members @ ..]) => (*id, Type::Struct(members)),
                (TypePointer, [id, class, ty]) => (*id, Type::Pointer(StorageClass::from_u32(*class).ok_or("unknown storage class")?, *ty)),
                (TypeFunction, [id, result, params @ ..]) => (*id, Type::Function(*result, params)),
                (Constant | ConstantTrue | ConstantFalse | ConstantNull, [ty, id, rest @ ..]) => {
                    let literal = match (op, module.scalar(*ty)?, rest) {
                        (Constant, Scalar::Int(_, false), [bits]) => format!("{bits}u"),
                        (Constant, Scalar::Int(_, true), [bits]) => format!("bitcast<i32>({bits}u)"),
                        (Constant, Scalar::Float, [bits]) => format!("bitcast<f32>({bits}u)"),
                        (ConstantNull, scalar, []) => format!("{}()", scalar.wgsl()),
                        (ConstantTrue, Scalar::Bool, []) => "true".into(),
                        (ConstantFalse, Scalar::Bool, []) => "false".into(),
                        _ => return Err("unsupported constant".into()),
                    };
                    if let [bits] = rest { module.constants.insert(*id, *bits); }
                    if op == ConstantNull { module.constants.insert(*id, 0); }
                    let literal = module.scalar(*ty)?.normalize(literal);
                    module.globals.insert(*id, Value::Data(*ty, literal));
                    continue;
                },
                (ConstantComposite, [ty, id, rest @ ..]) => {
                    let Type::Vector(element, count) = module.ty(*ty)? else { return Err("composite constant is not a vector".into()); };
                    if rest.len() != count as usize { return Err("wrong vector constant size".into()); }
                    let components = rest.iter().map(|part| module.globals.get(part).cloned()
                        .ok_or("undefined vector component")?.expect_data(element)).collect::<Result<Vec<_>>>()?;
                    let value = format!("{}({})", module.wgsl_type(*ty)?, components.join(", "));
                    module.globals.insert(*id, Value::Data(*ty, value));
                    continue;
                },
                (Variable, [ty, id, class]) if module.pointer(*ty)?.0 as u32 == *class => {
                    module.define_global(*ty, *id)?;
                    continue;
                },
                (Function, [result, id, _, signature]) => {
                    let start = at;
                    while let Some(&Instruction(op, _)) = insts.get(at) {
                        if op == FunctionEnd { break; }
                        at += 1;
                    }
                    let Some(&Instruction(FunctionEnd, [])) = insts.get(at) else { return Err("unterminated function".into()); };
                    module.functions.insert(*id, self::Function { result: *result, signature: *signature, body: &insts[start..at] });
                    at += 1;
                    continue;
                },
                _ => return Err(format!("global instruction Op{op:?}")),
            };
            module.types.insert(declaration.0, declaration.1);
        }
        if !memory_model || module.entries.is_empty() {
            return Err("expected a logical GLSL450 compute module".into());
        }
        Ok(module)
    }
}

struct Body<'m, 'a> {
    module: &'m mut Module<'a>,
    code: String,
    sequence: u32,
    expanded: u32,
    used: BTreeSet<Id>,
    builtins: BTreeSet<BuiltIn>,
}

impl Body<'_, '_> {
    fn fresh(&mut self) -> Result<String> {
        self.sequence += 1;
        if self.sequence > 32_768 { return Err("expanded compute body exceeds instruction limit".into()); }
        Ok(format!("vx_v{}", self.sequence))
    }

    fn line(&mut self, text: std::fmt::Arguments<'_>) { self.code.write_fmt(text).expect("writing to a string"); self.code.push('\n'); }

    fn let_value(&mut self, ty: Id, expr: String) -> Result<Value> {
        let name = self.fresh()?;
        let wgsl = self.module.wgsl_type(ty)?;
        self.line(format_args!("let {name}: {wgsl} = {expr};"));
        Ok(Value::Data(ty, name))
    }

    fn byte_add(&mut self, place: &mut PlacedPointer, offset: String, alignment: u32) -> Result<()> {
        let next = self.fresh()?;
        self.line(format_args!("let {next} = vx_offset_add({}, {offset});", place.offset));
        place.offset = next;
        place.alignment = place.alignment.min(alignment);
        Ok(())
    }

    fn access(&mut self, result: Id, pointer: Value, indexes: &[Id], locals: &BTreeMap<Id, Value>) -> Result<Value> {
        let Value::Storage(base, mut place) = pointer else { return Err("access chain needs a storage pointer".into()); };
        let (class, mut ty) = self.module.pointer(base)?;
        for &index in indexes {
            let (next, byte_offset, alignment) = match self.module.ty(ty)? {
                Type::Struct(members) => {
                    let member = *self.module.constants.get(&index).ok_or("dynamic struct member")?;
                    let next = *members.get(member as usize).ok_or("struct index out of bounds")?;
                    let offset = *self.module.offsets.get(&(ty, member)).ok_or("missing member offset")?;
                    (next, format!("{offset}u"), alignment(offset))
                },
                array @ (Type::Array(..) | Type::Vector(..)) => {
                    let (next, stride) = match array {
                        Type::Array(next) => (next, self.module.decoration(ty, Decoration::ArrayStride).ok_or("missing array stride")?),
                        Type::Vector(next, _) => (next, self.module.scalar(next)?.bytes()?),
                        _ => unreachable!(),
                    };
                    let (index_ty, index_expr) = self.value(locals, index)?.data()?;
                    if !matches!(self.module.scalar(index_ty)?, Scalar::Int(32, _)) {
                        return Err("access chain index must be a 32-bit integer".into());
                    }
                    if stride == 0 { return Err("zero access chain stride".into()); }
                    (next, format!("vx_offset_mul(bitcast<u32>({index_expr}), {stride}u)"), alignment(stride))
                },
                _ => return Err("access chain indexes a scalar or unsupported type".into()),
            };
            self.byte_add(&mut place, byte_offset, alignment)?;
            ty = next;
        }
        if self.module.pointer(result)? != (class, ty) { return Err("access chain result pointer mismatch".into()); }
        Ok(Value::Storage(result, place))
    }

    fn value(&self, locals: &BTreeMap<Id, Value>, id: Id) -> Result<Value> {
        locals.get(&id).or_else(|| self.module.globals.get(&id)).cloned().ok_or_else(|| format!("undefined value %{id}"))
    }

    fn builtin(&mut self, builtin: BuiltIn) -> Result<(&'static str, &'static str, &'static str)> {
        let declaration = builtin_declaration(builtin).ok_or_else(|| format!("unsupported compute built-in {builtin:?}"))?;
        self.builtins.insert(builtin);
        Ok(declaration)
    }

    fn storage(&mut self, place: &PlacedPointer, ty: Id, store: Option<&str>) -> Result<Option<Value>> {
        let (scalar, lanes) = self.module.shape(ty)?;
        let bytes = scalar.bytes()?;
        if place.alignment < bytes { return Err("storage access is not scalar-aligned".into()); }
        for &root in &place.roots {
            let resource = self.module.resources.get_mut(&root).ok_or("unknown descriptor")?;
            if store.is_some() {
                if !resource.writable { return Err("store through a read-only descriptor".into()); }
                resource.written = true;
                resource.packed |= bytes < 4;
            } else {
                if !resource.readable { return Err("load through a write-only descriptor".into()); }
                resource.read = true;
            }
            self.used.insert(root);
        }
        let result = if store.is_none() {
            let name = self.fresh()?;
            let ty = self.module.wgsl_type(ty)?;
            self.line(format_args!("var {name}: {ty};"));
            Some(name)
        } else { None };
        let wgsl = self.module.wgsl_type(ty)?;
        if place.roots.len() > 1 { self.line(format_args!("switch ({}) {{", place.selector)); }
        for &root in &place.roots {
            if place.roots.len() > 1 { self.line(format_args!("case {root}u: {{")); }
            if let Some(store) = store {
                for lane in 0..lanes {
                    let value = if lanes == 1 { store.to_owned() } else { format!("{store}[{lane}]") };
                    let offset = lane * bytes;
                    self.line(format_args!("vx_store{root}(vx_offset_add({}, {offset}u), bitcast<u32>({value}), {}u);", place.offset, bytes * 8));
                }
            } else if let Some(result) = &result {
                let components = (0..lanes).map(|lane| {
                    let offset = lane * bytes;
                    let load = format!("vx_load{root}(vx_offset_add({}, {offset}u), {}u)", place.offset, bytes * 8);
                    scalar.normalize(format!("bitcast<{}>({load})", scalar.wgsl()))
                }).collect::<Vec<_>>();
                let expr = if lanes == 1 { components[0].clone() } else { format!("{wgsl}({})", components.join(", ")) };
                self.line(format_args!("{result} = {expr};"));
            }
            if place.roots.len() > 1 { self.line(format_args!("}}")); }
        }
        if place.roots.len() > 1 { self.line(format_args!("default: {{}} }}")); }
        Ok(result.map(|name| Value::Data(ty, name)))
    }

    fn select(&mut self, ty: Id, cond: Value, yes: Value, no: Value) -> Result<Value> {
        let (condition, cond) = cond.data()?;
        if yes.ty() != Some(ty) || no.ty() != Some(ty) { return Err("select type mismatch".into()); }
        match (yes, no) {
            (Value::Data(_, yes), Value::Data(_, no)) => self.let_value(ty, format!("select({no}, {yes}, {cond})")),
            (Value::Storage(_, yes), Value::Storage(_, no)) if self.module.scalar(condition)? == Scalar::Bool => {
                let selector = self.fresh()?;
                let offset = self.fresh()?;
                self.line(format_args!("let {selector} = select({}, {}, {cond});", no.selector, yes.selector));
                self.line(format_args!("let {offset} = select({}, {}, {cond});", no.offset, yes.offset));
                Ok(Value::Storage(ty, PlacedPointer {
                    roots: yes.roots.union(&no.roots).copied().collect(),
                    selector, offset, alignment: yes.alignment.min(no.alignment),
                }))
            },
            _ => Err("unsupported select type".into()),
        }
    }

    fn convert(&mut self, op: Op, ty: Id, src: Value) -> Result<Value> {
        let (from, expr) = src.data()?;
        let (dst, lanes) = self.module.shape(ty)?;
        let (src, from_lanes) = self.module.shape(from)?;
        if lanes != 1 || from_lanes != 1 { return Err("vector conversion".into()); }
        let value = match (op, src, dst) {
            (Op::UConvert, Scalar::Int(bits, _), Scalar::Int(_, _)) => {
                let raw = Scalar::Int(bits, false).normalize(format!("bitcast<u32>({expr})"));
                format!("bitcast<{}>({raw})", dst.wgsl())
            },
            (Op::SConvert, Scalar::Int(bits, _), Scalar::Int(_, _)) => {
                let raw = Scalar::Int(bits, true).normalize(format!("bitcast<i32>({expr})"));
                format!("bitcast<{}>({raw})", dst.wgsl())
            },
            (Op::Bitcast, _, _) if src.bytes()? == dst.bytes()? => format!("bitcast<{}>({expr})", dst.wgsl()),
            _ => return Err("unsupported conversion".into()),
        };
        self.let_value(ty, dst.normalize(value))
    }

    fn binary(&mut self, op: Op, ty: Id, left: Value, right: Value) -> Result<Value> {
        use Op::*;
        let (left_ty, left) = left.data()?;
        let (right_ty, right) = right.data()?;
        let (scalar, lanes) = self.module.shape(left_ty)?;
        let (right_scalar, right_lanes) = self.module.shape(right_ty)?;
        let (result_scalar, result_lanes) = self.module.shape(ty)?;
        if lanes != right_lanes || lanes != result_lanes { return Err("arithmetic shape mismatch".into()); }
        if lanes > 1 && matches!(scalar, Scalar::Int(8 | 16, _)) { return Err("narrow vector arithmetic".into()); }
        let (operator, comparison) = match op {
            IAdd | FAdd => ("+", false),
            ISub | FSub => ("-", false),
            IMul | FMul => ("*", false),
            UDiv | SDiv | FDiv => ("/", false),
            UMod | SRem => ("%", false),
            BitwiseAnd => ("&", false),
            BitwiseOr => ("|", false),
            BitwiseXor => ("^", false),
            IEqual | LogicalEqual => ("==", true),
            INotEqual | LogicalNotEqual => ("!=", true),
            ULessThan | SLessThan => ("<", true),
            ULessThanEqual | SLessThanEqual => ("<=", true),
            UGreaterThan | SGreaterThan => (">", true),
            UGreaterThanEqual | SGreaterThanEqual => (">=", true),
            _ => return Err(format!("unsupported binary Op{op:?}")),
        };
        let integer = matches!(scalar, Scalar::Int(..));
        let allowed = match op {
            FAdd | FSub | FMul | FDiv => scalar == Scalar::Float,
            LogicalEqual | LogicalNotEqual => scalar == Scalar::Bool,
            UDiv | UMod | ULessThan | ULessThanEqual | UGreaterThan | UGreaterThanEqual => matches!(scalar, Scalar::Int(_, false)),
            SDiv | SRem | SLessThan | SLessThanEqual | SGreaterThan | SGreaterThanEqual => matches!(scalar, Scalar::Int(_, true)),
            _ => integer,
        };
        if !allowed || scalar != right_scalar || result_scalar != if comparison { Scalar::Bool } else { scalar } {
            return Err("arithmetic type mismatch".into());
        }
        self.let_value(ty, result_scalar.normalize(format!("({left} {operator} {right})")))
    }

    fn subgroup(&mut self, op: Op, ty: Id, args: &[u32], locals: &BTreeMap<Id, Value>) -> Result<Value> {
        use Op::*;
        match (op, args) {
            (GroupNonUniformBroadcastFirst, [value]) => {
                self.builtin(BuiltIn::SubgroupLocalInvocationId)?;
                let value = self.value(locals, *value)?.expect_data(ty)?;
                return self.let_value(ty, format!("subgroupBroadcastFirst({value})"));
            },
            (GroupNonUniformShuffle, [value, index]) => {
                self.builtin(BuiltIn::SubgroupLocalInvocationId)?;
                let value = self.value(locals, *value)?.expect_data(ty)?;
                let index = self.u32_expr(locals, *index)?;
                return self.let_value(ty, format!("subgroupShuffle({value}, {index})"));
            },
            _ => {},
        }
        let (rotate, cluster, value, delta) = match (op, args) {
            (GroupNonUniformRotateKHR, [value, delta]) => (true, None, *value, Some(*delta)),
            (GroupNonUniformRotateKHR, [value, delta, size]) => (true, Some(*size), *value, Some(*delta)),
            (GroupNonUniformIAdd, [group, value, size]) if *group == GroupOperation::ClusteredReduce as u32 =>
                (false, Some(*size), *value, None),
            _ => return Err(format!("unsupported subgroup Op{op:?}")),
        };
        let cluster = match cluster {
            Some(id) => {
                self.u32_expr(locals, id)?;
                let size = *self.module.constants.get(&id).ok_or("nonconstant cluster size")?;
                if !size.is_power_of_two() || size > 128 { return Err("invalid subgroup cluster size".into()); }
                Some(size)
            },
            None => None,
        };
        let (scalar, lanes) = self.module.shape(ty)?;
        if !matches!(scalar, Scalar::Int(32, _) | Scalar::Float) || !rotate && !matches!(scalar, Scalar::Int(32, _)) {
            return Err("unsupported subgroup operand type".into());
        }
        let value = self.value(locals, value)?.expect_data(ty)?;
        let (_, lane, _) = self.builtin(BuiltIn::SubgroupLocalInvocationId)?;
        let (_, size, _) = self.builtin(BuiltIn::SubgroupSize)?;
        let ballot = self.fresh()?;
        self.line(format_args!("let {ballot} = subgroupBallot(true);"));
        if let Some(delta) = delta {
            let delta = self.u32_expr(locals, delta)?;
            let result = self.fresh()?;
            let source = match cluster {
                Some(cluster) => format!("({lane} & ~{}u) | (({lane} + {delta}) & {}u)", cluster - 1, cluster - 1),
                None => format!("({lane} + {delta}) % {size}"),
            };
            self.line(format_args!("let {result} = {source};"));
            let active = lane_active(&ballot, &result, size);
            return self.let_value(ty, format!("subgroupShuffle({value}, select({lane}, {result}, {active}))"));
        }
        let cluster = cluster.ok_or("missing subgroup cluster size")?;
        let accumulator = self.fresh()?;
        let offset = self.fresh()?;
        let source = self.fresh()?;
        let live = self.fresh()?;
        let shuffled = self.fresh()?;
        let wgsl = self.module.wgsl_type(ty)?;
        self.line(format_args!("var {accumulator}: {wgsl};"));
        self.line(format_args!("for (var {offset} = 0u; {offset} < {cluster}u; {offset}++) {{"));
        self.line(format_args!("let {source} = ({lane} & ~{}u) + {offset};", cluster - 1));
        self.line(format_args!("let {live} = {};", lane_active(&ballot, &source, size)));
        self.line(format_args!("let {shuffled} = subgroupShuffle({value}, select({lane}, {source}, {live}));"));
        let condition = if lanes == 1 { live } else { format!("vec{lanes}<bool>({live})") };
        self.line(format_args!("{accumulator} += select({wgsl}(), {shuffled}, {condition}); }}"));
        Ok(Value::Data(ty, accumulator))
    }

    fn u32_expr(&self, locals: &BTreeMap<Id, Value>, id: Id) -> Result<String> {
        let (ty, expr) = self.value(locals, id)?.data()?;
        if self.module.scalar(ty)? != Scalar::Int(32, false) { return Err("expected unsigned 32-bit scalar".into()); }
        Ok(expr)
    }

    fn call(&mut self, id: Id, result_ty: Option<Id>, args: Vec<Value>, depth: u32) -> Result<Value> {
        use Op::*;
        if depth > 16 { return Err("compute call nesting exceeds limit".into()); }
        let f = self.module.functions.get(&id).ok_or("undefined function")?;
        let Type::Function(declared_result, parameters) = self.module.ty(f.signature)? else { return Err("invalid function signature".into()); };
        let result = f.result;
        if Some(result) != result_ty && (result_ty.is_some() || !matches!(self.module.ty(result)?, Type::Void)) ||
            result != declared_result || parameters.len() != args.len() {
            return Err("function signature mismatch".into());
        }
        let mut locals = BTreeMap::new();
        let mut body = f.body.iter().copied();
        for (&param, value) in parameters.iter().zip(args) {
            let Some(Instruction(FunctionParameter, [ty, id])) = body.next() else { return Err("missing function parameter".into()); };
            if *ty != param || value.ty() != Some(param) { return Err("function parameter mismatch".into()); }
            locals.insert(*id, value);
        }
        if !matches!(body.next(), Some(Instruction(Label, [_]))) { return Err("missing entry label".into()); }
        while let Some(Instruction(op, words)) = body.next() {
            self.expanded += 1;
            if self.expanded > 32_768 || self.code.len() > 2_000_000 {
                return Err("expanded compute body exceeds instruction limit".into());
            }
            let instruction = match (op, words) {
                (Line | NoLine | Nop, _) => continue,
                (Return, []) if matches!(self.module.ty(result)?, Type::Void) && body.next().is_none() => return Ok(Value::Void),
                (ReturnValue, [id]) if body.next().is_none() => {
                    let value = self.value(&locals, *id)?;
                    return if value.ty() == Some(result) { Ok(value) } else { Err("return type mismatch".into()) };
                },
                (Store, [ptr, value]) => {
                    let Value::Storage(ptr_ty, place) = self.value(&locals, *ptr)? else { return Err("store needs a storage pointer".into()); };
                    let (_, ty) = self.module.pointer(ptr_ty)?;
                    let value = self.value(&locals, *value)?.expect_data(ty)?;
                    self.storage(&place, ty, Some(&value))?;
                    continue;
                },
                (_, [ty, id, args @ ..]) => {
                    let value = self.expression(op, *ty, args, &locals, depth).map_err(|why| format!("Op{op:?} %{id}: {why}"))?;
                    (*id, value)
                },
                _ => return Err(format!("unsupported function instruction Op{op:?}")),
            };
            if locals.insert(instruction.0, instruction.1).is_some() { return Err("duplicate result id".into()); }
        }
        Err("function is missing a terminal return".into())
    }

    fn expression(&mut self, op: Op, ty: Id, args: &[u32], locals: &BTreeMap<Id, Value>, depth: u32) -> Result<Value> {
        use Op::*;
        match (op, args) {
            (AccessChain | InBoundsAccessChain, [base, indexes @ ..]) =>
                self.access(ty, self.value(locals, *base)?, indexes, locals),
            (Load, [pointer]) => match self.value(locals, *pointer)? {
                Value::Storage(ptr, place) if self.module.pointer(ptr)?.1 == ty =>
                    self.storage(&place, ty, None)?.ok_or("load is missing a value".into()),
                Value::Input(ptr, builtin) if self.module.pointer(ptr)?.1 == ty => {
                    let (_, name, builtin_ty) = self.builtin(builtin)?;
                    if self.module.wgsl_type(ty)? != builtin_ty { return Err("compute built-in type mismatch".into()); }
                    self.let_value(ty, name.into())
                },
                _ => Err("load pointer type mismatch".into()),
            },
            (Select, [cond, yes, no]) =>
                self.select(ty, self.value(locals, *cond)?, self.value(locals, *yes)?, self.value(locals, *no)?),
            (CopyObject, [value]) => {
                let value = self.value(locals, *value)?;
                if value.ty() != Some(ty) { return Err("copy type mismatch".into()); }
                Ok(value)
            },
            (FunctionCall, [func, args @ ..]) => {
                let args = args.iter().map(|&id| self.value(locals, id)).collect::<Result<Vec<_>>>()?;
                self.call(*func, Some(ty), args, depth + 1)
            },
            (CompositeExtract, [src, index]) => {
                let (from, src) = self.value(locals, *src)?.data()?;
                if !matches!(self.module.ty(from)?, Type::Vector(element, count) if element == ty && *index < count) {
                    return Err("unsupported composite extraction".into());
                }
                self.let_value(ty, format!("{src}[{index}]"))
            },
            (CompositeConstruct, components) => {
                let Type::Vector(element, count) = self.module.ty(ty)? else { return Err("unsupported composite construction".into()); };
                if components.len() != count as usize { return Err("unsupported composite components".into()); }
                let components = components.iter().map(|&id| self.value(locals, id)?.expect_data(element)).collect::<Result<Vec<_>>>()?;
                let vector = self.module.wgsl_type(ty)?;
                self.let_value(ty, format!("{vector}({})", components.join(", ")))
            },
            (VectorShuffle, [lhs, rhs, indexes @ ..]) => {
                let (left_ty, left) = self.value(locals, *lhs)?.data()?;
                let (right_ty, right) = self.value(locals, *rhs)?.data()?;
                let (Type::Vector(element, count), Type::Vector(left_elem, left_count), Type::Vector(right_elem, right_count)) =
                    (self.module.ty(ty)?, self.module.ty(left_ty)?, self.module.ty(right_ty)?) else { return Err("shuffle type mismatch".into()); };
                if left_elem != element || right_elem != element || indexes.len() != count as usize {
                    return Err("shuffle shape mismatch".into());
                }
                let mut parts = Vec::new();
                for &index in indexes {
                    let value = if index < left_count { format!("{left}[{index}]") }
                        else if index - left_count < right_count { format!("{right}[{}]", index - left_count) }
                        else if index == u32::MAX { format!("{}()", self.module.scalar(element)?.wgsl()) }
                        else { return Err("invalid shuffle component index".into()); };
                    parts.push(value);
                }
                let vector = self.module.wgsl_type(ty)?;
                self.let_value(ty, format!("{vector}({})", parts.join(", ")))
            },
            (UConvert | SConvert | Bitcast, [src]) => self.convert(op, ty, self.value(locals, *src)?),
            (GroupNonUniformRotateKHR | GroupNonUniformIAdd | GroupNonUniformShuffle | GroupNonUniformBroadcastFirst, [scope, rest @ ..])
                if self.module.constants.get(scope) == Some(&3) => self.subgroup(op, ty, rest, locals),
            (IAdd | FAdd | ISub | FSub | IMul | FMul | UDiv | SDiv | FDiv | UMod | SRem | BitwiseAnd | BitwiseOr |
                BitwiseXor | IEqual | INotEqual | LogicalEqual | LogicalNotEqual | ULessThan | SLessThan |
                ULessThanEqual | SLessThanEqual | UGreaterThan | SGreaterThan | UGreaterThanEqual | SGreaterThanEqual, [left, right]) =>
                self.binary(op, ty, self.value(locals, *left)?, self.value(locals, *right)?),
            _ => Err("instruction or operands outside the compute lowering".into()),
        }
    }
}

fn alignment(value: u32) -> u32 { 1 << value.trailing_zeros().min(2) }

fn lane_active(ballot: &str, source: &str, size: &str) -> String {
    format!("({source} < {size} && ({ballot}[{source} / 32u] & (1u << ({source} % 32u))) != 0u)")
}

fn builtin_declaration(builtin: BuiltIn) -> Option<(&'static str, &'static str, &'static str)> {
    Some(match builtin {
        BuiltIn::NumWorkgroups => ("num_workgroups", "vx_nw", "vec3<u32>"),
        BuiltIn::WorkgroupId => ("workgroup_id", "vx_wg", "vec3<u32>"),
        BuiltIn::LocalInvocationId => ("local_invocation_id", "vx_lid", "vec3<u32>"),
        BuiltIn::GlobalInvocationId => ("global_invocation_id", "vx_gid", "vec3<u32>"),
        BuiltIn::LocalInvocationIndex => ("local_invocation_index", "vx_index", "u32"),
        BuiltIn::SubgroupLocalInvocationId => ("subgroup_invocation_id", "vx_lane", "u32"),
        BuiltIn::SubgroupSize => ("subgroup_size", "vx_subgroup_size", "u32"),
        _ => return None,
    })
}

fn emit_resource(wgsl: &mut String, id: Id, resource: &Resource) {
    let access = if resource.written { "read_write" } else { "read" };
    let word = if resource.packed { "atomic<u32>" } else { "u32" };
    let (group, binding) = (resource.group, resource.binding);
    writeln!(wgsl, "@group({group}) @binding({binding}) var<storage, {access}> vx_b{id}: array<{word}>;").unwrap();
    if resource.read {
        let load = if resource.packed { format!("atomicLoad(&vx_b{id}[byte / 4u])") } else { format!("vx_b{id}[byte / 4u]") };
        writeln!(wgsl, "fn vx_load{id}(byte: u32, bits: u32) -> u32 {{
            if (byte == 0xffffffffu || byte / 4u >= arrayLength(&vx_b{id})) {{ return 0u; }}
            let word = {load};
            if (bits == 32u) {{ return word; }}
            return (word >> ((byte % 4u) * 8u)) & ((1u << bits) - 1u);
        }}").unwrap();
    }
    if resource.written && resource.packed {
        writeln!(wgsl, "fn vx_store{id}(byte: u32, value: u32, bits: u32) {{
            if (byte == 0xffffffffu || byte / 4u >= arrayLength(&vx_b{id})) {{ return; }}
            let word = &vx_b{id}[byte / 4u];
            if (bits == 32u) {{ atomicStore(word, value); return; }}
            let shift = (byte % 4u) * 8u;
            let mask = ((1u << bits) - 1u) << shift;
            let field = (value << shift) & mask;
            var old = atomicLoad(word);
            loop {{
                let result = atomicCompareExchangeWeak(word, old, (old & ~mask) | field);
                if (result.exchanged) {{ break; }}
                old = result.old_value;
            }}
        }}").unwrap();
    } else if resource.written {
        writeln!(wgsl, "fn vx_store{id}(byte: u32, value: u32, bits: u32) {{
            if (byte == 0xffffffffu || byte / 4u >= arrayLength(&vx_b{id})) {{ return; }}
            vx_b{id}[byte / 4u] = value;
        }}").unwrap();
    }
}

fn translate(words: &[u32], mapping: Option<&Mapping<'_>>) -> Result<String> {
    if words.first() != Some(&0x07230203) || words.len() > 65_536 { return Err("invalid or oversized SPIR-V module".into()); }
    let insts = instructions(words).collect::<Result<Vec<_>>>()?;
    let mut module = Module::parse(&insts)?;
    let mut entries = Vec::new();
    let mut shaders = String::new();
    let mut subgroup = false;
    let mut all_used = BTreeSet::new();
    let mut entry_points = std::mem::take(&mut module.entries);
    if let Some(mapping) = mapping {
        if mapping.entry >= entry_points.len() { return Err("unknown descriptor mapping entry point".into()); }
        let entry = entry_points.remove(mapping.entry);
        entry_points.clear();
        entry_points.push(entry);
    }
    for (id, name) in entry_points {
        let [x, y, z] = *module.sizes.get(&id).ok_or("missing literal local size")?;
        let mut body = Body { module: &mut module, code: String::new(), sequence: 0, expanded: 0, used: BTreeSet::new(), builtins: BTreeSet::new() };
        body.call(id, None, Vec::new(), 0).map_err(|why| format!("{name}: {why}"))?;
        subgroup |= body.builtins.contains(&BuiltIn::SubgroupLocalInvocationId) || body.builtins.contains(&BuiltIn::SubgroupSize);
        let params = body.builtins.iter().filter_map(|&builtin| builtin_declaration(builtin)).map(|(attr, name, ty)| {
            format!("@builtin({attr}) {name}: {ty}")
        }).collect::<Vec<_>>().join(", ");
        writeln!(shaders, "@compute @workgroup_size({x}, {y}, {z}) fn {name}({params}) {{\n{}}}", body.code).unwrap();
        all_used.extend(&body.used);
        entries.push((name, [x, y, z], body.used));
    }
    let mut wgsl = if subgroup { "enable subgroups;\n".to_owned() } else { String::new() };
    // Reserve u32::MAX for an invalid byte address. An overflowing access
    // chain or vector lane must not wrap back into the bound descriptor.
    if !all_used.is_empty() {
        wgsl.push_str("
fn vx_offset_add(base: u32, delta: u32) -> u32 {
    return base + min(delta, 0xffffffffu - base);
}
fn vx_offset_mul(index: u32, stride: u32) -> u32 {
    return select(index * stride, 0xffffffffu, index > 0xffffffffu / stride);
}
");
    }
    if let Some(mapping) = mapping {
        let slots: BTreeMap<_, _> = mapping.slots.chunks_exact(3).map(|slot| (slot[0], (slot[1], slot[2]))).collect();
        let mut hosts = BTreeSet::new();
        for &id in &all_used {
            let resource = module.resources.get_mut(&id).ok_or("unknown mapped storage resource")?;
            let key = resource.group << 16 | resource.binding;
            let &(host, offset) = slots.get(&key).ok_or("storage resource missing from descriptor mapping")?;
            if offset != u32::MAX || !hosts.insert(host) {
                return Err("mapped compute lowering requires a distinct host slot for each storage buffer".into());
            }
            resource.group = host >> 16;
            resource.binding = host & 0xffff;
        }
    }
    for &id in &all_used { emit_resource(&mut wgsl, id, &module.resources[&id]); }
    wgsl.push_str(&shaders);
    let entries = entries.into_iter().map(|(name, [x, y, z], used)| {
        let bindings = used.into_iter().map(|id| {
            let resource = &module.resources[&id];
            let kind = if resource.written { "storage-rw" } else { "storage" };
            format!("[{},{},\"{kind}\",4]", resource.group, resource.binding)
        }).collect::<Vec<_>>().join(",");
        format!(r#"{{"name":{},"stage":"compute","workgroup":[{x},{y},{z}],"flat":false,"bindings":[{bindings}]}}"#, crate::quote(&name))
    }).collect::<Vec<_>>().join(",");
    Ok(format!(r#"{{"wgsl":{},"entries":[{entries}],"overrides":[],"intsamples":[],"lowering":"compute"}}"#, crate::quote(&wgsl)))
}

pub(super) fn lower(words: &[u32], mapping: Option<&Mapping<'_>>) -> Result<String> {
    translate(words, mapping).map_err(|why| format!("SPIR-V compute lowering: {why}"))
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packed_storage_rejects_an_unsupported_arithmetic_instruction() {
        let bytes = include_bytes!("../../../../../../tests/glbridge/venus_p1/spirv/int8-storage.spv");
        let mut words: Vec<_> = bytes.chunks_exact(4).map(|c| u32::from_le_bytes(c.try_into().unwrap())).collect();
        assert!(lower(&words, None).unwrap().contains("atomicCompareExchangeWeak"));
        let mut at = 5;
        while words[at] & 0xffff != Op::IAdd as u32 {
            at += (words[at] >> 16) as usize;
        }
        words[at] = words[at] & 0xffff0000 | Op::SMod as u32;
        assert!(lower(&words, None).unwrap_err().contains("OpSMod"));
    }
}
