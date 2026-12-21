import assert from "node:assert/strict";
import { validator } from "./validate-wgsl.mjs";
import { test } from "node:test";

// Load one word, reinterpret as signed components, then combine a per-lane
// bit reversal and popcount. Pass through f32 to check the other bitcast path.
function shader(width, compute)
{
    const words = [0x07230203, 0x10300, 0, 32, 0];
    const emit = (op, ...args) => words.push((1 + args.length) << 16 | op, ...args);
    emit(17, 1);
    emit(17, width === 8 ? 39 : 22);
    emit(14, 0, 1);
    emit(15, compute ? 5 : 4, 1, 0x6e69616d, 0);
    if(compute) emit(16, 1, 17, 1, 1, 1);
    else emit(16, 1, 7);
    emit(71, 8, 2); // Block
    emit(72, 8, 0, 35, 0); // Offset
    emit(71, 11, 34, 0);
    emit(71, 11, 33, 0);
    emit(19, 2);
    emit(33, 3, 2);
    emit(21, 4, 32, 0);
    emit(21, 5, width, 1);
    emit(23, 6, 5, 32 / width);
    emit(22, 7, 32);
    emit(30, 8, 4);
    emit(32, 9, 12, 8);
    emit(32, 10, 12, 4);
    emit(59, 9, 11, 12);
    emit(43, 4, 12, 0);
    emit(54, 2, 1, 0, 3);
    emit(248, 13);
    emit(65, 10, 14, 11, 12);
    emit(61, 4, 15, 14);
    emit(124, 6, 16, 15);
    emit(204, 6, 17, 16);
    emit(205, 6, 18, 16);
    emit(198, 6, 19, 17, 18);
    emit(124, 7, 20, 19);
    emit(124, 6, 21, 20);
    emit(124, 4, 22, 21);
    emit(62, 14, 22);
    emit(253);
    emit(56);
    return new Uint8Array(Uint32Array.from(words).buffer);
}

test("reinterpret signed narrow vectors and f32 in compute and fragment shaders", async t => {
    const validate = await validator(t);
    for(const compute of [true, false]) for(const width of [8, 16])
    {
        const bytes = shader(width, compute);
        const result = validate(bytes);
        assert.match(result.wgsl, /countOneBits/);
        assert.match(result.wgsl, /reverseBits/);
        if(compute) assert.equal(result.lowering, "compute");
        assert.ok(result.wgsl.includes("vec" + 32 / width + "<i32>"));
    }
});
