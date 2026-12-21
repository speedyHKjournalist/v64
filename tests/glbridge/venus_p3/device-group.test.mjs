import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { compile_glslang, create_glslang, STAGE } from "../../../src/gles/glslang.js";
import executor from "../../../src/browser/glbridge/vx/vx_executor.js";
import { validator } from "./validate-wgsl.mjs";

test("dispatch bases shift group and global IDs independently of local IDs and grid size", async t => {
    const validate = await validator(t);
    const glsl = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    const result = glsl.program_spirv([{ stage: STAGE.compute, source: `#version 450
layout(local_size_x=2,local_size_y=3,local_size_z=4) in;
layout(set=0,binding=0) buffer Values { uvec4 values[]; } data;
void main() {
    data.values[gl_GlobalInvocationID.z] = uvec4(gl_WorkGroupID, gl_NumWorkGroups.x + gl_LocalInvocationID.y);
}` }]);
    assert.ok(result.ok, result.log);
    const spirv = new Uint8Array(result.modules[0].words.buffer), original = spirv.slice();
    const vx = Object.assign(Object.create(executor.VXExecutor.prototype), {
        device: { createComputePipeline: ({ compute }) => compute.module },
        pipelineTranslation: (_, shader) => validate(shader.spirv),
        stageState: translation => ({ module: translation.wgsl, entryPoint: "main" }),
        warn: (_, reason) => assert.fail(reason),
    });
    const pipeline = { stageSources: [{ shader: { spirv } }], workgroup: [2, 3, 4] };
    const shifted = vx.wrapComputeVariant(pipeline, [], [7, 11, 13]);
    assert.match(shifted.gpu, /7u, 11u, 13u/);
    assert.match(shifted.gpu, /14u, 33u, 52u/);
    assert.match(shifted.gpu, /@builtin\(num_workgroups\)/);
    assert.equal(shifted, vx.wrapComputeVariant(pipeline, [], [7, 11, 13]));
    assert.doesNotMatch(vx.wrapComputeVariant(pipeline, []).gpu, /52u/);
    assert.deepEqual(spirv, original);
});

test("compute pipeline uses the emitted WGSL identifier for a Vulkan entry ending in a digit", async t => {
    const validate = await validator(t);
    const glsl = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    const result = glsl.program_spirv([{ stage: STAGE.compute, source: `#version 450
layout(local_size_x=1) in;
layout(set=0,binding=0) buffer Data { mat2 value; } data;
void main() { data.value = inverse(data.value); }` }]);
    assert.ok(result.ok, result.log);
    const words = result.modules[0].words;
    for(let i = 5; i < words.length; i += words[i] >>> 16) {
        if((words[i] & 0xffff) === 15) { // OpEntryPoint
            words[i + 3] = 0x316e7572; // run1
            break;
        }
    }
    const translation = validate(new Uint8Array(words.buffer));
    const state = executor.VXExecutor.prototype.stageState(translation, { stage: 32, entry: "run1", constants: {} });
    assert.equal(state.entry.name, "run1");
    assert.match(translation.wgsl, new RegExp("@compute[^{}]*fn " + state.entryPoint + "\\("));
});
