//! Experimental helper-status queries in single-sampled triangle lists. The
//! renderer draws each triangle in order with fresh scratch and a separate
//! word for every pixel. WGSL suppresses helper writes, so a non-atomic load
//! from the invocation's own scratch word distinguishes initial helpers.
use spirv::{BuiltIn, Decoration, ExecutionMode as Mode, ExecutionModel, Op};
use std::collections::BTreeMap;

pub(super) const FLAG: u32 = 16384;
pub(super) const BINDING: u32 = 996;

pub(super) struct Query {
    stem: String,
    init: String,
    test: String,
}

fn emit(out: &mut Vec<u32>, op: Op, args: &[u32]) {
    out.push(((args.len() + 1) as u32) << 16 | op as u32);
    out.extend_from_slice(args);
}

pub(super) fn prepare(words: &[u32]) -> Result<(Vec<u32>, Query), String> {
    use Op::*;
    let mut instructions = Vec::new();
    let mut rest = &words[5..];
    let mut entry = None;
    let mut coord = None;
    let mut helper_input = None;
    let mut void = None;
    let mut boolean = None;
    let mut pointers = BTreeMap::new();
    let mut variables = BTreeMap::new();
    let mut signatures = BTreeMap::new();
    let mut names = Vec::new();
    while let Some(&header) = rest.first() {
        let count = (header >> 16) as usize;
        if count == 0 || count > rest.len() {
            return Err("invalid bounded helper SPIR-V instruction length".into());
        }
        let (instruction, next) = rest.split_at(count);
        let op = Op::from_u32(header & 0xffff);
        match (op, &instruction[1..]) {
            (Some(EntryPoint), [model, id, ..]) => {
                if *model != ExecutionModel::Fragment as u32 || entry.replace(*id).is_some() {
                    return Err("bounded helper query requires one fragment entry point".into());
                }
            },
            (Some(ExecutionMode), [_, mode, ..]) if *mode == Mode::EarlyFragmentTests as u32 => {
                return Err("bounded helper query cannot change early fragment tests".into());
            },
            (Some(Decorate), [id, decoration, builtin])
                if *decoration == Decoration::BuiltIn as u32
                    && *builtin == BuiltIn::FragCoord as u32 =>
            {
                coord = Some(*id)
            },
            (Some(Decorate), [id, decoration, value])
                if *decoration == Decoration::BuiltIn as u32
                    && *value == BuiltIn::HelperInvocation as u32 =>
            {
                if helper_input.replace(*id).is_some() {
                    return Err(
                        "bounded helper query requires a single HelperInvocation input".into(),
                    );
                }
            },
            (Some(TypeVoid), [id]) => void = Some(*id),
            (Some(TypePointer), [id, _, pointee]) => {
                pointers.insert(*id, *pointee);
            },
            (Some(Variable), [ty, id, ..]) => {
                variables.insert(*id, *ty);
            },
            (Some(TypeFunction), [id, signature @ ..]) => {
                signatures.insert(signature.to_vec(), *id);
            },
            (Some(IsHelperInvocationEXT), [ty, ..]) => boolean = Some(*ty),
            (Some(Load), [ty, _, ptr, ..]) if Some(*ptr) == helper_input => boolean = Some(*ty),
            (Some(Name), [_, name @ ..]) => names.push(
                name.iter()
                    .flat_map(|word| word.to_le_bytes())
                    .take_while(|&byte| byte != 0)
                    .collect::<Vec<_>>(),
            ),
            _ => (),
        }
        instructions.push((op, instruction));
        rest = next;
    }

    let entry = entry.ok_or("bounded helper query has no fragment entry point")?;
    let coord = coord.ok_or("bounded helper query requires an existing FragCoord input")?;
    let vector = *variables
        .get(&coord)
        .and_then(|ty| pointers.get(ty))
        .ok_or("invalid FragCoord variable")?;
    let void = void.ok_or("bounded helper shader has no void type")?;
    let boolean = boolean.ok_or("bounded helper shader has no helper query")?;

    let mut bound = words[3];
    let mut fresh = || {
        let id = bound;
        bound += 1;
        id
    };
    let init = fresh();
    let test = fresh();
    let mut stem = format!("vx_bounded_helper_{init}");
    while names.iter().any(|name| name.starts_with(stem.as_bytes())) {
        stem.push('x');
    }
    let query = Query {
        init: format!("{stem}_init"),
        test: format!("{stem}_test"),
        stem,
    };
    let mut out = words[..5].to_vec();
    let mut named = false;
    let mut defined = false;
    let mut in_entry = false;
    let mut initialize = false;
    for (op, instruction) in instructions {
        if !named && matches!(instruction[0] & 0xffff, 19..=39 | 71..=75) {
            for (id, name) in [(init, &query.init), (test, &query.test)] {
                let mut args = vec![id];
                args.extend(crate::geometry::string_words(name));
                emit(&mut out, Name, &args);
            }
            named = true;
        }
        if op == Some(Function) && !defined {
            let mut signature = |args: &[u32]| {
                if let Some(id) = signatures.get(args) {
                    return *id;
                }
                let id = fresh();
                let mut declaration = vec![id];
                declaration.extend_from_slice(args);
                emit(&mut out, TypeFunction, &declaration);
                id
            };
            let init_type = signature(&[void, vector]);
            let test_type = signature(&[boolean]);
            let initially_false = fresh();
            emit(&mut out, ConstantFalse, &[boolean, initially_false]);
            emit(&mut out, Function, &[void, init, 0, init_type]);
            emit(&mut out, FunctionParameter, &[vector, fresh()]);
            emit(&mut out, Label, &[fresh()]);
            emit(&mut out, Return, &[]);
            emit(&mut out, FunctionEnd, &[]);
            emit(&mut out, Function, &[boolean, test, 0, test_type]);
            emit(&mut out, Label, &[fresh()]);
            emit(&mut out, ReturnValue, &[initially_false]);
            emit(&mut out, FunctionEnd, &[]);
            defined = true;
        }
        if initialize && !matches!(op, Some(Variable | Line | NoLine)) {
            let position = fresh();
            emit(&mut out, Load, &[vector, position, coord]);
            emit(&mut out, FunctionCall, &[void, fresh(), init, position]);
            initialize = false;
            in_entry = false;
        }
        match (op, &instruction[1..]) {
            (Some(EntryPoint), args) if helper_input.is_some() => {
                let end = args[2..]
                    .iter()
                    .position(|word| word.to_le_bytes().contains(&0))
                    .ok_or("unterminated bounded helper entry point name")?
                    + 3;
                let mut filtered = args[..end].to_vec();
                filtered.extend(
                    args[end..]
                        .iter()
                        .copied()
                        .filter(|&id| Some(id) != helper_input),
                );
                emit(&mut out, EntryPoint, &filtered);
                continue;
            },
            (Some(Decorate | Name), [id, ..]) if Some(*id) == helper_input => continue,
            (Some(Variable), [_, id, ..]) if Some(*id) == helper_input => continue,
            (Some(Function), [_, id, ..]) => in_entry = *id == entry,
            (Some(Label), _) if in_entry => initialize = true,
            (Some(IsHelperInvocationEXT), [ty, result]) => {
                emit(&mut out, FunctionCall, &[*ty, *result, test]);
                continue;
            },
            (Some(Load), [ty, result, ptr, ..]) if Some(*ptr) == helper_input => {
                // Volatile loads after demote read the current status. A
                // non-volatile load there is poison, so the value can agree.
                emit(&mut out, FunctionCall, &[*ty, *result, test]);
                continue;
            },
            _ if helper_input.is_some_and(|id| crate::blockarrays::names(instruction, id)) => {
                return Err("bounded HelperInvocation input only supports direct loads".into())
            },
            _ => (),
        }
        out.extend_from_slice(instruction);
    }
    if !named || !defined {
        return Err("incomplete bounded helper query module".into());
    }
    out[3] = bound;
    Ok((out, query))
}

