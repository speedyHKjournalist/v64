//! Lower 32-bit integer dot products (including packed 4x8 operands) to
//! core SPIR-V. AccSat saturates the final add. Overflow in the dot
//! computation itself is undefined by SPIR-V.
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use spirv::{Capability as Cap, Op};

fn emit(out: &mut Vec<u32>, op: Op, args: &[u32]) {
    out.push((args.len() as u32 + 1) << 16 | op as u32);
    out.extend_from_slice(args);
}

fn dot(op: Option<Op>) -> bool {
    matches!(op, Some(Op::SDot | Op::UDot | Op::SUDot | Op::SDotAccSat | Op::UDotAccSat | Op::SUDotAccSat))
}

struct Code {
    body: Vec<u32>,
    declarations: Vec<u32>,
    constants: BTreeMap<u32, u32>,
    bound: u32,
    u32_type: u32,
    bool_type: u32,
}

impl Code {
    fn fresh(&mut self) -> u32 {
        let id = self.bound;
        self.bound += 1;
        id
    }

    fn constant(&mut self, value: u32) -> u32 {
        if let Some(&id) = self.constants.get(&value) { return id; }
        let id = self.fresh();
        self.constants.insert(value, id);
        emit(&mut self.declarations, Op::Constant, &[self.u32_type, id, value]);
        id
    }

    fn op(&mut self, op: Op, ty: u32, args: &[u32]) -> u32 {
        let id = self.fresh();
        let mut operands = vec![ty, id];
        operands.extend_from_slice(args);
        emit(&mut self.body, op, &operands);
        id
    }

    fn arithmetic(&mut self, op: Op, a: u32, b: u32) -> u32 {
        self.op(op, self.u32_type, &[a, b])
    }

    fn bits(&mut self, op: Op, id: u32, literal: u32) -> u32 {
        let b = self.constant(literal);
        self.arithmetic(op, id, b)
    }

    fn compare(&mut self, op: Op, a: u32, b: u32) -> u32 {
        self.op(op, self.bool_type, &[a, b])
    }

    fn select(&mut self, cond: u32, yes: u32, no: u32) -> u32 {
        self.op(Op::Select, self.u32_type, &[cond, yes, no])
    }

    fn cast(&mut self, id: u32, ty: u32) -> u32 {
        if self.u32_type == ty { id } else { self.op(Op::Bitcast, self.u32_type, &[id]) }
    }

    fn component(&mut self, id: u32, scalar: u32, lane: u32, packed: bool, signed: bool) -> u32 {
        if !packed {
            let component = self.op(Op::CompositeExtract, scalar, &[id, lane]);
            return self.cast(component, scalar);
        }
        let id = self.cast(id, scalar);
        let bits = self.bits(Op::ShiftRightLogical, id, lane * 8);
        let byte = self.bits(Op::BitwiseAnd, bits, 255);
        if signed {
            let biased = self.bits(Op::BitwiseXor, byte, 128);
            self.bits(Op::ISub, biased, 128)
        } else { byte }
    }

    fn add_saturating(&mut self, dot: u32, acc: u32, signed: bool) -> u32 {
        use Op::*;
        let sum = self.arithmetic(IAdd, dot, acc);
        if !signed {
            let overflow = self.compare(ULessThan, sum, acc);
            let max = self.constant(u32::MAX);
            return self.select(overflow, max, sum);
        }
        // Two's complement overflow changes the sign of two same-sign operands.
        let sign1 = self.arithmetic(BitwiseXor, dot, sum);
        let sign2 = self.arithmetic(BitwiseXor, acc, sum);
        let changed = self.arithmetic(BitwiseAnd, sign1, sign2);
        let min = self.constant(i32::MIN as u32);
        let max = self.constant(i32::MAX as u32);
        let overflow = self.compare(UGreaterThanEqual, changed, min);
        let negative = self.compare(UGreaterThanEqual, acc, min);
        let clamped = self.select(negative, min, max);
        self.select(overflow, clamped, sum)
    }

}

