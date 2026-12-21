//! Switch cases that fall through (GLSL allows them, WGSL has no fallthrough
//! and naga's WGSL writer does not do them): a case that falls through into
//! the next gets a copy of the next one's statements (and so on, while they
//! fall through too), its expressions copied as new ones, so that it ends as
//! the next one does. Cases with nothing in them that fall through stay
//! (naga writes them as one case of several values).

use alloc::collections::BTreeMap;
use alloc::vec::Vec;
use naga::{Arena, Block, Expression, Handle, Span, Statement};

type H = Handle<Expression>;

/// A copy of a block: its emitted expressions copied (`map`, old to new),
/// the call and atomic results new ones; None for a kind of statement not done
fn copy(block: &Block, expressions: &mut Arena<Expression>, map: &mut BTreeMap<usize, H>) -> Option<Block> {
    let mut out = Vec::new();
    for statement in block.iter() {
        let s = match statement {
            Statement::Emit(range) => {
                let first = expressions.len();
                for h in range.clone() {
                    let e = {
                        let m = &*map;
                        crate::remap::remap_expression(&expressions[h], &|x: H| m.get(&x.index()).copied().unwrap_or(x))?
                    };
                    let new = expressions.append(e, Span::UNDEFINED);
                    map.insert(h.index(), new);
                }
                Statement::Emit(expressions.range_from(first))
            },
            Statement::Block(b) => Statement::Block(copy(b, expressions, map)?),
            Statement::If { condition, accept, reject } => {
                let condition = map.get(&condition.index()).copied().unwrap_or(*condition);
                Statement::If { condition, accept: copy(accept, expressions, map)?, reject: copy(reject, expressions, map)? }
            },
            Statement::Loop { body, continuing, break_if } => {
                let body = copy(body, expressions, map)?;
                let continuing = copy(continuing, expressions, map)?;
                let break_if = break_if.map(|h| map.get(&h.index()).copied().unwrap_or(h));
                Statement::Loop { body, continuing, break_if }
            },
            Statement::Switch { selector, cases } => {
                let selector = map.get(&selector.index()).copied().unwrap_or(*selector);
                let mut new_cases = Vec::new();
                for case in cases {
                    new_cases.push(naga::SwitchCase { value: case.value, body: copy(&case.body, expressions, map)?, fall_through: case.fall_through });
                }
                Statement::Switch { selector, cases: new_cases }
            },
            Statement::Call { function, arguments, result } => {
                let result = match result {
                    Some(r) => {
                        let new = expressions.append(Expression::CallResult(*function), Span::UNDEFINED);
                        map.insert(r.index(), new);
                        Some(new)
                    },
                    None => None,
                };
                let arguments = arguments.iter().map(|h| map.get(&h.index()).copied().unwrap_or(*h)).collect();
                Statement::Call { function: *function, arguments, result }
            },
            Statement::Atomic { result: Some(r), .. } => {
                let ty = match expressions[*r] {
                    Expression::AtomicResult { ty, comparison } => Expression::AtomicResult { ty, comparison },
                    _ => return None,
                };
                let new = expressions.append(ty, Span::UNDEFINED);
                map.insert(r.index(), new);
                let mut b = Block::from_vec(Vec::from([statement.clone()]));
                let m = &*map;
                if !crate::remap::remap_block(&mut b, &|x: H| m.get(&x.index()).copied().unwrap_or(x), &|r| r.clone()) {
                    return None;
                }
                b.span_into_iter().next().map(|(s, _)| s)?
            },
            other => {
                let mut b = Block::from_vec(Vec::from([other.clone()]));
                let m = &*map;
                if !crate::remap::remap_block(&mut b, &|x: H| m.get(&x.index()).copied().unwrap_or(x), &|r| r.clone()) {
                    return None;
                }
                b.span_into_iter().next().map(|(s, _)| s)?
            },
        };
        out.push(s);
    }
    Some(Block::from_vec(out))
}

