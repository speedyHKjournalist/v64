//! Lower logical StorageBuffer pointers to a descriptor selector and byte
//! offset. Carry matrix layout with the pointer when needed. Ordinary SPIR-V
//! values preserve phi nodes, function calls and loops before Naga translation.

use spirv::{
    Capability as Cap, Decoration,
    Op::{self, *},
    StorageClass,
};
use std::{
    borrow::Cow,
    collections::{BTreeMap, BTreeSet},
    string::String,
};

use super::float_controls2::emit;

type Id = u32;
type Result<T> = std::result::Result<T, String>;

pub(super) struct PackedBank {
    pub views: BTreeMap<u32, [u32; 2]>,
    pub anchor: Option<u32>,
    pub used: BTreeSet<u32>,
}

#[derive(Clone, Copy)]
struct Inst<'a>(Op, &'a [u32], &'a [u32]);

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Access {
    Load,
    Store,
    Length { offset: u32, stride: u32 },
    Atomic { op: Op, scope: Id, semantics: Id, unequal: Option<Id> },
}

impl Access {
    fn returns_value(self) -> bool {
        !matches!(self, Self::Store | Self::Atomic { op: AtomicStore, .. })
    }

    fn value_operands(self) -> usize {
        match self {
            Self::Load | Self::Length { .. } | Self::Atomic { op: AtomicLoad | AtomicIIncrement | AtomicIDecrement, .. } => 0,
            Self::Atomic { op: AtomicCompareExchange, .. } => 2,
            _ => 1,
        }
    }
}

fn instructions(words: &[u32]) -> Result<Vec<Inst<'_>>> {
    let mut rest = words.get(5..).ok_or("missing SPIR-V header")?;
    let mut result = Vec::new();
    while let Some(&header) = rest.first() {
        let length = (header >> 16) as usize;
        if length == 0 || length > rest.len() {
            return Err("invalid SPIR-V pointer instruction".into());
        }
        let (raw, tail) = rest.split_at(length);
        let op = Op::from_u32(header & 0xffff).ok_or("unknown SPIR-V pointer instruction")?;
        result.push(Inst(op, &raw[1..], raw));
        rest = tail;
    }
    Ok(result)
}

fn logical_pointers(capability: u32) -> bool {
    matches!(
        Cap::from_u32(capability),
        Some(Cap::VariablePointers | Cap::VariablePointersStorageBuffer)
    )
}

fn extension_is(words: &[u32], name: &[u8]) -> bool {
    words.iter().flat_map(|word| word.to_le_bytes()).take_while(|&byte| byte != 0).eq(name.iter().copied())
}

struct Shader<'a> {
    types: BTreeMap<Id, (Op, &'a [u32])>,
    value_types: BTreeMap<Id, Id>,
    pointers: BTreeMap<Id, Id>,
    strides: BTreeMap<Id, u32>,
    offsets: BTreeMap<(Id, u32), u32>,
    matrix_strides: BTreeMap<(Id, u32), u32>,
    row_major: BTreeSet<(Id, u32)>,
    literals: BTreeMap<Id, u32>,
    buffers: BTreeMap<Id, Id>,
    packed: BTreeMap<Id, [u32; 2]>,
    read_only: BTreeSet<Id>,
    write_only: BTreeSet<Id>,
    origins: BTreeMap<Id, BTreeSet<Id>>,
    next: Id,
    uint: Id,
    boolean: Id,
    void: Id,
    word_pointer: Id,
    constants: BTreeMap<u32, Id>,
    declarations: Vec<u32>,
    annotations: Vec<u32>,
    helpers: Vec<u32>,
    half: Option<(Id, Id)>,
    accessors: BTreeMap<(Id, Access, Vec<Id>), Id>,
}

