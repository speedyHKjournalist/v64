import assert from "node:assert/strict";
import { validator } from "./validate-wgsl.mjs";
import fs from "node:fs";
import { test } from "node:test";
import { lower_ordered_compute, prepare_serial_compute } from "../../../src/graphics_adapters/virtio_gpu/venus_serial_compute.js";

const mixed = new Uint32Array(Uint8Array.from(fs.readFileSync(
    new URL("spirv/device-mixed-memory.comp.spv", import.meta.url))).buffer);
const compile = words => prepare_serial_compute(new Uint8Array(words.buffer), "main", {}, 1);

// Replace the fixture's group parity test with switch (group & 1u).
// Keep its Phi predecessors, and duplicate the rendezvous in the odd arm.
function variant(divergent, barriers)
{
    const result = Array.from(mixed.slice(0, 5));
    let selector, condition, localIndex, lane, changed = false;
    for(let i = 5; i < mixed.length; i += mixed[i] >>> 16)
    {
        const op = mixed[i] & 65535, inst = mixed.slice(i, i + (mixed[i] >>> 16));
        if(op === 71 && inst[2] === 11 && inst[3] === 29) localIndex = inst[1];
        if(op === 61 && inst[3] === localIndex) lane = inst[2];
        if(op === 171) [condition, selector] = inst.slice(2, 4);
        if(op === 250 && inst[1] === condition)
        {
            result.push(5 << 16 | 251, divergent ? lane : selector, inst[3], 1, inst[2]);
            changed = true;
            continue;
        }
        if(op === 224 && changed)
        {
            for(let j = 1; j < barriers; j++) result.push(...inst);
            changed = false;
        }
        result.push(...inst);
    }
    assert.ok(selector && lane);
    return Uint32Array.from(result);
}

test("reject a divergent switch arm or excessive phase expansion", () => {
    assert.throws(() => compile(variant(true, 1)), /workgroup-uniform barriers/);
    assert.throws(() => compile(variant(false, 200)), /phase budget/);
});

test("lower uniform switch arms and restore the selector through five barriers", async t => {
    const validate = await validator(t);
    for(const [shader, count] of [[mixed, 4], [variant(false, 3), 6]])
    {
        const serial = compile(shader);
        assert.ok(serial.whole_workgroups && serial.serialize_lanes);
        const bytes = new Uint8Array(Uint32Array.from(serial.code).buffer);
        const result = validate(bytes, 16 | 65536 | 131072);
        assert.equal(result.wgsl.match(/fn vx_serial_phase_\d+_invoke/g)?.length, count);
    }
});

test("uniform switch fallthrough preserves both rendezvous and the shared suffix", async t => {
    const { header, fallthrough } = await import("./ordered-poll-shader.mjs");
    const { compile_glslang, create_glslang, STAGE } = await import("../../../src/gles/glslang.js");
    const glslang = await create_glslang(await compile_glslang(fs.readFileSync("bios/glslang.wasm")));
    const shader = source => {
        const result = glslang.program_spirv([{ stage: STAGE.compute, source: header + source }]);
        assert.ok(result.ok, result.log);
        return Uint32Array.from(result.modules[0].words);
    };
    assert.throws(() => compile(shader(fallthrough.replace("gl_WorkGroupID.x", "lane"))), /workgroup-uniform barriers/);
    const plan = compile(shader(fallthrough));
    assert.ok(plan.serialize_lanes);
    const validate = await validator(t);
    const { wgsl } = validate(new Uint8Array(Uint32Array.from(plan.code).buffer), 16 | 65536 | 131072);
    assert.equal(wgsl.match(/fn vx_serial_phase_\d+_invoke/g)?.length, 3);
});

test("device fences use a separate grid binding and preserve push constants", async t => {
    const { compile_glslang, create_glslang, STAGE } = await import("../../../src/gles/glslang.js");
    const glslang = await create_glslang(await compile_glslang(fs.readFileSync("bios/glslang.wasm")));
    const source = `#version 450
#extension GL_KHR_memory_scope_semantics : require
layout(local_size_x = 4) in;
layout(push_constant) uniform Params { uint value; } pc;
layout(binding = 0, std430) coherent buffer Data { uint payload; uint flag; } data;
void main() {
    if (gl_GlobalInvocationID.x == 0u) {
        data.payload = pc.value;
        memoryBarrier(gl_ScopeDevice, gl_StorageSemanticsBuffer, gl_SemanticsRelease);
        atomicExchange(data.flag, 1u);
    }
}`;
    const result = glslang.program_spirv([{ stage: STAGE.compute, source }]);
    assert.ok(result.ok, result.log);
    const bytes = lower_ordered_compute(new Uint8Array(Uint32Array.from(result.modules[0].words).buffer));
    assert.ok(bytes);
    const validate = await validator(t);
    const { wgsl } = validate(bytes, 128 | 131072);
    assert.match(wgsl, /@binding\(998\)/);
    assert.match(wgsl, /@binding\(999\) var<uniform> vx_serial_range/);
    assert.match(wgsl, /let vx_serial_groups = vx_serial_range\.xyz/);
    assert.match(wgsl, /var i = vx_serial_range\.w; i < min\(plane \* grid.z, vx_serial_range\.w \+ 32768u\)/);
    assert.match(wgsl, /fn vx_serial_main/);
    assert.equal(lower_ordered_compute(new Uint8Array(mixed.buffer)), null);
});

test("GLSL450 release and acquire operations select ordered replay without a separate fence", async () => {
    const { PIPELINE_HANDLERS } = await import("../../../src/graphics_adapters/virtio_gpu/venus_vk_pipeline.js");
    const { compile_glslang, create_glslang, STAGE } = await import("../../../src/gles/glslang.js");
    const glslang = await create_glslang(await compile_glslang(fs.readFileSync("bios/glslang.wasm")));
    for(const ordered of [true, false])
    {
        const source = `#version 450
#extension GL_KHR_memory_scope_semantics : require
layout(local_size_x = 256) in;
layout(binding = 0, std430) buffer Data { uint a[]; };
void main() {
    uint i = gl_GlobalInvocationID.x;
    atomicStore(a[i], 1u, gl_ScopeDevice, gl_StorageSemantics${ordered ? "Buffer" : "None"}, gl_Semantics${ordered ? "Release" : "Relaxed"});
    uint v = atomicLoad(a[i ^ 1u], gl_ScopeDevice, gl_StorageSemantics${ordered ? "Buffer" : "None"}, gl_Semantics${ordered ? "Acquire" : "Relaxed"});
    atomicAdd(a[65536], v);
}`;
        const result = glslang.program_spirv([{ stage: STAGE.compute, source }]);
        assert.ok(result.ok, result.log);
        const pCode = Uint32Array.from(result.modules[0].words);
        const ctx = { objects: new Map() };
        const vk = { experimental_core14: true, new_rid: () => 1, vx: { command() {} } };
        PIPELINE_HANDLERS.vkCreateShaderModule(vk, ctx, { pShaderModule: 2, pCreateInfo: { pCode, codeSize: pCode.byteLength } });
        assert.equal(!!ctx.objects.get(2).replay_compute, ordered);
    }
});
