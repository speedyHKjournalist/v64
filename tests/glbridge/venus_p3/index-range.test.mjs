import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import executor from "../../../src/browser/glbridge/vx/vx_executor.js";

test("index conversion and provoking vertex respect the bound range", t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "venus-index-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const writes = [], groups = [];
    const compute = { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} };
    const vx = Object.assign(Object.create(executor.VXExecutor.prototype), {
        stats: {}, transient: [], memory: () => ({ size: 1024, buffer: { size: 1024 } }),
        endPass() {}, resumePass() {}, encoder: () => ({ beginComputePass: () => compute }),
        device: {
            limits: { maxBufferSize: 4096, minStorageBufferOffsetAlignment: 64,
                maxStorageBufferBindingSize: 1024, maxComputeWorkgroupsPerDimension: 1 },
            createShaderModule({ code }) {
                const file = path.join(dir, "index.wgsl");
                fs.writeFileSync(file, code);
                execFileSync(process.env.NAGA || "naga", [file]);
            },
            createComputePipeline: () => ({ getBindGroupLayout() {} }),
            createBuffer: desc => desc,
            createBindGroup: ({ entries }) => groups.push(entries),
            queue: { writeBuffer: (_, offset, data) => writes.push([...data]) },
        },
    });
    const bytes = { memory: 1, offset: 70, size: 134 };
    assert.equal(vx.widenUint8Indices(bytes, 3, 200, true).size, 400);
    assert.deepEqual(writes, [[9, 128, 1, 0], [9, 3, 1, 0]]);
    assert.equal(groups[1][0].resource.offset + groups[1][0].resource.size, 204);
    assert.equal(vx.widenUint8Indices(bytes, 134, 5, false).size, 12);
    assert.equal(groups.length, 2);
    for(const type of [0, 1])
    {
        vx.provokingLast({ desc: {} }, 1, [8, 1, 2, 0, 0], 5, true,
            { memory: 1, offset: 64, size: 12, type });
        assert.equal(writes.at(-1)[9], type ? 1 : 4);
    }
});

test("ordered restart ignores markers past the end of a short binding", async () => {
    const draws = [], reads = [];
    const vx = Object.assign(Object.create(executor.VXExecutor.prototype), {
        state: { index: { type: 0, memory: 1, offset: 2, size: 6 }, xfb: {} },
        passInfo: {}, canSplitDescriptorPass: () => true, memory: () => ({ size: 16 }),
        readOrderedDrawBytes(_, offset, size) {
            reads.push([offset, size]);
            return Uint16Array.of(0, 1, 65535, 2, 65535, 3, 4, 5).buffer;
        },
        drawScissor: () => [0, 0, 8, 8], orderedColorBatch: () => 64,
        emitGeometry(_, draw) { draws.push(draw); },
    });
    const p = { geometry: { topology: 2 } };
    await vx.drawOrderedRestart(p, [6, 1, 0, -1, 0]);
    await vx.drawOrderedRestart(p, [3, 1, 5, 0, 0]);
    assert.deepEqual(reads, [[0, 8]]);
    assert.deepEqual(draws, [[1, 1, 0, -1, 0], [4, 1, 2, -1, 0], [3, 1, 5, 0, 0]]);
});

test("robust direct draws rebase only out-of-range indices and copy complete elements", () => {
    const source = { size: 64 };
    const calls = [];
    const vx = Object.assign(Object.create(executor.VXExecutor.prototype), {
        transient: [], device: { limits: { maxBufferSize: 4096 }, createBuffer: desc => desc },
        endPass() { calls.push("end"); }, resumePass() { calls.push("resume"); },
        copyBytes(...args) { calls.push(args); },
        encoder: () => ({ copyBufferToBuffer: (...args) => calls.push(args) }),
    });
    for(const type of [0, 1]) {
        const width = type ? 4 : 2;
        const binding = { buffer: source, offset: 8, size: 4 * width + 1, type };
        assert.equal(vx.robustIndices(binding, 1, 3), binding);
        const outside = vx.robustIndices(binding, 0xffffff9b, 7);
        assert.equal(outside.size, 7 * width);
        assert.equal(outside.offset, 0);
        assert.deepEqual(calls, []);
        const partial = vx.robustIndices(binding, 1, 4);
        assert.equal(partial.size, 4 * width);
        assert.deepEqual(calls.splice(0), ["end", [source, 8 + width, partial.buffer, 0, 3 * width], "resume"]);
    }
});

test("indexed feedback restarts winding and counts only complete primitives", async () => {
    const captures = [];
    const vx = Object.assign(Object.create(executor.VXExecutor.prototype), {
        device: { limits: { maxStorageBufferBindingSize: 1024 } },
        state: { index: { type: 0, memory: 1, offset: 0, size: 18 } },
        canSplitDescriptorPass: () => true, memory: () => ({ size: 20 }),
        readOrderedDrawBytes() { return Uint16Array.of(1, 2, 3, 4, 65535, 65535, 5, 6, 7, 8).buffer; },
        capture(_, args, topology, indices) { captures.push([args, topology, [...indices]]); },
    });
    const draw = [9, 2, 0, -1, 5];
    await vx.captureIndexed({}, draw, 4, true);
    await vx.captureIndexed({}, draw, 3, false);
    await vx.captureIndexed({}, draw, 5, true);
    await vx.captureIndexed({}, [3, 1, 9, 0, 0], 3, false);
    assert.deepEqual(captures, [
        [[9, 2, -1, 5], 3, [1, 2, 3, 2, 4, 3, 5, 6, 7]],
        [[9, 2, -1, 5], 3, [1, 2, 3, 4, 65535, 65535, 5, 6, 7]],
        [[9, 2, -1, 5], 3, [2, 3, 1, 3, 4, 1, 6, 7, 5]],
        [[3, 1, 0, 0], 3, [0, 0, 0]],
    ]);
});
