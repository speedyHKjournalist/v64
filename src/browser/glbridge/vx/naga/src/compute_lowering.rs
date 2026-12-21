//! Compute operations that require a different representation in browser WGSL.
//! Storage pointers carry a descriptor choice and a byte offset. Scalar and
//! vector loads use the SPIR-V layout, and subword stores use a masked atomic
//! update so invocations writing separate fields of one word do not interfere.
//! Unsupported instructions and layouts return a translation error.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write;

use spirv::{BuiltIn, Decoration, ExecutionModel, GroupOperation, MemorySemantics, Op, Scope, StorageClass};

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

// Naga may accept a shape-changing integer bitcast but emit a scalar
// expression, losing the component width before a subsequent arithmetic op.
pub(super) fn narrow_bitcasts(words: &[u32]) -> bool {
    let mut narrow = BTreeSet::new();
    let mut values = BTreeSet::new();
    for Instruction(op, args) in instructions(words).flatten() {
        match (op, args) {
            (Op::TypeInt, [id, 8 | 16, _]) => { narrow.insert(*id); },
            (Op::TypeVector, [id, element, _]) if narrow.contains(element) => { narrow.insert(*id); },
            (Op::Function, _) if narrow.is_empty() => return false,
            (Op::Bitcast, [ty, _, src]) if narrow.contains(ty) || values.contains(src) => return true,
            (_, [ty, id, ..]) if narrow.contains(ty) => { values.insert(*id); },
            _ => (),
        }
    }
    false
}

pub(super) fn required(words: &[u32]) -> bool {
    let mut storage_pointers = BTreeSet::new();
    instructions(words).any(|instruction| match instruction {
        // The SPIR-V reader rejects even an unused variable-pointer
        // extension. Try the storage lowering for ordinary chains too.
        Ok(Instruction(Op::Capability, [4441 | 4442])) => true,
        Ok(Instruction(Op::TypeInt, [_, 8 | 16, _] | [_, 8 | 16, _, ..])) => true,
        Ok(Instruction(Op::TypePointer, [id, class, _])) if matches!(StorageClass::from_u32(*class),
            Some(StorageClass::StorageBuffer | StorageClass::Workgroup)) => {
            storage_pointers.insert(*id);
            false
        },
        Ok(Instruction(Op::Load | Op::Select | Op::Phi | Op::FunctionParameter | Op::PtrAccessChain | Op::InBoundsPtrAccessChain,
            [ty, ..])) => storage_pointers.contains(ty),
        Ok(Instruction(Op::GroupNonUniformRotateKHR | Op::PtrEqual | Op::PtrNotEqual | Op::PtrDiff | Op::CopyMemory, _)) => true,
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
        self.normalize_shape(expr, 1)
    }

    fn shape(self, lanes: u32) -> String {
        let scalar = self.wgsl();
        if lanes == 1 { scalar.into() } else { format!("vec{lanes}<{scalar}>") }
    }

    fn normalize_shape(self, expr: String, lanes: u32) -> String {
        let unsigned = Self::Int(32, false).shape(lanes);
        let signed = Self::Int(32, true).shape(lanes);
        match self {
            Self::Int(bits @ (8 | 16), false) =>
                format!("({expr} & {unsigned}({}u))", (1 << bits) - 1),
            // Signed extraction extends the low bits without an overflowing
            // left shift when a specialization constant is already negative.
            Self::Int(bits @ (8 | 16), true) =>
                format!("extractBits(bitcast<{signed}>({expr}), 0u, {bits}u)"),
            _ => expr,
        }
    }
}

// The low lane holds the least significant bits. Use unsigned words for
// packing so sign-extended negative components cannot affect their neighbours.
fn repack(expr: &str, src: Scalar, from: u32, dst: Scalar, to: u32) -> Result<String> {
    let input = src.bytes()? * 8;
    let output = dst.bytes()? * 8;
    if input * from != output * to { return Err("bitcast width mismatch".into()); }
    let mut parts = Vec::new();
    for lane in 0..to {
        let start = lane * output;
        let mut fragments = Vec::new();
        for index in start / input..(start + output).div_ceil(input) {
            let value = if from == 1 { expr.to_string() } else { format!("({expr})[{index}]") };
            let raw = Scalar::Int(input, false).normalize(format!("bitcast<u32>({value})"));
            let offset = index * input;
            fragments.push(if offset < start { format!("({raw} >> {}u)", start - offset) }
                else if offset > start { format!("({raw} << {}u)", offset - start) }
                else { raw });
        }
        let bits = fragments.join(" | ");
        parts.push(dst.normalize(format!("bitcast<{}>({bits})", dst.wgsl())));
    }
    Ok(if to == 1 { parts.remove(0) } else { format!("{}({})", dst.shape(to), parts.join(", ")) })
}

#[derive(Clone, Copy)]
enum Type<'a> {
    Void,
    Scalar(Scalar),
    Vector(Id, u32),
    Array(Id, Option<u32>),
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

struct Phi<'a> {
    id: Id,
    ty: Id,
    inputs: &'a [Id],
    value: String,
    offset: Option<String>,
    roots: BTreeSet<Id>,
    alignment: u32,
}

impl Phi<'_> {
    fn value(&self) -> Value {
        if let Some(offset) = &self.offset {
            Value::Storage(self.ty, PlacedPointer {
                roots: self.roots.clone(), selector: self.value.clone(), offset: offset.clone(), alignment: self.alignment,
            })
        } else {
            Value::Data(self.ty, self.value.clone())
        }
    }
}

enum RegionEnd {
    Merge(Id),
    Return(Value),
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
    workgroup_words: Option<u32>,
    writable: bool,
    readable: bool,
    read: bool,
    queries_length: bool,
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
    private_pointers: BTreeMap<Id, Id>,
    resources: BTreeMap<Id, Resource>,
    bank_offsets: BTreeMap<Id, u32>,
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

    fn workgroup_size(&self, ty: Id, depth: u32) -> Result<u32> {
        if depth > 16 { return Err("workgroup array nesting exceeds limit".into()); }
        let size = match self.ty(ty)? {
            Type::Scalar(scalar) => Some(scalar.bytes()?),
            Type::Vector(element, lanes) => self.scalar(element)?.bytes()?.checked_mul(lanes),
            Type::Array(element, Some(count)) => {
                let stride = self.workgroup_size(element, depth + 1)?.next_multiple_of(4);
                stride.checked_mul(count)
            },
            Type::Struct(members) => Some(self.workgroup_members(members, depth)?),
            _ => return Err("unsupported workgroup storage type".into()),
        };
        size.filter(|&bytes| bytes <= 16384).ok_or("workgroup storage exceeds 16 KiB".into())
    }

    // Undecorated workgroup members occupy disjoint word ranges.
    fn workgroup_members(&self, members: &[Id], depth: u32) -> Result<u32> {
        members.iter().try_fold(0u32, |size, &ty| {
            size.checked_add(self.workgroup_size(ty, depth + 1)?.next_multiple_of(4))
                .filter(|&n| n <= 16384).ok_or("workgroup struct exceeds 16 KiB".into())
        })
    }