pub(super) fn lower(words: &[u32]) -> Result<Cow<'_, [u32]>, String> {
    use Op::*;
    let mut instructions = Vec::new();
    let mut rest = &words[5..];
    let mut types = BTreeMap::new();
    let mut value_types = BTreeMap::new();
    let (mut uint, mut boolean) = (0, 0);
    let mut present = false;
    while let Some(&head) = rest.first() {
        let n = (head >> 16) as usize;
        if n == 0 || n > rest.len() { return Ok(Cow::Borrowed(words)); }
        let (w, next) = rest.split_at(n);
        let op = Op::from_u32(head & 0xffff);
        present |= dot(op);
        match (op, &w[1..]) {
            (Some(TypeInt), &[id, 32, 0]) => { uint = id; }
            (Some(TypeBool), &[id]) => { boolean = id; }
            _ => (),
        }
        if let (Some(op), [id, args @ ..]) = (op, &w[1..]) {
            if (19..=39).contains(&(op as u32)) { types.insert(*id, (op, args)); }
        }
        instructions.push((op, w));
        rest = next;
    }
    if !present { return Ok(Cow::Borrowed(words)); }
    for &(_, w) in &instructions {
        if let [_, ty, id, ..] = w {
            if types.contains_key(ty) { value_types.insert(*id, *ty); }
        }
    }
    let mut code = Code { body: Vec::new(), declarations: Vec::new(), constants: BTreeMap::new(),
        bound: words[3], u32_type: uint, bool_type: boolean };
    if code.u32_type == 0 {
        code.u32_type = code.fresh();
        emit(&mut code.declarations, TypeInt, &[code.u32_type, 32, 0]);
    }
    if code.bool_type == 0 {
        code.bool_type = code.fresh();
        emit(&mut code.declarations, TypeBool, &[code.bool_type]);
    }
    let mut headers = words[..5].to_vec();
    let mut body = false;
    let is_32 = |id| matches!(types.get(&id), Some((TypeInt, &[32, _])));
    let caps = BTreeSet::from([Cap::DotProduct as u32, Cap::DotProductInputAll as u32,
        Cap::DotProductInput4x8BitPacked as u32, Cap::DotProductInput4x8Bit as u32]);
    for (op, w) in instructions {
        if op == Some(Function) { body = true; }
        if op == Some(Op::Capability) && w.get(1).is_some_and(|c| caps.contains(c)) { continue; }
        if op == Some(Extension) && w[1..].iter().flat_map(|w| w.to_le_bytes()).take_while(|&b| b != 0)
            .eq(b"SPV_KHR_integer_dot_product".iter().copied()) { continue; }
        if !dot(op) {
            (if body { &mut code.body } else { &mut headers }).extend_from_slice(w);
            continue;
        }
        let op = op.unwrap();
        let sat = matches!(op, SDotAccSat | UDotAccSat | SUDotAccSat);
        let signed_a = !matches!(op, UDot | UDotAccSat);
        let signed_b = matches!(op, SDot | SDotAccSat);
        let [_, ty, result, left, right, tail @ ..] = w else { return Err("malformed integer dot product".into()); };
        let packed = matches!(tail, &[0] if !sat) || matches!(tail, &[_, 0] if sat);
        if tail.len() != sat as usize + packed as usize || !is_32(*ty) {
            return Err("integer dot product requires a 32-bit result and standard operand layout".into());
        }
        let operands = [left, right].map(|id| {
            let &ty = value_types.get(id)?;
            if packed && is_32(ty) { return Some((ty, 4)); }
            match types.get(&ty)? { (TypeVector, &[scalar, lanes]) if !packed && is_32(scalar) => Some((scalar, lanes)), _ => None }
        });
        let [Some((left_type, lanes)), Some((right_type, right_lanes))] = operands else {
            return Err("unsupported integer dot product operand type".into());
        };
        if lanes != right_lanes || !(2..=4).contains(&lanes) { return Err("invalid integer dot product width".into()); }
        let mut sum = code.constant(0);
        for lane in 0..lanes {
            let a = code.component(*left, left_type, lane, packed, signed_a);
            let b = code.component(*right, right_type, lane, packed, signed_b);
            let product = code.arithmetic(IMul, a, b);
            sum = code.arithmetic(IAdd, sum, product);
        }
        let value = if sat {
            let acc = code.cast(tail[0], *ty);
            code.add_saturating(sum, acc, signed_a)
        } else { sum };
        let assign = if *ty == code.u32_type { CopyObject } else { Bitcast };
        emit(&mut code.body, assign, &[*ty, *result, value]);
    }
    headers[3] = code.bound;
    headers.extend(code.declarations);
    headers.extend(code.body);
    Ok(Cow::Owned(headers))
}