impl Shader<'_> {
    fn fresh(&mut self) -> Id {
        let id = self.next;
        self.next += 1;
        id
    }

    fn constant(&mut self, value: u32) -> Id {
        if let Some(&id) = self.constants.get(&value) {
            return id;
        }
        let id = self.fresh();
        emit(&mut self.declarations, Constant, &[self.uint, id, value]);
        self.constants.insert(value, id);
        id
    }

    fn inst(&mut self, out: &mut Vec<u32>, op: Op, ty: Id, args: &[Id]) -> Id {
        let id = self.fresh();
        let mut words = vec![ty, id];
        words.extend_from_slice(args);
        emit(out, op, &words);
        id
    }

    fn pair(&mut self, out: &mut Vec<u32>, value: Id) -> [Id; 2] {
        [
            self.inst(out, CompositeExtract, self.uint, &[value, 0]),
            self.inst(out, CompositeExtract, self.uint, &[value, 1]),
        ]
    }

    // Keep descriptor-relative bounds for loads and stores. Comparisons
    // must recognize the same physical byte through different descriptors.
    fn address(&mut self, out: &mut Vec<u32>, value: Id) -> [Id; 2] {
        let [selector, offset] = self.pair(out, value);
        let mut address = [selector, offset];
        let views: Vec<_> = self.packed.iter()
            .filter(|(id, _)| self.origins.get(&value).is_none_or(|roots| roots.contains(*id)))
            .map(|(&id, &[base, _])| (id, base)).collect();
        for (id, base) in views {
            let root = self.constant(id);
            let zero = self.constant(0);
            let base = self.constant(base);
            let selected = self.inst(out, IEqual, self.boolean, &[selector, root]);
            let byte = self.inst(out, IAdd, self.uint, &[offset, base]);
            address[0] = self.inst(out, Select, self.uint, &[selected, zero, address[0]]);
            address[1] = self.inst(out, Select, self.uint, &[selected, byte, address[1]]);
        }
        address
    }

    fn pointer(&self, value: Id) -> Option<Id> {
        self.pointers.get(self.value_types.get(&value)?).copied()
    }

    fn member_matrix(&self, member: (Id, u32)) -> Option<(u32, bool)> {
        self.matrix_strides.get(&member).map(|&stride| (stride, self.row_major.contains(&member)))
    }

    // Pointers in these modules carry MatrixStride and RowMajor through SSA.
    // A pointer to a column carries its component stride in the same slot.
    fn pointer_layout(&mut self, out: &mut Vec<u32>, value: Id) -> Option<[Id; 2]> {
        (!self.matrix_strides.is_empty()).then(|| [
            self.inst(out, CompositeExtract, self.uint, &[value, 2]),
            self.inst(out, CompositeExtract, self.uint, &[value, 3]),
        ])
    }

    fn layout_constants(&mut self, layout: Option<(u32, bool)>) -> Option<[Id; 2]> {
        (!self.matrix_strides.is_empty()).then(|| {
            let (stride, row_major) = layout.unwrap_or((0, false));
            [self.constant(stride), self.constant(row_major.into())]
        })
    }

    fn pointer_type(&self, out: &mut Vec<u32>, id: Id) {
        let mut fields = vec![id, self.uint, self.uint];
        if !self.matrix_strides.is_empty() { fields.extend([self.uint; 2]); }
        emit(out, TypeStruct, &fields);
    }

    fn matrix_axes(&mut self, out: &mut Vec<u32>, column: Id, layout: Option<[Id; 2]>) -> Result<[Id; 2]> {
        let [stride, row_major] = layout.ok_or("missing storage matrix layout")?;
        let Some((TypeVector, [scalar, _])) = self.types.get(&column) else { return Err("invalid storage matrix column".into()); };
        let bytes = self.constant(self.scalar_bytes(*scalar)?);
        let zero = self.constant(0);
        let transposed = self.inst(out, INotEqual, self.boolean, &[row_major, zero]);
        Ok([
            self.inst(out, Select, self.uint, &[transposed, bytes, stride]),
            self.inst(out, Select, self.uint, &[transposed, stride, bytes]),
        ])
    }

    fn vector_stride(&mut self, out: &mut Vec<u32>, scalar: Id, layout: Option<[Id; 2]>) -> Result<Id> {
        let bytes = self.constant(self.scalar_bytes(scalar)?);
        Ok(if let Some([stride, _]) = layout {
            let zero = self.constant(0);
            let ordinary = self.inst(out, IEqual, self.boolean, &[stride, zero]);
            self.inst(out, Select, self.uint, &[ordinary, bytes, stride])
        } else { bytes })
    }

    fn unsigned_index(&mut self, out: &mut Vec<u32>, value: Id) -> Result<Id> {
        let ty = self
            .value_types
            .get(&value)
            .ok_or("missing pointer index type")?;
        match self.types.get(ty) {
            Some((TypeInt, [8 | 16, signed])) => {
                let op = if *signed == 0 { UConvert } else { SConvert };
                Ok(self.inst(out, op, self.uint, &[value]))
            },
            Some((TypeInt, [32, _])) => Ok(if *ty == self.uint { value } else { self.inst(out, Bitcast, self.uint, &[value]) }),
            _ => Err("pointer index must be an 8, 16 or 32-bit integer".into()),
        }
    }

    fn chain(
        &mut self,
        out: &mut Vec<u32>,
        result: Id,
        ty: Id,
        base: Id,
        element: Option<Id>,
        indexes: &[Id],
    ) -> Result<()> {
        let mut pointee = self
            .pointer(base)
            .ok_or("storage access needs a storage pointer")?;
        let mut matrix = self.pointer_layout(out, base);
        let [root, mut offset] = self.pair(out, base);
        if let Some(index) = element {
            let base_type = self.value_types[&base];
            let stride = *self
                .strides
                .get(&base_type)
                .ok_or("storage pointer without ArrayStride")?;
            let index = self.unsigned_index(out, index)?;
            let stride = self.constant(stride);
            let delta = self.inst(out, IMul, self.uint, &[index, stride]);
            offset = self.inst(out, IAdd, self.uint, &[offset, delta]);
        }
        for &index in indexes {
            let &(kind, words) = self.types.get(&pointee).ok_or("unknown storage pointee")?;
            let (next, delta) = match (kind, words) {
                (TypeStruct, members) => {
                    let member = *self
                        .literals
                        .get(&index)
                        .ok_or("dynamic storage struct member")?;
                    let next = *members
                        .get(member as usize)
                        .ok_or("storage struct member out of bounds")?;
                    let bytes = *self
                        .offsets
                        .get(&(pointee, member))
                        .ok_or("missing storage member offset")?;
                    matrix = self.layout_constants(self.member_matrix((pointee, member)));
                    (next, self.constant(bytes))
                },
                (TypeArray | TypeRuntimeArray | TypeVector | TypeMatrix, [next, ..]) => {
                    let stride = match kind {
                        TypeMatrix => {
                            let [column, row] = self.matrix_axes(out, *next, matrix)?;
                            matrix = Some([row, self.constant(0)]);
                            column
                        },
                        TypeVector => {
                            let stride = self.vector_stride(out, *next, matrix)?;
                            matrix = self.layout_constants(None);
                            stride
                        },
                        _ => self.constant(*self.strides.get(&pointee).ok_or("missing storage array stride")?),
                    };
                    let index = self.unsigned_index(out, index)?;
                    (*next, self.inst(out, IMul, self.uint, &[index, stride]))
                },
                _ => return Err("unsupported storage pointer layout".into()),
            };
            offset = self.inst(out, IAdd, self.uint, &[offset, delta]);
            pointee = next;
        }
        if self.pointers.get(&ty) != Some(&pointee) {
            return Err("storage pointer access type mismatch".into());
        }
        let mut components = vec![ty, result, root, offset];
        components.extend(matrix.into_iter().flatten());
        emit(out, CompositeConstruct, &components);
        Ok(())
    }

    fn scalar_bytes(&self, ty: Id) -> Result<u32> {
        match self.types.get(&ty) {
            Some((TypeInt, [bits @ (8 | 16 | 32), _])) => Ok(bits / 8),
            Some((TypeFloat, [16])) if self.half.is_some() => Ok(2),
            Some((TypeFloat, [32])) => Ok(4),
            _ => Err("unsupported storage pointer scalar type".into()),
        }
    }

    fn value_access(&mut self, out: &mut Vec<u32>, ty: Id, pointer: Id, store: Option<Id>) -> Result<Option<Id>> {
        let pair = self.pair(out, pointer);
        let mut budget = 1024;
        let matrix = self.pointer_layout(out, pointer);
        self.access_value_at(out, ty, pointer, pair, matrix, store, &mut budget)
    }

    fn access_value_at(&mut self, out: &mut Vec<u32>, ty: Id, pointer: Id, [root, offset]: [Id; 2],
        matrix: Option<[Id; 2]>, store: Option<Id>, budget: &mut usize) -> Result<Option<Id>> {
        *budget = budget.checked_sub(1).ok_or("storage composite copy is too large")?;
        let fields = match self.types.get(&ty) {
            Some((TypeStruct, fields)) => fields.iter().enumerate().map(|(index, &field)| {
                let member = (ty, index as u32);
                let offset = self.offsets.get(&member).ok_or("missing composite member offset")?;
                Ok((*offset, field, Some(member)))
            }).collect::<Result<Vec<_>>>()?,
            Some((TypeArray, [element, count])) => {
                let count = *self.literals.get(count).ok_or("storage array length is not specialized")?;
                if count as usize > *budget { return Err("storage composite array is too large".into()); }
                let stride = *self.strides.get(&ty).ok_or("missing storage composite array stride")?;
                (0..count).map(|index| {
                    Ok((index.checked_mul(stride).ok_or("storage composite array offset overflow")?, *element, None))
                }).collect::<Result<Vec<_>>>()?
            },
            Some((TypeMatrix, [column, columns])) => {
                let (column, columns) = (*column, *columns);
                let [column_stride, row_stride] = self.matrix_axes(out, column, matrix)?;
                let column_layout = Some([row_stride, self.constant(0)]);
                let mut values = Vec::new();
                for c in 0..columns {
                    let input = store.map(|value| self.inst(out, CompositeExtract, column, &[value, c]));
                    let c = self.constant(c);
                    let delta = self.inst(out, IMul, self.uint, &[c, column_stride]);
                    let address = self.inst(out, IAdd, self.uint, &[offset, delta]);
                    values.extend(self.access_value_at(out, column, pointer, [root, address], column_layout, input, budget)?);
                }
                return Ok(store.is_none().then(|| self.inst(out, CompositeConstruct, ty, &values)));
            },
            _ => {
                let access = self.accessor(ty, if store.is_some() { Access::Store } else { Access::Load }, pointer)?;
                let mut args = vec![access, root, offset];
                if let (Some(layout), Some((TypeVector, [scalar, _]))) = (matrix, self.types.get(&ty)) {
                    args.push(self.vector_stride(out, *scalar, Some(layout))?);
                }
                args.extend(store);
                let result = self.inst(out, FunctionCall, if store.is_some() { self.void } else { ty }, &args);
                return Ok(store.is_none().then_some(result));
            },
        };
        let mut values = Vec::new();
        for (index, (delta, field, member)) in fields.into_iter().enumerate() {
            let delta = self.constant(delta);
            let field_offset = self.inst(out, IAdd, self.uint, &[offset, delta]);
            let component = store.map(|value| self.inst(out, CompositeExtract, field, &[value, index as u32]));
            let layout = member.map_or(matrix, |member| self.layout_constants(self.member_matrix(member)));
            values.extend(self.access_value_at(out, field, pointer, [root, field_offset], layout, component, budget)?);
        }
        Ok(store.is_none().then(|| self.inst(out, CompositeConstruct, ty, &values)))
    }

    fn runtime_length(&self, pointer: Id, member: u32) -> Result<Access> {
        let structure = self.pointer(pointer).ok_or("missing array length pointer type")?;
        let Some((TypeStruct, fields)) = self.types.get(&structure) else {
            return Err("array length requires a structure pointer".into());
        };
        let array = fields.get(member as usize).ok_or("invalid array length member")?;
        if !matches!(self.types.get(array), Some((TypeRuntimeArray, _))) {
            return Err("array length requires a runtime array".into());
        }
        let offset = *self.offsets.get(&(structure, member)).ok_or("missing array length member offset")?;
        let stride = *self.strides.get(array).filter(|&&stride| stride != 0).ok_or("missing runtime array stride")?;
        Ok(Access::Length { offset, stride })
    }

    fn accessor(&mut self, ty: Id, access: Access, pointer: Id) -> Result<Id> {
        let returns_value = access.returns_value();
        let operands = access.value_operands();
        let roots: Vec<_> = self
            .buffers
            .keys()
            .copied()
            .filter(|root| {
                self.origins
                    .get(&pointer)
                    .is_none_or(|known| known.contains(root))
                    && match access {
                        Access::Store => !self.read_only.contains(root),
                        Access::Load => !self.write_only.contains(root),
                        Access::Length { .. } => true,
                        Access::Atomic { op: AtomicLoad, .. } => !self.write_only.contains(root),
                        Access::Atomic { op: AtomicStore, .. } => !self.read_only.contains(root),
                        Access::Atomic { .. } => !self.read_only.contains(root) && !self.write_only.contains(root),
                    }
            })
            .collect();
        if roots.is_empty() {
            return Err("storage pointer has no accessible descriptor".into());
        }
        let key = (ty, access, roots);
        if let Some(&id) = self.accessors.get(&key) {
            return Ok(id);
        }
        let (scalar, count) = match self.types.get(&ty) {
            Some((TypeVector, [scalar, count])) => (*scalar, *count),
            _ => (ty, 1),
        };
        let scalar_bytes = self.scalar_bytes(scalar)?;
        let strided = count > 1 && !self.matrix_strides.is_empty();
        let result_type = if returns_value { ty } else { self.void };
        let signature = self.fresh();
        let mut signature_words = vec![signature, result_type, self.uint, self.uint];
        if strided { signature_words.push(self.uint); }
        signature_words.extend((0..operands).map(|_| ty));
        emit(&mut self.declarations, TypeFunction, &signature_words);
        let function = self.fresh();
        let selector = self.fresh();
        let offset = self.fresh();
        let component_stride = strided.then(|| self.fresh());
        let values: Vec<_> = (0..operands).map(|_| self.fresh()).collect();
        let value = values.first().copied();
        let entry = self.fresh();
        let merge = self.fresh();
        let default = self.fresh();
        let zero = self.constant(0);
        let two = self.constant(2);
        let mut code = Vec::new();
        emit(&mut code, Function, &[result_type, function, 0, signature]);
        emit(&mut code, FunctionParameter, &[self.uint, selector]);
        emit(&mut code, FunctionParameter, &[self.uint, offset]);
        if let Some(stride) = component_stride { emit(&mut code, FunctionParameter, &[self.uint, stride]); }
        for &value in &values {
            emit(&mut code, FunctionParameter, &[ty, value]);
        }
        emit(&mut code, Label, &[entry]);
        let labels: Vec<_> = key.2.iter().map(|_| self.fresh()).collect();
        let mut choices = vec![selector, default];
        for (&root, &label) in key.2.iter().zip(&labels) {
            choices.extend([root, label]);
        }
        emit(&mut code, SelectionMerge, &[merge, 0]);
        emit(&mut code, Switch, &choices);
        let mut incoming = vec![ty, self.fresh()];
        for (&root, &label) in key.2.iter().zip(&labels) {
            let buffer = self.buffers[&root];
            let packed = self.packed.get(&root).copied();
            emit(&mut code, Label, &[label]);
            if let Access::Length { offset: member, stride } = access {
                let bytes = if let Some([_, range]) = packed { self.constant(range) } else {
                    let words = self.inst(&mut code, ArrayLength, self.uint, &[buffer, 0]);
                    self.inst(&mut code, ShiftLeftLogical, self.uint, &[words, two])
                };
                let member = self.constant(member);
                let stride = self.constant(stride);
                let tail_start = self.inst(&mut code, IAdd, self.uint, &[offset, member]);
                let within = self.inst(&mut code, ULessThan, self.boolean, &[tail_start, bytes]);
                let valid_start = self.inst(&mut code, Select, self.uint, &[within, tail_start, bytes]);
                let available = self.inst(&mut code, ISub, self.uint, &[bytes, valid_start]);
                let length = self.inst(&mut code, UDiv, ty, &[available, stride]);
                incoming.extend([length, label]);
                emit(&mut code, Branch, &[merge]);
                continue;
            }
            let mut access_label = label;
            let checked = if let Some([_, bytes]) = packed {
                let within = if let Some(stride) = component_stride {
                    let lanes = self.constant(count - 1);
                    let bytes_per_lane = self.constant(scalar_bytes);
                    let last_lane = self.inst(&mut code, IMul, self.uint, &[stride, lanes]);
                    let span = self.inst(&mut code, IAdd, self.uint, &[last_lane, bytes_per_lane]);
                    let bytes = self.constant(bytes);
                    let fits = self.inst(&mut code, ULessThanEqual, self.boolean, &[span, bytes]);
                    let last = self.inst(&mut code, ISub, self.uint, &[bytes, span]);
                    let offset_fits = self.inst(&mut code, ULessThanEqual, self.boolean, &[offset, last]);
                    self.inst(&mut code, LogicalAnd, self.boolean, &[fits, offset_fits])
                } else if let Some(last) = bytes.checked_sub(scalar_bytes * count) {
                    let last = self.constant(last);
                    self.inst(&mut code, ULessThanEqual, self.boolean, &[offset, last])
                } else { self.inst(&mut code, INotEqual, self.boolean, &[zero, zero]) };
                access_label = self.fresh();
                let end = self.fresh();
                emit(&mut code, SelectionMerge, &[end, 0]);
                emit(&mut code, BranchConditional, &[within, access_label, end]);
                emit(&mut code, Label, &[access_label]);
                Some(end)
            } else { None };
            let base = self.constant(packed.map_or(0, |[base, _]| base));
            let physical = if packed.is_some() { self.inst(&mut code, IAdd, self.uint, &[offset, base]) } else { offset };
            let mut elements = Vec::new();
            for lane in 0..count {
                let delta = if let Some(stride) = component_stride {
                    let lane = self.constant(lane);
                    self.inst(&mut code, IMul, self.uint, &[stride, lane])
                } else { self.constant(lane * scalar_bytes) };
                let byte = self.inst(&mut code, IAdd, self.uint, &[physical, delta]);
                let index = self.inst(&mut code, ShiftRightLogical, self.uint, &[byte, two]);
                let member = self.inst(
                    &mut code,
                    AccessChain,
                    self.word_pointer,
                    &[buffer, zero, index],
                );
                if let Access::Atomic { op, scope, semantics, unequal } = access {
                    let mut args = vec![member, scope, semantics];
                    args.extend(unequal);
                    for &value in &values {
                        let bits = if ty == self.uint { value } else { self.inst(&mut code, Bitcast, self.uint, &[value]) };
                        args.push(bits);
                    }
                    if returns_value {
                        let bits = self.inst(&mut code, op, self.uint, &args);
                        elements.push(if ty == self.uint { bits } else { self.inst(&mut code, Bitcast, ty, &[bits]) });
                    } else {
                        emit(&mut code, op, &args);
                    }
                    continue;
                }
                if scalar_bytes < 4 {
                    let half = self.half.filter(|_| matches!(self.types.get(&scalar), Some((TypeFloat, [16]))));
                    let three = self.constant(3);
                    let eight = self.constant(8);
                    let mask = self.constant((1 << (8 * scalar_bytes)) - 1);
                    let shift = self.inst(&mut code, BitwiseAnd, self.uint, &[byte, three]);
                    let shift = self.inst(&mut code, IMul, self.uint, &[shift, eight]);
                    if let Some(value) = value {
                        let value = if count == 1 { value } else {
                            self.inst(&mut code, CompositeExtract, scalar, &[value, lane])
                        };
                        let bits = if let Some((encode, _)) = half {
                            self.inst(&mut code, FunctionCall, self.uint, &[encode, value])
                        } else { self.inst(&mut code, UConvert, self.uint, &[value]) };
                        let field = self.inst(&mut code, ShiftLeftLogical, self.uint, &[bits, shift]);
                        let mask = self.inst(&mut code, ShiftLeftLogical, self.uint, &[mask, shift]);
                        let keep = self.inst(&mut code, Not, self.uint, &[mask]);
                        let device = self.constant(1);
                        // Masked atomics preserve adjacent, independently accessed narrow fields.
                        self.inst(&mut code, AtomicAnd, self.uint, &[member, device, zero, keep]);
                        self.inst(&mut code, AtomicOr, self.uint, &[member, device, zero, field]);
                    } else {
                        let bits = self.inst(&mut code, Load, self.uint, &[member]);
                        let bits = self.inst(&mut code, ShiftRightLogical, self.uint, &[bits, shift]);
                        elements.push(if let Some((_, decode)) = half {
                            self.inst(&mut code, FunctionCall, scalar, &[decode, bits])
                        } else { self.inst(&mut code, UConvert, scalar, &[bits]) });
                    }
                    continue;
                }
                if let Some(value) = value {
                    let value = if count == 1 {
                        value
                    } else {
                        self.inst(&mut code, CompositeExtract, scalar, &[value, lane])
                    };
                    let bits = if scalar == self.uint {
                        value
                    } else {
                        self.inst(&mut code, Bitcast, self.uint, &[value])
                    };
                    emit(&mut code, Store, &[member, bits]);
                } else {
                    let bits = self.inst(&mut code, Load, self.uint, &[member]);
                    elements.push(if scalar == self.uint {
                        bits
                    } else {
                        self.inst(&mut code, Bitcast, scalar, &[bits])
                    });
                }
            }
            let loaded = if returns_value {
                let loaded = if count == 1 {
                    elements[0]
                } else {
                    self.inst(&mut code, CompositeConstruct, ty, &elements)
                };
                Some(loaded)
            } else { None };
            if let Some(end) = checked {
                emit(&mut code, Branch, &[end]);
                emit(&mut code, Label, &[end]);
                if let Some(loaded) = loaded {
                    let null = self.fresh();
                    emit(&mut self.declarations, ConstantNull, &[ty, null]);
                    let value = self.inst(&mut code, Phi, ty, &[loaded, access_label, null, label]);
                    incoming.extend([value, end]);
                }
            } else if let Some(loaded) = loaded {
                incoming.extend([loaded, label]);
            }
            emit(&mut code, Branch, &[merge]);
        }
        emit(&mut code, Label, &[default]);
        if returns_value {
            let null = self.fresh();
            emit(&mut self.declarations, ConstantNull, &[ty, null]);
            incoming.extend([null, default]);
        }
        emit(&mut code, Branch, &[merge]);
        emit(&mut code, Label, &[merge]);
        if returns_value {
            emit(&mut code, Phi, &incoming);
            emit(&mut code, ReturnValue, &[incoming[1]]);
        } else {
            emit(&mut code, Return, &[]);
        }
        emit(&mut code, FunctionEnd, &[]);
        self.helpers.extend(code);
        self.accessors.insert(key, function);
        Ok(function)
    }
}

