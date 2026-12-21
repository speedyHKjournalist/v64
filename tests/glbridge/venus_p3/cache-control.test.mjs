import assert from "node:assert/strict";
import { test } from "node:test";
import { VX } from "../../../src/graphics_adapters/renderer_protocol.js";
import { PIPELINE_HANDLERS as handlers, with_inline_shaders } from "../../../src/graphics_adapters/virtio_gpu/venus_vk_pipeline.js";
import { encode_objects, decode_objects } from "../../../src/graphics_adapters/virtio_gpu/venus_state.js";

test("explicit pipeline cache preserves independent handles across snapshots and early returns", () => {
    const commands = [];
    let rid = 10;
    const vk = { experimental_core14: true, new_rid: () => ++rid, vx: { command(op, args) { commands.push([op, args[0]]); } } };
    const ctx = { objects: new Map([[1, { type: "pipeline_layout", sets: [], push_size: 0 }], [2, { type: "shader_module", rid: 7 }]]) };
    const create = (flags, first, name = "main") => {
        const a = { pipelineCache: 3, device: 4, pPipelines: flags.map((_, i) => first + i),
            pCreateInfos: flags.map(flags => ({ layout: 1, flags, stage: { module: 2, pName: name, stage: 32 } })) };
        with_inline_shaders(vk, ctx, a, false, handlers.vkCreateComputePipelines);
        return [a.ret, a.pPipelines];
    };
    const required = 1000297000, fail = 256, early = 512;
    handlers.vkCreatePipelineCache(vk, ctx, { pPipelineCache: 3 });
    assert.deepEqual(create([fail | early, 0], 10), [required, [0, 0]]);
    assert.deepEqual(create([fail, 0, fail], 12), [required, [0, 13, 14]]);
    const pipeline = ctx.objects.get(13).rid;
    assert.equal(ctx.objects.get(14).rid, pipeline);
    assert.deepEqual(commands, [[VX.PIPELINE_CREATE, pipeline]]);
    for(const id of [13, 14]) handlers.vkDestroyPipeline(vk, ctx, { pipeline: id });
    assert.equal(commands.length, 1);
    ctx.objects = decode_objects(encode_objects(ctx.objects, () => null), () => null);
    assert.deepEqual(create([fail, fail], 15), [0, [15, 16]]);
    assert.deepEqual(create([fail], 17, "other"), [required, [0]]);
    ctx.objects.set(1, { type: "pipeline_layout", sets: [], push_size: 0 });
    assert.deepEqual(create([fail], 18), [required, [0]]);
    handlers.vkDestroyPipelineCache(vk, ctx, { pipelineCache: 3 });
    handlers.vkDestroyPipeline(vk, ctx, { pipeline: 15 });
    assert.equal(commands.length, 1);
    handlers.vkDestroyPipeline(vk, ctx, { pipeline: 16 });
    assert.deepEqual(commands, [[VX.PIPELINE_CREATE, pipeline], [VX.DESTROY, pipeline]]);
});
