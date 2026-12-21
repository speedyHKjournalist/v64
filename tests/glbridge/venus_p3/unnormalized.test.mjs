import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { compile_glslang, create_glslang, STAGE } from "../../../src/gles/glslang.js";
import { validator } from "./validate-wgsl.mjs";

test("unnormalized samples use the bound view's texel coordinates", async t => {
    const validate = await validator(t);
    const glslang = await create_glslang(await compile_glslang(fs.readFileSync("bios/glslang.wasm")));
    for(const dim of [1, 2]) for(const integer of [false, true])
    {
        const source = `#version 450
layout(binding = 0) uniform ${integer ? "u" : ""}sampler${dim}D tex;
layout(binding = 1, std430) buffer Data { vec4 value; };
void main() {
    value = vec4(textureLod(tex, ${dim === 1 ? "3.5" : "vec2(3.5, 4.5)"}, 0.0));
}`;
        const result = glslang.program_spirv([{ stage: STAGE.compute, source }]);
        assert.ok(result.ok, result.log);
        const bytes = new Uint8Array(Uint32Array.from(result.modules[0].words).buffer);
        const normalized = validate(bytes).wgsl;
        const { wgsl } = validate(bytes, 0, false, null, [integer ? 0x10000000 : 0x10000001, 1]);
        assert.notEqual(wgsl, normalized, source);
        assert.match(wgsl, /textureDimensions/);
        assert.match(wgsl, integer ? /textureLoad/ : /textureSampleLevel/);
    }
});
