import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { compile_glslang, create_glslang, STAGE } from "../../../src/gles/glslang.js";
import executor from "../../../src/browser/glbridge/vx/vx_executor.js";
import { validator } from "./validate-wgsl.mjs";

test("storage cube arrays address faces and report whole cubes", async t => {
    const validate = await validator(t);
    const glsl = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    const result = glsl.program_spirv([{ stage: STAGE.vertex, source: `#version 450
layout(set=0,binding=0,rgba8) uniform imageCubeArray cubes;
void main() {
    ivec3 size = imageSize(cubes);
    gl_Position = imageLoad(cubes, ivec3(1,2,7)) + vec4(size, 0);
}` }]);
    assert.ok(result.ok, result.log);
    const { wgsl } = validate(new Uint8Array(result.modules[0].words.buffer));
    assert.match(wgsl, /texture_storage_2d_array<rgba8unorm,\s*read>/);
    assert.match(wgsl, /\/ 6i/);
    const vx = Object.create(executor.VXExecutor.prototype);
    const v = { texture: { texture: { createView: d => d } }, f: { gpu: "rgba8unorm" },
        dimension: "cube-array", baseMip: 1, mips: 1, baseLayer: 6, layers: 12 };
    assert.deepEqual(vx.singleMip(v), { format: "rgba8unorm", dimension: "2d-array",
        baseMipLevel: 1, mipLevelCount: 1, baseArrayLayer: 6, arrayLayerCount: 12 });
});

test("integer cube LOD projects both implicit and explicit direction gradients", async t => {
    const validate = await validator(t);
    const glsl = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    for(const explicit of [false, true])
    {
        const result = glsl.program_spirv([{ stage: STAGE.fragment, source: `#version 450
layout(binding=0) uniform isamplerCube faces;
layout(location=0) in vec3 direction;
layout(location=0) out ivec4 color;
void main() {
    color = ${explicit ? "textureGrad(faces, direction, vec3(0,1,0), vec3(1,0,0))" : "texture(faces, direction)"};
}` }]);
        assert.ok(result.ok, result.log);
        const { wgsl } = validate(new Uint8Array(result.modules[0].words.buffer));
        assert.match(wgsl, /textureLoad/);
        assert.match(wgsl, /log2/);
        assert.equal(wgsl.match(/length\(/g)?.length, 2);
        assert.equal(wgsl.includes("dpdx("), !explicit);
    }
});

test("a swizzled integer cube uses the copied faces and their own format", () => {
    const vx = Object.create(executor.VXExecutor.prototype);
    const v = { dimension: "cube-array", descriptor: { format: "rg16sint" },
        texture: { texture: { createView: d => d } }, baseMip: 2, mips: 3, baseLayer: 6, layers: 12 };
    const copy = { texture: { createView: d => ({ ...d, copied: true }) } };
    const direct = vx.facesView(v);
    assert.equal(direct.baseMipLevel, 2);
    assert.equal(direct.baseArrayLayer, 6);
    const faces = vx.facesView(v, copy);
    assert.deepEqual(faces, { dimension: "2d-array", copied: true });
    assert.equal(vx.facesView(v, copy), faces);
    assert.equal(vx.facesView(v), direct);
});

test("integer cube face arrays preserve the stencil aspect and layer range", () => {
    const vx = Object.create(executor.VXExecutor.prototype);
    const v = { dimension: "cube", descriptor: { format: "stencil8", aspect: "stencil-only" },
        texture: { texture: { createView: d => d } }, baseMip: 1, mips: 2, baseLayer: 6, layers: 6 };
    assert.deepEqual(vx.facesView(v), { dimension: "2d-array", aspect: "stencil-only", format: "stencil8",
        baseMipLevel: 1, mipLevelCount: 2, baseArrayLayer: 6, arrayLayerCount: 6 });
});
