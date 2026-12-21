import assert from "node:assert/strict";
import { test } from "node:test";
import { translate } from "../../../src/graphics_adapters/virtio_gpu/venus_vk_commands.js";
import { VX } from "../../../src/graphics_adapters/renderer_protocol.js";

test("an enclosing occlusion query accumulates rendering instances and resets for an empty interval", () => {
    const pool = { rid: 3, query_type: 0, count: 2, available: new Uint8Array(2), memory: { rid: 4 } };
    const ctx = { objects: new Map([[1, pool]]) };
    const ops = [];
    const vk = { vx: { command: (op, args, data) => ops.push([op, data ? JSON.parse(new TextDecoder().decode(data)).occlusion : args]) } };
    const query = { queryPool: 1, query: 1, flags: 0 };
    const rendering = [["vkCmdBeginRendering", { pRenderingInfo: { layerCount: 1,
        renderArea: { offset: { x: 0, y: 0 }, extent: { width: 4, height: 4 } } } }], ["vkCmdEndRendering", {}]];
    const state = { queries: new Map() };
    translate(vk, ctx, [["vkCmdBeginQuery", query], ...rendering, ...rendering, ["vkCmdEndQuery", query],
        ["vkCmdBeginQuery", { ...query, query: 0 }], ["vkCmdEndQuery", { ...query, query: 0 }]], state);
    assert.deepEqual(ops, [
        [VX.BEGIN_PASS, 3], [VX.BEGIN_QUERY, [3, 1]], [VX.END_QUERY, [3, 1, 4, 0]], [VX.END_PASS, []],
        [VX.BEGIN_PASS, 3], [VX.BEGIN_QUERY, [3, 1]], [VX.END_QUERY, [3, 1, 4, 1]], [VX.END_PASS, []],
        [VX.FILL_BUFFER, [4, 0, 0, 8, 0, 0]],
    ]);
    assert.deepEqual([...state.queries.get(pool).keys()], [1, 0]);
});
