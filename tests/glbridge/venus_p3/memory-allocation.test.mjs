import assert from "node:assert/strict";
import { test } from "node:test";
import executor from "../../../src/browser/glbridge/vx/vx_executor.js";

test("unbound allocations do not consume GPU buffers and first use allocates once", () => {
    const vx = Object.create(executor.VXExecutor.prototype);
    vx.objects = new Map();
    let allocated = 0, destroyed = 0;
    vx.device = {
        limits: { maxBufferSize: 1 << 30 },
        createBuffer({ size }) {
            allocated++;
            return { size, destroy() { destroyed++; } };
        },
    };
    vx.createMemory(1, 1 << 30);
    vx.release(vx.memory(1));
    assert.equal(allocated, 0);
    vx.createMemory(2, 17);
    const m = vx.memory(2);
    assert.equal(m.size, 17);
    assert.equal(m.buffer.size, 20);
    assert.equal(m.buffer, m.buffer);
    assert.equal(allocated, 1);
    vx.release(m);
    assert.equal(destroyed, 1);
});

test("inline memory is populated before the command payload is reused", () => {
    const vx = Object.create(executor.VXExecutor.prototype);
    vx.objects = new Map();
    const mapped = new ArrayBuffer(8);
    let unmaps = 0;
    vx.device = {
        limits: { maxBufferSize: 1 << 30 },
        createBuffer({ mappedAtCreation }) {
            assert.equal(mappedAtCreation, true);
            return { getMappedRange: () => mapped, unmap() { unmaps++; } };
        },
    };
    const payload = new Uint32Array([123, 456]);
    vx.createMemory(1, 8, payload);
    payload.fill(0);
    vx.createMemory(1, 8, payload);
    assert.equal(unmaps, 1);
    assert.deepEqual([...new Uint32Array(mapped)], [123, 456]);
});

test("a UBO lowered to storage in one stage spills the same binding in the other", () => {
    const vx = Object.create(executor.VXExecutor.prototype);
    const stage = (stage, bindings) => [{ entries: [{ name: "main", stage, bindings }] },
        { entry: "main", stage: stage === "vertex" ? 1 : 16 }];
    const vertex = stage("vertex", [[0, 1, "uniform"], [1, 1, "storage"], [2, 4, "storage"]]);
    const fragment = stage("fragment", [[0, 1, "uniform"], [1, 1, "uniform"], [1, 4, "uniform"]]);
    assert.deepEqual(vx.spilledUniforms([vertex, fragment]), [65537]);
    assert.deepEqual(vx.spilledUniforms([fragment, vertex]), [65537]);
    assert.deepEqual(vx.spilledUniforms([vertex]), []);
});
