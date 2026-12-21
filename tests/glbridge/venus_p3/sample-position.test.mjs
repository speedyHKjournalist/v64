import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { compile_glslang, create_glslang, STAGE } from "../../../src/gles/glslang.js";
import { validator } from "./validate-wgsl.mjs";

test("SamplePosition uses pixel center at 1x and the same sample index as FragCoord at 4x", async t => {
    const validate = await validator(t);
    const glsl = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    const result = glsl.program_spirv([{ stage: STAGE.fragment, source: `#version 450
layout(location=0) out vec4 color;
void main() {
    color = vec4(gl_SamplePosition, float(gl_SampleID), gl_FragCoord.y);
}` }]);
    assert.ok(result.ok, result.log);
    const spirv = new Uint8Array(result.modules[0].words.buffer);
    const single = validate(spirv).wgsl;
    assert.match(single, /0\.5/);
    const multi = validate(spirv, 512).wgsl;
    assert.equal(multi.match(/@builtin\(sample_index\)/g)?.length, 1);
    for(const offset of ["0.125", "0.375", "0.625", "0.875"]) assert.ok(multi.includes(offset));
    assert.doesNotMatch(single + multi, /@location\(254\)/);
});

test("affine interpolation supports explicit offsets and sample selectors", async t => {
    const validate = await validator(t);
    const glsl = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    const result = glsl.program_spirv([{ stage: STAGE.fragment, source: `#version 450
layout(location=0) noperspective in vec4 value;
layout(location=0) out vec4 color;
void main() {
    color = interpolateAtOffset(value, gl_SamplePosition - 0.5) + interpolateAtSample(value, gl_SampleID);
}` }]);
    assert.ok(result.ok, result.log);
    const spirv = new Uint8Array(result.modules[0].words.buffer);
    for(const flags of [0, 512]) {
        const source = validate(spirv, flags).wgsl;
        assert.match(source, /dpdx/);
        assert.match(source, /dpdy/);
    }
});

test("PointCoord at location zero does not split a color target", async t => {
    const validate = await validator(t);
    const glsl = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    const result = glsl.program_spirv([{ stage: STAGE.fragment, source: `#version 450
layout(location=0) out vec4 color;
void main() { color = vec4(gl_PointCoord, 0.5, 1.0); }` }]);
    assert.ok(result.ok, result.log);
    const wgsl = validate(new Uint8Array(result.modules[0].words.buffer), 1 << 24).wgsl;
    assert.match(wgsl, /@location\(0\)/);
    assert.doesNotMatch(wgsl, /@location\(1\)/);
    const reflected = validate(new Uint8Array(result.modules[0].words.buffer), 96 << 24);
    assert.ok(reflected.entries[0].varyings.some(([location]) => location === 95));
});
