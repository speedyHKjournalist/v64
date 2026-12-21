import assert from "node:assert/strict";
import { test } from "node:test";
import { Memory, RESOURCE_HANDLERS } from "../../../src/graphics_adapters/virtio_gpu/venus_vk_resources.js";
import { translate } from "../../../src/graphics_adapters/virtio_gpu/venus_vk_commands.js";
import { VX } from "../../../src/graphics_adapters/renderer_protocol.js";

test("optimal transfer aliases exchange mip and layer bytes with a shared buffer", () => {
    const memory = new Memory(11, 4096, 0);
    const img = { type: "image", alias_key: "transfer", rid: 12, format: 37, texel_bytes: 4, image_type: 1,
        mips: 2, layers: 2, width: 8, height: 4, depth: 1, samples: 1, tiling: 0, usage: 3 };
    const ctx = { objects: new Map([[1, memory], [2, img], [3, { type: "buffer", memory, offset: 1024, size: 512 }]]) };
    const ops = [];
    const vk = { experimental_core14: true, vx: { command: (op, args) => ops.push([op, args]) } };
    RESOURCE_HANDLERS.vkBindImageMemory(vk, ctx, { image: 2, memory: 1, memoryOffset: 256 });
    const sub = { mipLevel: 1, baseArrayLayer: 1, layerCount: 1, aspectMask: 1 };
    const pRegions = [{ bufferOffset: 0, imageSubresource: sub, imageOffset: { x: 0, y: 0, z: 0 },
        imageExtent: { width: 4, height: 2, depth: 1 } }];
    const state = { written: new Map() };
    translate(vk, ctx, [["vkCmdCopyBufferToImage", { srcBuffer: 3, dstImage: 2, pRegions }],
        ["vkCmdCopyImageToBuffer", { srcImage: 2, dstBuffer: 3, pRegions }]], state);
    assert.ok(ops.every(([op]) => op === VX.COPY_BUFFER_IMAGE));
    assert.deepEqual(ops.map(([, a]) => [a[0], a[1], a[2], a[8], a[9], a[10]]), [
        [1, 11, 256, 0, 0, 2], [1, 11, 512, 1, 0, 2], [1, 11, 1024, 1, 1, 1],
        [0, 11, 256, 0, 0, 2], [0, 11, 512, 1, 0, 2],
        [1, 11, 256, 0, 0, 2], [1, 11, 512, 1, 0, 2], [0, 11, 1024, 1, 1, 1],
    ]);
    assert.deepEqual(state.written.get(memory), [[256, 512], [512, 576], [1024, 1056]]);
    const view = { ...img, rid: 15, usage: 5, memory: null };
    ctx.objects.set(4, view);
    RESOURCE_HANDLERS.vkBindImageMemory(vk, ctx, { image: 4, memory: 1, memoryOffset: 256 });
    assert.equal(view.rid, img.rid);
    assert.equal(img.transfer_layout, null);
});

for(const [format, texel] of [[9, 1], [74, 2], [98, 4], [97, 8], [109, 16]])
test("buffer and transfer image exchange bytes without changing neighbors, VkFormat " + format, () => {
    const memory = new Memory(11, 1024, 0);
    const bytes = new Uint8Array(1024).fill(0x77), texture = new Uint8Array(8 * texel);
    const img = { type: "image", alias_key: "transfer", rid: 12, format, texel_bytes: texel,
        image_type: 1, mips: 1, layers: 1, width: 4, height: 2, depth: 1, samples: 1, tiling: 0, usage: 3 };
    const ctx = { objects: new Map([[1, memory], [2, img], [3, { type: "buffer", memory, offset: 256, size: 512 }]]) };
    const vk = { experimental_core14: true, vx: { command(op, args, payload) {
        if(op === VX.UPDATE_BUFFER) return bytes.set(payload, args[1]);
        assert.equal(op, VX.COPY_BUFFER_IMAGE);
        const [upload, rid, offset, , pitch, , target, , , , , x, y, , width, height] = args;
        assert.equal(rid, 11);
        assert.equal(target, 12);
        for(let row = 0; row < height; row++)
        {
            const start = offset + row * (pitch || width) * texel, pixel = ((row + y) * 4 + x) * texel;
            if(upload) texture.set(bytes.subarray(start, start + width * texel), pixel);
            else bytes.set(texture.subarray(pixel, pixel + width * texel), start);
        }
    } } };
    RESOURCE_HANDLERS.vkBindImageMemory2(vk, ctx, { pBindInfos: [{ image: 2, memory: 1, memoryOffset: 256 }] });
    const x = texel < 4 ? 0 : 1, width = 4 - 2 * x;
    const start = (4 + x) * texel;
    const region = { bufferOffset: 128, imageSubresource: { aspectMask: 1, mipLevel: 0, baseArrayLayer: 0, layerCount: 1 },
        imageOffset: { x, y: 1, z: 0 }, imageExtent: { width, height: 1, depth: 1 } };
    const update = (dstOffset, pData) => ["vkCmdUpdateBuffer", { dstBuffer: 3, dstOffset, dataSize: pData.length, pData }];
    const a = Uint8Array.from({ length: width * texel }, (_, i) => i + 1), b = Uint8Array.from(a, x => 255 - x);
    translate(vk, ctx, [update(start, a), ["vkCmdCopyImageToBuffer", { srcImage: 2, dstBuffer: 3, pRegions: [region] }]],
        { written: new Map() });
    assert.deepEqual(bytes.slice(384, 384 + a.length), a);
    translate(vk, ctx, [update(128, b), ["vkCmdCopyBufferToImage", { srcBuffer: 3, dstImage: 2, pRegions: [region] }]],
        { written: new Map() });
    assert.deepEqual(bytes.slice(256 + start, 256 + start + a.length), b);
    assert.ok(bytes.slice(255, 256 + start).every(v => v === 0x77));
    assert.ok(bytes.slice(256 + start + a.length, 384).every(v => v === 0x77));
    assert.deepEqual(bytes.slice(384, 384 + b.length), b);
    assert.equal(bytes[384 + b.length], 0x77);
});
