import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { compile_glslang, create_glslang, STAGE } from "../../../src/gles/glslang.js";
import executor from "../../../src/browser/glbridge/vx/vx_executor.js";
import { validator } from "./validate-wgsl.mjs";

test("sample fetch preserves the layer, sample index and original texture size", async t => {
    const validate = await validator(t);
    const glsl = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    const vx = Object.create(executor.VXExecutor.prototype);
    vx.naga = (await WebAssembly.instantiate(fs.readFileSync("build/glbridge/vx_naga.wasm"))).instance.exports;
    for(const array of [false, true])
    {
        const result = glsl.program_spirv([{ stage: STAGE.fragment, source: `#version 450
layout(binding=0) uniform sampler2DMS${array ? "Array" : ""} src;
layout(location=0) out vec4 color;
void main() {
    int index = int(gl_FragCoord.x) % textureSamples(src);
    color = texelFetch(src, ${array ? "ivec3(1, 2, 3)" : "ivec2(1, 2)"}, index) + vec4(textureSize(src).x);
}` }]);
        assert.ok(result.ok, result.log);
        const input = { spirv: new Uint8Array(result.modules[0].words.buffer) };
        const view = [0, 0, 79, 31, array ? 4 : 1, 1, 4, 0, 0, 0, 1, 7, 0, array ? 0 : 0x80000000];
        const output = vx.specializeResourceShader(input, view, 14, vx.naga.vx_image_queries);
        const { wgsl } = validate(output.spirv);
        assert.match(wgsl, /texture_2d_array/);
        assert.match(wgsl, /textureLoad/);
        assert.doesNotMatch(wgsl, /textureNumSamples|textureDimensions/);
    }
});
