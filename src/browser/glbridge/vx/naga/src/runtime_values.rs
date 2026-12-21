//! Keep SPIR-V function instructions as run-time operations. WGSL evaluates
//! expressions with literal operands at module creation, rejecting even
//! unused results such as a non-finite component of a vector.
use naga::{BinaryOperator as B, Expression as E, Function, Literal, MathFunction as M, Span};

pub(super) fn lower(
    function: &mut Function,
    constants: &naga::Arena<naga::Constant>,
    globals: &naga::Arena<E>,
) {
    let resolved = |h| match function.expressions[h] {
        E::Constant(c) => &globals[constants[c].init],
        _ => &function.expressions[h],
    };
    let mut operands = Vec::new();
    let mut casts = Vec::new();
    for (id, expr) in function.expressions.iter() {
        let mut defer = |h| {
            if matches!(
                function.expressions[h],
                E::Constant(_) | E::Literal(_) | E::ZeroValue(_)
            ) {
                operands.push((id, h));
            } else if let E::As { expr, .. } = function.expressions[h] {
                if matches!(
                    function.expressions[expr],
                    E::Literal(_) | E::Constant(_) | E::ZeroValue(_)
                ) {
                    casts.push(h);
                }
            }
        };
        match *expr {
            E::Math {
                fun:
                    M::Cosh
                    | M::Sinh
                    | M::Exp
                    | M::Exp2
                    | M::Pow
                    | M::Log
                    | M::Log2
                    | M::SmoothStep
                    | M::Sqrt
                    | M::InverseSqrt
                    | M::Acos
                    | M::Asin,
                arg,
                ..
            } => defer(arg),
            E::Math {
                fun: M::Ldexp,
                arg1: Some(exponent),
                ..
            } => defer(exponent),
            E::Math {
                fun: M::ExtractBits,
                arg1: Some(offset),
                arg2: Some(count),
                ..
            }
            | E::Math {
                fun: M::InsertBits,
                arg2: Some(offset),
                arg3: Some(count),
                ..
            } => {
                defer(offset);
                if count != offset {
                    defer(count);
                }
            },
            E::As {
                expr,
                kind: naga::ScalarKind::Float,
                convert: None,
            } => defer(expr),
            E::Binary {
                op: B::Divide | B::Modulo,
                right,
                ..
            } => match *resolved(right) {
                E::Literal(Literal::I32(1..=i32::MAX) | Literal::U32(1..=u32::MAX)) => (),
                E::Literal(Literal::F32(x)) if x.abs() >= 1.0 => (),
                _ => defer(right),
            },
            E::Binary {
                op: B::ShiftLeft | B::ShiftRight,
                right,
                ..
            } => match *resolved(right) {
                E::As {
                    expr,
                    kind: naga::ScalarKind::Uint,
                    ..
                } if matches!(
                    *resolved(expr),
                    E::Literal(Literal::U32(0..=31) | Literal::I32(0..=31))
                ) =>
                {
                    ()
                },
                E::Literal(Literal::I32(0..=31) | Literal::U32(0..=31)) => (),
                _ => defer(right),
            },
            _ => (),
        }
    }
    for cast in casts {
        function
            .named_expressions
            .entry(cast)
            .or_insert_with(|| format!("vx_cast_{}", cast.index()));
    }
    if operands.is_empty() {
        return;
    }
    let mut f = function.clone();
    let condition = f
        .expressions
        .append(E::Literal(Literal::Bool(true)), Span::UNDEFINED);
    let mut moves = vec![(condition, operands[0].0)];
    for (id, value) in operands {
        // A named identity expression becomes a WGSL let at the original
        // evaluation point. It does not alter constant array sizes or indices.
        let alias = f.expressions.append(
            E::Select {
                condition,
                accept: value,
                reject: value,
            },
            Span::UNDEFINED,
        );
        f.named_expressions
            .insert(alias, format!("vx_operand_{}", alias.index()));
        moves.push((alias, id));
        let Some(replacement) = super::remap::remap_expression(&f.expressions[id], &|h| {
            if h == value {
                alias
            } else {
                h
            }
        }) else {
            return;
        };
        f.expressions[id] = replacement;
    }
    if super::remap::place(&mut f, &moves) {
        *function = f;
    }
}