/// The switches of a block (and those within), their falling cases closed
fn fix(block: &mut Block, expressions: &mut Arena<Expression>) -> bool {
    for statement in block.iter_mut() {
        let ok = match statement {
            Statement::Block(b) => fix(b, expressions),
            Statement::If { accept, reject, .. } => fix(accept, expressions) && fix(reject, expressions),
            Statement::Loop { body, continuing, .. } => fix(body, expressions) && fix(continuing, expressions),
            Statement::Switch { cases, .. } => {
                let mut ok = cases.iter_mut().all(|c| fix(&mut c.body, expressions));
                // from the last: a case falling into the next takes a copy of the next's statements
                for i in (0..cases.len()).rev() {
                    if !ok || !cases[i].fall_through || cases[i].body.is_empty() || i + 1 >= cases.len() {
                        continue;
                    }
                    let Some(next) = cases[i + 1..].iter().find(|c| !c.fall_through || !c.body.is_empty()) else { continue };
                    let fall_through = next.fall_through;
                    let next = next.body.clone();
                    match copy(&next, expressions, &mut BTreeMap::new()) {
                        Some(copied) => {
                            let mut copied = copied;
                            cases[i].body.append(&mut copied);
                            cases[i].fall_through = fall_through;
                        },
                        None => ok = false,
                    }
                }
                ok
            },
            _ => true,
        };
        if !ok {
            return false;
        }
    }
    true
}

/// The module's falling switch cases closed (each function as it was where that cannot be done)
pub fn lower(module: &mut naga::Module) {
    let any = |b: &Block| format_has_fall_through(b);
    let handles: Vec<Handle<naga::Function>> = module.functions.iter().map(|(h, _)| h).collect();
    for h in handles {
        let f = &mut module.functions[h];
        if any(&f.body) {
            let mut copy = f.clone();
            if fix(&mut copy.body, &mut copy.expressions) {
                *f = copy;
            }
        }
    }
    for e in module.entry_points.iter_mut() {
        if any(&e.function.body) {
            let mut copy = e.function.clone();
            if fix(&mut copy.body, &mut copy.expressions) {
                e.function = copy;
            }
        }
    }
}

/// Whether a block has a case with statements that falls through
fn format_has_fall_through(block: &Block) -> bool {
    block.iter().any(|s| match s {
        Statement::Block(b) => format_has_fall_through(b),
        Statement::If { accept, reject, .. } => format_has_fall_through(accept) || format_has_fall_through(reject),
        Statement::Loop { body, continuing, .. } => format_has_fall_through(body) || format_has_fall_through(continuing),
        Statement::Switch { cases, .. } => cases.iter().any(|c| c.fall_through && !c.body.is_empty() || format_has_fall_through(&c.body)),
        _ => false,
    })
}

