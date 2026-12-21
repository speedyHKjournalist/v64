//! Expand SPIR-V linear-algebra instructions into the scalar and vector
//! arithmetic handled by the float-controls lowering.

use spirv::{
    GlslStd450Op as Glsl,
    Op::{self, *},
};
use std::{collections::BTreeMap, string::String};

use super::float_controls2::emit;

type Result<T> = std::result::Result<T, String>;
type Instruction<'a> = (Option<Op>, &'a [u32], &'a [u32]);

#[derive(Clone, Copy)]
enum Shape {
    Vector { scalar: u32, lanes: u32 },
    Matrix { column: u32, columns: u32 },
}

struct Products<'a> {
    shapes: &'a BTreeMap<u32, Shape>,
    value_types: &'a BTreeMap<u32, u32>,
    output: Vec<u32>,
    declarations: Vec<u32>,
    boolean: Option<u32>,
    widths: BTreeMap<u32, u32>,
    next: u32,
}

impl Products<'_> {
    fn shape(&self, value: u32) -> Result<Shape> {
        self.value_types
            .get(&value)
            .and_then(|ty| self.shapes.get(ty))
            .copied()
            .ok_or("unknown product operand shape".into())
    }

    fn inst(&mut self, op: Op, ty: u32, arguments: &[u32]) -> u32 {
        let id = self.next;
        self.next += 1;
        let mut operands = vec![ty, id];
        operands.extend_from_slice(arguments);
        emit(&mut self.output, op, &operands);
        id
    }

    fn dot(&mut self, scalar: u32, lanes: u32, a: u32, b: u32) -> u32 {
        let mut sum = None;
        for lane in 0..lanes {
            let left = self.inst(CompositeExtract, scalar, &[a, lane]);
            let right = self.inst(CompositeExtract, scalar, &[b, lane]);
            let product = self.inst(FMul, scalar, &[left, right]);
            sum = Some(sum.map_or(product, |prior| self.inst(FAdd, scalar, &[prior, product])));
        }
        sum.expect("a SPIR-V vector has at least two lanes")
    }

    fn vector_product(
        &mut self,
        column: u32,
        columns: u32,
        scalar: u32,
        matrix: u32,
        vector: u32,
    ) -> u32 {
        let mut sum = None;
        for i in 0..columns {
            let lane = self.inst(CompositeExtract, scalar, &[vector, i]);
            let base = self.inst(CompositeExtract, column, &[matrix, i]);
            let product = self.inst(VectorTimesScalar, column, &[base, lane]);
            sum = Some(sum.map_or(product, |prior| self.inst(FAdd, column, &[prior, product])));
        }
        sum.expect("a SPIR-V matrix has at least two columns")
    }

    fn determinant(&mut self, scalar: u32, columns: &[Vec<u32>]) -> u32 {
        if columns.len() == 1 {
            return columns[0][0];
        }
        let mut sum = None;
        for (row, &factor) in columns[0].iter().enumerate() {
            let minor = columns[1..]
                .iter()
                .map(|col| {
                    let mut values = col.clone();
                    values.remove(row);
                    values
                })
                .collect::<Vec<_>>();
            let det = self.determinant(scalar, &minor);
            let term = self.inst(FMul, scalar, &[factor, det]);
            sum = Some(sum.map_or(term, |prev| {
                self.inst(
                    if row % 2 == 0 { FAdd } else { FSub },
                    scalar,
                    &[prev, term],
                )
            }));
        }
        sum.unwrap()
    }

    fn geometric(&mut self, op: Glsl, operands: &[u32]) -> Result<()> {
        let &[ty, result, set, _, a, ref rest @ ..] = operands else {
            return Err("missing geometric operand".into());
        };
        if op == Glsl::Determinant {
            let Shape::Matrix { column, columns } = self.shape(a)? else {
                return Err("expected matrix".into());
            };
            if !matches!(self.shapes.get(&column), Some(Shape::Vector {scalar,lanes}) if *lanes == columns && *scalar == ty)
            {
                return Err("determinant needs a square matrix".into());
            }
            let elements = (0..columns)
                .map(|i| {
                    (0..columns)
                        .map(|j| self.inst(CompositeExtract, ty, &[a, i, j]))
                        .collect()
                })
                .collect::<Vec<Vec<_>>>();
            let det = self.determinant(ty, &elements);
            emit(&mut self.output, CopyObject, &[ty, result, det]);
            return Ok(());
        }
        let b = match (op, rest) {
            (Glsl::FaceForward | Glsl::Refract, [b, _]) => *b,
            (Glsl::Length | Glsl::Normalize, []) => a,
            (Glsl::Distance | Glsl::Cross | Glsl::Reflect, [b]) => *b,
            _ => return Err("invalid geometric operand count".into()),
        };
        let vector = self.value_types.get(&a).copied();
        let (component, lanes) = match vector.and_then(|v| self.shapes.get(&v)) {
            Some(&Shape::Vector { scalar, lanes }) => (scalar, lanes),
            Some(_) => return Err("unexpected matrix in geometric instruction".into()),
            None => (ty, 1),
        };
        let input = vector.unwrap_or(ty);
        let value = match op {
            Glsl::Refract | Glsl::FaceForward => {
                let boolean = *self.boolean.get_or_insert_with(|| {
                    let id = self.next;
                    self.next += 1;
                    emit(&mut self.declarations, TypeBool, &[id]);
                    id
                });
                let zero = self.next;
                self.next += 1;
                emit(&mut self.declarations, Constant, &[component, zero, 0]);
                let normal = if op == Glsl::Refract { a } else { rest[1] };
                let dot = if lanes == 1 {
                    self.inst(FMul, component, &[normal, b])
                } else {
                    self.dot(component, lanes, normal, b)
                };
                let (test, scale) = if op == Glsl::Refract {
                    let one = self.next;
                    self.next += 1;
                    let bits = match self.widths.get(&component) {
                        Some(16) => 0x3c00,
                        Some(32) => 0x3f800000,
                        _ => return Err("invalid refraction scalar".into()),
                    };
                    emit(&mut self.declarations, Constant, &[component, one, bits]);
                    let eta = rest[1];
                    let d2 = self.inst(FMul, component, &[dot, dot]);
                    let e2 = self.inst(FMul, component, &[eta, eta]);
                    let complement = self.inst(FSub, component, &[one, d2]);
                    let product = self.inst(FMul, component, &[e2, complement]);
                    let k = self.inst(FSub, component, &[one, product]);
                    let negative = self.inst(FOrdLessThan, boolean, &[k, zero]);
                    let root = self.inst(ExtInst, component, &[set, Glsl::Sqrt as u32, k]);
                    let scaled = self.inst(FMul, component, &[eta, dot]);
                    (negative, self.inst(FAdd, component, &[scaled, root]))
                } else {
                    (self.inst(FOrdLessThan, boolean, &[dot, zero]), zero)
                };
                let mut components = Vec::new();
                for i in 0..lanes {
                    let x = if lanes == 1 {
                        a
                    } else {
                        self.inst(CompositeExtract, component, &[a, i])
                    };
                    let (yes, no) = if op == Glsl::FaceForward {
                        (x, self.inst(FNegate, component, &[x]))
                    } else {
                        let n = if lanes == 1 {
                            b
                        } else {
                            self.inst(CompositeExtract, component, &[b, i])
                        };
                        let incident = self.inst(FMul, component, &[rest[1], x]);
                        let projected = self.inst(FMul, component, &[scale, n]);
                        (zero, self.inst(FSub, component, &[incident, projected]))
                    };
                    components.push(self.inst(Select, component, &[test, yes, no]));
                }
                if lanes == 1 {
                    components[0]
                } else {
                    self.inst(CompositeConstruct, ty, &components)
                }
            },
            Glsl::Cross => {
                if lanes != 3 {
                    return Err("cross requires three lanes".into());
                }
                let mut values = Vec::new();
                for i in 0..3 {
                    let (j, k) = ((i + 1) % 3, (i + 2) % 3);
                    let aj = self.inst(CompositeExtract, component, &[a, j]);
                    let ak = self.inst(CompositeExtract, component, &[a, k]);
                    let bj = self.inst(CompositeExtract, component, &[b, j]);
                    let bk = self.inst(CompositeExtract, component, &[b, k]);
                    let first = self.inst(FMul, component, &[aj, bk]);
                    let second = self.inst(FMul, component, &[ak, bj]);
                    values.push(self.inst(FSub, component, &[first, second]));
                }
                self.inst(CompositeConstruct, ty, &values)
            },
            Glsl::Reflect => {
                let projection = if lanes == 1 {
                    self.inst(FMul, component, &[b, a])
                } else {
                    self.dot(component, lanes, b, a)
                };
                let twice = self.inst(FAdd, component, &[projection, projection]);
                let scaled = self.inst(
                    if lanes == 1 { FMul } else { VectorTimesScalar },
                    ty,
                    &[b, twice],
                );
                self.inst(FSub, ty, &[a, scaled])
            },
            Glsl::Length | Glsl::Distance | Glsl::Normalize => {
                let v = if op == Glsl::Distance { self.inst(FSub, input, &[a, b]) } else { a };
                let length = if lanes == 1 {
                    self.inst(ExtInst, component, &[set, Glsl::FAbs as u32, v])
                } else {
                    let square = self.dot(component, lanes, v, v);
                    self.inst(ExtInst, component, &[set, Glsl::Sqrt as u32, square])
                };
                if op == Glsl::Normalize {
                    let divisor = if lanes == 1 {
                        length
                    } else {
                        self.inst(CompositeConstruct, ty, &vec![length; lanes as usize])
                    };
                    self.inst(FDiv, ty, &[v, divisor])
                } else {
                    length
                }
            },
            _ => unreachable!(),
        };
        emit(&mut self.output, CopyObject, &[ty, result, value]);
        Ok(())
    }

    fn lower(&mut self, op: Op, operands: &[u32]) -> Result<()> {
        let &[ty, result, a, b] = operands else {
            return Err("malformed float product".into());
        };
        let value = match op {
            Dot => {
                let Shape::Vector { scalar, lanes } = self.shape(a)? else {
                    return Err("dot product needs a vector".into());
                };
                self.dot(scalar, lanes, a, b)
            },
            MatrixTimesScalar | OuterProduct => {
                let Some(&Shape::Matrix { column, columns }) = self.shapes.get(&ty) else {
                    return Err("missing product matrix shape".into());
                };
                let Some(Shape::Vector { scalar, .. }) = self.shapes.get(&column) else {
                    return Err("missing product column shape".into());
                };
                let scalar = *scalar;
                let mut values = Vec::new();
                for index in 0..columns {
                    let (base, coefficient) = if op == MatrixTimesScalar {
                        (self.inst(CompositeExtract, column, &[a, index]), b)
                    } else {
                        (a, self.inst(CompositeExtract, scalar, &[b, index]))
                    };
                    values.push(self.inst(VectorTimesScalar, column, &[base, coefficient]));
                }
                self.inst(CompositeConstruct, ty, &values)
            },
            VectorTimesMatrix => {
                let Shape::Vector { scalar, lanes } = self.shape(a)? else {
                    return Err("vector-matrix product needs a vector".into());
                };
                let Shape::Matrix { column, columns } = self.shape(b)? else {
                    return Err("vector-matrix product needs a matrix".into());
                };
                let mut values = Vec::new();
                for index in 0..columns {
                    let rhs = self.inst(CompositeExtract, column, &[b, index]);
                    values.push(self.dot(scalar, lanes, a, rhs));
                }
                self.inst(CompositeConstruct, ty, &values)
            },
            MatrixTimesMatrix | MatrixTimesVector => {
                let Shape::Matrix { column, columns } = self.shape(a)? else {
                    return Err("left operand needs a matrix".into());
                };
                let Some(Shape::Vector { scalar, .. }) = self.shapes.get(&column) else {
                    return Err("missing matrix column shape".into());
                };
                let scalar = *scalar;
                if op == MatrixTimesVector {
                    self.vector_product(column, columns, scalar, a, b)
                } else {
                    let Shape::Matrix {
                        column: right_column,
                        columns: right_columns,
                    } = self.shape(b)?
                    else {
                        return Err("right operand needs a matrix".into());
                    };
                    let mut values = Vec::new();
                    for index in 0..right_columns {
                        let rhs = self.inst(CompositeExtract, right_column, &[b, index]);
                        values.push(self.vector_product(column, columns, scalar, a, rhs));
                    }
                    self.inst(CompositeConstruct, ty, &values)
                }
            },
            _ => unreachable!(),
        };
        emit(&mut self.output, CopyObject, &[ty, result, value]);
        Ok(())
    }
}