fn storage_origins(
    instructions: &[Inst<'_>],
    buffers: &BTreeMap<Id, Id>,
    pointers: &BTreeMap<Id, Id>,
    value_types: &BTreeMap<Id, Id>,
) -> BTreeMap<Id, BTreeSet<Id>> {
    // Record aliases through SSA and calls. Pointer-valued memory is handled
    // conservatively by the accessor since it cannot be tracked here.
    let mut origins: BTreeMap<Id, BTreeSet<Id>> = buffers
        .keys()
        .map(|&id| (id, BTreeSet::from([id])))
        .collect();
    let mut edges: Vec<(Id, Id)> = Vec::new();
    let mut parameters = BTreeMap::<Id, Vec<Id>>::new();
    let mut calls = Vec::new();
    let mut function = 0;
    for &Inst(op, words, _) in instructions {
        match (op, words) {
            (Function, [_, id, ..]) => function = *id,
            (FunctionParameter, [_, id]) => parameters.entry(function).or_default().push(*id),
            (FunctionCall, [_, id, callee, args @ ..]) => calls.push((*id, *callee, args)),
            (ReturnValue, [id]) => edges.push((function, *id)),
            (Load | Undef, [ty, id, ..]) if pointers.contains_key(ty) => {
                origins.insert(*id, buffers.keys().copied().collect());
            },
            (
                AccessChain
                | InBoundsAccessChain
                | PtrAccessChain
                | InBoundsPtrAccessChain
                | CopyObject
                | CopyLogical,
                [_, id, base, ..],
            ) => edges.push((*id, *base)),
            (Select, [_, id, _, yes, no]) => edges.extend([(*id, *yes), (*id, *no)]),
            (Phi, [_, id, choices @ ..]) => {
                edges.extend(choices.chunks_exact(2).map(|pair| (*id, pair[0])))
            },
            (op, [ty, id, ..])
                if !matches!(op, Variable | ConstantNull)
                    && pointers.contains_key(ty)
                    && value_types.get(id) == Some(ty) =>
            {
                origins.insert(*id, buffers.keys().copied().collect());
            },
            _ => (),
        }
    }
    for (id, callee, args) in calls {
        edges.push((id, callee));
        if let Some(params) = parameters.get(&callee) {
            edges.extend(params.iter().copied().zip(args.iter().copied()));
        }
    }
    loop {
        let mut changed = false;
        for &(target, input) in &edges {
            if let Some(set) = origins.get(&input).cloned() {
                let dst = origins.entry(target).or_default();
                let prior = dst.len();
                dst.extend(set);
                changed |= dst.len() != prior;
            }
        }
        if !changed {
            break;
        }
    }
    origins
}

pub(super) fn lower<'a>(words: &'a [u32], mut bank: Option<&mut PackedBank>, immediates: naga::ResourceBinding, scalar_layout: bool,
    half: Option<&super::float_controls2::HalfBitcasts>) -> Result<Cow<'a, [u32]>> {
    let capabilities = words.get(5..).unwrap_or_default()
        .chunks_exact(2)
        .take_while(|pair| pair[0] == ((2 << 16) | Capability as u32));
    let variable_pointers = capabilities.clone().any(|pair| logical_pointers(pair[1]));
    let narrow_storage = capabilities.clone().any(|pair| matches!(Cap::from_u32(pair[1]),
        Some(Cap::StorageBuffer8BitAccess | Cap::StorageBuffer16BitAccess |
            Cap::UniformAndStorageBuffer8BitAccess | Cap::UniformAndStorageBuffer16BitAccess |
            Cap::StoragePushConstant8 | Cap::StoragePushConstant16)));
    if !scalar_layout && !variable_pointers && !narrow_storage && bank.is_none() {
        return Ok(Cow::Borrowed(words));
    }
    let instructions = instructions(words)?;
    let storage = StorageClass::StorageBuffer as u32;
    let mut types = BTreeMap::new();
    let mut pointers = BTreeMap::new();
    let mut buffers = BTreeMap::new();
    let mut next = words[3];
    let mut strides = BTreeMap::new();
    let mut offsets = BTreeMap::new();
    let mut matrix_strides = BTreeMap::new();
    let mut row_major = BTreeSet::new();
    let mut literals = BTreeMap::new();
    let mut read_only = BTreeSet::new();
    let mut write_only = BTreeSet::new();
    let mut narrow_types = BTreeSet::new();
    let mut has_narrow_storage = false;
    let mut legacy_blocks = BTreeSet::new();
    let mut uniform_blocks = BTreeSet::new();
    let mut uniform_buffers = BTreeSet::new();
    let mut push_buffers = BTreeSet::new();
    let mut legacy_values = BTreeMap::new();
    let mut packed = BTreeMap::new();
    let mut bank_root = None;
    let mut slots = if bank.is_some() {
        let mut coordinates = BTreeMap::<Id, [u32; 2]>::new();
        for &Inst(op, args, _) in &instructions {
            if let (Decorate, [var, kind, value]) = (op, args) {
                match Decoration::from_u32(*kind) {
                    Some(Decoration::DescriptorSet) => coordinates.entry(*var).or_default()[0] = *value,
                    Some(Decoration::Binding) => coordinates.entry(*var).or_default()[1] = *value,
                    _ => (),
                }
            }
        }
        coordinates.into_iter().map(|(var, [group, binding])| (var, group << 16 | crate::wgsl_binding(binding))).collect()
    } else { BTreeMap::new() };
    if bank.is_some() {
        let push_key = immediates.group << 16 | immediates.binding;
        for &Inst(op, args, _) in &instructions {
            if let (Variable, [_, id, class]) = (op, args) {
                if *class == StorageClass::PushConstant as u32 { slots.insert(*id, push_key); }
            }
        }
    }
    let packed_keys: BTreeSet<_> = bank.as_ref().into_iter().flat_map(|bank| bank.views.keys().copied()).collect();
    let mut replace = |var: Id, index: Id| {
        if let Some(key) = slots.get(&var) {
            if let Some(bank) = bank.as_deref_mut() {
                if let Some(&view) = bank.views.get(key) {
                    bank.used.insert(*key);
                    packed.insert(var, view);
                    let (root, buffer) = *bank_root.get_or_insert((var, index));
                    if root == var { bank.anchor = Some(*key); }
                    return buffer;
                }
            }
        }
        index
    };
    for &Inst(op, args, _) in &instructions {
        if (TypeVoid as u32..=TypeForwardPointer as u32).contains(&(op as u32)) {
            if let [id, operands @ ..] = args {
                types.insert(*id, (op, operands));
            }
        }
        match (op, args) {
            (TypeFloat, [id, 16]) if half.is_some_and(|h| h.raw_bits) && (variable_pointers || !packed_keys.is_empty()) => {
                narrow_types.insert(*id);
            },
            (TypeInt, [id, 8 | 16, _]) => { narrow_types.insert(*id); },
            (TypeVector | TypeMatrix | TypeArray | TypeRuntimeArray, [id, element, ..]) if narrow_types.contains(element) => {
                narrow_types.insert(*id);
            },
            (TypeStruct, [id, members @ ..]) if members.iter().any(|ty| narrow_types.contains(ty)) => {
                narrow_types.insert(*id);
            },
            (TypePointer, [id, class, pointee]) if *class == storage => {
                pointers.insert(*id, *pointee);
            },
            (Variable, [ty, id, class]) if *class == storage => {
                buffers.insert(*id, replace(*id, next));
                next += 1;
                has_narrow_storage |= pointers.get(ty).is_some_and(|pointee| narrow_types.contains(pointee));
            },
            (Decorate, [id, dec]) if *dec == Decoration::BufferBlock as u32 => {
                legacy_blocks.insert(*id);
            },
            (Decorate, [id, dec]) if *dec == Decoration::Block as u32 => {
                uniform_blocks.insert(*id);
            },
            (Variable, [ty, id, class]) if (*class == StorageClass::Uniform as u32 || *class == StorageClass::PushConstant as u32) &&
                matches!(types.get(ty), Some((TypePointer, [_, block])) if uniform_blocks.contains(block) &&
                    (scalar_layout || narrow_types.contains(block) || slots.get(id).is_some_and(|key| packed_keys.contains(key)))) =>
            {
                buffers.insert(*id, replace(*id, next));
                next += 1;
                legacy_values.insert(*id, *ty);
                uniform_buffers.insert(*id);
                if *class == StorageClass::PushConstant as u32 { push_buffers.insert(*id); }
                read_only.insert(*id);
                has_narrow_storage |= matches!(types.get(ty), Some((TypePointer, [_, block])) if narrow_types.contains(block));
            },
            (Variable, [ty, id, class]) if *class == StorageClass::Uniform as u32 &&
                matches!(types.get(ty), Some((TypePointer, [_, block])) if legacy_blocks.contains(block) &&
                    (scalar_layout || narrow_types.contains(block) || slots.contains_key(id))) =>
            {
                buffers.insert(*id, replace(*id, next));
                next += 1;
                legacy_values.insert(*id, *ty);
                has_narrow_storage |= matches!(types.get(ty), Some((TypePointer, [_, block])) if narrow_types.contains(block));
            },
            (AccessChain | InBoundsAccessChain | CopyObject, [ty, id, source, ..]) if legacy_values.contains_key(source) => {
                legacy_values.insert(*id, *ty);
            },
            (Decorate, [id, dec, stride]) if *dec == Decoration::ArrayStride as u32 => {
                strides.insert(*id, *stride);
            },
            (MemberDecorate, [id, member, dec, offset]) if *dec == Decoration::Offset as u32 => {
                offsets.insert((*id, *member), *offset);
            },
            (MemberDecorate, [id, member, dec, stride]) if *dec == Decoration::MatrixStride as u32 => {
                matrix_strides.insert((*id, *member), *stride);
            },
            (MemberDecorate, [id, member, dec]) if *dec == Decoration::RowMajor as u32 => {
                row_major.insert((*id, *member));
            },
            (Decorate, [id, dec]) if *dec == Decoration::NonWritable as u32 => {
                read_only.insert(*id);
            },
            (Decorate, [id, dec]) if *dec == Decoration::NonReadable as u32 => {
                write_only.insert(*id);
            },
            (Constant, [ty, id, value]) if matches!(types.get(ty), Some((TypeInt, [8 | 16 | 32, _]))) => {
                literals.insert(*id, *value);
            },
            _ => (),
        }
    }
    if !scalar_layout && !variable_pointers && !has_narrow_storage && packed.is_empty() { return Ok(Cow::Borrowed(words)); }
    // Stages sharing a program may declare VariablePointersStorageBuffer
    // even when only a different stage accesses storage.
    if buffers.is_empty() && variable_pointers && pointers.is_empty() && !scalar_layout && bank.is_none() {
        let mut stripped = words[..5].to_vec();
        for Inst(op, args, original) in instructions {
            match (op, args) {
                (Capability, [cap]) if logical_pointers(*cap) => (),
                (Extension, name) if extension_is(name, b"SPV_KHR_variable_pointers") => (),
                _ => stripped.extend_from_slice(original),
            }
        }
        return Ok(Cow::Owned(stripped));
    }
    if buffers.is_empty() {
        return Err("graphics variable pointers need StorageBuffer objects".into());
    }
    let mut value_types: BTreeMap<_, _> = instructions
        .iter()
        .filter_map(|&Inst(op, args, _)| match args {
            [ty, id, ..]
                // A type declaration starts with its own ID, not a
                // result type. Its width or storage class can equal a
                // previously defined value ID (e.g. OpTypeFloat 32).
                if types.contains_key(ty)
                    && !(TypeVoid as u32..=TypeForwardPointer as u32).contains(&(op as u32))
                    && !matches!(
                        op,
                        Name | MemberName
                            | Decorate
                            | MemberDecorate
                            | DecorateId
                            | GroupDecorate
                            | GroupMemberDecorate
                    ) =>
            {
                Some((*id, *ty))
            },
            _ => None,
        })
        .collect();
    // Uniform pointers can be shared across blocks. Give only values
    // derived from a lowered block a pair type.
    let mut legacy_pairs = BTreeMap::new();
    for (&value, &ty) in &legacy_values {
        let Some((TypePointer, [_, pointee])) = types.get(&ty) else { return Err("missing legacy storage pointer".into()); };
        let pair = *legacy_pairs.entry(ty).or_insert_with(|| {
            let id = next;
            next += 1;
            pointers.insert(id, *pointee);
            id
        });
        value_types.insert(value, pair);
    }
    let origins = storage_origins(&instructions, &buffers, &pointers, &value_types);
    let mut shader = Shader {
        types,
        value_types,
        pointers,
        strides,
        offsets,
        matrix_strides,
        row_major,
        literals,
        buffers,
        packed,
        read_only,
        write_only,
        origins,
        next,
        uint: 0,
        boolean: 0,
        void: 0,
        word_pointer: 0,
        constants: BTreeMap::new(),
        declarations: Vec::new(),
        annotations: Vec::new(),
        helpers: Vec::new(),
        half: half.map(|h| (h.encode.0, h.decode.0)),
        accessors: BTreeMap::new(),
    };
    let uint = shader
        .types
        .iter()
        .find_map(|(&id, &t)| (t == (TypeInt, &[32, 0][..])).then_some(id));
    let mut early = Vec::new();
    shader.uint = uint.unwrap_or_else(|| shader.fresh());
    emit(&mut early, TypeInt, &[shader.uint, 32, 0]);
    for &pair in legacy_pairs.values() {
        shader.pointer_type(&mut early, pair);
    }
    shader.boolean = shader.types.iter()
        .find_map(|(&id, &(op, _))| (op == TypeBool).then_some(id))
        .unwrap_or_else(|| {
            let id = shader.fresh();
            emit(&mut early, TypeBool, &[id]);
            id
        });
    shader.void = shader
        .types
        .iter()
        .find_map(|(&id, &(op, _))| (op == TypeVoid).then_some(id))
        .ok_or("missing void type")?;
    let array = shader.fresh();
    let block = shader.fresh();
    let block_pointer = shader.fresh();
    shader.word_pointer = shader.fresh();
    emit(&mut early, TypeRuntimeArray, &[array, shader.uint]);
    emit(&mut early, TypeStruct, &[block, array]);
    emit(&mut early, TypePointer, &[block_pointer, storage, block]);
    emit(
        &mut early,
        TypePointer,
        &[shader.word_pointer, storage, shader.uint],
    );
    emit(
        &mut shader.annotations,
        Decorate,
        &[array, Decoration::ArrayStride as u32, 4],
    );
    emit(
        &mut shader.annotations,
        Decorate,
        &[block, Decoration::Block as u32],
    );
    emit(
        &mut shader.annotations,
        MemberDecorate,
        &[block, 0, Decoration::Offset as u32, 0],
    );
    let mut globals = Vec::new();
    let mut body = Vec::new();
    let mut types_start = None;
    let mut in_functions = false;
    for Inst(op, args, raw) in instructions {
        if let [id, ..] = args {
            if shader.types.get(id).is_some_and(|&(kind, _)| kind == op) {
                types_start.get_or_insert(globals.len());
            }
        }
        if op == Function {
            in_functions = true;
        }
        let out = if in_functions { &mut body } else { &mut globals };
        match (op, args) {
            (Capability, [cap]) if logical_pointers(*cap) => (),
            (Capability, [cap]) if has_narrow_storage && matches!(Cap::from_u32(*cap),
                Some(Cap::StorageBuffer8BitAccess | Cap::StorageBuffer16BitAccess |
                    Cap::UniformAndStorageBuffer8BitAccess | Cap::UniformAndStorageBuffer16BitAccess |
                    Cap::StoragePushConstant8 | Cap::StoragePushConstant16)) => (),
            (Extension, name) if extension_is(name, b"SPV_KHR_variable_pointers") ||
                has_narrow_storage && extension_is(name, b"SPV_KHR_8bit_storage") => (),
            (EntryPoint, [model, entry, name @ ..]) => {
                let count = name
                    .iter()
                    .position(|word| word.to_le_bytes().contains(&0))
                    .ok_or("invalid entry point name")?
                    + 1;
                let mut operands = vec![*model, *entry];
                operands.extend_from_slice(&name[..count]);
                let mut seen = BTreeSet::new();
                operands.extend(name[count..].iter().map(|id| shader.buffers.get(id).copied().unwrap_or(*id))
                    .filter(|id| seen.insert(*id)));
                emit(out, EntryPoint, &operands);
            },
            // The scalar-layout fallback has replaced every buffer block
            // with a raw word array. Logical composites no longer carry the
            // memory layout, which can be unrepresentable in WGSL.
            (MemberDecorate, [_, _, kind, ..]) if scalar_layout && matches!(Decoration::from_u32(*kind),
                Some(Decoration::RowMajor | Decoration::ColMajor | Decoration::MatrixStride | Decoration::Offset)) => (),
            (Decorate, [_, kind, ..]) if scalar_layout && matches!(Decoration::from_u32(*kind),
                Some(Decoration::ArrayStride | Decoration::BufferBlock | Decoration::Block)) => (),
            (Decorate, [id, dec, ..])
                if shader.pointers.contains_key(id) && *dec == Decoration::ArrayStride as u32 =>
            {
                ()
            },
            (Decorate, [id, kind, ..]) if shader.packed.contains_key(id) &&
                (!bank_root.is_some_and(|(root, _)| root == *id) ||
                    !matches!(Decoration::from_u32(*kind), Some(Decoration::Binding | Decoration::DescriptorSet))) => (),
            (Name, [id, ..]) if shader.packed.contains_key(id) && !bank_root.is_some_and(|(root, _)| root == *id) => (),
            (Decorate | Name, [id, rest @ ..]) if shader.buffers.contains_key(id) => {
                let mut operands = vec![shader.buffers[id]];
                operands.extend_from_slice(rest);
                emit(out, op, &operands);
            },
            (TypeInt, [id, 32, 0]) if Some(*id) == uint => (),
            (TypePointer, [id, class, _]) if *class == storage => {
                shader.pointer_type(out, *id)
            },
            (TypePointer, [id, class, block]) if (*class == StorageClass::Uniform as u32 || *class == StorageClass::PushConstant as u32) &&
                (legacy_blocks.contains(block) || uniform_blocks.contains(block) &&
                    (narrow_types.contains(block) || *class == StorageClass::PushConstant as u32)) &&
                legacy_pairs.contains_key(id) =>
            {
                shader.pointer_type(out, *id);
            },
            (Variable, [_, id, _]) if shader.buffers.contains_key(id) => {
                let root = shader.constant(*id);
                let zero = shader.constant(0);
                let mut fields = vec![shader.value_types[id], *id, root, zero];
                fields.extend(shader.layout_constants(None).into_iter().flatten());
                emit(&mut shader.declarations, ConstantComposite, &fields);
                if !shader.packed.contains_key(id) || bank_root.is_some_and(|(root, _)| root == *id) {
                    emit(&mut shader.declarations, Variable, &[block_pointer, shader.buffers[id], storage]);
                    if push_buffers.contains(id) {
                        let binding = immediates.binding / 2;
                        if crate::wgsl_binding(binding) != immediates.binding { return Err("invalid raw push constant binding".into()); }
                        emit(&mut shader.annotations, Decorate, &[shader.buffers[id], Decoration::DescriptorSet as u32, immediates.group]);
                        emit(&mut shader.annotations, Decorate, &[shader.buffers[id], Decoration::Binding as u32, binding]);
                    }
                    if uniform_buffers.contains(id) && !shader.packed.contains_key(id) {
                        emit(&mut shader.annotations, Decorate, &[shader.buffers[id], Decoration::NonWritable as u32]);
                    }
                }
            },
            (AccessChain | InBoundsAccessChain, [_, id, base, indexes @ ..])
                if shader.pointer(*id).is_some() =>
            {
                shader.chain(out, *id, shader.value_types[id], *base, None, indexes)?
            },
            (CopyObject, [_, id, source]) if shader.pointer(*id).is_some() => {
                emit(out, CopyObject, &[shader.value_types[id], *id, *source]);
            },
            (PtrAccessChain | InBoundsPtrAccessChain, [ty, id, base, index, indexes @ ..])
                if shader.pointers.contains_key(ty) =>
            {
                shader.chain(out, *id, *ty, *base, Some(*index), indexes)?
            },
            (Select, [ty, id, condition, yes, no]) if shader.pointers.contains_key(ty) => {
                let mut left = shader.pair(out, *yes).to_vec();
                let mut right = shader.pair(out, *no).to_vec();
                left.extend(shader.pointer_layout(out, *yes).into_iter().flatten());
                right.extend(shader.pointer_layout(out, *no).into_iter().flatten());
                let mut fields = vec![*ty, *id];
                fields.extend(left.into_iter().zip(right).map(|(a, b)| shader.inst(out, Select, shader.uint, &[*condition, a, b])));
                emit(out, CompositeConstruct, &fields);
            },
            (Load, [ty, id, pointer, memory @ ..]) if shader.pointer(*pointer).is_some() => {
                if !matches!(memory, [] | [0] | [2, _]) {
                    return Err("unsupported variable pointer load operands".into());
                }
                let value = shader.value_access(out, *ty, *pointer, None)?.ok_or("missing storage read value")?;
                emit(out, CopyObject, &[*ty, *id, value]);
            },
            (Store, [pointer, value, memory @ ..]) if shader.pointer(*pointer).is_some() => {
                if !matches!(memory, [] | [0] | [2, _]) {
                    return Err("unsupported variable pointer store operands".into());
                }
                shader.value_access(out, shader.pointer(*pointer).unwrap(), *pointer, Some(*value))?;
            },
            (CopyMemory, [target, source, memory @ ..])
                if shader.pointer(*target).is_some() || shader.pointer(*source).is_some() =>
            {
                if !matches!(memory, [] | [0] | [0, 0] | [2, _] | [2, _, 0] | [0, 2, _] | [2, _, 2, _]) {
                    return Err("unsupported variable pointer copy operands".into());
                }
                let ty = shader.pointer(*source).or_else(|| shader.pointer(*target)).unwrap();
                let value = if shader.pointer(*source).is_some() {
                    shader.value_access(out, ty, *source, None)?.ok_or("missing storage copy value")?
                } else {
                    shader.inst(out, Load, ty, &[*source])
                };
                if shader.pointer(*target).is_some() {
                    shader.value_access(out, ty, *target, Some(value))?;
                } else {
                    emit(out, Store, &[*target, value]);
                }
            },
            (ArrayLength, [ty, id, pointer, member]) if shader.pointer(*pointer).is_some() => {
                if *ty != shader.uint {
                    return Err("variable pointer array length requires a 32-bit result".into());
                }
                let operation = shader.runtime_length(*pointer, *member)?;
                let access = shader.accessor(*ty, operation, *pointer)?;
                let [root, offset] = shader.pair(out, *pointer);
                emit(out, FunctionCall, &[*ty, *id, access, root, offset]);
            },
            (AtomicLoad | AtomicExchange | AtomicIIncrement | AtomicIDecrement | AtomicIAdd | AtomicISub |
                AtomicUMin | AtomicUMax | AtomicAnd | AtomicOr | AtomicXor,
                [ty, id, pointer, scope, semantics, values @ ..]) if shader.pointer(*pointer).is_some() =>
            {
                if !matches!(shader.types.get(ty), Some((TypeInt, [32, _]))) {
                    return Err("variable pointer atomics require a 32-bit integer".into());
                }
                let operation = Access::Atomic { op, scope: *scope, semantics: *semantics, unequal: None };
                if values.len() != operation.value_operands() {
                    return Err("invalid variable pointer atomic operands".into());
                }
                let access = shader.accessor(*ty, operation, *pointer)?;
                let [root, offset] = shader.pair(out, *pointer);
                let mut args = vec![*ty, *id, access, root, offset];
                args.extend_from_slice(values);
                emit(out, FunctionCall, &args);
            },
            (AtomicCompareExchange, [ty, id, pointer, scope, equal, unequal, value, comparator])
                if shader.pointer(*pointer).is_some() =>
            {
                if !matches!(shader.types.get(ty), Some((TypeInt, [32, _]))) {
                    return Err("variable pointer compare-exchange requires a 32-bit integer".into());
                }
                let operation = Access::Atomic { op, scope: *scope, semantics: *equal, unequal: Some(*unequal) };
                let access = shader.accessor(*ty, operation, *pointer)?;
                let [root, offset] = shader.pair(out, *pointer);
                emit(out, FunctionCall, &[*ty, *id, access, root, offset, *value, *comparator]);
            },
            (AtomicStore, [pointer, scope, semantics, value]) if shader.pointer(*pointer).is_some() => {
                let ty = shader.pointer(*pointer).unwrap();
                if !matches!(shader.types.get(&ty), Some((TypeInt, [32, _]))) {
                    return Err("variable pointer atomics require a 32-bit integer".into());
                }
                let operation = Access::Atomic { op, scope: *scope, semantics: *semantics, unequal: None };
                let access = shader.accessor(ty, operation, *pointer)?;
                let [root, offset] = shader.pair(out, *pointer);
                shader.inst(out, FunctionCall, shader.void, &[access, root, offset, *value]);
            },
            (PtrDiff, [ty, id, a, b]) if shader.pointer(*a).is_some() => {
                let ptr = shader.value_types[a];
                if shader.value_types.get(b) != Some(&ptr) || !matches!(shader.types.get(ty), Some((TypeInt, [32, _]))) {
                    return Err("pointer difference type mismatch".into());
                }
                let element = shader.pointers[&ptr];
                let stride = match shader.strides.get(&ptr) {
                    Some(&n) => n,
                    None => match shader.types.get(&element) {
                        Some((TypeArray, [_, length])) => shader.literals.get(length)
                            .and_then(|count| shader.strides.get(&element)?.checked_mul(*count))
                            .ok_or("invalid pointer array size")?,
                        _ => shader.scalar_bytes(element)?,
                    },
                };
                if stride == 0 { return Err("zero pointer difference stride".into()); }
                let stride = shader.constant(stride);
                let x = shader.address(out, *a)[1];
                let y = shader.address(out, *b)[1];
                let positive = shader.inst(out, UGreaterThanEqual, shader.boolean, &[x, y]);
                let forward = shader.inst(out, ISub, shader.uint, &[x, y]);
                let backward = shader.inst(out, ISub, shader.uint, &[y, x]);
                let magnitude = shader.inst(out, Select, shader.uint, &[positive, forward, backward]);
                let elements = shader.inst(out, UDiv, shader.uint, &[magnitude, stride]);
                let zero = shader.constant(0);
                let negated = shader.inst(out, ISub, shader.uint, &[zero, elements]);
                let diff = shader.inst(out, Select, shader.uint, &[positive, elements, negated]);
                emit(out, if *ty == shader.uint { CopyObject } else { Bitcast }, &[*ty, *id, diff]);
            },
            (PtrEqual | PtrNotEqual, [ty, id, a, b]) if shader.pointer(*a).is_some() => {
                let left = shader.address(out, *a);
                let right = shader.address(out, *b);
                let root = shader.inst(out, IEqual, *ty, &[left[0], right[0]]);
                let offset = shader.inst(out, IEqual, *ty, &[left[1], right[1]]);
                if op == PtrEqual {
                    emit(out, LogicalAnd, &[*ty, *id, root, offset]);
                } else {
                    let equal = shader.inst(out, LogicalAnd, *ty, &[root, offset]);
                    emit(out, LogicalNot, &[*ty, *id, equal]);
                }
            },
            _ => out.extend_from_slice(raw),
        }
    }
    let start = types_start.ok_or("missing SPIR-V types")?;
    let mut result = words[..5].to_vec();
    result[3] = shader.next;
    result.extend_from_slice(&globals[..start]);
    result.extend(shader.annotations);
    result.extend(early);
    result.extend_from_slice(&globals[start..]);
    result.extend(shader.declarations);
    result.extend(shader.helpers);
    result.extend(body);
    Ok(Cow::Owned(result))
}