    fn decoration(&self, id: Id, decoration: Decoration) -> Option<u32> {
        self.decorations.get(&(id, decoration)).copied()
    }

    fn define_global(&mut self, ty: Id, id: Id, immediates: Option<naga::ResourceBinding>) -> Result<()> {
        let (class, pointee) = self.pointer(ty)?;
        let value = match class {
            StorageClass::Input => {
                let builtin = self.decoration(id, Decoration::BuiltIn).and_then(BuiltIn::from_u32)
                    .ok_or("input without a supported built-in")?;
                Value::Input(ty, builtin)
            },
            StorageClass::StorageBuffer | StorageClass::Uniform | StorageClass::PushConstant
                if self.decoration(pointee, Decoration::Block).is_some() ||
                class == StorageClass::Uniform && self.decoration(pointee, Decoration::BufferBlock).is_some() => {
                let (group, binding) = if class == StorageClass::PushConstant {
                    let push = immediates.ok_or("raw push constants require a binding")?;
                    (push.group, push.binding)
                } else {
                    let group = self.decoration(id, Decoration::DescriptorSet).ok_or("storage descriptor without set")?;
                    let binding = self.decoration(id, Decoration::Binding).ok_or("storage descriptor without binding")?;
                    // Buffer arrays use the same synthetic element bindings
                    // as descriptor reflection, including legacy BufferBlock.
                    let element = (crate::blockarrays::ELEMENT_BINDING..crate::blockarrays::ELEMENT_BINDING + 320).contains(&binding) ||
                        (crate::blockarrays::WIDE_ELEMENT_BINDING..crate::blockarrays::WIDE_ELEMENT_BINDING +
                            crate::blockarrays::WIDE_ELEMENTS * (crate::blockarrays::WIDE_LAST_BINDING + 1)).contains(&binding);
                    if binding >= crate::SAMPLER_BINDING && !element { return Err("storage binding exceeds supported range".into()); }
                    (group, crate::wgsl_binding(binding))
                };
                let storage = class == StorageClass::StorageBuffer || self.decoration(pointee, Decoration::BufferBlock).is_some();
                self.resources.insert(id, Resource {
                    group, binding, workgroup_words: None,
                    writable: storage && self.decoration(id, Decoration::NonWritable).is_none(),
                    readable: self.decoration(id, Decoration::NonReadable).is_none(),
                    read: false, queries_length: false, written: false, packed: false,
                });
                Value::Storage(ty, PlacedPointer {
                    roots: BTreeSet::from([id]), selector: format!("{id}u"), offset: "0u".into(), alignment: 4,
                })
            },
            StorageClass::Workgroup => {
                let words = self.workgroup_size(pointee, 0)?.div_ceil(4);
                self.resources.insert(id, Resource {
                    group: 0, binding: 0, workgroup_words: Some(words),
                    writable: true, readable: true, read: false, queries_length: false, written: false, packed: false,
                });
                Value::Storage(ty, PlacedPointer {
                    roots: BTreeSet::from([id]), selector: format!("{id}u"), offset: "0u".into(), alignment: 4,
                })
            },
            StorageClass::Private if matches!(self.ty(pointee)?, Type::Pointer(StorageClass::Workgroup, _)) => {
                self.private_pointers.insert(id, pointee);
                return Ok(());
            },
            _ => return Err(format!("global storage class {class:?}")),
        };
        self.globals.insert(id, value);
        Ok(())
    }

