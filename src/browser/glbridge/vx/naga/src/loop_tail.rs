//! Keep loop increments on a single fallthrough path. Some Metal vertex
//! pipelines hang on an early continue combined with nested break/return.
use naga::{Block, Module, ShaderStage, Statement};

fn terminal(block: &Block) -> bool {
    matches!(
        block.last(),
        Some(Statement::Break | Statement::Continue | Statement::Return { .. } | Statement::Kill)
    )
}

// The end of this block goes straight to the loop's continuing block.
// In "if (c) continue; rest" only the other arm evaluates rest.
fn tail(block: &mut Block) {
    if matches!(block.last(), Some(Statement::Continue)) {
        block.cull(block.len() - 1..);
    }
    for i in 0..block.len() {
        let Statement::If { accept, reject, .. } = &block[i] else {
            continue;
        };
        let skip_true = matches!(accept.last(), Some(Statement::Continue));
        let skip_false = matches!(reject.last(), Some(Statement::Continue));
        if i + 1 != block.len() {
            if !((skip_true && !terminal(reject)) || (skip_false && !terminal(accept))) {
                continue;
            }
            let rest = Block::from_vec(block[i + 1..].to_vec());
            block.cull(i + 1..);
            let Statement::If { accept, reject, .. } = &mut block[i] else {
                unreachable!()
            };
            if skip_true {
                reject.extend_block(rest);
            } else {
                accept.extend_block(rest);
            }
        }
        let Statement::If { accept, reject, .. } = &mut block[i] else {
            unreachable!()
        };
        tail(accept);
        tail(reject);
        break;
    }
}

// Leave ordinary counted loops alone. Moving a break under the
// opposite arm of a continue can change Metal's induction analysis when
// the same counter is reused across consecutive loops.
fn returns(block: &Block) -> bool {
    block.iter().any(|statement| match statement {
        Statement::Return { .. } => true,
        Statement::Block(inner) => returns(inner),
        Statement::If { accept, reject, .. } => returns(accept) || returns(reject),
        Statement::Switch { cases, .. } => cases.iter().any(|case| returns(&case.body)),
        _ => false,
    })
}

fn visit(block: &mut Block) {
    for statement in block.iter_mut() {
        match statement {
            Statement::Block(inner) => visit(inner),
            Statement::If { accept, reject, .. } => {
                visit(accept);
                visit(reject);
            },
            Statement::Switch { cases, .. } => {
                for case in cases {
                    visit(&mut case.body);
                }
            },
            Statement::Loop {
                body, continuing, ..
            } => {
                visit(body);
                if !continuing.is_empty() && returns(body) {
                    tail(body);
                }
            },
            _ => (),
        }
    }
}

pub(super) fn lower(module: &mut Module) {
    if !module
        .entry_points
        .iter()
        .any(|entry| entry.stage == ShaderStage::Vertex)
    {
        return;
    }
    for (_, function) in module.functions.iter_mut() {
        visit(&mut function.body);
    }
    for entry in &mut module.entry_points {
        visit(&mut entry.function.body);
    }
}

// SPIR-V permits a loop with no exit. WGSL requires a syntactic exit,
// even for a loop inside a branch that is never taken.
fn has_exit(block: &Block) -> bool {
    block.iter().any(|s| match s {
        Statement::Return { .. } | Statement::Kill | Statement::Break => true,
        Statement::Block(b) => has_exit(b),
        Statement::If { accept, reject, .. } => has_exit(accept) || has_exit(reject),
        _ => false,
    })
}

pub(super) fn explicit_exits(function: &mut naga::Function) {
    use naga::{Expression, Literal, Span};
    fn walk(block: &mut Block, expressions: &mut naga::Arena<Expression>, depth: usize) {
        for s in block.iter_mut() {
            match s {
                Statement::Block(inner) => walk(inner, expressions, depth + 1),
                Statement::If { accept, reject, .. } => {
                    walk(accept, expressions, depth + 1);
                    walk(reject, expressions, depth + 1);
                },
                Statement::Switch { cases, .. } => {
                    for case in cases {
                        walk(&mut case.body, expressions, depth + 1);
                    }
                },
                Statement::Loop {
                    body,
                    continuing,
                    break_if,
                } => {
                    walk(body, expressions, depth + 1);
                    walk(continuing, expressions, depth + 1);
                    // Deep SPIR-V loops become nested WGSL loop/if pairs.
                    // Put the terminating arm first and run the other arm
                    // at loop scope to stay below the WGSL nesting limit.
                    if depth >= 8 {
                        if let Some(Statement::If { accept, reject, .. }) = body.last_mut() {
                            let tail = if matches!(&reject[..], [Statement::Break]) {
                                core::mem::take(accept)
                            } else if matches!(&accept[..], [Statement::Break]) {
                                core::mem::take(reject)
                            } else {
                                Block::new()
                            };
                            body.extend_block(tail);
                        }
                    }
                    if break_if.is_none() && !has_exit(body) {
                        let condition = expressions
                            .append(Expression::Literal(Literal::Bool(false)), Span::UNDEFINED);
                        body.splice(
                            0..0,
                            Block::from_vec(vec![Statement::If {
                                condition,
                                accept: Block::from_vec(vec![Statement::Break]),
                                reject: Block::new(),
                            }]),
                        );
                    }
                },
                _ => (),
            }
        }
    }
    walk(&mut function.body, &mut function.expressions, 0);
    // OpKill terminates execution, but WGSL discard continues running
    // as a helper invocation. In particular, it can re-enter a loop with
    // an unchanged condition. Return from the current function as well.
    fn terminate(
        block: &mut Block,
        expressions: &mut naga::Arena<Expression>,
        result: Option<naga::Handle<naga::Type>>,
    ) {
        for statement in block.iter_mut() {
            match statement {
                Statement::Block(inner) => terminate(inner, expressions, result),
                Statement::If { accept, reject, .. } => {
                    terminate(accept, expressions, result);
                    terminate(reject, expressions, result);
                },
                Statement::Switch { cases, .. } => {
                    for case in cases {
                        terminate(&mut case.body, expressions, result);
                    }
                },
                Statement::Loop { body, .. } => terminate(body, expressions, result),
                _ => (),
            }
        }
        if matches!(block.last(), Some(Statement::Kill)) {
            let condition =
                expressions.append(Expression::Literal(Literal::Bool(true)), Span::UNDEFINED);
            let value =
                result.map(|ty| expressions.append(Expression::ZeroValue(ty), Span::UNDEFINED));
            *block.last_mut().unwrap() = Statement::If {
                condition,
                accept: Block::from_vec(vec![Statement::Kill]),
                reject: Block::new(),
            };
            block.push(Statement::Return { value }, Span::UNDEFINED);
        }
    }
    terminate(
        &mut function.body,
        &mut function.expressions,
        function.result.as_ref().map(|r| r.ty),
    );
}
