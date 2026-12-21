import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { compile_glslang, create_glslang, STAGE } from "../../../src/gles/glslang.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import executor from "../../../src/browser/glbridge/vx/vx_executor.js";

const limits = { maxBindGroups: 4, maxBindingsPerBindGroup: 1000, maxStorageBuffersPerShaderStage: 8,
    maxBufferSize: 65536, maxStorageBufferBindingSize: 65536, maxUniformBuffersPerShaderStage: 12 };
function renderer()
{
    return Object.assign(Object.create(executor.VXExecutor.prototype), {
        device: { limits, createShaderModule: ({ code }) => ({ code }) },
        descriptorMappings: new WeakMap(), capturedDescriptors: new WeakMap(),
    });
}

test("wide captured image arrays retain high guest bindings after set merging", () => {
    const vx = renderer();
    const wide = 1024 + 2 * (200 * 127 + 17);
    const original = { wgsl: [0, 1, wide, wide + 1].map(b => "@group(0) @binding(" + b + ")").join("\n"),
        entries: [{ bindings: [[0, 0, "storage"], [0, wide, "texture"], [0, wide + 1, "sampler"]] }] };
    const compact = vx.compactStageBindings(original);
    assert.deepEqual(compact.entries[0].bindings.map(b => b[1]), [0, 2, 3]);
    assert.equal(original.entries[0].bindings[1][1], wide);
    const p = { groups: new Map() };
    vx.capturedDescriptors.set(p.groups, { logical: compact.logical, bindings: new Map([[127, 6 << 16 | 91]]) });
    vx.state = { groups: [new Map([[6, { descriptors: new Map([[91 * 1024 + 17, 123]]) }]])] };
    for(const slot of [2, 3]) assert.equal(vx.boundDescriptor(p, 0, 0, slot), 123);
});

test("independent vertex reads cannot bridge separate writable fragment ranges", () => {
    const vx = renderer();
    const stage = (stage, bindings) => [{ entries: [{ name: "main", stage, bindings }] },
        { stage: stage === "vertex" ? 1 : 16, entry: "main" }];
    const stages = [stage("vertex", [[0, 0, "uniform", 48, false, 1]]),
        stage("fragment", [[0, 2, "storage-rw", 16, true, 2], [0, 4, "storage-rw", 16, true, 2]])];
    const ranges = new Map([0, 1, 2].map(i => ["0:" + i * 1024,
        { relative: i === 2 ? 32 : 0, size: i ? 16 : 48, region: "same", alias: i }]));
    const p = { desc: { set_count: 1 }, push: 3 };
    const plan = () => vx.planDescriptorMapping(p, stages, ranges, new Set());
    assert.throws(plan, /overlapping descriptor reads/);
    p.snapshotVertexReads = true;
    assert.equal(plan().members.length, 0);
    ranges.get("0:2048").relative = 8;
    const packed = plan();
    assert.equal(packed.members.length, 1);
    assert.equal(packed.members[0].logicalSize, 24);
});

test("bank writeback permits disjoint vertex and index ranges in one allocation", () => {
    const vx = renderer();
    const p = { groups: new Map(), desc: { buffers: [{ binding: 0 }] } };
    const buffer = { size: 128 }, copies = [], warnings = [];
    const mapping = { writable: true, size: 32, members: [{ key: 0, offset: 0, kind: "storage-rw", size: 32 }] };
    vx.descriptorMappings.set(p.groups, mapping);
    Object.assign(vx, {
        state: { vertex: [{ memory: 1, offset: 0, size: 32 }], index: { memory: 1, offset: 64, size: 32 } },
        logicalDescriptor: () => ({ rid: 1, offset: 32, size: 32, type: 7 }),
        memory: () => ({ buffer, size: 128 }), scratch: () => ({}), endDescriptorPass() {},
        encoder: () => ({ copyBufferToBuffer: (...args) => copies.push(args) }),
        warn: (_, message) => warnings.push(message),
    });
    assert.ok(vx.prepareDescriptorBank(p, 0, true));
    vx.writeDescriptorBank(mapping);
    assert.deepEqual(copies, [[buffer, 32, mapping.buffer, 0, 32], [mapping.buffer, 0, buffer, 32, 32]]);
    vx.state.index.offset = 60;
    assert.equal(vx.prepareDescriptorBank(p, 0, true), false);
    vx.state.vertex[0].size = 36;
    assert.equal(vx.prepareDescriptorBank(p, 0, false), false);
    assert.equal(warnings.length, 2);
});