    fn parse(insts: &'a [Instruction<'a>], immediates: Option<naga::ResourceBinding>) -> Result<Self> {
        use Decoration as D;
        use Op::*;
        let mut module = Self::default();
        let mut at = 0;
        let mut memory_model = false;
        while let Some(&Instruction(op, args)) = insts.get(at) {
            at += 1;
            let declaration = match (op, args) {
                (Capability, [cap]) if matches!(spirv::Capability::from_u32(*cap), Some(
                    spirv::Capability::DotProduct | spirv::Capability::DotProductInputAll |
                    spirv::Capability::DotProductInput4x8Bit | spirv::Capability::DotProductInput4x8BitPacked |
                    spirv::Capability::Shader | spirv::Capability::Int8 | spirv::Capability::Int16 |
                    spirv::Capability::StorageBuffer8BitAccess | spirv::Capability::StorageBuffer16BitAccess |
                    spirv::Capability::UniformAndStorageBuffer8BitAccess | spirv::Capability::UniformAndStorageBuffer16BitAccess |
                    spirv::Capability::StoragePushConstant8 | spirv::Capability::StoragePushConstant16 |
                    spirv::Capability::VariablePointers | spirv::Capability::VariablePointersStorageBuffer |
                    spirv::Capability::GroupNonUniform | spirv::Capability::GroupNonUniformBallot |
                    spirv::Capability::GroupNonUniformShuffle | spirv::Capability::GroupNonUniformArithmetic |
                    spirv::Capability::GroupNonUniformClustered | spirv::Capability::GroupNonUniformRotateKHR
                )) => continue,
                (Extension, words) if matches!(literal_string(words)?.as_str(), "SPV_KHR_8bit_storage" |
                    "SPV_KHR_16bit_storage" | "SPV_KHR_variable_pointers" | "SPV_KHR_storage_buffer_storage_class" |
                    "SPV_EXT_scalar_block_layout" | "SPV_KHR_integer_dot_product" | "SPV_KHR_subgroup_rotate") => continue,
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
                (MemberDecorate, [_, _, dec]) if matches!(D::from_u32(*dec), Some(D::NonReadable | D::NonWritable)) => continue,
                (TypeVoid, [id]) => (*id, Type::Void),
                (TypeBool, [id]) => (*id, Type::Scalar(Scalar::Bool)),
                (TypeInt, [id, bits @ (8 | 16 | 32), signed @ (0 | 1)]) => (*id, Type::Scalar(Scalar::Int(*bits, *signed != 0))),
                (TypeFloat, [id, 32]) => (*id, Type::Scalar(Scalar::Float)),
                (TypeVector, [id, ty, count @ 2..=4]) => (*id, Type::Vector(*ty, *count)),
                (TypeArray, [id, ty, count]) if module.constants.get(count).is_some_and(|&n| n != 0) =>
                    (*id, Type::Array(*ty, module.constants.get(count).copied())),
                (TypeRuntimeArray, [id, ty]) => (*id, Type::Array(*ty, None)),
                (TypeStruct, [id, members @ ..]) => (*id, Type::Struct(members)),
                (TypePointer, [id, class, ty]) => (*id, Type::Pointer(StorageClass::from_u32(*class).ok_or("unknown storage class")?, *ty)),
                (TypeFunction, [id, result, params @ ..]) => (*id, Type::Function(*result, params)),
                (ConstantNull, [ty, id]) if matches!(module.ty(*ty)?, Type::Pointer(StorageClass::Workgroup, _)) => {
                    module.globals.insert(*id, Value::Storage(*ty, PlacedPointer {
                        roots: BTreeSet::new(), selector: "0u".into(), offset: "0u".into(), alignment: 4,
                    }));
                    continue;
                },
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
                    module.define_global(*ty, *id, immediates)?;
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

    fn access(&mut self, result: Id, pointer: Value, element: Option<Id>, indexes: &[Id],
        locals: &BTreeMap<Id, Value>) -> Result<Value>
    {
        let Value::Storage(base, mut place) = pointer else { return Err("access chain needs a storage pointer".into()); };
        let (class, mut ty) = self.module.pointer(base)?;
        if let Some(element) = element {
            let stride = self.module.decoration(base, Decoration::ArrayStride).filter(|&stride| stride != 0)
                .ok_or("pointer access chain needs a nonzero ArrayStride")?;
            let (index_ty, index) = self.value(locals, element)?.data()?;
            if !matches!(self.module.scalar(index_ty)?, Scalar::Int(8 | 16 | 32, _)) {
                return Err("pointer element must be an integer".into());
            }
            let next = self.fresh()?;
            self.line(format_args!("let {next} = vx_offset_step({}, bitcast<u32>({index}), {stride}u);", place.offset));
            place.offset = next;
            place.alignment = place.alignment.min(alignment(stride));
        }
        for &index in indexes {
            let (next, byte_offset, alignment) = match self.module.ty(ty)? {
                Type::Struct(members) => {
                    let member = *self.module.constants.get(&index).ok_or("dynamic struct member")?;
                    let next = *members.get(member as usize).ok_or("struct index out of bounds")?;
                    let offset = if class == StorageClass::Workgroup {
                        self.module.workgroup_members(&members[..member as usize], 0)?
                    } else { *self.module.offsets.get(&(ty, member)).ok_or("missing member offset")? };
                    (next, format!("{offset}u"), alignment(offset))
                },
                array @ (Type::Array(..) | Type::Vector(..)) => {
                    let (next, stride) = match array {
                        Type::Array(next, Some(_)) if class == StorageClass::Workgroup =>
                            (next, self.module.workgroup_size(next, 0)?.next_multiple_of(4)),
                        Type::Array(next, _) => (next, self.module.decoration(ty, Decoration::ArrayStride).ok_or("missing array stride")?),
                        Type::Vector(next, _) => (next, self.module.scalar(next)?.bytes()?),
                        _ => unreachable!(),
                    };
                    let (index_ty, index_expr) = self.value(locals, index)?.data()?;
                    if !matches!(self.module.scalar(index_ty)?, Scalar::Int(8 | 16 | 32, _)) {
                        return Err("access chain index must be an integer".into());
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

    fn array_length(&mut self, ty: Id, pointer: Value, member: u32) -> Result<Value> {
        let Value::Storage(ptr, place) = pointer else { return Err("array length requires a storage pointer".into()); };
        let (_, block) = self.module.pointer(ptr)?;
        let Type::Struct(members) = self.module.ty(block)? else { return Err("array length requires a block".into()); };
        let &array = members.get(member as usize).ok_or("array length member is outside the block")?;
        if !matches!(self.module.ty(array)?, Type::Array(_, None)) || self.module.scalar(ty)? != Scalar::Int(32, false) {
            return Err("array length requires a runtime array and a u32 result".into());
        }
        let offset = self.module.offsets.get(&(block, member)).ok_or("missing runtime array offset")?;
        let stride = self.module.decoration(array, Decoration::ArrayStride).filter(|&stride| stride != 0)
            .ok_or("missing runtime array stride")?;
        let byte = format!("vx_offset_add({}, {offset}u)", place.offset);
        let value = self.fresh()?;
        self.line(format_args!("var {value}: u32;"));
        if place.roots.len() > 1 { self.line(format_args!("switch ({}) {{", place.selector)); }
        for root in &place.roots {
            self.module.resources.get_mut(root).ok_or("unknown descriptor")?.queries_length = true;
            self.used.insert(*root);
            if place.roots.len() > 1 { self.line(format_args!("case {root}u: {{")); }
            self.line(format_args!("{value} = vx_length{root}({byte}, {stride}u);"));
            if place.roots.len() > 1 { self.line(format_args!("}}")); }
        }
        if place.roots.len() > 1 { self.line(format_args!("default: {{}} }}")); }
        Ok(Value::Data(ty, value))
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
        if op == Op::Bitcast && lanes != from_lanes {
            return self.let_value(ty, repack(&expr, src, from_lanes, dst, lanes)?);
        }
        if lanes != from_lanes { return Err("conversion shape mismatch".into()); }
        let unsigned = Scalar::Int(32, false).shape(lanes);
        let signed = Scalar::Int(32, true).shape(lanes);
        let destination = dst.shape(lanes);
        let value = match (op, src, dst) {
            (Op::UConvert, Scalar::Int(bits, _), Scalar::Int(_, _)) => {
                let raw = Scalar::Int(bits, false).normalize_shape(format!("bitcast<{unsigned}>({expr})"), lanes);
                format!("bitcast<{destination}>({raw})")
            },
            (Op::SConvert, Scalar::Int(bits, _), Scalar::Int(_, _)) => {
                let raw = Scalar::Int(bits, true).normalize_shape(format!("bitcast<{signed}>({expr})"), lanes);
                format!("bitcast<{destination}>({raw})")
            },
            (Op::Bitcast, _, _) if src.bytes()? == dst.bytes()? => format!("bitcast<{destination}>({expr})"),
            _ => return Err("unsupported conversion".into()),
        };
        self.let_value(ty, dst.normalize_shape(value, lanes))
    }

    // Narrow dot products keep the declared lane width in packed memory.
    // The opcode, not the signedness of the input type, determines extension.
    fn integer_dot(&mut self, op: Op, ty: Id, args: &[Id], locals: &BTreeMap<Id, Value>) -> Result<Value> {
        use Op::*;
        let [a, b, tail @ ..] = args else { return Err("missing dot operands".into()) };
        let sat = matches!(op, UDotAccSat | SDotAccSat | SUDotAccSat);
        let packed = match tail.get(sat as usize..) {
            Some([]) => false,
            Some([0]) => true,
            _ => return Err("invalid integer dot operands".into()),
        };
        let signed = !matches!(op, UDot | UDotAccSat);
        let result = self.module.scalar(ty)?;
        let Scalar::Int(width, _) = result else { return Err("noninteger dot result".into()) };
        let unpack = |id, sign| -> Result<Vec<std::string::String>> {
            let (input, expr) = self.value(locals, id)?.data()?;
            let (Scalar::Int(bits, _), lanes) = self.module.shape(input)? else { return Err("noninteger dot operand".into()) };
            let (count, size) = match (packed, lanes, bits) {
                (true, 1, 32) => (4, 8),
                (false, 2..=4, _) => (lanes, bits),
                _ => return Err("invalid dot shape".into()),
            };
            Ok((0..count).map(|i| {
                let lane = if packed { format!("(bitcast<u32>({expr}) >> {}u)", i * 8) }
                    else { format!("({expr})[{i}]") };
                let kind = Scalar::Int(size, sign);
                let extended = kind.normalize(format!("bitcast<{}>({lane})", kind.wgsl()));
                format!("bitcast<u32>({extended})")
            }).collect())
        };
        let left = unpack(*a, signed)?;
        let right = unpack(*b, matches!(op, SDot | SDotAccSat))?;
        if left.len() != right.len() { return Err("integer dot shape mismatch".into()); }
        let sum = left.iter().zip(right).map(|(a, b)| format!("({a} * {b})")).collect::<Vec<_>>().join(" + ");
        let kind = Scalar::Int(width, signed);
        let mut value = kind.normalize(format!("bitcast<{}>({sum})", kind.wgsl()));
        if sat {
            let (_, acc) = self.value(locals, tail[0])?.data()?;
            let dot = self.fresh()?;
            self.line(format_args!("let {dot} = {value};"));
            value = if signed {
                let max = (1i64 << (width - 1)) - 1;
                // WGSL parses the positive literal before applying unary
                // minus. Express INT_MIN using two representable literals.
                format!("select(min({dot}, {max}i - {acc}), max({dot}, (-{max}i - 1i) - {acc}), {acc} < 0i) + {acc}")
            } else {
                let max = (1u64 << width) - 1;
                format!("min({dot}, {max}u - {acc}) + {acc}")
            };
        }
        self.let_value(ty, result.normalize(format!("bitcast<{}>({value})", result.wgsl())))
    }

    fn binary(&mut self, op: Op, ty: Id, left: Value, right: Value) -> Result<Value> {
        use Op::*;
        let (left_ty, mut left) = left.data()?;
        let (right_ty, mut right) = right.data()?;
        let (scalar, lanes) = self.module.shape(left_ty)?;
        let (right_scalar, right_lanes) = self.module.shape(right_ty)?;
        let (result_scalar, result_lanes) = self.module.shape(ty)?;
        if lanes != right_lanes || lanes != result_lanes { return Err("arithmetic shape mismatch".into()); }
        let (operator, comparison) = match op {
            IAdd | FAdd => ("+", false),
            ISub | FSub => ("-", false),
            IMul | FMul => ("*", false),
            UDiv | SDiv | FDiv => ("/", false),
            UMod | SRem | SMod => ("%", false),
            BitwiseAnd => ("&", false),
            BitwiseOr => ("|", false),
            BitwiseXor => ("^", false),
            IEqual | LogicalEqual => ("==", true),
            INotEqual | LogicalNotEqual => ("!=", true),
            ULessThan | SLessThan | FOrdLessThan => ("<", true),
            ULessThanEqual | SLessThanEqual | FOrdLessThanEqual => ("<=", true),
            UGreaterThan | SGreaterThan | FOrdGreaterThan => (">", true),
            UGreaterThanEqual | SGreaterThanEqual | FOrdGreaterThanEqual => (">=", true),
            _ => return Err(format!("unsupported binary Op{op:?}")),
        };
        let integer = matches!(scalar, Scalar::Int(..));
        // SPIR-V integer arithmetic and equality permit operands with
        // different signedness. The declared width still has to agree.
        let signless = matches!(op, IAdd | ISub | IMul | BitwiseAnd | BitwiseOr | BitwiseXor | IEqual | INotEqual);
        if let (true, Scalar::Int(bits, _), Scalar::Int(other, _)) = (signless, scalar, right_scalar) {
            let common = if comparison { Scalar::Int(bits, false) } else { result_scalar };
            if bits != other || !matches!(common, Scalar::Int(width, _) if width == bits) {
                return Err("arithmetic width mismatch".into());
            }
            let shape = common.shape(lanes);
            left = common.normalize_shape(format!("bitcast<{shape}>({left})"), lanes);
            right = common.normalize_shape(format!("bitcast<{shape}>({right})"), lanes);
            return self.let_value(ty, result_scalar.normalize_shape(format!("({left} {operator} {right})"), lanes));
        }
        let allowed = match op {
            FAdd | FSub | FMul | FDiv => scalar == Scalar::Float,
            FOrdLessThan | FOrdLessThanEqual | FOrdGreaterThan | FOrdGreaterThanEqual => scalar == Scalar::Float,
            LogicalEqual | LogicalNotEqual => scalar == Scalar::Bool,
            UDiv | UMod | ULessThan | ULessThanEqual | UGreaterThan | UGreaterThanEqual => matches!(scalar, Scalar::Int(_, false)),
            SDiv | SRem | SMod | SLessThan | SLessThanEqual | SGreaterThan | SGreaterThanEqual => matches!(scalar, Scalar::Int(_, true)),
            _ => integer,
        };
        if !allowed || scalar != right_scalar || result_scalar != if comparison { Scalar::Bool } else { scalar } {
            return Err("arithmetic type mismatch".into());
        }
        let mut value = format!("({left} {operator} {right})");
        if op == SMod {
            let (_, remainder) = self.let_value(ty, value)?.data()?;
            let zero = format!("{}()", scalar.shape(lanes));
            let different_sign = format!("({remainder} < {zero}) != ({right} < {zero})");
            let corrected = format!("select({remainder}, {remainder} + {right}, {different_sign})");
            value = format!("select({corrected}, {remainder}, {remainder} == {zero})");
        }
        self.let_value(ty, result_scalar.normalize_shape(value, lanes))
    }

    fn shift(&mut self, op: Op, ty: Id, base: Value, amount: Value) -> Result<Value> {
        let (base_ty, base) = base.data()?;
        let (amount_ty, amount) = amount.data()?;
        let (base_scalar, lanes) = self.module.shape(base_ty)?;
        let (amount_scalar, amount_lanes) = self.module.shape(amount_ty)?;
        let (result, result_lanes) = self.module.shape(ty)?;
        let Scalar::Int(bits, _) = base_scalar else { return Err("shift base needs an integer".into()); };
        if !matches!(amount_scalar, Scalar::Int(..)) || lanes != amount_lanes || lanes != result_lanes ||
            !matches!(result, Scalar::Int(width, _) if width == bits) {
            return Err("integer shift type mismatch".into());
        }
        let sign = Scalar::Int(bits, op == Op::ShiftRightArithmetic);
        let base = sign.normalize_shape(format!("bitcast<{}>({base})", sign.shape(lanes)), lanes);
        let amount = format!("bitcast<{}>({amount})", Scalar::Int(32, false).shape(lanes));
        let operator = if op == Op::ShiftLeftLogical { "<<" } else { ">>" };
        let value = format!("bitcast<{}>({base} {operator} {amount})", result.shape(lanes));
        self.let_value(ty, result.normalize_shape(value, lanes))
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
        let body = body.filter(|Instruction(op, _)| !matches!(op, Line | NoLine | Nop)).collect::<Vec<_>>();
        let mut blocks = BTreeMap::new();
        let mut entry = None;
        let mut start = 0;
        while start < body.len() {
            let Instruction(Label, [label]) = body[start] else { return Err("missing block label".into()); };
            let end = body[start + 1..].iter().position(|Instruction(op, _)| *op == Label)
                .map_or(body.len(), |offset| start + 1 + offset);
            if blocks.insert(*label, &body[start + 1..end]).is_some() { return Err("duplicate block label".into()); }
            entry.get_or_insert(*label);
            start = end;
        }
        let entry = entry.ok_or("missing entry label")?;
        match self.region(&blocks, entry, None, &mut locals, result, depth, 0)? {
            RegionEnd::Return(value) => Ok(value),
            RegionEnd::Merge(_) => Err("function ended at a merge".into()),
        }
    }

    // Each branch retains its own SSA names. Carry only the declared phi
    // values across the merge, including the descriptor and byte offset
    // of a pointer chosen by either predecessor.
    fn region<'a>(&mut self, blocks: &BTreeMap<Id, &[Instruction<'a>]>, mut block: Id, stop: Option<Id>,
        locals: &mut BTreeMap<Id, Value>, result: Id, depth: u32, nesting: u32) -> Result<RegionEnd>
    {
        use Op::*;
        if nesting > 32 { return Err("compute selection nesting exceeds limit".into()); }
        let mut visited = BTreeSet::new();
        let mut predecessor = None;
        let mut merged = false;
        let mut initialized = None;
        'blocks: loop {
            if !visited.insert(block) { return Err("compute control-flow cycles are unsupported".into()); }
            let statements = *blocks.get(&block).ok_or("undefined branch block")?;
            if let [header @ .., Instruction(LoopMerge, [target, _, ..]), branch] = statements {
                // A selection merge may itself be a loop header. Its phi values
                // have already been initialized along both incoming edges.
                let carried = if let Some(phis) = initialized.take() {
                    phis
                } else {
                    let incoming = predecessor.ok_or("loop header needs a preheader")?;
                    let mut phis = self.declare_phi(header)?;
                    self.write_phi(&mut phis, incoming, locals)?;
                    for phi in &phis {
                        if locals.insert(phi.id, phi.value()).is_some() { return Err("duplicate loop phi result".into()); }
                    }
                    phis
                };
                self.lower_loop(blocks, block, carried, header, *branch, *target, locals, result, depth, nesting)?;
                block = *target;
                predecessor = None;
                merged = true;
                continue 'blocks;
            }
            let mut instructions = statements.iter().copied();
            while let Some(Instruction(op, words)) = instructions.next() {
                match (op, words) {
                    (Return, []) if stop.is_none() && matches!(self.module.ty(result)?, Type::Void) && instructions.next().is_none() =>
                        return Ok(RegionEnd::Return(Value::Void)),
                    (ReturnValue, [id]) if stop.is_none() && instructions.next().is_none() => {
                        let value = self.value(locals, *id)?;
                        return if value.ty() == Some(result) { Ok(RegionEnd::Return(value)) } else { Err("return type mismatch".into()) };
                    },
                    (Branch, [target]) if instructions.next().is_none() => {
                        if Some(*target) == stop { return Ok(RegionEnd::Merge(block)); }
                        predecessor = Some(block);
                        block = *target;
                        initialized = None;
                        merged = false;
                        continue 'blocks;
                    },
                    (SelectionMerge, [target, _]) => {
                        let Some(Instruction(BranchConditional, [condition, yes, no, ..])) = instructions.next() else {
                            return Err("expected a conditional selection".into());
                        };
                        if instructions.next().is_some() { return Err("conditional must end its block".into()); }
                        let (ty, condition) = self.value(locals, *condition)?.data()?;
                        if self.module.scalar(ty)? != Scalar::Bool { return Err("branch condition needs a bool".into()); }
                        let merge = blocks.get(target).ok_or("undefined selection merge")?;
                        let mut phis = self.declare_phi(merge)?;
                        for (first, destination) in [(true, *yes), (false, *no)] {
                            if first { self.line(format_args!("if ({condition}) {{")); }
                            else { self.line(format_args!("}} else {{")); }
                            let mut values = locals.clone();
                            let predecessor = if destination == *target {
                                block
                            } else {
                                let RegionEnd::Merge(predecessor) = self.region(
                                    blocks, destination, Some(*target), &mut values, result, depth, nesting + 1,
                                )? else { return Err("selection branch did not merge".into()); };
                                predecessor
                            };
                            self.write_phi(&mut phis, predecessor, &values)?;
                        }
                        self.line(format_args!("}}"));
                        for phi in &phis {
                            if locals.insert(phi.id, phi.value()).is_some() { return Err("duplicate phi result".into()); }
                        }
                        initialized = Some(phis);
                        predecessor = None;
                        block = *target;
                        merged = true;
                        continue 'blocks;
                    },
                    (Phi, [_, id, ..]) if merged && locals.contains_key(id) => continue,
                    _ => self.statement(Instruction(op, words), locals, depth)?,
                }
            }
            return Err("block is missing a terminator".into());
        }
    }

    fn statement(&mut self, Instruction(op, words): Instruction<'_>, locals: &mut BTreeMap<Id, Value>, depth: u32) -> Result<()> {
        self.expanded += 1;
        if self.expanded > 32_768 || self.code.len() > 2_000_000 {
            return Err("expanded compute body exceeds instruction limit".into());
        }
        match (op, words) {
            (Op::CopyMemory, [dst, src, memory @ ..])
                if matches!(memory, [] | [0] | [0, 0] | [2, _] | [2, _, 0] | [0, 2, _] | [2, _, 2, _]) => {
                let Value::Storage(dst_ty, target) = self.value(locals, *dst)? else { return Err("invalid copy target".into()); };
                let Value::Storage(src_ty, source) = self.value(locals, *src)? else { return Err("invalid copy source".into()); };
                let (_, ty) = self.module.pointer(src_ty)?;
                if self.module.pointer(dst_ty)?.1 != ty { return Err("copy pointee mismatch".into()); }
                // Finish all source loads before touching the destination, including
                // vector copies whose components share a packed storage word.
                let value = self.storage(&source, ty, None)?.ok_or("missing copy value")?.expect_data(ty)?;
                self.storage(&target, ty, Some(&value))?;
            },
            (Op::Store, [ptr, value, memory @ ..]) if memory_access(memory) && self.module.private_pointers.contains_key(ptr) => {
                let Value::Storage(ty, place) = self.value(locals, *value)? else { return Err("expected workgroup pointer".into()); };
                if self.module.private_pointers[ptr] != ty { return Err("pointer slot type mismatch".into()); }
                self.line(format_args!("vx_slot{ptr} = vec2<u32>({}, {});", place.selector, place.offset));
            },
            (Op::Store, [ptr, value, memory @ ..]) if memory_access(memory) => {
                let Value::Storage(ptr_ty, place) = self.value(locals, *ptr)? else { return Err("store needs a storage pointer".into()); };
                let (_, ty) = self.module.pointer(ptr_ty)?;
                let value = self.value(locals, *value)?.expect_data(ty)?;
                self.storage(&place, ty, Some(&value))?;
            },
            (Op::ControlBarrier, [execution, memory, semantics])
                if self.module.constants.get(execution) == Some(&(Scope::Workgroup as u32)) &&
                    self.module.constants.get(memory) == Some(&(Scope::Workgroup as u32)) &&
                    self.module.constants.get(semantics) == Some(&(MemorySemantics::ACQUIRE_RELEASE | MemorySemantics::WORKGROUP_MEMORY).bits()) =>
                self.line(format_args!("workgroupBarrier();")),
            (_, [ty, id, args @ ..]) => {
                let value = self.expression(op, *ty, args, locals, depth).map_err(|why| format!("Op{op:?} %{id}: {why}"))?;
                if locals.insert(*id, value).is_some() { return Err("duplicate result id".into()); }
            },
            _ => return Err(format!("unsupported function instruction Op{op:?}")),
        }
        Ok(())
    }

    fn lower_loop<'a>(&mut self, blocks: &BTreeMap<Id, &[Instruction<'a>]>, header_id: Id, mut carried: Vec<Phi<'a>>,
        header: &[Instruction<'a>], branch: Instruction<'a>, merge: Id, locals: &mut BTreeMap<Id, Value>,
        result: Id, depth: u32, nesting: u32) -> Result<()>
    {
        use Op::*;
        let invariants = carried.iter().map(|phi| (phi.roots.clone(), phi.alignment)).collect::<Vec<_>>();
        let mut outputs = self.declare_phi(blocks.get(&merge).ok_or("undefined loop merge")?)?;
        let mut values = locals.clone();
        self.line(format_args!("loop {{"));
        for &inst in &header[carried.len()..] { self.statement(inst, &mut values, depth)?; }
        let (test, branch) = if let Instruction(Branch, [test]) = branch {
            let (branch, statements) = blocks.get(test).and_then(|b| b.split_last()).ok_or("missing loop condition block")?;
            for &inst in statements { self.statement(inst, &mut values, depth)?; }
            (*test, *branch)
        } else { (header_id, branch) };
        let Instruction(BranchConditional, [condition, yes, no, ..]) = branch else { return Err("loop needs a conditional exit".into()); };
        let (ty, condition) = self.value(&values, *condition)?.data()?;
        if self.module.scalar(ty)? != Scalar::Bool { return Err("loop condition needs a bool".into()); }
        let (exit, body) = match (*yes == merge, *no == merge) {
            (true, false) => (condition, *no),
            (false, true) => (format!("!{condition}"), *yes),
            _ => return Err("loop condition must branch to its merge".into()),
        };
        self.line(format_args!("if ({exit}) {{"));
        self.write_phi(&mut outputs, test, &values)?;
        self.line(format_args!("break; }}"));
        let previous = if body == header_id { test } else {
            let RegionEnd::Merge(previous) = self.region(blocks, body, Some(header_id), &mut values, result, depth, nesting + 1)?
                else { return Err("loop body did not branch to its header".into()); };
            previous
        };
        self.write_phi(&mut carried, previous, &values)?;
        for (phi, (roots, alignment)) in carried.iter().zip(invariants) {
            if phi.roots != roots || phi.alignment != alignment {
                return Err("loop-carried pointer changes its storage origins or alignment".into());
            }
        }
        self.line(format_args!("}}"));
        for phi in outputs {
            if locals.insert(phi.id, phi.value()).is_some() { return Err("duplicate loop merge value".into()); }
        }
        Ok(())
    }

    fn declare_phi<'a>(&mut self, merge: &[Instruction<'a>]) -> Result<Vec<Phi<'a>>> {
        let mut phis = Vec::new();
        for Instruction(op, args) in merge {
            if *op != Op::Phi { break; }
            let [ty, id, inputs @ ..] = *args else { return Err("missing phi operands".into()); };
            if inputs.is_empty() || inputs.len() % 2 != 0 { return Err("invalid phi predecessors".into()); }
            let value = self.fresh()?;
            let offset = if matches!(self.module.ty(*ty)?, Type::Pointer(
                StorageClass::StorageBuffer | StorageClass::Uniform | StorageClass::Workgroup, _)) {
                let offset = self.fresh()?;
                self.line(format_args!("var {value}: u32; var {offset}: u32;"));
                Some(offset)
            } else {
                let wgsl = self.module.wgsl_type(*ty)?;
                self.line(format_args!("var {value}: {wgsl};"));
                None
            };
            phis.push(Phi { id: *id, ty: *ty, inputs, value, offset, roots: BTreeSet::new(), alignment: 4 });
        }
        Ok(phis)
    }

    fn write_phi(&mut self, phis: &mut [Phi<'_>], predecessor: Id, locals: &BTreeMap<Id, Value>) -> Result<()> {
        let mut assignments = Vec::new();
        for phi in phis {
            let input = phi.inputs.chunks_exact(2).find(|pair| pair[1] == predecessor)
                .ok_or("missing phi input for predecessor")?[0];
            let input = self.value(locals, input)?;
            if input.ty() != Some(phi.ty) { return Err("phi input type mismatch".into()); }
            match (input, &phi.offset) {
                (Value::Data(_, value), None) => assignments.push((phi.value.clone(), value)),
                (Value::Storage(_, place), Some(offset)) => {
                    assignments.push((phi.value.clone(), place.selector));
                    assignments.push((offset.clone(), place.offset));
                    phi.roots.extend(place.roots);
                    phi.alignment = phi.alignment.min(place.alignment);
                },
                _ => return Err("unsupported phi value".into()),
            }
        }
        // A backedge can swap two loop-carried values. All inputs belong to
        // the predecessor and must be read before any phi result is written.
        for (_, value) in &mut assignments {
            let snapshot = self.fresh()?;
            self.line(format_args!("let {snapshot} = {value};"));
            *value = snapshot;
        }
        for (target, value) in assignments { self.line(format_args!("{target} = {value};")); }
        Ok(())
    }

    // Keep descriptor-relative offsets for access checks. Only comparisons
    // and subtraction use the common address of overlapping bank views.
    fn address(&self, p: PlacedPointer) -> (String, String) {
        let mut root = p.selector.clone();
        let mut base = String::from("0u");
        for id in p.roots {
            if let Some(offset) = self.module.bank_offsets.get(&id) {
                let selected = format!("{} == {id}u", p.selector);
                root = format!("select({root}, 0u, {selected})");
                base = format!("select({base}, {offset}u, {selected})");
            }
        }
        (root, if base == "0u" { p.offset } else { format!("({base} + {})", p.offset) })
    }

    fn expression(&mut self, op: Op, ty: Id, args: &[u32], locals: &BTreeMap<Id, Value>, depth: u32) -> Result<Value> {
        use Op::*;
        match (op, args) {
            (AccessChain | InBoundsAccessChain, [base, indexes @ ..]) =>
                self.access(ty, self.value(locals, *base)?, None, indexes, locals),
            (PtrAccessChain | InBoundsPtrAccessChain, [base, element, indexes @ ..]) =>
                self.access(ty, self.value(locals, *base)?, Some(*element), indexes, locals),
            (PtrDiff, [a, b]) => {
                let Value::Storage(left, a) = self.value(locals, *a)? else { return Err("invalid pointer difference".into()); };
                let Value::Storage(right, b) = self.value(locals, *b)? else { return Err("invalid pointer difference".into()); };
                let result = self.module.scalar(ty)?;
                if left != right || !matches!(result, Scalar::Int(32, _)) {
                    return Err("pointer difference type mismatch".into());
                }
                // OpAccessChain can produce a pointer without ArrayStride on
                // the pointer type. Use the same element layout as access().
                let (class, element) = self.module.pointer(left)?;
                let stride = match self.module.decoration(left, Decoration::ArrayStride) {
                    Some(n) => n,
                    None if class == StorageClass::Workgroup =>
                        self.module.workgroup_size(element, 0)?.next_multiple_of(4),
                    None => match self.module.ty(element)? {
                        Type::Array(_, Some(count)) => self.module.decoration(element, Decoration::ArrayStride)
                            .and_then(|n| n.checked_mul(count)).ok_or("invalid pointer array size")?,
                        _ => self.module.scalar(element)?.bytes()?,
                    },
                };
                if stride == 0 { return Err("zero pointer difference stride".into()); }
                // Divide the magnitude before applying the sign so byte
                // distances above INT_MAX also produce the correct quotient.
                let (x, y) = (self.address(a).1, self.address(b).1);
                let diff = format!("select(0u - (({y} - {x}) / {stride}u), ({x} - {y}) / {stride}u, {x} >= {y})");
                self.let_value(ty, format!("bitcast<{}>({diff})", result.wgsl()))
            },
            (PtrEqual | PtrNotEqual, [a, b]) => {
                let Value::Storage(left, a) = self.value(locals, *a)? else { return Err("invalid pointer comparison".into()); };
                let Value::Storage(right, b) = self.value(locals, *b)? else { return Err("invalid pointer comparison".into()); };
                if left != right || self.module.scalar(ty)? != Scalar::Bool {
                    return Err("pointer comparison type mismatch".into());
                }
                let negate = if op == PtrNotEqual { "!" } else { "" };
                let (left, x) = self.address(a);
                let (right, y) = self.address(b);
                self.let_value(ty, format!("{negate}({left} == {right} && {x} == {y})"))
            },
            (ArrayLength, [pointer, member]) => self.array_length(ty, self.value(locals, *pointer)?, *member),
            (Load, [ptr, memory @ ..]) if memory_access(memory) && self.module.private_pointers.get(ptr) == Some(&ty) => {
                let name = self.fresh()?;
                self.line(format_args!("let {name} = vx_slot{ptr};"));
                let roots = self.module.resources.iter().filter_map(|(&id, r)| r.workgroup_words.map(|_| id)).collect();
                Ok(Value::Storage(ty, PlacedPointer {
                    roots, selector: format!("{name}.x"), offset: format!("{name}.y"), alignment: 1,
                }))
            },
            (Load, [pointer, memory @ ..]) if memory_access(memory) => match self.value(locals, *pointer)? {
                Value::Storage(ptr, place) if self.module.pointer(ptr)?.1 == ty =>
                    self.storage(&place, ty, None)?.ok_or("load is missing a value".into()),
                Value::Input(ptr, builtin) if self.module.pointer(ptr)?.1 == ty => {
                    let (_, name, builtin_ty) = self.builtin(builtin)?;
                    let target = self.module.wgsl_type(ty)?;
                    if target != builtin_ty {
                        if target.replace("i32", "u32") != builtin_ty { return Err("compute built-in type mismatch".into()); }
                        return self.let_value(ty, format!("bitcast<{target}>({name})"));
                    }
                    self.let_value(ty, name.into())
                },
                _ => Err("load pointer type mismatch".into()),
            },
            (Select, [cond, yes, no]) =>
                self.select(ty, self.value(locals, *cond)?, self.value(locals, *yes)?, self.value(locals, *no)?),
            (BitCount | BitReverse, [input]) => {
                let (input_ty, input) = self.value(locals, *input)?.data()?;
                let (Scalar::Int(bits, _), n) = self.module.shape(input_ty)? else { return Err("noninteger bit operand".into()); };
                let (dst, lanes) = self.module.shape(ty)?;
                if !matches!(dst, Scalar::Int(..)) || lanes != n || op == BitReverse && dst.bytes()? * 8 != bits {
                    return Err("bit operation shape mismatch".into());
                }
                let unsigned = Scalar::Int(32, false).shape(n);
                let raw = Scalar::Int(bits, false).normalize_shape(format!("bitcast<{unsigned}>({input})"), n);
                let result = if op == BitCount { format!("countOneBits({raw})") }
                    else { format!("reverseBits({raw}) >> {unsigned}({}u)", 32 - bits) };
                self.let_value(ty, dst.normalize_shape(format!("bitcast<{}>({result})", dst.shape(n)), n))
            },
            (SNegate | Not, [input]) => {
                let (input_ty, input) = self.value(locals, *input)?.data()?;
                let (scalar, lanes) = self.module.shape(ty)?;
                if input_ty != ty || !matches!(scalar, Scalar::Int(..)) { return Err("integer unary type mismatch".into()); }
                let expr = if op == SNegate {
                    let unsigned = Scalar::Int(32, false).shape(lanes);
                    format!("bitcast<{}>({unsigned}() - bitcast<{unsigned}>({input}))", scalar.shape(lanes))
                } else { format!("~{input}") };
                self.let_value(ty, scalar.normalize_shape(expr, lanes))
            },
            (ShiftLeftLogical | ShiftRightLogical | ShiftRightArithmetic, [base, amount]) =>
                self.shift(op, ty, self.value(locals, *base)?, self.value(locals, *amount)?),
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
            (SDot | UDot | SUDot | SDotAccSat | UDotAccSat | SUDotAccSat, args) =>
                self.integer_dot(op, ty, args, locals),
            (UConvert | SConvert | Bitcast, [src]) => self.convert(op, ty, self.value(locals, *src)?),
            (GroupNonUniformRotateKHR | GroupNonUniformIAdd | GroupNonUniformShuffle | GroupNonUniformBroadcastFirst, [scope, rest @ ..])
                if self.module.constants.get(scope) == Some(&3) => self.subgroup(op, ty, rest, locals),
            (IAdd | FAdd | ISub | FSub | IMul | FMul | UDiv | SDiv | FDiv | UMod | SRem | SMod | BitwiseAnd | BitwiseOr |
                BitwiseXor | IEqual | INotEqual | LogicalEqual | LogicalNotEqual | ULessThan | SLessThan |
                ULessThanEqual | SLessThanEqual | UGreaterThan | SGreaterThan | UGreaterThanEqual | SGreaterThanEqual |
                FOrdLessThan | FOrdLessThanEqual | FOrdGreaterThan | FOrdGreaterThanEqual, [left, right]) =>
                self.binary(op, ty, self.value(locals, *left)?, self.value(locals, *right)?),
            _ => Err("instruction or operands outside the compute lowering".into()),
        }
    }
}

fn alignment(value: u32) -> u32 { 1 << value.trailing_zeros().min(2) }

fn memory_access(operands: &[u32]) -> bool {
    matches!(operands, [] | [0] | [2, _]) // Aligned is already covered by the typed access.
}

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

fn emit_resource(wgsl: &mut String, id: Id, resource: &Resource, view: Option<[u32; 2]>, atomic_bank: bool) {
    let access = if resource.written { "read_write" } else { "read" };
    let word = if resource.packed { "atomic<u32>" } else { "u32" };
    let (group, binding) = (resource.group, resource.binding);
    let (element, outside, atomic, bytes) = if let Some([offset, range]) = view {
        (format!("vx_descriptor_bank[{}u + byte / 4u]", offset / 4),
            format!("byte > {range}u || bits / 8u > {range}u - byte"), atomic_bank, format!("{range}u"))
    } else {
        let length = if let Some(count) = resource.workgroup_words {
            writeln!(wgsl, "var<workgroup> vx_b{id}: array<{word}, {count}>;").unwrap();
            format!("{count}u")
        } else {
            writeln!(wgsl, "@group({group}) @binding({binding}) var<storage, {access}> vx_b{id}: array<{word}>;").unwrap();
            format!("arrayLength(&vx_b{id})")
        };
        (format!("vx_b{id}[byte / 4u]"), format!("byte / 4u >= {length}"), resource.packed, format!("4u * {length}"))
    };
    if resource.queries_length {
        writeln!(wgsl, "fn vx_length{id}(byte: u32, stride: u32) -> u32 {{
            let range = {bytes};
            return (range - min(range, byte)) / stride;
        }}").unwrap();
    }
    if resource.read {
        let load = if atomic { format!("atomicLoad(&{element})") } else { element.clone() };
        writeln!(wgsl, "fn vx_load{id}(byte: u32, bits: u32) -> u32 {{
            if (byte == 0xffffffffu || {outside}) {{ return 0u; }}
            let word = {load};
            if (bits == 32u) {{ return word; }}
            return (word >> ((byte % 4u) * 8u)) & ((1u << bits) - 1u);
        }}").unwrap();
    }
    if resource.written && atomic {
        writeln!(wgsl, "fn vx_store{id}(byte: u32, value: u32, bits: u32) {{
            if (byte == 0xffffffffu || {outside}) {{ return; }}
            let word = &{element};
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
            if (byte == 0xffffffffu || {outside}) {{ return; }}
            {element} = value;
        }}").unwrap();
    }
}