pub(super) fn expand(words: &[u32], instructions: &[Instruction<'_>]) -> Result<Option<Vec<u32>>> {
    let product = |op| {
        matches!(
            op,
            Some(
                Dot | MatrixTimesScalar
                    | VectorTimesMatrix
                    | MatrixTimesVector
                    | MatrixTimesMatrix
                    | OuterProduct
            )
        )
    };
    let glsl = instructions
        .iter()
        .filter_map(|&(op, args, _)| match (op, args) {
            (Some(ExtInstImport), [id, 0x4c534c47, 0x6474732e, 0x3035342e, 0]) => Some(*id),
            _ => None,
        })
        .collect::<Vec<_>>();
    let geometric = |op, args: &[u32]| match (op, args) {
        (Some(ExtInst), [_, _, set, instruction, ..]) if glsl.contains(set) => {
            Glsl::from_u32(*instruction).filter(|op| {
                matches!(
                    op,
                    Glsl::Length
                        | Glsl::Distance
                        | Glsl::Normalize
                        | Glsl::Reflect
                        | Glsl::Cross
                        | Glsl::FaceForward
                        | Glsl::Refract
                        | Glsl::Determinant
                )
            })
        },
        _ => None,
    };
    if !instructions
        .iter()
        .any(|&(op, args, _)| product(op) || geometric(op, args).is_some())
    {
        return Ok(None);
    }
    let shapes = instructions
        .iter()
        .filter_map(|&(op, words, _)| match (op, words) {
            (Some(TypeVector), &[ty, scalar, lanes @ 2..=4]) => {
                Some((ty, Shape::Vector { scalar, lanes }))
            },
            (Some(TypeMatrix), &[ty, column, columns @ 2..=4]) => {
                Some((ty, Shape::Matrix { column, columns }))
            },
            _ => None,
        })
        .collect::<BTreeMap<_, _>>();
    let value_types = instructions
        .iter()
        .filter_map(|&(op, words, _)| match words {
            [ty, id, ..]
                if shapes.contains_key(ty)
                    && op.is_some_and(|op| matches!(op as u32, 12 | 41..=52 | 54..))
                    && !matches!(
                        op,
                        Some(
                            Decorate
                                | MemberDecorate
                                | DecorateId
                                | GroupDecorate
                                | GroupMemberDecorate
                        )
                    ) =>
            {
                Some((*id, *ty))
            },
            _ => None,
        })
        .collect();
    let mut products = Products {
        shapes: &shapes,
        value_types: &value_types,
        output: words[..5].to_vec(),
        declarations: Vec::new(),
        boolean: instructions.iter().find_map(|&(op, a, _)| match (op, a) {
            (Some(TypeBool), &[id]) => Some(id),
            _ => None,
        }),
        widths: instructions
            .iter()
            .filter_map(|&(op, a, _)| match (op, a) {
                (Some(TypeFloat), &[id, w]) => Some((id, w)),
                _ => None,
            })
            .collect(),
        next: words[3],
    };
    let mut functions = None;
    for &(op, operands, raw) in instructions {
        if op == Some(Function) {
            functions.get_or_insert(products.output.len());
        }
        if product(op) {
            products.lower(op.unwrap(), operands)?;
        } else if let Some(operation) = geometric(op, operands) {
            products.geometric(operation, operands)?;
        } else {
            products.output.extend_from_slice(raw);
        }
    }
    if let Some(at) = functions {
        products.output.splice(at..at, products.declarations);
    }
    products.output[3] = products.next;
    Ok(Some(products.output))
}