test("connected stage replay preserves strip winding and fan hub without color attachments", async () => {
    for(const [topology, expected] of [[2, [0, 1, 1, 2, 2, 3]], [4, [0, 1, 2, 1, 3, 2]], [5, [1, 2, 0, 2, 3, 0]]])
    {
        const vx = renderer(), draws = [], records = { buffer: {}, count: 4 };
        vx.device.createBuffer = ({ size }) => {
            const bytes = new ArrayBuffer(size);
            return { getMappedRange: () => bytes, unmap() {}, bytes };
        };
        vx.transient = [records.buffer];
        vx.drawScissor = () => [0, 0, 16, 16];
        vx.draw = (_, kind, specialized, { buffer, reorder }) => {
            assert.equal(buffer, records.buffer);
            draws.push(...new Uint32Array(reorder.buffer.bytes, reorder.first * 4, reorder.count));
        };
        await vx.drawOrderedConnected({ geometry: { topology }, desc: {} }, records);
        assert.deepEqual(draws, expected);
        assert.ok(vx.transient.includes(records.buffer));
    }
});

test("a captured vertex and a replayed fragment can both access descriptor 127 element 17", async t => {
    const vx = renderer();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "venus-ordered-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const wasm = fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url));
    const glslang = await create_glslang(await compile_glslang(wasm));
    vx.naga = (await WebAssembly.instantiate(fs.readFileSync(
        new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url)))).instance.exports;
    for(const stage of [STAGE.vertex, STAGE.fragment])
    {
        const result = glslang.program_spirv([{ stage, source: `#version 450
layout(set=0,binding=127,std430) buffer Data { uint count; } data[18];
void main() {
    uint value = atomicAdd(data[17].count, 1u);
    ${stage === STAGE.vertex ? "gl_Position = vec4(float(value), 0, 0, 1);" : ""}
}` }]);
        assert.ok(result.ok, result.log);
        const shader = { spirv: new Uint8Array(result.modules[0].words.buffer), translations: new Map() };
        const translated = stage === STAGE.vertex ? vx.translateXfb(shader, 1, [], [0xa0000003, 0, 0], false) :
            vx.translateNow(shader, 1, 262144);
        assert.ok(translated.wgsl, translated.error);
        const compact = vx.compactStageBindings(translated);
        assert.ok(compact.logical?.size);
        const p = { groups: new Map() };
        vx.capturedDescriptors.set(p.groups, { logical: compact.logical });
        vx.state = { groups: [new Map([[0, { descriptors: new Map([[127 * 1024 + 17, 123]]) }]])] };
        const [group, binding] = compact.entries[0].bindings[0];
        assert.equal(vx.boundDescriptor(p, 0, group, binding), 123);
        const file = path.join(dir, "stage.wgsl");
        fs.writeFileSync(file, compact.wgsl);
        execFileSync(process.env.NAGA || "naga", [file]);
    }
});

test("captured uniforms pack across sets and refresh at each execution", async t => {
    const vx = renderer();
    vx.device.limits = { ...limits, maxUniformBufferBindingSize: 256 };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "venus-bank-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const glslang = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    vx.naga = (await WebAssembly.instantiate(fs.readFileSync(new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url)))).instance.exports;
    const ids = Array.from({ length: 18 }, (_, i) => i);
    for(const stage of [STAGE.vertex, STAGE.fragment])
    {
        const result = glslang.program_spirv([{ stage, source: `#version 450
${ids.map(i => `layout(set=${i % 2},binding=${i}) uniform Block${i} { vec4 v; } value${i};`).join("\n")}
layout(set=0,binding=32,std430) buffer Out { vec4 sum; } data;
void main() {
    data.sum = ${ids.map(i => "value" + i + ".v").join(" + ")};
    ${stage === STAGE.vertex ? "gl_Position = vec4(1);" : ""}
}` }]);
        assert.ok(result.ok, result.log);
        const shader = { spirv: new Uint8Array(result.modules[0].words.buffer), translations: new Map() };
        const translated = stage === STAGE.vertex ? vx.translateXfb(shader, 2, [], [0xa0000003, 0, 0], false) :
            vx.translateNow(shader, 2, 262144);
        assert.ok(translated.wgsl, translated.error);
        const compact = vx.packCapturedUniforms(translated, 2);
        assert.deepEqual(compact.banks.map(b => b.size), [256, 32]);
        const file = path.join(dir, "bank.wgsl");
        fs.writeFileSync(file, compact.wgsl);
        execFileSync(process.env.NAGA || "naga", [file]);
        const src = Buffer.alloc(18 * 16);
        vx.memory = () => ({ buffer: Object.assign(src, { size: src.length }) });
        vx.scratch = size => Buffer.alloc(size);
        vx.encoder = () => ({ copyBufferToBuffer: (from, pos, to, offset, n) => from.copy(to, offset, pos, pos+n) });
        vx.state = { groups: [new Map([0, 1].map(g => [g, { descriptors: new Map(ids.filter(i => i % 2 === g)
            .map(i => [i * 1024, { rid: 1, size: 16, offset: i * 16 }])) }]))] };
        for(const delta of [1, 51])
        {
            for(const i of ids) src[i * 16] = i + delta;
            for(const bank of compact.banks)
            {
                const out = vx.capturedUniformBuffer({ groups: new Map() }, bank);
                for(const part of bank.parts) assert.equal(out[part.offset], part.binding / 2 + delta);
            }
        }
    }
});