fn function_body<'a>(
    wgsl: &'a str,
    name: &str,
) -> Result<(std::ops::Range<usize>, &'a str), String> {
    let declaration = format!("fn {name}(");
    let signature = wgsl
        .find(&declaration)
        .ok_or("missing bounded helper marker")?
        + declaration.len();
    let body = signature
        + wgsl[signature..]
            .find('{')
            .ok_or("missing bounded helper body")?
        + 1;
    let end = body
        + wgsl[body..]
            .find('}')
            .ok_or("unterminated bounded helper body")?;
    Ok((body..end, &wgsl[signature..body - 1]))
}

pub(super) fn finish(
    wgsl: &mut String,
    query: &Query,
    group: u32,
    demote: Option<&str>,
) -> Result<(), String> {
    let stem = &query.stem;
    let (body, signature) = function_body(wgsl, &query.init)?;
    let position = signature
        .split(':')
        .next()
        .ok_or("missing bounded helper position argument")?
        .trim();
    let init = format!(
        r#"
    let pixel = vec2i(floor({position}.xy));
    let extent = vec2i(vec2u({stem}_scratch.width, {stem}_scratch.height));
    {stem}_initial = true;
    {stem}_demoted = false;
    if all(pixel >= vec2i(0)) && all(pixel < extent) {{
        let index = u32(pixel.y) * {stem}_scratch.width + u32(pixel.x);
        {stem}_scratch.flags[index] = 1u;
        {stem}_initial = {stem}_scratch.flags[index + {stem}_scratch.read_offset] == 0u;
    }}
"#
    );
    wgsl.replace_range(body, &init);
    let (body, _) = function_body(wgsl, &query.test)?;
    wgsl.replace_range(
        body,
        &format!("\n    return {stem}_initial || {stem}_demoted;\n"),
    );
    if let Some(demote) = demote {
        let (body, _) = function_body(wgsl, demote)?;
        wgsl.replace_range(
            body,
            &format!("\n    {stem}_demoted = true;\n    discard;\n"),
        );
    }
    wgsl.push_str(&format!(
        r#"
struct {stem}_data {{
    width: u32,
    height: u32,
    read_offset: u32,
    reserved: u32,
    flags: array<u32>,
}}
@group({group}) @binding({BINDING})
var<storage, read_write> {stem}_scratch: {stem}_data;
var<private> {stem}_initial: bool;
var<private> {stem}_demoted: bool;
"#
    ));
    Ok(())
}
