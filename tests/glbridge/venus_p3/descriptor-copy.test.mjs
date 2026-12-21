import assert from "node:assert/strict";
import { test } from "node:test";
import { PIPELINE_HANDLERS, write_descriptor } from "../../../src/graphics_adapters/virtio_gpu/venus_vk_pipeline.js";

function set(bindings)
{
    return { layout: { bindings: new Map(bindings) }, descriptors: new Map(), version: 0 };
}

test("descriptor copies cross different binding boundaries and retain destination samplers", () => {
    const source = set([[8, { count: 2 }], [1, { count: 2 }], [3, { count: 0 }]]);
    const target = set([[4, { count: 3, immutable: [20, 21, 22] }], [6, { count: 1, immutable: [23] }]]);
    const ctx = { objects: new Map([[1, source], [2, target]]) };
    write_descriptor(source, { descriptorType: 1, dstBinding: 1, dstArrayElement: 1, descriptorCount: 3,
        pImageInfo: [101, 102, 103].map(imageView => ({ imageView, sampler: 12 })) });
    const copy = { srcSet: 1, srcBinding: 1, srcArrayElement: 1, dstSet: 2, dstBinding: 4, dstArrayElement: 1, descriptorCount: 3 };
    PIPELINE_HANDLERS.vkUpdateDescriptorSets({}, ctx, { pDescriptorCopies: [copy] });
    assert.equal(target.version, 1);
    assert.deepEqual([...target.descriptors].map(([key, d]) => [key, d.view, d.sampler]),
        [[4097, 101, 21], [4098, 102, 22], [6144, 103, 23]]);
    assert.equal(source.descriptors.get(8192).sampler, 12);
    source.descriptors.delete(8192);
    PIPELINE_HANDLERS.vkUpdateDescriptorSets({}, ctx, { pDescriptorCopies: [copy] });
    assert.equal(target.descriptors.has(4098), false);
    assert.equal(target.descriptors.get(6144).view, 103);
});

test("sparse uint32 bindings compact per layout without mutating shared shader code", () => {
    const ctx = { objects: new Map() }, code = Uint32Array.of(0x07230203, 0x10000, 0, 5, 0,
        0x40047, 1, 33, 0xfffffffe, 0x40047, 1, 34, 0,
        0x40047, 2, 34, 0, 0x40047, 2, 33, 32766);
    const emitted = [];
    let rid = 0;
    const vk = { experimental_core14: true, experimental_push_descriptor: true,
        new_rid: () => ++rid, vx: { command: (op, args, bytes) => {
            if(bytes?.length === code.byteLength) emitted.push([...new Uint32Array(bytes.buffer, bytes.byteOffset, code.length)]);
        } } };
    PIPELINE_HANDLERS.vkCreateShaderModule(vk, ctx, { pShaderModule: 4, pCreateInfo: { pCode: code, codeSize: code.byteLength } });
    for(const bindings of [[0xfffffffe, 0, 32766], [32766, 0xfffffffe, 0], [32766, 0xfffffffe, 1]])
    {
        const pBindings = bindings.map(binding => ({ binding, descriptorType: 7, descriptorCount: 1, stageFlags: 32 }));
        PIPELINE_HANDLERS.vkCreateDescriptorSetLayout(vk, ctx, { pSetLayout: 5, pCreateInfo: { pBindings } });
        PIPELINE_HANDLERS.vkCreatePipelineLayout(vk, ctx, { pPipelineLayout: 6, pCreateInfo: { pSetLayouts: [5] } });
        PIPELINE_HANDLERS.vkDestroyDescriptorSetLayout(vk, ctx, { descriptorSetLayout: 5 });
        PIPELINE_HANDLERS.vkCreateComputePipelines(vk, ctx, { pPipelines: [7],
            pCreateInfos: [{ layout: 6, stage: { module: 4, stage: 32, pName: "main" } }] });
    }
    assert.deepEqual(emitted.map(words => [words[8], words[20]]), [[0xfffffffe, 32766], [2, 1], [2, 1], [2, 0]]);
    assert.equal(code[8], 0xfffffffe);
});