test("4x vertex release and fragment acquire create a sample-rate replay pipeline", async () => {
    const { multisampleStageMemorySources } = await import("./stage-memory-order.mjs");
    const { FORMATS } = await import("../../../src/graphics_adapters/virtio_gpu/venus_device_info.js");
    const { lower_ordered_stage_memory_model, lower_serial_stage_memory_model } =
        await import("../../../src/graphics_adapters/virtio_gpu/venus_serial_compute.js");
    const vx = new executor.VXExecutor({ formats: FORMATS, device: { limits, features: new Set(),
        createShaderModule: d => d, createComputePipelineAsync: async d => d, createRenderPipelineAsync: async d => d } });
    const glslang = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    vx.naga = (await WebAssembly.instantiate(fs.readFileSync(new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url)))).instance.exports;
    const result = glslang.program_spirv(multisampleStageMemorySources);
    assert.ok(result.ok, result.log);
    const sources = result.modules.map(({words}, i) => {
        const bytes = new Uint8Array(words.buffer, words.byteOffset, words.byteLength);
        const spirv = i ? lower_serial_stage_memory_model(bytes, 16) : lower_ordered_stage_memory_model(bytes, 1);
        assert.ok(spirv);
        return { spirv, translations: new Map() };
    });
    const pipeline = await vx.createPipeline(null, { kind: "graphics", experimental_stage_ordering: true,
        experimental_fragment_color_replay: true, experimental_serial_graphics_stages: 16, sample_shading: true,
        stages: [1, 16].map(stage => ({ stage, entry: "main", constants: {} })), topology: 3, buffers: [], attributes: [],
        set_count: 1, push_size: 0, front: 0, cull: 0, samples: 4, sample_mask: 0xffffffff, depth_format: 0, dynamic: [],
        targets: [{ format: 37, blend: false, write_mask: 15 }] }, sources);
    assert.ok(pipeline.gpu, pipeline.error);
    assert.equal(pipeline.gpu.multisample.count, 4);
    assert.equal(pipeline.fragmentReplay.frequency, 4);
    assert.equal(pipeline.fragmentReplay.gpu.compute.entryPoint, "vx_replay");
    assert.equal(pipeline.geometry.capture.gpu.compute.entryPoint, "vx_xfb");
});

for(const discard of [true, false])
test(`${discard ? "discard" : "rasterized"} capture reserves a storage binding for indexed draws`, async () => {
    const vx = renderer();
    vx.bindingSizes = new WeakMap();
    const compiled = [];
    vx.device.createComputePipelineAsync = async ({ compute }) => {
        compiled.push(compute.entryPoint);
        return compute;
    };
    const p = { desc: { discard, experimental_stage_ordering: true }, groups: new Map() };
    const capture = count => vx.geometryCompute(p, {
        wgsl: "", xfb: { slots: [], buffers: [0] },
        entries: [{ bindings: Array.from({ length: count }, (_, i) => [0, i * 2, "storage", 4]) }],
    }, "vx_xfb");
    const direct = await capture(6);
    assert.ok(direct.gpu && direct.indexed.gpu);
    const boundary = await capture(7);
    assert.ok(boundary.gpu && boundary.indexed.forceBank);
    assert.equal(boundary.indexed.gpu, null);
    const packed = await capture(8);
    assert.ok(packed.forceBank && packed.indexed.forceBank);
    assert.equal(packed.gpu, null);
    assert.deepEqual(compiled, ["vx_xfb", "vx_xfb_indexed", "vx_xfb"]);
});