/// A break inside a WGSL switch can only exit the switch. Lift an
/// independent SPIR-V case that branches directly to a loop merge into
/// a guard before the switch, keeping the original exit block and its
/// outgoing phi operands intact.
pub(super) fn loop_exits(words: &[u32]) -> std::borrow::Cow<'_, [u32]> {
    use crate::float_controls2::emit;
    use spirv::Op;
    use std::{borrow::Cow, collections::BTreeSet};
    if !words.iter().any(|w| w & 65535 == Op::Switch as u32) {
        return Cow::Borrowed(words);
    }
    let mut code = Vec::new();
    let mut types = BTreeMap::new();
    let mut ints = BTreeSet::new();
    let mut boolean = None;
    let mut loops = BTreeMap::new();
    let mut nested = BTreeMap::new();
    let mut branches = BTreeMap::new();
    let mut incoming = BTreeMap::new();
    let mut phi_sources = BTreeSet::new();
    let mut label = 0;
    let mut rest = &words[5..];
    while let Some(&head) = rest.first() {
        let len = (head >> 16) as usize;
        if len == 0 || len > rest.len() { return Cow::Borrowed(words); }
        let (raw, next) = rest.split_at(len);
        rest = next;
        let op = Op::from_u32(head & 65535);
        let mut edge = |id| *incoming.entry(id).or_insert(0usize) += 1;
        match (op, &raw[1..]) {
            (Some(Op::TypeBool), [id]) => boolean = Some(*id),
            (Some(Op::TypeInt), [ty, 32, _]) => { ints.insert(*ty); }
            (Some(Op::Load | Op::Phi | Op::FunctionParameter | Op::CopyObject | Op::ConvertFToS | Op::ConvertFToU), [ty, id, ..]) => {
                types.insert(*id, *ty);
                if op == Some(Op::Phi) { phi_sources.extend(raw[4..].iter().step_by(2).copied()); }
            }
            (Some(Op::Label), [id]) => label = *id,
            (Some(Op::LoopMerge), [target, ..]) => {
                loops.insert(*target, code.len());
                nested.insert(label, *target);
            }
            (Some(Op::SelectionMerge), [target, ..]) => { nested.insert(label, *target); }
            (Some(Op::Branch), [target]) => { branches.insert(label, *target); edge(*target); }
            (Some(Op::BranchConditional), [_, yes, no, ..]) => { edge(*yes); edge(*no); }
            (Some(Op::Switch), [_, targets @ ..]) => {
                for &id in targets.iter().step_by(2) { edge(id); }
            }
            _ => (),
        }
        code.push((label, op, raw));
    }
    let Some(boolean) = boolean else { return Cow::Borrowed(words) };
    let mut next = words[3];
    let mut constants = Vec::new();
    let mut out = words[..5].to_vec();
    let mut insert = None;
    for (position, (label, op, raw)) in code.into_iter().enumerate() {
        if op == Some(Op::Function) && insert.is_none() { insert = Some(out.len()); }
        if op == Some(Op::Switch) && raw.len() >= 5 && !phi_sources.contains(&label)
            && out[out.len()-3] == (3 << 16 | Op::SelectionMerge as u32) {
            if let Some(&ty) = types.get(&raw[1]).filter(|ty| ints.contains(*ty)) {
                let mut cases = raw[1..3].to_vec();
                for pair in raw[3..].chunks_exact(2) {
                    let target = pair[1];
                    // Follow straight-line blocks and nested constructs
                    // up to this switch's merge or an enclosing loop exit.
                    let mut current = target;
                    let mut exit = false;
                    for _ in 0..64 {
                        if current == nested[&label] { break; }
                        if let Some(&merge) = nested.get(&current) {
                            current = merge;
                        } else if let Some(&to) = branches.get(&current) {
                            if loops.get(&to).is_some_and(|&header| header < position) {
                                exit = true;
                                break;
                            }
                            current = to;
                        } else { break; }
                    }
                    if incoming.get(&target) == Some(&1) && exit {
                        let merge = out.split_off(out.len()-3);
                        emit(&mut constants, Op::Constant, &[ty, next, pair[0]]);
                        emit(&mut out, Op::IEqual, &[boolean, next+1, raw[1], next]);
                        emit(&mut out, Op::SelectionMerge, &[next+2, 0]);
                        emit(&mut out, Op::BranchConditional, &[next+1, target, next+2]);
                        emit(&mut out, Op::Label, &[next+2]);
                        out.extend(merge);
                        next += 3;
                    } else {
                        cases.extend_from_slice(pair);
                    }
                }
                if cases.len() == 2 && cases[1] == nested[&label] {
                    out.truncate(out.len()-3);
                    emit(&mut out, Op::Branch, &cases[1..]);
                } else {
                    emit(&mut out, Op::Switch, &cases);
                }
                continue;
            }
        }
        out.extend_from_slice(raw);
    }
    if constants.is_empty() { return Cow::Borrowed(words); }
    let Some(at) = insert else { return Cow::Borrowed(words) };
    out.splice(at..at, constants);
    out[3] = next;
    Cow::Owned(out)
}
