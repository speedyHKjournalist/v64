//! SPIR-V's strong compare-exchange must retry a WGSL weak failure when the
//! observed value still equals the comparison value.

use alloc::collections::BTreeSet;
use naga::{Arena, AtomicFunction, BinaryOperator, Block, Expression, Function, Handle, LocalVariable, Module,
    Scalar, Span, Statement, Type, TypeInner, UniqueArena};

pub fn lower(module: &mut Module) -> Result<(), &'static str> {
    for (_, f) in module.functions.iter_mut() {
        lower_function(&module.types, f)?;
    }
    for entry in &mut module.entry_points {
        lower_function(&module.types, &mut entry.function)?;
    }
    Ok(())
}

fn lower_function(types: &UniqueArena<Type>, f: &mut Function) -> Result<(), &'static str> {
    let mut cas = Cas { types, expressions: &mut f.expressions, locals: &mut f.local_variables, replaced: BTreeSet::new() };
    cas.block(&mut f.body)?;
    if cas.replaced.is_empty() { return Ok(()); }
    for (_, expression) in cas.expressions.iter_mut() {
        if let Expression::AccessIndex { base, index } = *expression {
            if cas.replaced.contains(&base) {
                // The SPIR-V front end exposes only the old value. Keep its
                // original handle and emission point, with the loop's value.
                if index != 0 { return Err("unexpected strong compare-exchange result projection"); }
                *expression = Expression::Load { pointer: base };
            }
        }
    }
    Ok(())
}

struct Cas<'a> {
    types: &'a UniqueArena<Type>,
    expressions: &'a mut Arena<Expression>,
    locals: &'a mut Arena<LocalVariable>,
    replaced: BTreeSet<Handle<Expression>>,
}

impl Cas<'_> {
    fn block(&mut self, block: &mut Block) -> Result<(), &'static str> {
        for (statement, span) in block.span_iter_mut() {
            match statement {
                Statement::Atomic { pointer, fun: AtomicFunction::Exchange { compare: Some(compare) }, value, result } => {
                    let result = result.ok_or("missing strong compare-exchange result")?;
                    *statement = self.retry(*pointer, *compare, *value, result, span.copied().unwrap_or(Span::UNDEFINED))?;
                }
                Statement::Block(b) => self.block(b)?,
                Statement::If { accept, reject, .. } => {
                    self.block(accept)?;
                    self.block(reject)?;
                }
                Statement::Switch { cases, .. } => {
                    for case in cases { self.block(&mut case.body)?; }
                }
                Statement::Loop { body, continuing, .. } => {
                    self.block(body)?;
                    self.block(continuing)?;
                }
                _ => {}
            }
        }
        Ok(())
    }

    fn retry(&mut self, pointer: Handle<Expression>, compare: Handle<Expression>, value: Handle<Expression>,
        result: Handle<Expression>, span: Span) -> Result<Statement, &'static str>
    {
        let Expression::AtomicResult { ty, comparison: true } = self.expressions[result] else {
            return Err("invalid strong compare-exchange result");
        };
        let TypeInner::Struct { members, .. } = &self.types[ty].inner else {
            return Err("unknown strong compare-exchange result type");
        };
        let old_ty = members[0].ty;
        if !matches!(self.types[old_ty].inner, TypeInner::Scalar(Scalar::U32 | Scalar::I32)) {
            return Err("strong compare-exchange requires a 32-bit integer");
        }
        let saved = self.locals.append(LocalVariable { name: None, ty: old_ty, init: None }, span);
        self.expressions[result] = Expression::LocalVariable(saved);
        self.replaced.insert(result);

        let weak = self.expressions.append(Expression::AtomicResult { ty, comparison: true }, span);
        let first = self.expressions.len();
        let old = self.expressions.append(Expression::AccessIndex { base: weak, index: 0 }, span);
        let exchanged = self.expressions.append(Expression::AccessIndex { base: weak, index: 1 }, span);
        let mismatch = self.expressions.append(Expression::Binary { op: BinaryOperator::NotEqual, left: old, right: compare }, span);
        let done = self.expressions.append(Expression::Binary { op: BinaryOperator::LogicalOr, left: exchanged, right: mismatch }, span);
        let mut body = Block::new();
        body.push(Statement::Atomic { pointer, fun: AtomicFunction::Exchange { compare: Some(compare) }, value, result: Some(weak) }, span);
        body.push(Statement::Emit(self.expressions.range_from(first)), span);
        let mut accept = Block::new();
        accept.push(Statement::Store { pointer: result, value: old }, span);
        accept.push(Statement::Break, span);
        body.push(Statement::If { condition: done, accept, reject: Block::new() }, span);
        Ok(Statement::Loop { body, continuing: Block::new(), break_if: None })
    }
}
