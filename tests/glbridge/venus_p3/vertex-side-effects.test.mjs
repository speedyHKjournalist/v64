import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { compile_glslang, create_glslang, STAGE } from "../../../src/gles/glslang.js";
import { validator } from "./validate-wgsl.mjs";

test("vertex storage writes survive capture without position or consumed attributes", async t => {
    const validate = await validator(t);
    const glsl = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    const result = glsl.program_spirv([{ stage: STAGE.vertex, source: `#version 450
layout(set=0, binding=0, std430) buffer Output { uint values[]; };
void main() { values[gl_VertexIndex] = 123u; }` }]);
    assert.ok(result.ok, result.log);
    const spirv = new Uint8Array(result.modules[0].words.buffer);
    assert.match(validate(spirv).wgsl, /@builtin\(position\)/);
    // Extra vec4 attribute at location 0, buffer 0 with a 16-byte stride.
    const capture = validate(spirv, 0, [1, 0, 0, 109, 0, 1, 0, 16, 0]);
    assert.deepEqual(capture.xfb.slots, []);
    assert.doesNotMatch(capture.wgsl, /@binding\(961\)/);
    assert.match(capture.wgsl, /123u/);
});

test("capture decodes packed four-channel vertex inputs in Vulkan channel order", async t => {
    const validate = await validator(t);
    const glsl = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    const result = glsl.program_spirv([{ stage: STAGE.vertex, source: `#version 450
layout(location=0) in vec4 color;
void main() { gl_Position = color; }` }]);
    assert.ok(result.ok, result.log);
    const spirv = new Uint8Array(result.modules[0].words.buffer);
    const capture = format => validate(spirv, 0, [1, 0, 0, format, 0, 1, 0, 4, 0]).wgsl;
    const packed = capture(64);
    for(const shift of [0, 10, 20]) assert.ok(packed.includes(">> " + shift + "u) & 1023u) / 1023.0"));
    assert.match(packed, />> 30u\) & 3u\) \/ 3\.0/);
    for(const format of [44, 51, 52])
    {
        const offsets = [...capture(format).matchAll(/vx_byte0\(a0 \+ (\d+)u\)/g)].map(m => Number(m[1]));
        assert.deepEqual(offsets, format === 44 ? [2, 1, 0, 3] : [0, 1, 2, 3]);
    }
});
