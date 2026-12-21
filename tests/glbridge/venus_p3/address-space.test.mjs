import assert from "node:assert/strict";
import { test } from "node:test";
import { VX } from "../../../src/graphics_adapters/renderer_protocol.js";
import { bind_address_space, buffer_address, publish_address_space, reserve_address_slot }
    from "../../../src/graphics_adapters/virtio_gpu/venus_address.js";

test("shared address binding preserves live pointers across frees and publishes only allocation ranges", () => {
    const device = { experimental_address: true }, ctx = { objects: new Map() };
    const allocate = (rid, size) => {
        const memory = { type: "memory", rid, size };
        assert.ok(reserve_address_slot(ctx, device, memory));
        ctx.objects.set(rid, memory);
        return memory;
    };
    const address = memory => buffer_address(device, { memory, usage: 0x20000, offset: 0 });
    const blocks = Array.from({ length: 13 }, (_, i) => allocate(i + 1, i === 4 ? 300 : 64));
    const addresses = blocks.map(address);
    assert.equal(new Set(addresses).size, blocks.length);
    assert.equal(addresses[5] - addresses[4], 512);
    ctx.objects.delete(5);
    assert.equal(address(allocate(14, 257)), addresses[4]);
    assert.equal(address(blocks[5]), addresses[5]);
    const calls = [], cb = {}, written = [];
    const vk = { new_rid: () => 15, vx: { command: (op, args) => calls.push([op, args]) } };
    const pipeline = { address_device: device, bind_point: 0, rid: 16 };
    for(let i = 0; i < 2; i++)
        bind_address_space(vk, ctx, pipeline, cb, m => written.push(m.rid));
    assert.equal(calls.filter(([op]) => op === VX.MEMORY_CREATE).length, 1);
    assert.equal(new Set(written).size, 13);
    publish_address_space(vk, cb);
    assert.equal(cb.packed_address, null);
    const copies = calls.filter(([op]) => op === VX.COPY_BUFFER).map(([, args]) => args);
    assert.equal(copies.length, 20);
    for(let i = 0; i < 10; i++)
    {
        const [rid, , , arena, offset, , size] = copies[i];
        assert.equal(arena, 15);
        assert.equal(size, rid === 14 ? 260 : 64);
        assert.deepEqual(copies[i + 10], [arena, offset, 0, rid, 0, 0, size, 0]);
    }
    assert.deepEqual(calls.at(-1), [VX.DESTROY, [15]]);
});

test("only declared descriptors can alias a physical address binding", () => {
    const device = { experimental_address: true }, ctx = { objects: new Map() };
    const memory = { type: "memory", rid: 1, size: 256 };
    assert.ok(reserve_address_slot(ctx, device, memory));
    ctx.objects.set(1, memory);
    const vk = { new_rid: () => 3, vx: { command() {} } };
    const pipeline = { address_device: device, rid: 2, address_spirv: new Uint8Array(new Uint32Array([
        0x07230203, 0x00010600, 0, 5, 0,
        4 << 16 | 71, 4, 33, 1, // Binding 1
        4 << 16 | 71, 4, 34, 0, // DescriptorSet 0
    ]).buffer) };
    const descriptor = { binding: 1, element: 1, type: 7, memory, offset: 0, size: 256 };
    const cb = { address_sets: new Map([[1, [descriptor]]]) };
    bind_address_space(vk, ctx, pipeline, cb, () => {});
    cb.address_sets.set(0, [descriptor]);
    assert.throws(() => bind_address_space(vk, ctx, pipeline, cb, () => {}), /single buffer descriptor/);
});
