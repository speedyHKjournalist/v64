import assert from "node:assert/strict";
import { test } from "node:test";
import { translate } from "../../../src/graphics_adapters/virtio_gpu/venus_vk_commands.js";
import { VX } from "../../../src/graphics_adapters/renderer_protocol.js";

test("resolve commands select a volume slice by Z and an array layer by subresource", () => {
    const ctx = { objects: new Map([[1, { rid: 11, image_type: 1, layers: 4 }],
        [2, { rid: 22, image_type: 2 }], [3, { rid: 33, image_type: 1 }]]) };
    const ops = [];
    const vk = { vx: { command: (op, args) => ops.push([op, ...args]) } };
    const info = (dstImage, baseArrayLayer, z) => ({ srcImage: 1, dstImage, pRegions: [{
        srcSubresource: { mipLevel: 0, baseArrayLayer: 1, layerCount: 1 },
        dstSubresource: { mipLevel: 2, baseArrayLayer, layerCount: 1 },
        srcOffset: { x: 1, y: 2, z: 0 }, dstOffset: { x: 3, y: 4, z },
        extent: { width: 8, height: 4, depth: 1 },
    }] });
    translate(vk, ctx, [["vkCmdResolveImage", info(2, 0, 7)],
        ["vkCmdResolveImage2", { pResolveImageInfo: info(3, 5, 0) }]], {});
    assert.deepEqual(ops, [
        [VX.RESOLVE_IMAGE, 11, 0, 1, 1, 2, 22, 2, 7, 3, 4, 8, 4, 1],
        [VX.RESOLVE_IMAGE, 11, 0, 1, 1, 2, 33, 2, 5, 3, 4, 8, 4, 1],
    ]);
});
