import assert from "node:assert/strict";
import { test } from "node:test";
import executor from "../../../src/browser/glbridge/vx/vx_executor.js";

test("clear pipeline cache distinguishes RGB565 from RGBA8 on the same WebGPU format", () => {
    for(const sequence of [[4, 37, 4], [37, 4, 37]])
    {
        const masks = [];
        const vx = Object.create(executor.VXExecutor.prototype);
        vx.pipelines = new Map();
        vx.transient = [];
        vx.formats = { 4: ["rgba8unorm", "p", 0, 2], 37: ["rgba8unorm", "r", 0, 4] };
        vx.device = {
            createShaderModule() {},
            createRenderPipeline({ fragment }) {
                return { mask: fragment.targets[0].writeMask, getBindGroupLayout() {} };
            },
            createBuffer() {}, createBindGroup() {}, queue: { writeBuffer() {} },
        };
        const pass = { setPipeline(p) { masks.push(p.mask); }, setBindGroup() {} };
        const clear = { attachments: [{ index: 0, aspect: 1, clear: [0, 0, 0, 0] }], rects: [] };
        for(const format of sequence) vx.drawClears(clear, pass, { colors: [{ format }], samples: 4 }, null, 64, 64, 0);
        assert.deepEqual(masks, sequence.map(format => format === 4 ? 7 : 15));
        assert.equal(vx.pipelines.size, 2);
    }
});

test("wide integer resolves use every sample plane of the selected layers", () => {
    for(const format of ["r32uint", "rg32sint", "rgba32uint"])
    {
        const vx = Object.create(executor.VXExecutor.prototype);
        const f = { gpu: format, int: true };
        const image = { width: 32, height: 16, f };
        const planes = Array.from({ length: 3 }, () => Array.from(format.split("32")[0], () => ({ format: "rgba8uint" })));
        const source = { ...image, rgba32Samples: planes };
        const target = { ...image, texture: {} };
        vx.texture = id => id === 1 ? source : target;
        vx.attachment = (t, mip, layer) => {
            assert.equal(t, target);
            return layer;
        };
        const resolved = [];
        vx.resolveRgba32 = (textures, layer, gpu) => {
            assert.equal(textures, planes[layer + 1]);
            assert.equal(gpu, format);
            resolved.push(layer);
        };
        vx.resolveImage([1, 0, 1, 0, 0, 2, 0, 0, 0, 0, 32, 16, 2]);
        assert.deepEqual(resolved, [0, 1]);
    }
});

test("multisampled integer attachment clears write all four bytes per channel", () => {
    const vx = Object.create(executor.VXExecutor.prototype);
    vx.formats = { 41: ["rgba8uint", "irmsc", "", 4], 99: ["r32sint", "irsc", "", 4],
        101: ["rg32uint", "irsc", "", 8], 107: ["rgba32uint", "irsc", "", 16] };
    vx.pipelines = new Map();
    vx.transient = [];
    vx.device = {
        createShaderModule({ code }) { return code; },
        createRenderPipeline({ fragment }) { return { fragment, getBindGroupLayout() {} }; },
        createBuffer() {}, createBindGroup() {}, queue: { writeBuffer() {} },
    };
    for(const [format, channels] of [[99, 1], [101, 2], [107, 4]])
    {
        let pipeline;
        const pass = { setPipeline(p) { pipeline = p; }, setBindGroup() {} };
        const clear = { attachments: [{ index: 0, aspect: 1, clear: [0xffffffff, 1, 2, 3] }], rects: [] };
        vx.drawClears(clear, pass, { colors: [{ format }], samples: 4 }, null, 64, 64, 0);
        assert.equal(pipeline.fragment.targets.length, channels);
        for(const [index, target] of pipeline.fragment.targets.entries())
        {
            assert.deepEqual(target, { format: "rgba8uint", writeMask: 15 });
            assert.ok(pipeline.fragment.module.includes("unpack4xU8(value.bits[" + index + "])"));
        }
    }
});

test("unused color and depth/stencil clears do not draw into the placeholder", () => {
    const vx = Object.create(executor.VXExecutor.prototype);
    vx.pipelines = new Map();
    vx.device = { createShaderModule() { assert.fail("unused clear created a shader"); } };
    const attachments = [1, 2, 4, 6].map(aspect => ({ index: 0, aspect, clear: [0, 0, 0, 0] }));
    vx.drawClears({ attachments, rects: [] }, {}, { colors: [null], depth: null, samples: 1 }, null, 8, 8, 0);
    assert.equal(vx.pipelines.size, 0);
});
