import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { compile_glslang, create_glslang, STAGE } from "../../../src/gles/glslang.js";
import executor from "../../../src/browser/glbridge/vx/vx_executor.js";
import { validator } from "./validate-wgsl.mjs";

test("border texels expand missing components before the image view swizzle", () => {
    const vx = Object.create(executor.VXExecutor.prototype);
    vx.capturedDescriptors = new Map();
    vx.descriptorMappings = new Map();
    vx.objects = new Map([[2, { f: { gpu: "rg16sint" }, swizzle: [5, 4, 2, 1] }],
        [3, { kind: "sampler", wrap: 0x333, border: 1 }]]);
    vx.boundDescriptor = () => ({ rid: 2, sampler: 3 });
    const wraps = vx.samplerWraps({ groups: new Map([[0, new Map([[1, "sampler"]])]]) }, 1);
    assert.deepEqual(wraps.map(([, v]) => v), [0x333, 0x3f800000, 0, 0, 0x3f800000]);
});

test("border gather masks four individual taps for float and integer images", async t => {
    const validate = await validator(t);
    const glsl = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    for(const prefix of ["", "i", "u"])
    {
        const result = glsl.program_spirv([{ stage: STAGE.fragment, source: `#version 450
layout(binding=0) uniform ${prefix}sampler2D tex;
layout(location=0) in vec2 uv;
layout(location=0) out ${prefix}vec4 color;
void main() { color = textureGather(tex, uv, 2); }` }]);
        assert.ok(result.ok, result.log);
        const bytes = new Uint8Array(result.modules[0].words.buffer);
        const { wgsl } = validate(bytes, 0, false, null, [1, 0x333, 0x82000001, 0x3f800000]);
        assert.match(wgsl, /textureDimensions/);
        assert.match(wgsl, /textureGather/);
        assert.match(wgsl, /select\(/);
    }
});

test("linear border coverage is evaluated separately for both mip levels", async t => {
    const validate = await validator(t);
    const glsl = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    const vx = Object.create(executor.VXExecutor.prototype);
    vx.naga = (await WebAssembly.instantiate(fs.readFileSync("build/glbridge/vx_naga.wasm"))).instance.exports;
    const result = glsl.program_spirv([{ stage: STAGE.fragment, source: `#version 450
layout(binding=0) uniform sampler2D tex;
layout(location=0) in vec2 uv;
layout(location=0) out vec4 color;
void main() { color = texture(tex, uv); }` }]);
    assert.ok(result.ok, result.log);
    const input = { spirv: new Uint8Array(result.modules[0].words.buffer) };
    const view = [0, 0, 79, 31, 1, 6, 1, 0, 0x40a00000, 0, 1, 7, 1, 0x03040033];
    const output = vx.specializeResourceShader(input, view, 14, vx.naga.vx_image_queries);
    const { wgsl } = validate(output.spirv);
    assert.equal(wgsl.match(/textureSampleLevel\(/g)?.length, 2);
    assert.match(wgsl, /floor\(/);
    assert.match(wgsl, /ceil\(/);
    assert.match(wgsl, /mix\(/);
});

test("nearest shadow border substitutes depth before the comparison", async t => {
    const validate = await validator(t);
    const glsl = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    const vx = Object.create(executor.VXExecutor.prototype);
    vx.naga = (await WebAssembly.instantiate(fs.readFileSync("build/glbridge/vx_naga.wasm"))).instance.exports;
    const result = glsl.program_spirv([{ stage: STAGE.fragment, source: `#version 450
layout(binding=0) uniform sampler2DShadow tex;
layout(location=0) in vec3 uv;
layout(location=0) out vec4 color;
void main() { color = vec4(texture(tex, uv)); }` }]);
    assert.ok(result.ok, result.log);
    const input = { spirv: new Uint8Array(result.modules[0].words.buffer) };
    const view = [0, 0, 32, 32, 1, 1, 1, 0, 0x3f800000, 0, 0, 4, 0, 0x00040033];
    const output = vx.specializeResourceShader(input, view, 14, vx.naga.vx_image_queries);
    const { wgsl } = validate(output.spirv);
    assert.match(wgsl, /step\(/);
    assert.match(wgsl, /mix\(/);
    assert.match(wgsl, /select\(/);
});