fn translate(words: &[u32], mapping: Option<&Mapping<'_>>, immediates: Option<naga::ResourceBinding>) -> Result<String> {
    if words.first() != Some(&0x07230203) || words.len() > 65_536 { return Err("invalid or oversized SPIR-V module".into()); }
    let insts = instructions(words).collect::<Result<Vec<_>>>()?;
    let mut module = Module::parse(&insts, mapping.map(|mapping| mapping.immediates).or(immediates))?;
    if let Some(mapping) = mapping {
        let bases: BTreeMap<_, _> = mapping.slots.chunks_exact(4)
            .filter(|slot| slot[2] != u32::MAX).map(|slot| (slot[0], slot[2])).collect();
        for (&id, resource) in &module.resources {
            if resource.workgroup_words.is_none() {
                if let Some(&base) = bases.get(&(resource.group << 16 | resource.binding)) {
                    module.bank_offsets.insert(id, base);
                }
            }
        }
    }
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
        for slot in body.module.private_pointers.keys() {
            writeln!(body.code, "var vx_slot{slot}: vec2<u32>;").unwrap();
        }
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
fn vx_offset_step(base: u32, index: u32, stride: u32) -> u32 {
    if (base == 0xffffffffu) { return base; }
    if (index >= 0x80000000u) {
        let delta = vx_offset_mul(0u - index, stride);
        return select(base - delta, 0xffffffffu, delta > base);
    }
    return vx_offset_add(base, vx_offset_mul(index, stride));
}
");
    }
    let mut views = BTreeMap::new();
    let mut atomic_bank = false;
    if let Some(mapping) = mapping {
        let slots: BTreeMap<_, _> = mapping.slots.chunks_exact(4).map(|slot| (slot[0], (slot[1], slot[2], slot[3]))).collect();
        let mut hosts = BTreeSet::new();
        for &id in &all_used {
            let resource = module.resources.get_mut(&id).ok_or("unknown mapped storage resource")?;
            if resource.workgroup_words.is_some() { continue; }
            let key = resource.group << 16 | resource.binding;
            let &(host, offset, range) = slots.get(&key).ok_or("storage resource missing from descriptor mapping")?;
            if offset != u32::MAX {
                if mapping.uniform_bank || range == 0 || offset % 4 != 0 ||
                    host != (mapping.bank.group << 16 | mapping.bank.binding) {
                    return Err("mapped compute lowering requires word-aligned storage offsets".into());
                }
                views.insert(id, [offset, range]);
                atomic_bank |= resource.written;
            } else if !hosts.insert(host) {
                return Err("mapped compute lowering has duplicate direct storage bindings".into());
            }
            resource.group = host >> 16;
            resource.binding = host & 0xffff;
        }
        if !views.is_empty() {
            let (access, element) = if atomic_bank { ("read_write", "atomic<u32>") } else { ("read", "u32") };
            writeln!(wgsl, "@group({}) @binding({}) var<storage, {access}> vx_descriptor_bank: array<{element}>;",
                mapping.bank.group, mapping.bank.binding).unwrap();
        }
    }
    for &id in &all_used { emit_resource(&mut wgsl, id, &module.resources[&id], views.get(&id).copied(), atomic_bank); }
    wgsl.push_str(&shaders);
    let entries = entries.into_iter().map(|(name, [x, y, z], used)| {
        let bank = used.iter().any(|id| views.contains_key(id));
        let mut bindings = used.into_iter().filter_map(|id| {
            let resource = &module.resources[&id];
            if resource.workgroup_words.is_some() || views.contains_key(&id) { return None; }
            let kind = if resource.written { "storage-rw" } else { "storage" };
            Some(format!("[{},{},\"{kind}\",4]", resource.group, resource.binding))
        }).collect::<Vec<_>>();
        if let Some(mapping) = mapping.filter(|_| bank) {
            let kind = if atomic_bank { "storage-rw" } else { "storage" };
            bindings.push(format!("[{},{},\"{kind}\",4]", mapping.bank.group, mapping.bank.binding));
        }
        let bindings = bindings.join(",");
        format!(r#"{{"name":{},"stage":"compute","workgroup":[{x},{y},{z}],"flat":false,"bindings":[{bindings}]}}"#, crate::quote(&name))
    }).collect::<Vec<_>>().join(",");
    Ok(format!(r#"{{"wgsl":{},"entries":[{entries}],"overrides":[],"intsamples":[],"lowering":"compute"}}"#, crate::quote(&wgsl)))
}

pub(super) fn lower(words: &[u32], mapping: Option<&Mapping<'_>>, immediates: Option<naga::ResourceBinding>) -> Result<String> {
    let blocks = mapping.filter(|m| m.raw_bank).map(|_| crate::blockarrays::buffers(words));
    translate(blocks.as_deref().unwrap_or(words), mapping, immediates).map_err(|why| format!("SPIR-V compute lowering: {why}"))
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packed_storage_rejects_an_unsupported_arithmetic_instruction() {
        let bytes = include_bytes!("../../../../../../tests/glbridge/venus_p1/spirv/int8-storage.spv");
        let mut words: Vec<_> = bytes.chunks_exact(4).map(|c| u32::from_le_bytes(c.try_into().unwrap())).collect();
        assert!(lower(&words, None, None).unwrap().contains("atomicCompareExchangeWeak"));
        let mut at = 5;
        while words[at] & 0xffff != Op::IAdd as u32 {
            at += (words[at] >> 16) as usize;
        }
        words[at] = words[at] & 0xffff0000 | Op::IAddCarry as u32;
        assert!(lower(&words, None, None).unwrap_err().contains("OpIAddCarry"));
    }
}
