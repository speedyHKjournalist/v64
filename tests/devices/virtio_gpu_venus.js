#!/usr/bin/env node

// virtio-gpu's Venus transport (level venus, src/graphics_adapters/virtio_gpu/
// venus.js), driven as Mesa's venus driver drives it: the capset, a context
// of capset 4, shared memory (HOST3D blobs of blob id 0) mapped into BAR4, a
// ring in it (vkCreateRingMESA), commands through the ring with their
// replies in a reply stream, the ring's head, ALIVE and FATAL status bits,
// indirect streams (vkExecuteCommandStreamsMESA), the seqno waits of
// SUBMIT_3D and of rings, and the instance and physical device queries that
// vulkaninfo makes. tests/devices/venus_guest_protocol.js (generated with
// the device's protocol, from Mesa's) encodes requests and decodes replies.

import assert from "assert/strict";
import { readFileSync } from "node:fs";
import url from "node:url";

const __dirname = url.fileURLToPath(new URL(".", import.meta.url));
process.on("unhandledRejection", exn => { throw exn; });

const TEST_RELEASE_BUILD = +process.env.TEST_RELEASE_BUILD;
const { V86 } = await import(TEST_RELEASE_BUILD ? "../../build/libv86.mjs" : "../../src/main.js");
const { GUEST, VenusReader, VenusWriter } = await import("./venus_guest_protocol.js");

// A renderer that keeps VX memory as bytes and runs its copies, fills,
// updates and reads; it answers at once (images and draws are not its)
const VX = (await import("../../src/graphics_adapters/renderer_protocol.js")).VX;
let to_device = null;
const vx_memory = new Map(), vx_log = [];
/** while held, batches wait for flush_renderer() (the GPU is slow) */
let held = null;
const flush_renderer = () => { const messages = held; held = null; for(const m of messages) renderer.post(m); };
const renderer = {
    "post": message => {
        if(message["type"] !== "submit") return;
        if(held) { held.push(message); return; }
        if(message["stream"] === "vx")
        {
            const words = new Uint32Array(message["bytes"].buffer, message["bytes"].byteOffset, message["bytes"].byteLength >> 2);
            for(let at = 4; at < words[2];)
            {
                const op = words[at], n = words[at + 1], b = words.subarray(at + 2, at + 2 + n);
                const bytes = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
                at += 2 + n;
                vx_log.push(op);
                if(op === VX.MEMORY_CREATE) vx_memory.set(b[0], new Uint8Array(b[1]));
                else if(op === VX.DESTROY) vx_memory.delete(b[0]);
                else if(op === VX.MEMORY_WRITE) vx_memory.get(b[0]).set(bytes.subarray(16, 16 + b[3]), b[1]);
                else if(op === VX.COPY_BUFFER) vx_memory.get(b[3]).set(vx_memory.get(b[0]).slice(b[1], b[1] + b[6]), b[4]);
                else if(op === VX.FILL_BUFFER) new DataView(vx_memory.get(b[0]).buffer).setUint32(b[1], b[5], true);
                else if(op === VX.MEMORY_READ)
                {
                    const data = vx_memory.get(b[0]).slice(b[1], b[1] + b[3]);
                    const answer = new Uint8Array(16 + data.length);
                    const v = new DataView(answer.buffer);
                    v.setUint32(0, b[4], true); v.setUint32(4, data.length, true); v.setUint32(12, 1, true);
                    answer.set(data, 16);
                    to_device({ "type": "write", "offset": 16 * 1024, "bytes": answer });
                }
            }
        }
        to_device({ "type": "done", "seq": message["seq"] });
    },
    "listen": handler => { to_device = handler; },
};

// hlt forever
const floppy = new Uint8Array(1474560);
floppy.set([0xfa, 0xf4, 0xeb, 0xfd]);
floppy[510] = 0x55;
floppy[511] = 0xAA;

const emulator = new V86({
    graphics_adapter: "virtio_gpu",
    graphics_adapter_test: { level: "venus", renderer },
    bios: { url: __dirname + "/../../bios/seabios.bin" },
    vga_bios: { url: __dirname + "/../../bios/vgabios.bin" },
    fda: { buffer: floppy.buffer },
    boot_order: 0x321,
    autostart: true,
    memory_size: 64 << 20,
    vram_size: 16 << 20,
    net_device: { type: "none" },
    disable_speaker: true,
    log_level: 0,
});
await new Promise(resolve => emulator.add_listener("emulator-ready", resolve));
await emulator.wait_until_vga_screen_contains("Booting from Floppy", { timeout_msec: 30000 });
await emulator.stop();

const cpu = emulator.v86.cpu, io = cpu.io;
const gpu = cpu.devices.graphics_adapter.device["virtio_gpu"];
const BDF = 0x12 << 3;
const pci_read = reg => { io.port_write32(0xcf8, 0x80000000 | BDF << 8 | reg); return io.port_read32(0xcfc) >>> 0; };
const pci_read8 = reg => pci_read(reg & ~3) >>> 8 * (reg & 3) & 0xFF;

// BAR4: 128 MiB at level venus
const HOSTMEM = 128 << 20;
const hostmem = (pci_read(0x20) & ~0xF) >>> 0;
assert.ok(hostmem && hostmem % HOSTMEM === 0, "BAR4 placed: " + hostmem.toString(16));

let common = 0, notify = 0;
const bar2 = (pci_read(0x18) & ~0xF) >>> 0;
for(let at = pci_read8(0x34); at; at = pci_read8(at + 1))
{
    if(pci_read8(at) !== 0x09) continue;
    const type = pci_read8(at + 3);
    if(type === 1) common = bar2 + pci_read(at + 8);
    if(type === 2) notify = bar2 + pci_read(at + 8);
}

// The transport
const write32 = (address, value) => { for(let i = 0; i < 4; i++) cpu.write8(address + i, value >>> 8 * i & 0xFF); };
const read32 = address => (cpu.read8(address) | cpu.read8(address + 1) << 8 | cpu.read8(address + 2) << 16 | cpu.read8(address + 3) << 24) >>> 0;
const write_bytes = (address, bytes) => bytes.forEach((b, i) => cpu.write8(address + i, b));
const read_bytes = (address, length) => Uint8Array.from({ length }, (_, i) => cpu.read8(address + i));
const w8 = (offset, value) => cpu.write8(common + offset, value);
const w16 = (offset, value) => { cpu.write8(common + offset, value & 0xFF); cpu.write8(common + offset + 1, value >> 8); };
const QUEUES = [{ size: 0, desc: 0x100000, avail: 0x101000, used: 0x102000, avail_idx: 0 },
    { size: 0, desc: 0x110000, avail: 0x111000, used: 0x112000, avail_idx: 0 }];

w8(20, 0);
w8(20, 3);
write32(common, 0);
const features0 = read32(common + 4);
assert.equal(features0 & 0x19, 0x19, "VIRGL, RESOURCE_BLOB, CONTEXT_INIT");
write32(common + 8, 0); write32(common + 12, features0);
write32(common + 8, 1); write32(common + 12, 1);
w8(20, 11);
QUEUES.forEach((q, i) => {
    w16(22, i);
    q.size = cpu.read8(common + 24) | cpu.read8(common + 25) << 8;
    write32(common + 32, q.desc); write32(common + 36, 0);
    write32(common + 40, q.avail); write32(common + 44, 0);
    write32(common + 48, q.used); write32(common + 52, 0);
    for(let j = 0; j < 0x3000; j += 4) write32(q.desc + j, 0);
    w16(28, 1);
});
w8(20, 15);

// One request at a time, each in its own slot; `done(slot)` says whether it was answered
const REQUEST = 0x200000, REPLY = 0x280000, SLOT = 0x1000;
let next_slot = 0;
function send(bytes, wait = true)
{
    const q = QUEUES[0];
    const slot = next_slot++ % 16;
    const head = slot * 2;
    write_bytes(REQUEST + slot * SLOT, bytes);
    for(let i = 0; i < 256; i += 4) write32(REPLY + slot * SLOT + i, 0xDEADBEEF);
    write32(q.desc + head * 16, REQUEST + slot * SLOT); write32(q.desc + head * 16 + 4, 0);
    write32(q.desc + head * 16 + 8, bytes.length);
    cpu.write8(q.desc + head * 16 + 12, 1); cpu.write8(q.desc + head * 16 + 14, head + 1);
    write32(q.desc + (head + 1) * 16, REPLY + slot * SLOT); write32(q.desc + (head + 1) * 16 + 4, 0);
    write32(q.desc + (head + 1) * 16 + 8, 256);
    cpu.write8(q.desc + (head + 1) * 16 + 12, 2);
    write32(q.avail + 4 + (q.avail_idx % q.size) * 2, head);
    q.avail_idx = q.avail_idx + 1 & 0xFFFF;
    cpu.write8(q.avail + 2, q.avail_idx & 0xFF);
    cpu.write8(q.avail + 3, q.avail_idx >> 8);
    const before = read32(q.used) >>> 16;
    cpu.write8(notify, 0);
    cpu.write8(notify + 1, 0);
    if(wait) assert.equal(read32(q.used) >>> 16, before + 1 & 0xFFFF, "answered at once");
    return slot;
}
const answer = slot => read32(REPLY + slot * SLOT);
const CTX = 1;
const control = (type, values, wait) => {
    const out = new Uint32Array(6 + values.length);
    out[0] = type;
    out[4] = CTX;
    out.set(values, 6);
    return send(new Uint8Array(out.buffer), wait);
};
const command = (type, ...values) => answer(control(type, values));
const OK = 0x1100, OK_CAPSET_INFO = 0x1102, OK_CAPSET = 0x1103, OK_MAP_INFO = 0x1106, ERR_INVALID_PARAMETER = 0x1205;

// ---------------------------------------------------------------------------
// The capset

let slot = control(0x0108, [2, 0]);
assert.equal(answer(slot), OK_CAPSET_INFO, "GET_CAPSET_INFO 2");
assert.deepEqual([read32(REPLY + slot * SLOT + 24), read32(REPLY + slot * SLOT + 28), read32(REPLY + slot * SLOT + 32)],
    [4, 0, 160], "capset 4 (Venus), version 0, 160 bytes");
slot = control(0x0109, [4, 0]);
assert.equal(answer(slot), OK_CAPSET, "GET_CAPSET 4");
const capset = Array.from({ length: 40 }, (_, i) => read32(REPLY + slot * SLOT + 24 + i * 4));
assert.equal(capset[0], 1, "wire format 1");
assert.equal(capset[1], (1 << 22 | 4 << 12 | 343) >>> 0, "vk.xml 1.4.343, Mesa 26.1.6's protocol");
assert.equal(capset[4], 1, "supports_blob_id_0");
assert.equal(capset[5] & 1, 0, "the extension mask's bit 0 clear: every extension of the protocol");
assert.deepEqual(capset.slice(37), [1, 1, 0], "allow_vk_wait_syncs, supports_multiple_timelines, not use_guest_vram");
console.log("PASS: the Venus capset");

// A context of capset 4 (CONTEXT_INIT)
assert.equal(command(0x0200, 0, 4), OK, "CTX_CREATE, capset 4");
assert.ok(gpu.venus.contexts.has(CTX));

// Shared memory: the ring's and the replies'
const RING_RES = 10, REPLY_RES = 11, STREAM_RES = 12;
const RING_SIZE = 0x21000, RING_AT = 0x100000, REPLY_AT = 0x200000, STREAM_AT = 0x300000;
const HOST3D = 2, MAPPABLE = 1;
const blob = (res, size, at) => {
    assert.equal(command(0x010C, res, HOST3D, MAPPABLE, 0, 0, 0, size, 0), OK, "RESOURCE_CREATE_BLOB, blob id 0");
    assert.equal(command(0x0208, res, 0, at, 0), OK_MAP_INFO, "MAP_BLOB");
};
blob(RING_RES, RING_SIZE, RING_AT);
blob(REPLY_RES, 0x10000, REPLY_AT);
blob(STREAM_RES, 0x10000, STREAM_AT);
assert.equal(command(0x010C, 13, HOST3D, MAPPABLE, 0, 0x1234, 0, 4096, 0), ERR_INVALID_PARAMETER, "blob id of no memory");

/** Encode commands */
const encode = (...commands) => {
    const w = new VenusWriter(64);
    for(const [name, a] of commands) GUEST[name][0](w, a);
    return w.result();
};
/** SUBMIT_3D of Venus commands */
const submit_3d = (bytes, wait) => {
    const words = new Uint32Array(Math.ceil(bytes.length / 4));
    new Uint8Array(words.buffer).set(bytes);
    return control(0x0207, [bytes.length, 0, ...words], wait);
};

// The ring (Mesa's layout: head, tail, status 64 bytes apart, then the buffer)
const RING_ID = 0x7f0012345678, HEAD = 0, TAIL = 64, STATUS = 128, BUFFER = 192, BUFFER_SIZE = 0x20000, EXTRA = BUFFER + BUFFER_SIZE;
const ring_base = hostmem + RING_AT;
assert.equal(answer(submit_3d(encode(["vkCreateRingMESA", { ring: RING_ID, pCreateInfo: {
    sType: 1000384000, pNext: { sType: 1000384006, maxReportingPeriodMicroseconds: 3000000 },
    resourceId: RING_RES, offset: 0, size: RING_SIZE, idleTimeout: 1000000,
    headOffset: HEAD, tailOffset: TAIL, statusOffset: STATUS, bufferOffset: BUFFER, bufferSize: BUFFER_SIZE,
    extraOffset: EXTRA, extraSize: 64 } }]))), OK, "vkCreateRingMESA");
assert.equal(read32(ring_base + STATUS) & 4, 4, "ALIVE");

let tail = 0;
/** Commands into the ring; the device reads them when the machine's timers run */
const ring_write = (bytes, run = true) => {
    for(let i = 0; i < bytes.length; i++) cpu.write8(ring_base + BUFFER + (tail + i & BUFFER_SIZE - 1), bytes[i]);
    tail = tail + bytes.length >>> 0;
    write32(ring_base + TAIL, tail);
    if(run) cpu.devices.display.timer(cpu.clock.now());
};
let reply_position = 0;
const REPLY_SLOT_SIZE = 0x2000;
/** A command with a reply, as the driver sends it: the reply stream first */
const call = (name, a) => {
    const at = reply_position;
    ring_write(encode(["vkSetReplyCommandStreamMESA", { pStream: { resourceId: REPLY_RES, offset: at, size: REPLY_SLOT_SIZE } }],
        [name, { cmd_flags: 1, ...a }]));
    assert.equal(read32(ring_base + HEAD), tail, name + ": the head is at the tail");
    reply_position = (reply_position + REPLY_SLOT_SIZE) % 0x10000;
    const bytes = read_bytes(hostmem + REPLY_AT + at, REPLY_SLOT_SIZE);
    const reply = GUEST[name][1](new VenusReader(bytes));
    return reply;
};

let reply = call("vkEnumerateInstanceVersion", { pApiVersion: 0 });
assert.equal(reply.ret, 0);
assert.equal(reply.pApiVersion >>> 12, 1 << 10 | 1, "Vulkan 1.1");
console.log("PASS: a ring, a command and its reply");

// ---------------------------------------------------------------------------
// What vulkaninfo and the driver ask

const INSTANCE = 0x1000, PHYSICAL_DEVICE = 0x2000;
reply = call("vkCreateInstance", { pCreateInfo: { sType: 1, pApplicationInfo: { sType: 0, pApplicationName: "venus test",
    apiVersion: 1 << 22 | 1 << 12 }, enabledExtensionCount: 0 }, pInstance: INSTANCE });
assert.equal(reply.ret, 0, "vkCreateInstance");

reply = call("vkEnumeratePhysicalDevices", { instance: INSTANCE, pPhysicalDeviceCount: 0, pPhysicalDevices: null });
assert.deepEqual([reply.ret, reply.pPhysicalDeviceCount], [0, 1], "one physical device");
reply = call("vkEnumeratePhysicalDevices", { instance: INSTANCE, pPhysicalDeviceCount: 1, pPhysicalDevices: [PHYSICAL_DEVICE] });
assert.deepEqual([reply.ret, reply.pPhysicalDeviceCount, reply.pPhysicalDevices], [0, 1, [PHYSICAL_DEVICE]]);

reply = call("vkEnumeratePhysicalDeviceGroups", { instance: INSTANCE, pPhysicalDeviceGroupCount: 1,
    pPhysicalDeviceGroupProperties: [{ sType: 1000070000, physicalDevices: new Array(32).fill(0) }] });
assert.equal(reply.pPhysicalDeviceGroupProperties[0].physicalDeviceCount, 1);
assert.equal(reply.pPhysicalDeviceGroupProperties[0].physicalDevices[0], PHYSICAL_DEVICE, "the group names the driver's id");

reply = call("vkGetPhysicalDeviceProperties", { physicalDevice: PHYSICAL_DEVICE, pProperties: {} });
assert.equal(reply.pProperties.deviceName, "v86 WebGPU");
assert.equal(reply.pProperties.limits.maxImageDimension2D, 8192);
assert.equal(reply.pProperties.limits.maxBoundDescriptorSets, 4);

// (the driver's chains, for a renderer of Vulkan 1.1)
const props2 = { sType: 1000059001, pNext: { sType: 1000071004, pNext: { sType: 1000168000, pNext: { sType: 1000094000,
    pNext: { sType: 1000196000 } } } } };
reply = call("vkGetPhysicalDeviceProperties2", { physicalDevice: PHYSICAL_DEVICE, pProperties: props2 });
const chain = s => { const out = {}; for(; s; s = s.pNext) out[s.sType] = s; return out; };
const got = chain(reply.pProperties.pNext);
assert.equal(got[1000094000].subgroupSize, 1, "VkPhysicalDeviceSubgroupProperties");
assert.equal(got[1000168000].maxMemoryAllocationSize, 1 << 30, "VkPhysicalDeviceMaintenance3Properties");
assert.equal(got[1000196000].driverName, "v86 WebGPU", "VkPhysicalDeviceDriverProperties");
assert.equal(reply.pProperties.properties.apiVersion >>> 12, 1 << 10 | 1);

reply = call("vkGetPhysicalDeviceFeatures2", { physicalDevice: PHYSICAL_DEVICE, pFeatures: { sType: 1000059000,
    pNext: { sType: 1000083000, pNext: { sType: 1000053001 } } } });
assert.equal(reply.pFeatures.features.robustBufferAccess, 1);
assert.equal(reply.pFeatures.features.geometryShader, 0);
assert.equal(reply.pFeatures.pNext.sType, 1000083000, "the chain comes back in its order");

reply = call("vkGetPhysicalDeviceQueueFamilyProperties2", { physicalDevice: PHYSICAL_DEVICE, pQueueFamilyPropertyCount: 4,
    pQueueFamilyProperties: Array.from({ length: 4 }, () => ({ sType: 1000059005 })) });
assert.equal(reply.pQueueFamilyPropertyCount, 1);
assert.equal(reply.pQueueFamilyProperties[0].queueFamilyProperties.queueFlags, 7, "graphics, compute, transfer");

reply = call("vkGetPhysicalDeviceMemoryProperties2", { physicalDevice: PHYSICAL_DEVICE, pMemoryProperties: { sType: 1000059006 } });
const memory = reply.pMemoryProperties.memoryProperties;
assert.equal(memory.memoryTypeCount, 3);
assert.deepEqual(memory.memoryTypes.slice(0, 3).map(t => t.propertyFlags), [1, 6, 14]);

reply = call("vkGetPhysicalDeviceFormatProperties2", { physicalDevice: PHYSICAL_DEVICE, format: 37, pFormatProperties: { sType: 1000059002 } });
const rgba8 = reply.pFormatProperties.formatProperties;
assert.equal(rgba8.optimalTilingFeatures & 0x1181, 0x1181, "R8G8B8A8_UNORM: sampled, linear filter, color attachment, blend");
assert.equal(rgba8.bufferFeatures & 0x40, 0x40, "and a vertex format");
for(const [format, depth_compare] of [[124, true], [126, true], [127, false], [37, false]])
{
    const { pFormatProperties } = call("vkGetPhysicalDeviceFormatProperties2", { physicalDevice: PHYSICAL_DEVICE, format,
        pFormatProperties: { sType: 1000059002, pNext: { sType: 1000360000 } } });
    const flags = pFormatProperties.formatProperties.optimalTilingFeatures;
    assert.equal(pFormatProperties.pNext.optimalTilingFeatures, flags + (depth_compare ? 0x200000000 : 0), "VkFormatProperties3 bits");
}

reply = call("vkGetPhysicalDeviceImageFormatProperties2", { physicalDevice: PHYSICAL_DEVICE,
    pImageFormatInfo: { sType: 1000059004, format: 37, type: 1, tiling: 0, usage: 0x14, flags: 0 },
    pImageFormatProperties: { sType: 1000059003 } });
assert.equal(reply.ret, 0);
assert.equal(reply.pImageFormatProperties.imageFormatProperties.maxExtent.width, 8192);
assert.equal(reply.pImageFormatProperties.imageFormatProperties.sampleCounts, 5, "1 and 4 samples");
for(const format of [98, 99])
{
    const integer = call("vkGetPhysicalDeviceImageFormatProperties2", { physicalDevice: PHYSICAL_DEVICE,
        pImageFormatInfo: { sType: 1000059004, format, type: 1, tiling: 0, usage: 0x14, flags: 0 },
        pImageFormatProperties: { sType: 1000059003 } });
    assert.equal(integer.ret, 0);
    assert.equal(integer.pImageFormatProperties.imageFormatProperties.sampleCounts, 1, "R32 integer textures are single-sampled");
}
reply = call("vkGetPhysicalDeviceImageFormatProperties2", { physicalDevice: PHYSICAL_DEVICE,
    pImageFormatInfo: { sType: 1000059004, format: 106, type: 1, tiling: 0, usage: 0x4, flags: 0 },
    pImageFormatProperties: { sType: 1000059003 } });
assert.equal(reply.ret, -11, "R32G32B32_SFLOAT images: VK_ERROR_FORMAT_NOT_SUPPORTED");

reply = call("vkEnumerateDeviceExtensionProperties", { physicalDevice: PHYSICAL_DEVICE, pLayerName: null, pPropertyCount: 0, pProperties: null });
assert.equal(reply.ret, 0, "device extension count");
const count = reply.pPropertyCount;
reply = call("vkEnumerateDeviceExtensionProperties", { physicalDevice: PHYSICAL_DEVICE, pLayerName: null, pPropertyCount: count,
    pProperties: new Array(count).fill(0).map(() => ({})) });
assert.deepEqual([reply.ret, reply.pPropertyCount, reply.pProperties.length], [0, count, count], "device extension list");
const MEMORY_MODEL_EXT = "VK_KHR_vulkan_memory_model";
assert.ok(!reply.pProperties.some(p => p.extensionName === MEMORY_MODEL_EXT), "device extension list with default settings");
assert.ok(reply.pProperties.some(p => p.extensionName === "VK_KHR_driver_properties"));
assert.equal(reply.pProperties.find(p => p.extensionName === "VK_KHR_external_semaphore")?.specVersion, 1);
assert.ok(reply.pProperties.some(p => p.extensionName === "VK_EXT_private_data"), "Mesa implements private data in the guest");
// transform feedback (VX captures in a compute pass), and more uniform buffers a stage than WebGPU's 12 (VX makes the rest storage)
assert.ok(reply.pProperties.some(p => p.extensionName === "VK_EXT_transform_feedback"), "VK_EXT_transform_feedback");
reply = call("vkGetPhysicalDeviceFeatures2", { physicalDevice: PHYSICAL_DEVICE, pFeatures: { sType: 1000059000, pNext: { sType: 1000028000 } } });
assert.deepEqual([reply.pFeatures.pNext.transformFeedback, reply.pFeatures.pNext.geometryStreams], [1, 0], "VkPhysicalDeviceTransformFeedbackFeaturesEXT");
reply = call("vkGetPhysicalDeviceProperties2", { physicalDevice: PHYSICAL_DEVICE, pProperties: { sType: 1000059001, pNext: { sType: 1000028001 } } });
const xfb_properties = reply.pProperties.pNext;
assert.deepEqual([xfb_properties.maxTransformFeedbackStreams, xfb_properties.maxTransformFeedbackBuffers, xfb_properties.transformFeedbackQueries], [1, 4, 1],
    "VkPhysicalDeviceTransformFeedbackPropertiesEXT");
assert.equal(reply.pProperties.properties.limits.maxPerStageDescriptorUniformBuffers, 14, "14 uniform buffers a stage");
console.log("PASS: the instance and physical device queries");

// The serial compute experiment is off by default and negotiated per logical device.
{
    const MEMORY_MODEL_FEATURES = 1000211000, VULKAN_1_2_FEATURES = 51;
    const REJECTED_DEVICE = 0x2100, SERIAL_DEVICE = 0x2101, PLAIN_DEVICE = 0x2102, EXT_ONLY_DEVICE = 0x2103;
    const VK_INCOMPLETE = 5, VK_ERROR_EXTENSION_NOT_PRESENT = -7, VK_ERROR_FEATURE_NOT_PRESENT = -8;
    const memory_model_features = (invoke, sType) => {
        const { pFeatures } = invoke("vkGetPhysicalDeviceFeatures2", { physicalDevice: PHYSICAL_DEVICE,
            pFeatures: { sType: 1000059000, pNext: { sType } } });
        const features = pFeatures.pNext;
        assert.equal(features.sType, sType);
        return [features.vulkanMemoryModel, features.vulkanMemoryModelDeviceScope,
            features.vulkanMemoryModelAvailabilityVisibilityChains];
    };
    const extensions = (invoke, capacity) => invoke("vkEnumerateDeviceExtensionProperties", {
        physicalDevice: PHYSICAL_DEVICE, pLayerName: null, pPropertyCount: capacity ?? 0,
        pProperties: capacity === undefined ? null : Array.from({ length: capacity }, () => ({})),
    });
    const create_device = (invoke, pDevice, ppEnabledExtensionNames = [], pNext = null) => invoke("vkCreateDevice", {
        physicalDevice: PHYSICAL_DEVICE, pDevice, pCreateInfo: { sType: 3, pNext,
            queueCreateInfoCount: 1, pQueueCreateInfos: [{ sType: 2, queueFamilyIndex: 0, queueCount: 1, pQueuePriorities: [1] }],
            enabledExtensionCount: ppEnabledExtensionNames.length, ppEnabledExtensionNames },
    }).ret;
    const model = gpu.venus.vk, ctx = gpu.venus.contexts.get(CTX);
    const extension = [MEMORY_MODEL_EXT];
    const requested = { sType: MEMORY_MODEL_FEATURES, vulkanMemoryModel: 1, vulkanMemoryModelDeviceScope: 1 };
    for(const type of [MEMORY_MODEL_FEATURES, VULKAN_1_2_FEATURES])
    {
        assert.deepEqual(memory_model_features(call, type), [0, 0, 0], "default memory model feature query");
    }
    assert.equal(create_device(call, REJECTED_DEVICE, extension, requested), VK_ERROR_EXTENSION_NOT_PRESENT);
    assert.equal(create_device(call, REJECTED_DEVICE, [], requested), VK_ERROR_FEATURE_NOT_PRESENT);
    assert.equal(create_device(call, REJECTED_DEVICE, ["constructor"]), VK_ERROR_EXTENSION_NOT_PRESENT);
    for(const pNext of [{ sType: 49, protectedMemory: 1 }, { sType: 51, descriptorIndexing: 1 },
        { sType: 51, separateDepthStencilLayouts: 1 }, { sType: 1000241000, separateDepthStencilLayouts: 1 },
        { sType: 53, maintenance4: 1 }, { sType: 1000413000, maintenance4: 1 }, { sType: 1000286000, nullDescriptor: 1 },
        { sType: 1000059000, features: { sparseBinding: 1 } }])
    {
        assert.equal(create_device(call, REJECTED_DEVICE, [], pNext), VK_ERROR_FEATURE_NOT_PRESENT);
    }
    assert.ok(!ctx.objects.has(REJECTED_DEVICE));
    assert.equal(create_device(call, PLAIN_DEVICE), 0);
    const separate_layouts = sType => call("vkGetPhysicalDeviceFeatures2", { physicalDevice: PHYSICAL_DEVICE,
        pFeatures: { sType: 1000059000, pNext: { sType } } }).pFeatures.pNext.separateDepthStencilLayouts;
    assert.equal(separate_layouts(51), 0);
    assert.equal(separate_layouts(1000241000), 0);
    model.experimental_separate_depth_stencil = true;
    assert.equal(separate_layouts(51), 1);
    assert.equal(separate_layouts(1000241000), 1);
    model.experimental_separate_depth_stencil = false;

    const maintenance4 = sType => call("vkGetPhysicalDeviceFeatures2", { physicalDevice: PHYSICAL_DEVICE,
        pFeatures: { sType: 1000059000, pNext: { sType } } }).pFeatures.pNext.maintenance4;
    assert.equal(maintenance4(53), 0);
    assert.equal(maintenance4(1000413000), 0);
    model.experimental_maintenance4 = true;
    assert.equal(maintenance4(53), 1);
    assert.equal(maintenance4(1000413000), 1);
    assert.ok(extensions(call, count + 1).pProperties.some(p => p.extensionName === "VK_KHR_maintenance4"));
    assert.equal(create_device(call, REJECTED_DEVICE, [], { sType: 1000413000, maintenance4: 1 }), VK_ERROR_FEATURE_NOT_PRESENT);
    assert.equal(create_device(call, REJECTED_DEVICE, ["VK_KHR_maintenance4"], { sType: 1000413000, maintenance4: 1 }), 0);
    call("vkDestroyDevice", { device: REJECTED_DEVICE });
    model.experimental_maintenance4 = false;

    const other_reply = new Uint8Array(REPLY_SLOT_SIZE);
    const other = new gpu.venus.constructor({ hostmem_bytes: () => other_reply }, new model.constructor({ guest_private_data: true }));
    other.create_context(CTX);
    const other_ctx = other.contexts.get(CTX);
    const other_blob = other.create_blob(REPLY_RES, CTX, MAPPABLE, 0, other_reply.length);
    other_blob.map_offset = 0;
    const call_other = (name, args) => {
        other_ctx.reply = { blob: other_blob, offset: 0, size: other_reply.length, position: 0 };
        const request = new VenusReader(encode([name, { cmd_flags: 1, ...args }]));
        assert.equal(other.command(other_ctx, request), null);
        return GUEST[name][1](new VenusReader(other_reply));
    };
    assert.equal(call_other("vkCreateInstance", { pCreateInfo: { sType: 1 }, pInstance: INSTANCE }).ret, 0);
    assert.equal(call_other("vkEnumeratePhysicalDevices", { instance: INSTANCE, pPhysicalDeviceCount: 1,
        pPhysicalDevices: [PHYSICAL_DEVICE] }).ret, 0);

    model.experimental_serial_compute = true;
    const first = extensions(call);
    assert.deepEqual([first.ret, first.pPropertyCount, first.pProperties], [0, count + 1, null]);
    const short = extensions(call, count);
    assert.deepEqual([short.ret, short.pPropertyCount, short.pProperties.length], [VK_INCOMPLETE, count, count]);
    const full = extensions(call, first.pPropertyCount);
    assert.deepEqual([full.ret, full.pPropertyCount, full.pProperties.length], [0, count + 1, count + 1]);
    assert.deepEqual(full.pProperties.filter(p => p.extensionName === MEMORY_MODEL_EXT),
        [{ extensionName: MEMORY_MODEL_EXT, specVersion: 3 }]);
    for(const type of [MEMORY_MODEL_FEATURES, VULKAN_1_2_FEATURES])
    {
        assert.deepEqual(memory_model_features(call, type), [1, 1, 0], "opted-in memory model feature query");
    }
    assert.equal(create_device(call, REJECTED_DEVICE, extension, { ...requested, vulkanMemoryModelAvailabilityVisibilityChains: 1 }),
        VK_ERROR_FEATURE_NOT_PRESENT, "availability and visibility chains");
    assert.equal(create_device(call, REJECTED_DEVICE, extension, { ...requested, vulkanMemoryModel: 0 }),
        VK_ERROR_FEATURE_NOT_PRESENT, "Device scope depends on vulkanMemoryModel");
    assert.equal(create_device(call, REJECTED_DEVICE, [], requested), VK_ERROR_FEATURE_NOT_PRESENT, "memory model requires its extension");
    assert.ok(!ctx.objects.has(REJECTED_DEVICE));
    assert.equal(create_device(call, SERIAL_DEVICE, extension, requested), 0);
    assert.equal(ctx.objects.get(SERIAL_DEVICE).experimental_serial_compute, true);
    assert.equal(create_device(call, EXT_ONLY_DEVICE, extension), 0);
    assert.ok(!ctx.objects.get(EXT_ONLY_DEVICE).experimental_serial_compute, "extension enabled without the feature");
    assert.ok(!ctx.objects.get(PLAIN_DEVICE).experimental_serial_compute, "existing logical device");

    const isolated = extensions(call_other, count + 1);
    assert.deepEqual([isolated.ret, isolated.pPropertyCount], [0, count], "second Venus instance's extension count");
    assert.ok(!isolated.pProperties.some(p => p.extensionName === MEMORY_MODEL_EXT));
    assert.deepEqual(memory_model_features(call_other, MEMORY_MODEL_FEATURES), [0, 0, 0]);
    assert.equal(create_device(call_other, REJECTED_DEVICE, extension, requested), VK_ERROR_EXTENSION_NOT_PRESENT);
    assert.ok(!other_ctx.objects.has(REJECTED_DEVICE));

    model.experimental_serial_compute = false;
    ring_write(encode(...[SERIAL_DEVICE, PLAIN_DEVICE, EXT_ONLY_DEVICE].map(device => ["vkDestroyDevice", { device }])));
    other.destroy_context(CTX);
}
console.log("PASS: per-device opt-in for VK_KHR_vulkan_memory_model");

// P1 address-space and descriptor opt-ins must leave the default device intact.
{
    const query = () => call("vkGetPhysicalDeviceProperties2", { physicalDevice: PHYSICAL_DEVICE,
        pProperties: { sType: 1000059001 } }).pProperties.properties.limits;
    const tuple = limits => [limits.maxBoundDescriptorSets, limits.maxPerStageDescriptorUniformBuffers,
        limits.maxPerStageDescriptorStorageBuffers, limits.maxPushConstantsSize];
    assert.deepEqual(tuple(query()), [4, 14, 8, 128]);
    gpu.venus.vk.experimental_descriptors = true;
    assert.deepEqual(tuple(query()), [7, 15, 8, 256]);
    gpu.venus.vk.experimental_descriptors = false;
    assert.deepEqual(tuple(query()), [4, 14, 8, 128]);
    const default_state = gpu.venus.vk.get_state();
    assert.equal(default_state.length, 6, "guest private data requires no experimental profile tag");
    gpu.venus.vk.set_state([...default_state, 2048], []);
    const feature = () => call("vkGetPhysicalDeviceFeatures2", { physicalDevice: PHYSICAL_DEVICE,
        pFeatures: { sType: 1000059000, pNext: { sType: 1000257000 } } }).pFeatures.pNext;
    assert.equal(feature().bufferDeviceAddress, 0);
    gpu.venus.vk.experimental_address = true;
    const exposed = feature();
    assert.deepEqual([exposed.bufferDeviceAddress, exposed.bufferDeviceAddressCaptureReplay, exposed.bufferDeviceAddressMultiDevice], [1, 0, 0]);
    const state = gpu.venus.vk.get_state();
    gpu.venus.vk.set_state([...state.slice(0, 6), state[6] | 2048], []);
    gpu.venus.vk.experimental_address = false;
    assert.throws(() => gpu.venus.vk.set_state(state, []), /experimental device profile/);
}
console.log("PASS: experimental descriptor limits and buffer addresses are isolated");

// Descriptor set layout support is independent of the pipeline layout limits.
{
    const model = gpu.venus.vk;
    const device = 0x2104, layout = 0x2105, pool = 0x2106, src = 0x2107, dst = 0x2108;
    const type = 1000138000, feature = { sType: 1000138000, inlineUniformBlock: 1 };
    const create_info = {
        sType: 3, pNext: feature, queueCreateInfoCount: 1,
        pQueueCreateInfos: [{ sType: 2, queueFamilyIndex: 0, queueCount: 1, pQueuePriorities: [1] }],
        enabledExtensionCount: 1, ppEnabledExtensionNames: ["VK_EXT_inline_uniform_block"],
    };
    const features = sType => call("vkGetPhysicalDeviceFeatures2", { physicalDevice: PHYSICAL_DEVICE,
        pFeatures: { sType: 1000059000, pNext: { sType } } }).pFeatures.pNext;
    assert.equal(features(53).inlineUniformBlock, 0);
    assert.equal(features(1000295000).privateData, 1);
    assert.equal(features(53).privateData, 1);

    model.experimental_inline_uniform_block = true;
    assert.equal(features(type).inlineUniformBlock, 1);
    const { inlineUniformBlock, descriptorBindingInlineUniformBlockUpdateAfterBind } = features(53);
    assert.deepEqual([inlineUniformBlock, descriptorBindingInlineUniformBlockUpdateAfterBind], [1, 0]);
    assert.equal(call("vkCreateDevice", { physicalDevice: PHYSICAL_DEVICE, pDevice: device, pCreateInfo: create_info }).ret, 0);
    const inline = (binding, descriptorCount) => ({ binding, descriptorType: type, descriptorCount, stageFlags: 32 });
    const properties = call("vkGetPhysicalDeviceProperties2", { physicalDevice: PHYSICAL_DEVICE,
        pProperties: { sType: 1000059001, pNext: { sType: 1000138001 } } }).pProperties.pNext;
    const core_properties = call("vkGetPhysicalDeviceProperties2", { physicalDevice: PHYSICAL_DEVICE,
        pProperties: { sType: 1000059001, pNext: { sType: 54 } } }).pProperties.pNext;
    assert.equal(core_properties.maxInlineUniformBlockSize, properties.maxInlineUniformBlockSize);
    assert.equal(core_properties.maxDescriptorSetInlineUniformBlocks, properties.maxDescriptorSetInlineUniformBlocks);
    const pBindings = Array.from({ length: properties.maxDescriptorSetInlineUniformBlocks + 1 },
        (_, n) => inline(n, properties.maxInlineUniformBlockSize));
    reply = call("vkGetDescriptorSetLayoutSupport", { device, pSupport: { sType: 1000168001 },
        pCreateInfo: { sType: 32, bindingCount: pBindings.length, pBindings } });
    assert.equal(reply.pSupport.supported, 1, "set layout support considers the total descriptor count");

    assert.equal(call("vkCreateDescriptorSetLayout", { device, pSetLayout: layout,
        pCreateInfo: { sType: 32, bindingCount: 3, pBindings: [inline(9, 8), inline(4, 8), inline(5, 0)] } }).ret, 0);
    assert.equal(call("vkCreateDescriptorPool", { device, pDescriptorPool: pool,
        pCreateInfo: { sType: 33, maxSets: 2, poolSizeCount: 1, pPoolSizes: [{ type, descriptorCount: 32 }],
            pNext: { sType: 1000138003, maxInlineUniformBlockBindings: 4 } } }).ret, 0);
    assert.equal(call("vkAllocateDescriptorSets", { device, pDescriptorSets: [src, dst],
        pAllocateInfo: { sType: 34, descriptorPool: pool, descriptorSetCount: 2, pSetLayouts: [layout, layout] } }).ret, 0);

    const pData = Uint8Array.from({ length: 8 }, (_, i) => i + 1);
    ring_write(encode(["vkUpdateDescriptorSets", { device, descriptorWriteCount: 1,
        pDescriptorWrites: [{ sType: 35, dstSet: src, dstBinding: 4, dstArrayElement: 4, descriptorCount: pData.length,
            descriptorType: type, pNext: { sType: 1000138002, dataSize: pData.length, pData } }],
        descriptorCopyCount: 1, pDescriptorCopies: [{ sType: 36, srcSet: src, srcBinding: 4, srcArrayElement: 4,
            dstSet: dst, dstBinding: 4, dstArrayElement: 4, descriptorCount: pData.length }] }]));
    const objects = gpu.venus.contexts.get(CTX).objects;
    assert.deepEqual(Array.from(objects.get(dst).descriptors.get(4 * 1024).bytes), [0, 0, 0, 0, 1, 2, 3, 4]);
    assert.deepEqual(Array.from(objects.get(dst).descriptors.get(9 * 1024).bytes), [5, 6, 7, 8, 0, 0, 0, 0]);
    ring_write(encode(["vkDestroyDescriptorPool", { device, descriptorPool: pool }],
        ["vkDestroyDescriptorSetLayout", { device, descriptorSetLayout: layout }], ["vkDestroyDevice", { device }]));
    assert.ok(!objects.has(src) && !objects.has(dst), "destroying the pool releases the inline data");
    model.experimental_inline_uniform_block = false;
}
console.log("PASS: inline uniform block layout support, byte updates and copies");

// Keep the new experimental feature bits independent of the default device.
{
    const vk = gpu.venus.vk;
    const query = () => call("vkGetPhysicalDeviceFeatures2", { physicalDevice: PHYSICAL_DEVICE,
        pFeatures: { sType: 1000059000, pNext: { sType: 1000286000 } } }).pFeatures;
    const device = 0x2110;
    const create = pEnabledFeatures => call("vkCreateDevice", { physicalDevice: PHYSICAL_DEVICE, pDevice: device,
        pCreateInfo: { sType: 3, pEnabledFeatures } }).ret;
    assert.equal(query().features.depthClamp, 0);
    assert.equal(query().pNext.nullDescriptor, 0);
    assert.equal(create({ depthClamp: 1 }), -8);
    vk.experimental_depth_clamp = true;
    vk.experimental_null_descriptor = true;
    assert.equal(query().features.depthClamp, 1);
    const { nullDescriptor, robustBufferAccess2, robustImageAccess2 } = query().pNext;
    assert.deepEqual([nullDescriptor, robustBufferAccess2, robustImageAccess2], [1, 0, 0]);
    const { robustStorageBufferAccessSizeAlignment, robustUniformBufferAccessSizeAlignment } =
        call("vkGetPhysicalDeviceProperties2", { physicalDevice: PHYSICAL_DEVICE,
            pProperties: { sType: 1000059001, pNext: { sType: 1000286001 } } }).pProperties.pNext;
    assert.deepEqual([Number(robustStorageBufferAccessSizeAlignment), Number(robustUniformBufferAccessSizeAlignment)], [4, 16]);
    assert.equal(create({ depthClamp: 1 }), 0);
    ring_write(encode(["vkDestroyDevice", { device }]));
    vk.experimental_depth_clamp = false;
    vk.experimental_null_descriptor = false;
}
console.log("PASS: scoped depth clamp and null descriptor capability negotiation");

{
    const vk = gpu.venus.vk;
    const alias = 1000276000, device = 0x2111;
    const extension = "VK_EXT_shader_demote_to_helper_invocation";
    const query = sType => call("vkGetPhysicalDeviceFeatures2", { physicalDevice: PHYSICAL_DEVICE,
        pFeatures: { sType: 1000059000, pNext: { sType } } }).pFeatures.pNext.shaderDemoteToHelperInvocation;
    const create = extensions => call("vkCreateDevice", { physicalDevice: PHYSICAL_DEVICE, pDevice: device,
        pCreateInfo: { sType: 3, enabledExtensionCount: extensions.length, ppEnabledExtensionNames: extensions,
            pNext: { sType: alias, shaderDemoteToHelperInvocation: 1 } } }).ret;
    const original = vk.get_state();
    assert.equal(original[7], undefined);
    assert.equal(query(alias), 0);
    assert.equal(create([extension]), -7, "the default device rejects the experimental extension");
    vk.experimental_helper_query = true;
    assert.equal(query(alias), 1);
    assert.equal(query(53), 1, "the core feature structure uses the same experimental value");
    assert.equal(create([]), -8, "the experiment requires the guest to enable the extension");
    assert.equal(create([extension]), 0);
    ring_write(encode(["vkDestroyDevice", { device }]));
    assert.throws(() => vk.set_state(original, []), /same experimental device profile/);
    const experimental = vk.get_state();
    assert.equal(experimental[7], 1);
    vk.experimental_helper_query = false;
    assert.throws(() => vk.set_state(experimental, []), /same experimental device profile/);
}
console.log("PASS: scoped helper invocation negotiation and snapshot profiles");

{
    const vk = gpu.venus.vk, device = 0x2115;
    const feature = () => call("vkGetPhysicalDeviceFeatures", { physicalDevice: PHYSICAL_DEVICE,
        pFeatures: {} }).pFeatures.multiViewport;
    const limit = () => call("vkGetPhysicalDeviceProperties2", { physicalDevice: PHYSICAL_DEVICE,
        pProperties: { sType: 1000059001 } }).pProperties.properties.limits.maxViewports;
    const create = () => call("vkCreateDevice", { physicalDevice: PHYSICAL_DEVICE, pDevice: device,
        pCreateInfo: { sType: 3, pEnabledFeatures: { multiViewport: 1 } } }).ret;
    const original = vk.get_state();
    assert.equal(feature(), 0);
    assert.equal(limit(), 1);
    assert.equal(create(), -8);
    vk.experimental_multi_viewport = true;
    assert.equal(feature(), 1);
    assert.equal(limit(), 16);
    assert.equal(create(), 0);
    ring_write(encode(["vkDestroyDevice", { device }]));
    const experimental = vk.get_state();
    assert.equal(experimental[6] || 0, original[6] || 0);
    assert.equal(experimental[7], (original[7] || 0) | 16);
    assert.throws(() => vk.set_state(original, []), /same experimental device profile/);
    vk.experimental_geometry = true;
    assert.throws(() => vk.set_state(experimental, []), /same experimental device profile/);
    vk.experimental_geometry = false;
    vk.experimental_multi_viewport = false;
    assert.throws(() => vk.set_state(experimental, []), /same experimental device profile/);
}
console.log("PASS: scoped multi-viewport negotiation and snapshot profiles");

{
    const vk = gpu.venus.vk, device = 0x2116;
    const params = { physicalDevice: PHYSICAL_DEVICE, format: 133, type: 1, tiling: 0, usage: 7, flags: 0 };
    const image = changes => call("vkGetPhysicalDeviceImageFormatProperties", { ...params, ...changes });
    const features = () => call("vkGetPhysicalDeviceFeatures", { physicalDevice: PHYSICAL_DEVICE }).pFeatures;
    const format = format => call("vkGetPhysicalDeviceFormatProperties", { physicalDevice: PHYSICAL_DEVICE, format }).pFormatProperties;
    const create = () => call("vkCreateDevice", { physicalDevice: PHYSICAL_DEVICE, pDevice: device,
        pCreateInfo: { sType: 3, pEnabledFeatures: { textureCompressionBC: 1 } } }).ret;
    assert.equal(image({}).ret, -11);
    vk.experimental_bc = true;
    assert.equal(format(133).optimalTilingFeatures, 0xc001 | 0x1000);
    assert.equal(image({}).pImageFormatProperties.sampleCounts, 1);
    assert.equal(image({ type: 2 }).ret, -11);
    assert.equal(image({ usage: 8 }).ret, -11);
    assert.equal(features().textureCompressionBC, 0);
    assert.equal(create(), -8);
    const scoped = vk.get_state();
    vk.experimental_bc_native = true;
    assert.equal(features().textureCompressionBC, 1);
    for(let code = 131; code <= 146; code++) assert.equal(format(code).optimalTilingFeatures, 0xd401);
    assert.equal(image({ format: 146, type: 2 }).ret, 0);
    assert.equal(image({ format: 146, usage: 8 }).ret, -11);
    assert.equal(create(), 0);
    ring_write(encode(["vkDestroyDevice", { device }]));
    const native = vk.get_state();
    assert.equal(native[7], (scoped[7] || 0) | 32);
    assert.throws(() => vk.set_state(scoped, []), /same experimental device profile/);
    vk.experimental_bc_native = false;
    assert.throws(() => vk.set_state(native, []), /same experimental device profile/);
    vk.experimental_bc = false;
}
console.log("PASS: scoped and native BC formats, device creation and snapshot profiles");

{
    const vk = gpu.venus.vk, device = 0x2117;
    const features = () => call("vkGetPhysicalDeviceFeatures", { physicalDevice: PHYSICAL_DEVICE }).pFeatures;
    const limits = () => call("vkGetPhysicalDeviceProperties2", { physicalDevice: PHYSICAL_DEVICE,
        pProperties: { sType: 1000059001 } }).pProperties.properties.limits;
    const create = () => call("vkCreateDevice", { physicalDevice: PHYSICAL_DEVICE, pDevice: device,
        pCreateInfo: { sType: 3, pEnabledFeatures: { largePoints: 1 } } }).ret;
    const original = vk.get_state();
    assert.equal(features().largePoints, 0);
    assert.deepEqual([...limits().pointSizeRange], [1, 1]);
    assert.equal(create(), -8);
    vk.experimental_large_points = true;
    assert.equal(features().largePoints, 1);
    assert.deepEqual([...limits().pointSizeRange], [1, 64]);
    assert.equal(limits().pointSizeGranularity, 1 / 16);
    assert.equal(create(), 0);
    ring_write(encode(["vkDestroyDevice", { device }]));
    const expanded = vk.get_state();
    assert.equal(expanded[7], (original[7] || 0) | 64);
    assert.throws(() => vk.set_state(original, []), /same experimental device profile/);
    vk.experimental_large_points = false;
    assert.throws(() => vk.set_state(expanded, []), /same experimental device profile/);
}
console.log("PASS: scoped large point limit, negotiation and snapshot profiles");

// A command the model does not do yet: an error, the ring goes on
reply = call("vkGetPhysicalDeviceCalibrateableTimeDomainsKHR", { physicalDevice: PHYSICAL_DEVICE, pTimeDomainCount: 0, pTimeDomains: null });
assert.equal(reply.ret, -8, "VK_ERROR_FEATURE_NOT_PRESENT");

// ---------------------------------------------------------------------------
// The transport's other commands

// Indirect: the commands in another shared memory, run by vkExecuteCommandStreamsMESA
const indirect = encode(["vkEnumerateInstanceVersion", { cmd_flags: 1 }]);
write_bytes(hostmem + STREAM_AT + 64, indirect);
ring_write(encode(["vkSetReplyCommandStreamMESA", { pStream: { resourceId: REPLY_RES, offset: 0x8000, size: 0x100 } }],
    ["vkExecuteCommandStreamsMESA", { streamCount: 1, pStreams: [{ resourceId: STREAM_RES, offset: 64, size: indirect.length }],
        pReplyPositions: [16], dependencyCount: 0, pDependencies: null, flags: 0 }]));
reply = GUEST["vkEnumerateInstanceVersion"][1](new VenusReader(read_bytes(hostmem + REPLY_AT + 0x8000 + 16, 64)));
assert.equal(reply.pApiVersion >>> 12, 1 << 10 | 1, "the indirect command's reply, where its position said");
console.log("PASS: vkExecuteCommandStreamsMESA");

// vkWriteRingExtraMESA (SUBMIT_3D)
assert.equal(answer(submit_3d(encode(["vkWriteRingExtraMESA", { ring: RING_ID, offset: 8, value: 0xCAFE }]))), OK);
assert.equal(read32(ring_base + EXTRA + 8), 0xCAFE, "vkWriteRingExtraMESA");

// vkWaitRingSeqnoMESA (SUBMIT_3D): the ring is read before the answer, without the timer
ring_write(encode(["vkEnumerateInstanceVersion", {}]), false);
assert.notEqual(read32(ring_base + HEAD), tail, "not read yet");
assert.equal(answer(submit_3d(encode(["vkWaitRingSeqnoMESA", { ring: RING_ID, seqno: tail }]))), OK);
assert.equal(read32(ring_base + HEAD), tail, "read for vkWaitRingSeqnoMESA");

// vkWaitVirtqueueSeqnoMESA in the ring waits for vkSubmitVirtqueueSeqnoMESA through SUBMIT_3D
const before = tail;
ring_write(encode(["vkWaitVirtqueueSeqnoMESA", { seqno: 5 }], ["vkEnumerateInstanceVersion", {}]));
assert.equal(read32(ring_base + HEAD), before, "the ring stops at the wait");
assert.equal(answer(submit_3d(encode(["vkSubmitVirtqueueSeqnoMESA", { ring: RING_ID, seqno: 5 }]))), OK);
assert.equal(read32(ring_base + HEAD), tail, "the ring went on");

// A SUBMIT_3D waiting for a ring that waits is answered after it, and the
// submissions after it run after it (virglrenderer's order)
ring_write(encode(["vkWaitVirtqueueSeqnoMESA", { seqno: 6 }]));
const waiting = submit_3d(encode(["vkWaitRingSeqnoMESA", { ring: RING_ID, seqno: tail }]), false);
assert.equal(answer(waiting), 0xDEADBEEF, "not answered while the ring waits");
const after = submit_3d(encode(["vkWriteRingExtraMESA", { ring: RING_ID, offset: 12, value: 7 }]), false);
assert.equal(read32(ring_base + EXTRA + 12), 0, "the submission after it waits too");
// (here the seqno comes from nowhere: the driver's would be in a submission before)
const venus_ctx = gpu.venus.contexts.get(CTX);
venus_ctx.virtqueue_seqnos.set(RING_ID, 6);
gpu.venus.wake_seqno_waits(venus_ctx);
assert.equal(read32(ring_base + HEAD), tail, "the ring went on");
assert.equal(answer(waiting), OK, "the waiting SUBMIT_3D was answered");
assert.equal(answer(after), OK, "and the one after it");
assert.equal(read32(ring_base + EXTRA + 12), 7);
console.log("PASS: seqno waits of rings and submissions");

// The ALIVE bit comes back after the driver's watchdog clears it
write32(ring_base + STATUS, read32(ring_base + STATUS) & ~4);
cpu.devices.display.timer(cpu.clock.now() + 1000);
assert.equal(read32(ring_base + STATUS) & 4, 4, "ALIVE again");

// A command the protocol does not know: the ring is FATAL
ring_write(Uint8Array.from([0xFF, 0xFF, 0, 0, 0, 0, 0, 0]));
assert.equal(read32(ring_base + STATUS) & 2, 2, "FATAL");
console.log("PASS: ALIVE and FATAL");

// ---------------------------------------------------------------------------
// Memory and submissions: a timeline wait the host meets later; GPU writes
// into memory the guest maps, while the guest writes other bytes of the
// same page

// (a new ring: the old one is FATAL)
const RING2 = RING_ID + 1;
tail = 0;
for(let i = 0; i < 256; i += 4) write32(ring_base + i, 0);
assert.equal(answer(submit_3d(encode(["vkCreateRingMESA", { ring: RING2, pCreateInfo: {
    sType: 1000384000, resourceId: RING_RES, offset: 0, size: RING_SIZE, idleTimeout: 1000000,
    headOffset: HEAD, tailOffset: TAIL, statusOffset: STATUS, bufferOffset: BUFFER, bufferSize: BUFFER_SIZE,
    extraOffset: EXTRA, extraSize: 64 } }]))), OK);
const DEVICE = 0x3000, QUEUE = 0x3001, BUF = 0x3002, MEM = 0x3003, SEM = 0x3004, POOL = 0x3005, CB = 0x3006;
const timeline_initial = 0x20000000000011n;
reply = call("vkCreateDevice", { physicalDevice: PHYSICAL_DEVICE, pCreateInfo: { sType: 3, queueCreateInfoCount: 1,
    pQueueCreateInfos: [{ sType: 2, queueFamilyIndex: 0, queueCount: 1, pQueuePriorities: [1] }] }, pDevice: DEVICE });
assert.equal(reply.ret, 0, "vkCreateDevice");
for(const format of [98, 99])
{
    const invalid_samples = call("vkCreateImage", { device: DEVICE, pImage: 0x20f0,
        pCreateInfo: { sType: 14, imageType: 1, format, extent: { width: 4, height: 4, depth: 1 },
            mipLevels: 1, arrayLayers: 1, samples: 4, tiling: 0, usage: 0x14 } });
    assert.equal(invalid_samples.ret, -11, "R32 integer images reject unsupported multisampling");
}
ring_write(encode(["vkGetDeviceQueue2", { device: DEVICE, pQueueInfo: { sType: 1000145003, pNext: { sType: 1000384005, ringIdx: 1 },
    queueFamilyIndex: 0, queueIndex: 0 }, pQueue: QUEUE }],
    ["vkCreateBuffer", { device: DEVICE, pCreateInfo: { sType: 12, size: 4096, usage: 3 }, pBuffer: BUF }],
    ["vkAllocateMemory", { device: DEVICE, pAllocateInfo: { sType: 5, allocationSize: 4096, memoryTypeIndex: 1 }, pMemory: MEM }],
    ["vkBindBufferMemory", { device: DEVICE, buffer: BUF, memory: MEM, memoryOffset: 0 }],
    ["vkCreateSemaphore", { device: DEVICE, pCreateInfo: { sType: 9, pNext: { sType: 1000207002, semaphoreType: 1, initialValue: timeline_initial } }, pSemaphore: SEM }],
    ["vkCreateCommandPool", { device: DEVICE, pCreateInfo: { sType: 39, queueFamilyIndex: 0 }, pCommandPool: POOL }],
    ["vkAllocateCommandBuffers", { device: DEVICE, pAllocateInfo: { sType: 40, commandPool: POOL, level: 0, commandBufferCount: 1 }, pCommandBuffers: [CB] }],
    ["vkBeginCommandBuffer", { commandBuffer: CB, pBeginInfo: { sType: 42 } }],
    ["vkCmdCopyBuffer", { commandBuffer: CB, srcBuffer: BUF, dstBuffer: BUF, regionCount: 1, pRegions: [{ srcOffset: 0, dstOffset: 64, size: 8 }] }],
    ["vkEndCommandBuffer", { commandBuffer: CB }]));

// The memory-requirements commands added in 1.3 accept creation parameters directly.
{
    const query = (name, pInfo) => call(name, { device: DEVICE, pInfo,
        pMemoryRequirements: { sType: 1000146003, pNext: { sType: 1000127000 } } }).pMemoryRequirements;
    const buffer_info = { sType: 12, size: 4096, usage: 3 };
    const before = query("vkGetDeviceBufferMemoryRequirements", { sType: 1000413002, pCreateInfo: buffer_info });
    const after = query("vkGetBufferMemoryRequirements2", { sType: 1000146000, buffer: BUF });
    assert.deepEqual(before, after);
    assert.deepEqual(after.memoryRequirements, { size: 4096, alignment: 256, memoryTypeBits: 7 });
    const image = 0x3050, image_info = { sType: 14, imageType: 1, format: 37, extent: { width: 64, height: 32, depth: 1 },
        mipLevels: 2, arrayLayers: 3, samples: 1, tiling: 0, usage: 3 };
    const image_before = query("vkGetDeviceImageMemoryRequirements", { sType: 1000413003, pCreateInfo: image_info });
    assert.equal(call("vkCreateImage", { device: DEVICE, pCreateInfo: image_info, pImage: image }).ret, 0);
    assert.deepEqual(image_before, query("vkGetImageMemoryRequirements2", { sType: 1000146001, image }));
    assert.equal(image_before.memoryRequirements.size, (64 * 32 + 32 * 16) * 3 * 4);
    ring_write(encode(["vkDestroyImage", { device: DEVICE, image }]));
}
// the memory's blob, mapped
const MEM_RES = 20, MEM_AT = 0x400000, mem_base = hostmem + MEM_AT;
assert.equal(command(0x010C, MEM_RES, HOST3D, MAPPABLE, 0, MEM, 0, 4096, 0), OK, "RESOURCE_CREATE_BLOB of the memory");
assert.equal(command(0x0208, MEM_RES, 0, MEM_AT, 0), OK_MAP_INFO, "MAP_BLOB of the memory");
assert.deepEqual(Array.from(read_bytes(mem_base, 8)), [0, 0, 0, 0, 0, 0, 0, 0], "new memory reads as zeros");
write32(mem_base, 2);
// the submission waits for the next value and signals the one after
ring_write(encode(["vkQueueSubmit", { queue: QUEUE, submitCount: 1, pSubmits: [{ sType: 4,
    pNext: { sType: 1000207003, waitSemaphoreValueCount: 1, pWaitSemaphoreValues: [timeline_initial + 1n],
        signalSemaphoreValueCount: 1, pSignalSemaphoreValues: [timeline_initial + 2n] },
    waitSemaphoreCount: 1, pWaitSemaphores: [SEM], pWaitDstStageMask: [1], commandBufferCount: 1, pCommandBuffers: [CB],
    signalSemaphoreCount: 1, pSignalSemaphores: [SEM] }], fence: 0 }]));
assert.ok(!vx_log.includes(VX.BEGIN), "the submission waits for the semaphore");
reply = call("vkGetSemaphoreCounterValue", { device: DEVICE, semaphore: SEM, pValue: 0 });
assert.equal(reply.pValue, timeline_initial);
// the guest writes another byte of the page; the host signals; while the
// GPU runs the submission, the guest writes yet another byte of the page
cpu.write8(mem_base + 512, 0xAB);
held = [];
ring_write(encode(["vkSignalSemaphore", { device: DEVICE, pSignalInfo: { sType: 1000207005, semaphore: SEM, value: timeline_initial + 1n } }]));
cpu.write8(mem_base + 520, 0xCD);
flush_renderer();
assert.ok(vx_log.includes(VX.BEGIN), "the submission ran");
assert.equal(read32(mem_base + 64), 2, "the GPU's copy, in the mapping");
assert.equal(cpu.read8(mem_base + 512), 0xAB, "the guest's byte, still there");
assert.equal(cpu.read8(mem_base + 520), 0xCD, "and the one it wrote while the GPU ran");
reply = call("vkGetSemaphoreCounterValue", { device: DEVICE, semaphore: SEM, pValue: 0 });
assert.equal(reply.pValue, timeline_initial + 2n, "the submission signaled the exact value");
console.log("PASS: a timeline wait the host meets; the GPU's and the guest's writes to one page");

// A submit2 call can wait on an earlier batch in the same call. Keep its
// timeline value, fence and mapped results pending until the renderer replies.
{
    const semaphore = 0x3020, fence = 0x3021, cb = 0x3022;
    const initial = timeline_initial, host = initial + 1n, first = initial + 2n, last = initial + 3n;
    ring_write(encode(["vkCreateSemaphore", { device: DEVICE, pSemaphore: semaphore,
        pCreateInfo: { sType: 9, pNext: { sType: 1000207002, semaphoreType: 1, initialValue: initial } } }],
    ["vkCreateFence", { device: DEVICE, pCreateInfo: { sType: 8 }, pFence: fence }],
    ["vkAllocateCommandBuffers", { device: DEVICE, pAllocateInfo: { sType: 40, commandPool: POOL, level: 0, commandBufferCount: 1 }, pCommandBuffers: [cb] }],
    ["vkBeginCommandBuffer", { commandBuffer: cb, pBeginInfo: { sType: 42 } }],
    ["vkCmdCopyBuffer2", { commandBuffer: cb, pCopyBufferInfo: { sType: 1000337000, srcBuffer: BUF, dstBuffer: BUF, regionCount: 1,
        pRegions: [{ sType: 1000337006, srcOffset: 64, dstOffset: 128, size: 4 }] } }],
    ["vkEndCommandBuffer", { commandBuffer: cb }]));
    const sem_info = value => ({ sType: 1000314005, semaphore, value, stageMask: 0x10000 });
    const submit = (wait, signal, commandBuffer) => ({ sType: 1000314004, waitSemaphoreInfoCount: 1, pWaitSemaphoreInfos: [sem_info(wait)],
        commandBufferInfoCount: 1, pCommandBufferInfos: [{ sType: 1000314006, commandBuffer, deviceMask: 1 }],
        signalSemaphoreInfoCount: 1, pSignalSemaphoreInfos: [sem_info(signal)] });
    const counter = () => call("vkGetSemaphoreCounterValue", { device: DEVICE, semaphore, pValue: 0 }).pValue;
    const fence_status = () => call("vkGetFenceStatus", { device: DEVICE, fence }).ret;
    assert.equal(counter(), initial);
    ring_write(encode(["vkQueueSubmit2", { queue: QUEUE, submitCount: 2, pSubmits: [submit(host, first, CB), submit(first, last, cb)], fence }]));
    assert.equal(read32(mem_base + 128), 0);
    assert.equal(counter(), initial);
    assert.equal(fence_status(), 1);
    held = [];
    ring_write(encode(["vkSignalSemaphore", { device: DEVICE, pSignalInfo: { sType: 1000207005, semaphore, value: host } }]));
    assert.equal(counter(), host);
    assert.equal(fence_status(), 1);
    assert.equal(read32(mem_base + 128), 0);
    flush_renderer();
    assert.equal(counter(), last);
    assert.equal(fence_status(), 0);
    assert.equal(read32(mem_base + 128), 2);
    ring_write(encode(["vkDestroyFence", { device: DEVICE, fence }],
        ["vkDestroySemaphore", { device: DEVICE, semaphore }],
        ["vkFreeCommandBuffers", { device: DEVICE, commandPool: POOL, commandBufferCount: 1, pCommandBuffers: [cb] }]));
}
console.log("PASS: submit2 intra-call timeline dependency, exact values, and delayed fence with CopyBuffer2 readback");

// A blob of whole guest pages: a 16 KiB-page kernel rounds a memory of 20000
// bytes to 32768 (accepted); a blob past the largest page's rounding is not
const MEM16 = 0x3009, MEM16_RES = 21, MEM_BIG = 0x300A, MEM_BIG_RES = 22;
ring_write(encode(["vkAllocateMemory", { device: DEVICE, pAllocateInfo: { sType: 5, allocationSize: 20000, memoryTypeIndex: 1 }, pMemory: MEM16 }],
    ["vkAllocateMemory", { device: DEVICE, pAllocateInfo: { sType: 5, allocationSize: 20000, memoryTypeIndex: 1 }, pMemory: MEM_BIG }]));
assert.equal(command(0x010C, MEM16_RES, HOST3D, MAPPABLE, 0, MEM16, 0, 32768, 0), OK, "RESOURCE_CREATE_BLOB rounded to 16 KiB pages");
assert.equal(command(0x010C, MEM_BIG_RES, HOST3D, MAPPABLE, 0, MEM_BIG, 0, 131072, 0), ERR_INVALID_PARAMETER, "a blob past 64 KiB pages' rounding");
console.log("PASS: blobs rounded to the guest's pages (4, 16, 64 KiB)");

// Wine's keyed-mutex path enables the base and FD extension names explicitly.
{
    const device = 0x2119;
    const extensions = ["VK_KHR_timeline_semaphore", "VK_KHR_external_semaphore_fd", "VK_KHR_external_semaphore"];
    const create = names => call("vkCreateDevice", { physicalDevice: PHYSICAL_DEVICE, pDevice: device,
        pCreateInfo: { sType: 3, enabledExtensionCount: names.length, ppEnabledExtensionNames: names,
            queueCreateInfoCount: 1, pQueueCreateInfos: [{ sType: 2, queueFamilyIndex: 0, queueCount: 1, pQueuePriorities: [1] }],
            pNext: { sType: 1000207000, timelineSemaphore: 1 } } }).ret;
    assert.equal(create(extensions), 0, "the promoted extension name works with FD semaphore sharing");
    ring_write(encode(["vkDestroyDevice", { device }]));
    assert.equal(create([...extensions, "VK_KHR_external_semaphore_win32"]), -7, "Win32 extensions stay in Wine");
}
// Sync files (Venus's WSI needs them): what the device says of them; a
// fence's or semaphore's pending signal that went into a sync file does not
// land on it any more; a sync file the driver waited for signals a semaphore
reply = call("vkGetPhysicalDeviceExternalSemaphoreProperties", { physicalDevice: PHYSICAL_DEVICE,
    pExternalSemaphoreInfo: { sType: 1000076000, handleType: 0x10 }, pExternalSemaphoreProperties: { sType: 1000076001 } });
assert.equal(reply.pExternalSemaphoreProperties.externalSemaphoreFeatures, 3, "binary semaphores: sync files export and import");
reply = call("vkGetPhysicalDeviceExternalSemaphoreProperties", { physicalDevice: PHYSICAL_DEVICE,
    pExternalSemaphoreInfo: { sType: 1000076000, pNext: { sType: 1000207002, semaphoreType: 1, initialValue: 0 }, handleType: 0x10 },
    pExternalSemaphoreProperties: { sType: 1000076001 } });
assert.equal(reply.pExternalSemaphoreProperties.externalSemaphoreFeatures, 0, "timeline semaphores: none");
reply = call("vkGetPhysicalDeviceExternalFenceProperties", { physicalDevice: PHYSICAL_DEVICE,
    pExternalFenceInfo: { sType: 1000112000, handleType: 8 }, pExternalFenceProperties: { sType: 1000112001 } });
assert.equal(reply.pExternalFenceProperties.externalFenceFeatures, 3, "fences: sync files export and import");
const FENCE = 0x3007, BSEM = 0x3008;
const submit_signaling = () => ["vkQueueSubmit", { queue: QUEUE, submitCount: 1, pSubmits: [{ sType: 4, waitSemaphoreCount: 0, pWaitSemaphores: null,
    pWaitDstStageMask: null, commandBufferCount: 1, pCommandBuffers: [CB], signalSemaphoreCount: 1, pSignalSemaphores: [BSEM] }], fence: FENCE }];
ring_write(encode(["vkCreateFence", { device: DEVICE, pCreateInfo: { sType: 8, flags: 0 }, pFence: FENCE }],
    ["vkCreateSemaphore", { device: DEVICE, pCreateInfo: { sType: 9 }, pSemaphore: BSEM }]));
const binary = () => gpu.venus.contexts.get(CTX).objects.get(BSEM).signaled;
held = [];
ring_write(encode(submit_signaling(), ["vkResetFenceResourceMESA", { device: DEVICE, fence: FENCE }],
    ["vkWaitSemaphoreResourceMESA", { device: DEVICE, semaphore: BSEM }]));
flush_renderer();
assert.equal(call("vkGetFenceStatus", { device: DEVICE, fence: FENCE }).ret, 1, "VK_NOT_READY: the fence's signal went to the sync file");
assert.equal(binary(), false, "and the semaphore's");
held = [];
ring_write(encode(submit_signaling()));
flush_renderer();
assert.equal(call("vkGetFenceStatus", { device: DEVICE, fence: FENCE }).ret, 0, "a submission's fence signals as before");
assert.equal(binary(), true);
ring_write(encode(["vkWaitSemaphoreResourceMESA", { device: DEVICE, semaphore: BSEM }]));
assert.equal(binary(), false, "a sync file took the signal");
ring_write(encode(["vkImportSemaphoreResourceMESA", { device: DEVICE, pImportSemaphoreResourceInfo: { sType: 1000384004, semaphore: BSEM, resourceId: 0 } }]));
assert.equal(binary(), true, "a sync file the driver waited for signals it");
console.log("PASS: sync files of fences and semaphores");

// A snapshot, saved and restored: the context, its ring, reply stream and
// objects, the renderer's memory with what the GPU wrote, the mapping
const mem_rid = gpu.venus.contexts.get(CTX).objects.get(MEM).rid;
assert.equal(read32(mem_base + 64), 2);
const state = await emulator.save_state();
vx_memory.clear();
vx_log.length = 0;
await emulator.restore_state(state);
assert.ok(vx_log.includes(VX.MEMORY_CREATE), "the renderer's memory made again");
assert.equal(new DataView(vx_memory.get(mem_rid).buffer).getUint32(64, true), 2, "with what the GPU had written");
assert.equal(read32(mem_base + 64), 2, "the mapping");
assert.equal(call("vkGetSemaphoreCounterValue", { device: DEVICE, semaphore: SEM, pValue: 0 }).pValue, timeline_initial + 2n,
    "the ring and the exact semaphore value survive restore");
assert.equal(call("vkGetFenceStatus", { device: DEVICE, fence: FENCE }).ret, 0, "the fence");
write32(mem_base, 7);
ring_write(encode(["vkQueueSubmit", { queue: QUEUE, submitCount: 1, pSubmits: [{ sType: 4, waitSemaphoreCount: 0, pWaitSemaphores: null,
    pWaitDstStageMask: null, commandBufferCount: 1, pCommandBuffers: [CB], signalSemaphoreCount: 0, pSignalSemaphores: null }], fence: 0 }]));
assert.equal(call("vkGetSemaphoreCounterValue", { device: DEVICE, semaphore: SEM, pValue: 0 }).pValue, timeline_initial + 2n);
assert.equal(read32(mem_base + 64), 7, "the command buffer, recorded before the snapshot, runs after it");
console.log("PASS: snapshots");

// gralloc's buffers (Android: docs/plan/arm64-virt-android16-plan.md P11.4): the
// modifier and foreign queue extensions without the dma-buf ones (Mesa's
// venus on Linux would take swapchain images for dma-bufs), one modifier
// (linear), dma-buf images importable all the same, a virgl resource imported as
// memory (VkImportMemoryResourceInfoMESA) and an image bound to it, which
// becomes the resource's GX surface (VX.TEXTURE_IMPORT); after a submission
// the GPU's copy of the resource is the newer one; the import is in the
// state a snapshot keeps
reply = call("vkEnumerateDeviceExtensionProperties", { physicalDevice: PHYSICAL_DEVICE, pLayerName: null, pPropertyCount: 0, pProperties: null });
reply = call("vkEnumerateDeviceExtensionProperties", { physicalDevice: PHYSICAL_DEVICE, pLayerName: null, pPropertyCount: reply.pPropertyCount,
    pProperties: new Array(reply.pPropertyCount).fill(0).map(() => ({})) });
for(const name of ["VK_EXT_image_drm_format_modifier", "VK_EXT_queue_family_foreign"])
{
    assert.ok(reply.pProperties.some(p => p.extensionName === name), name);
}
for(const name of ["VK_EXT_external_memory_dma_buf", "VK_KHR_external_memory_fd"])
{
    assert.ok(!reply.pProperties.some(p => p.extensionName === name), "not " + name);
}
const modifier_list = (count, properties) => call("vkGetPhysicalDeviceFormatProperties2", { physicalDevice: PHYSICAL_DEVICE, format: 37,
    pFormatProperties: { sType: 1000059002, pNext: { sType: 1000158000, drmFormatModifierCount: count, pDrmFormatModifierProperties: properties } } })
    .pFormatProperties.pNext;
assert.equal(modifier_list(0, null).drmFormatModifierCount, 1, "R8G8B8A8_UNORM: one modifier");
const linear = modifier_list(1, [{}]).pDrmFormatModifierProperties[0];
assert.equal(Number(linear.drmFormatModifier), 0, "DRM_FORMAT_MOD_LINEAR");
assert.equal(linear.drmFormatModifierPlaneCount, 1);
assert.equal(linear.drmFormatModifierTilingFeatures & 0x1181, 0x1181, "with optimal tiling's features");
const external_image = (handle_type, modifier) => call("vkGetPhysicalDeviceImageFormatProperties2", { physicalDevice: PHYSICAL_DEVICE,
    pImageFormatInfo: { sType: 1000059004, pNext: { sType: 1000071000, handleType: handle_type, pNext: { sType: 1000158002, drmFormatModifier: modifier,
        sharingMode: 0, queueFamilyIndexCount: 0, pQueueFamilyIndices: null } }, format: 37, type: 1, tiling: 1000158000, usage: 0x16, flags: 0 },
    pImageFormatProperties: { sType: 1000059003, pNext: { sType: 1000071001 } } });
reply = external_image(0x200, 0);
assert.equal(reply.ret, 0, "a dma-buf image with the linear modifier");
assert.equal(reply.pImageFormatProperties.pNext.externalMemoryProperties.externalMemoryFeatures, 5, "dedicated, importable");
assert.equal(reply.pImageFormatProperties.pNext.externalMemoryProperties.compatibleHandleTypes, 0x200);
assert.equal(external_image(0x1, 0).ret, -11, "opaque fds: no");
assert.equal(external_image(0x200, 1).ret, -11, "another modifier: no");
// (a virgl resource, as minigbm makes one: RESOURCE_CREATE_3D, a 2D texture of R8G8B8A8_UNORM)
const AHB_RES = 30, AHB_IMAGE = 0x3010, AHB_MEM = 0x3011, CB2 = 0x3012;
assert.equal(command(0x0204, AHB_RES, 2, 67, 2, 64, 32, 1, 1, 0, 0, 0, 0), OK, "RESOURCE_CREATE_3D");
const resource_properties = id => call("vkGetMemoryResourcePropertiesMESA", { device: DEVICE, resourceId: id,
    pMemoryResourceProperties: { pNext: { sType: 1000384003 } } });
reply = resource_properties(AHB_RES);
assert.equal(reply.ret, 0);
assert.equal(reply.pMemoryResourceProperties.memoryTypeBits, 1, "device local");
assert.equal(Number(reply.pMemoryResourceProperties.pNext.allocationSize), 64 * 32 * 4);
assert.equal(resource_properties(99).ret, -1000072003, "an unknown resource: VK_ERROR_INVALID_EXTERNAL_HANDLE");
ring_write(encode(["vkCreateImage", { device: DEVICE, pCreateInfo: { sType: 14,
        pNext: { sType: 1000072001, handleTypes: 0x200, pNext: { sType: 1000158004, drmFormatModifier: 0, drmFormatModifierPlaneCount: 1,
            pPlaneLayouts: [{ offset: 0, size: 8192, rowPitch: 256, arrayPitch: 0, depthPitch: 0 }] } },
        flags: 0, imageType: 1, format: 37, extent: { width: 64, height: 32, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1,
        tiling: 1000158000, usage: 0x16, sharingMode: 0, queueFamilyIndexCount: 0, pQueueFamilyIndices: null, initialLayout: 0 }, pImage: AHB_IMAGE }],
    ["vkAllocateMemory", { device: DEVICE, pAllocateInfo: { sType: 5, pNext: { sType: 1000384002, resourceId: AHB_RES,
        pNext: { sType: 1000127001, image: AHB_IMAGE, buffer: 0 } }, allocationSize: 8192, memoryTypeIndex: 0 }, pMemory: AHB_MEM }],
    ["vkBindImageMemory", { device: DEVICE, image: AHB_IMAGE, memory: AHB_MEM, memoryOffset: 0 }],
    ["vkAllocateCommandBuffers", { device: DEVICE, pAllocateInfo: { sType: 40, commandPool: POOL, level: 0, commandBufferCount: 1 }, pCommandBuffers: [CB2] }],
    ["vkBeginCommandBuffer", { commandBuffer: CB2, pBeginInfo: { sType: 42 } }],
    ["vkEndCommandBuffer", { commandBuffer: CB2 }]));
const vk = gpu.venus.vk;
const import_entry = [...vk.imports.values()][0];
assert.equal(import_entry[1], AHB_RES);
assert.equal(Number(call("vkGetImageDrmFormatModifierPropertiesEXT", { device: DEVICE, image: AHB_IMAGE, pProperties: {} }).pProperties.drmFormatModifier), 0);
assert.equal(Number(call("vkGetImageSubresourceLayout", { device: DEVICE, image: AHB_IMAGE, pSubresource: { aspectMask: 1, mipLevel: 0, arrayLayer: 0 },
    pLayout: {} }).pLayout.rowPitch), 256, "the guest's layout");
const ahb = gpu.resources.get(AHB_RES);
ahb.host_newer = true;
ring_write(encode(["vkQueueSubmit", { queue: QUEUE, submitCount: 1, pSubmits: [{ sType: 4, waitSemaphoreCount: 0, pWaitSemaphores: null,
    pWaitDstStageMask: null, commandBufferCount: 1, pCommandBuffers: [CB2], signalSemaphoreCount: 0, pSignalSemaphores: null }], fence: 0 }]));
assert.equal(ahb.host_newer, false, "after a submission the GPU's copy is the newer one");
// (the VX commands go with the submission's batch: the image made, then made the resource's surface)
assert.ok(vx_log.lastIndexOf(VX.TEXTURE_IMPORT) > vx_log.lastIndexOf(VX.TEXTURE_CREATE), "the image is the resource's GX surface");
assert.deepEqual(vk.get_state()[5], [import_entry], "a snapshot keeps the import");
console.log("PASS: gralloc's buffers: dma-buf images, resources imported as memory");

// Ring ids are the driver's pointers to its rings, exact: two threads' rings
// 0x1c0 apart on Android's tagged heap are two rings (as numbers both were
// 0xb4000076e5a3c000: the second ring replaced the first, whose thread
// waited for its replies for good). A snapshot of then has its ids as those
// numbers, and the driver's exact ids still find its rings.
{
    const rings = gpu.venus.contexts.get(CTX).rings;
    const RINGS_RES = 40;
    blob(RINGS_RES, RING_SIZE, 0x400000);
    const create = ring => answer(submit_3d(encode(["vkCreateRingMESA", { ring, pCreateInfo: {
        sType: 1000384000, resourceId: RINGS_RES, offset: 0, size: RING_SIZE, idleTimeout: 1000000,
        headOffset: HEAD, tailOffset: TAIL, statusOffset: STATUS, bufferOffset: BUFFER, bufferSize: BUFFER_SIZE,
        extraOffset: EXTRA, extraSize: 64 } }])));
    const count = rings.size;
    const [A, B] = ["b4000076e5a3c180", "b4000076e5a3c340"];
    assert.equal(create(A), OK);
    assert.equal(create(B), OK);
    assert.equal(rings.size, count + 2, "two rings");
    assert.equal(answer(submit_3d(encode(["vkDestroyRingMESA", { ring: B }]))), OK);
    assert.ok(rings.has(A) && !rings.has(B), "one destroyed, the other there");

    // (the Venus state of a snapshot of before: the ids as numbers)
    const venus_state = gpu.venus.get_state();
    for(const context of venus_state[0]) for(const r of context[1]) r[0] = Number(BigInt("0x" + r[0]));
    gpu.venus.set_state(venus_state, id => { const r = gpu.resources.get(id); return r && r.venus ? r : null; });
    const restored = gpu.venus.contexts.get(CTX).rings;
    assert.equal(restored.size, count + 1);
    assert.equal(answer(submit_3d(encode(["vkWriteRingExtraMESA", { ring: A, offset: 16, value: 0x5A5A }]))), OK, "a ring of the old snapshot by its exact id");
    assert.equal(answer(submit_3d(encode(["vkWriteRingExtraMESA", { ring: RING2, offset: 20, value: 0xA5A5 }]))), OK);
    assert.equal(read32(ring_base + EXTRA + 20), 0xA5A5, "and the test's own ring");
    assert.equal(answer(submit_3d(encode(["vkDestroyRingMESA", { ring: A }]))), OK);
    assert.equal(restored.size, count, "destroyed by its exact id");
}
console.log("PASS: ring ids, exact; a snapshot's rounded ids");

// A snapshot while requests wait: the ring waits for a virtqueue seqno, a
// SUBMIT_3D waits for the ring and holds the queue, a request after it is not
// read. Restored in place over a machine whose ring and submission wait too:
// the other machine's waits, woken, write nothing into the ring and release
// nothing; the snapshot's submission is answered once its ring goes on, and
// the request after it after that
{
    const q = QUEUES[0];
    const ring_wait = seqno => ring_write(encode(["vkWaitVirtqueueSeqnoMESA", { seqno }], ["vkEnumerateInstanceVersion", {}]));
    const wake = (ctx, seqno) => { ctx.virtqueue_seqnos.set(RING2, seqno); gpu.venus.wake_seqno_waits(ctx); };
    const head = read32(ring_base + HEAD);
    ring_wait(20);
    assert.equal(read32(ring_base + HEAD), head, "the ring waits");
    const submission = submit_3d(encode(["vkWaitRingSeqnoMESA", { ring: RING2, seqno: tail }]), false);
    const behind = control(0x0108, [2, 0], false);
    assert.equal(answer(submission), 0xDEADBEEF, "the submission waits");
    assert.equal(answer(behind), 0xDEADBEEF, "the request after it is held back");
    const saved = { avail_idx: q.avail_idx, next_slot, tail, reply_position };
    // (prepare_save waits for the requests a while, then they go into the snapshot)
    const state = await emulator.save_state();

    // the other machine: these go on, then a ring and a submission wait again
    wake(gpu.venus.contexts.get(CTX), 20);
    assert.equal(answer(submission), OK);
    assert.equal(answer(behind), OK_CAPSET_INFO);
    ring_wait(21);
    const other_head = read32(ring_base + HEAD);
    assert.notEqual(other_head, head);
    const other_submission = submit_3d(encode(["vkWaitRingSeqnoMESA", { ring: RING2, seqno: tail }]), false);
    assert.equal(answer(other_submission), 0xDEADBEEF);
    const other_ctx = gpu.venus.contexts.get(CTX);

    await emulator.restore_state(state);
    ({ avail_idx: q.avail_idx, next_slot, tail, reply_position } = saved);
    assert.equal(answer(submission), 0xDEADBEEF, "the snapshot's submission not answered");
    assert.equal(answer(behind), 0xDEADBEEF);
    // (the timer: the snapshot's requests queued again, after its guest RAM)
    cpu.devices.display.timer(cpu.clock.now());
    assert.equal(answer(submission), 0xDEADBEEF, "it waits again, in the command it waited in");
    assert.ok(gpu.held, "and holds the queue again");

    wake(other_ctx, 21);
    assert.equal(read32(ring_base + HEAD), head, "the other machine's ring writes no head into the restored one");
    assert.ok(gpu.held, "its submission releases nothing");
    assert.equal(answer(behind), 0xDEADBEEF, "the request after the snapshot's submission is still held back");

    wake(gpu.venus.contexts.get(CTX), 20);
    assert.equal(read32(ring_base + HEAD), tail, "the restored ring goes on");
    assert.equal(answer(submission), OK, "the snapshot's submission answered");
    assert.equal(answer(behind), OK_CAPSET_INFO, "then the request after it");
    assert.ok(!gpu.held && gpu.pending.length === 0);
}
console.log("PASS: a snapshot while requests wait, restored over a machine whose requests wait");

// Transform feedback: a command buffer's binds, begin and end are VX's
// XFB ops; a stream query pool keeps two values a query, and its query is
// one VX counts (BEGIN_QUERY and END_QUERY of the pool)
{
    const CB2 = 0x3020, XQ = 0x3021, XBUF = 0x3022;
    ring_write(encode(["vkCreateBuffer", { device: DEVICE, pCreateInfo: { sType: 12, size: 1024, usage: 0x800 }, pBuffer: XBUF }],
        ["vkBindBufferMemory", { device: DEVICE, buffer: XBUF, memory: MEM, memoryOffset: 0 }],
        ["vkCreateQueryPool", { device: DEVICE, pCreateInfo: { sType: 11, queryType: 1000028004, queryCount: 1 }, pQueryPool: XQ }],
        ["vkAllocateCommandBuffers", { device: DEVICE, pAllocateInfo: { sType: 40, commandPool: POOL, level: 0, commandBufferCount: 1 }, pCommandBuffers: [CB2] }],
        ["vkBeginCommandBuffer", { commandBuffer: CB2, pBeginInfo: { sType: 42 } }],
        ["vkCmdBeginQueryIndexedEXT", { commandBuffer: CB2, queryPool: XQ, query: 0, flags: 0, index: 0 }],
        ["vkCmdBindTransformFeedbackBuffersEXT", { commandBuffer: CB2, firstBinding: 0, bindingCount: 1, pBuffers: [XBUF], pOffsets: [256], pSizes: [512] }],
        ["vkCmdBeginTransformFeedbackEXT", { commandBuffer: CB2, firstCounterBuffer: 0, counterBufferCount: 1, pCounterBuffers: [XBUF], pCounterBufferOffsets: [0] }],
        ["vkCmdEndTransformFeedbackEXT", { commandBuffer: CB2, firstCounterBuffer: 0, counterBufferCount: 1, pCounterBuffers: [XBUF], pCounterBufferOffsets: [0] }],
        ["vkCmdEndQueryIndexedEXT", { commandBuffer: CB2, queryPool: XQ, query: 0, index: 0 }],
        ["vkEndCommandBuffer", { commandBuffer: CB2 }]));
    const pool = gpu.venus.contexts.get(CTX).objects.get(XQ);
    assert.deepEqual([pool.values, pool.memory.size], [2, 16], "a stream query pool: two u64 a query");
    vx_log.length = 0;
    ring_write(encode(["vkQueueSubmit", { queue: QUEUE, submitCount: 1, pSubmits: [{ sType: 4, waitSemaphoreCount: 0, pWaitSemaphores: null,
        pWaitDstStageMask: null, commandBufferCount: 1, pCommandBuffers: [CB2], signalSemaphoreCount: 0, pSignalSemaphores: null }], fence: 0 }]));
    const ops = vx_log.filter(op => [VX.BEGIN_QUERY, VX.XFB_BIND, VX.XFB_BEGIN, VX.XFB_END, VX.END_QUERY].includes(op));
    assert.deepEqual(ops, [VX.BEGIN_QUERY, VX.XFB_BIND, VX.XFB_BEGIN, VX.XFB_END, VX.END_QUERY], "the XFB ops in order: " + ops);
}
console.log("PASS: transform feedback's commands and queries");

// The serial experiment rejects unsupported Vulkan-memory-model shaders at
// pipeline admission. Mesa's asynchronous create has no VkResult stream to report
// rejection on, so the Vulkan ring reports it as fatal.
{
    const device = 0x3090, ordinary_pipeline = 0x3091, rejected_pipeline = 0x3092, compatible_pipeline = 0x3097;
    const model = gpu.venus.vk;
    model.experimental_serial_compute = true;
    assert.equal(call("vkCreateDevice", { physicalDevice: PHYSICAL_DEVICE, pDevice: device, pCreateInfo: {
        sType: 3, queueCreateInfoCount: 1, pQueueCreateInfos: [{ sType: 2, queueFamilyIndex: 0, queueCount: 1, pQueuePriorities: [1] }],
        enabledExtensionCount: 1, ppEnabledExtensionNames: ["VK_KHR_vulkan_memory_model"],
        pNext: { sType: 1000211000, vulkanMemoryModel: 1, vulkanMemoryModelDeviceScope: 1 },
    } }).ret, 0);
    const shader = name => new Uint32Array(new Uint8Array(readFileSync(new URL("../glbridge/venus_p1/spirv/" + name + ".spv", import.meta.url))).buffer);
    const control = shader("control");
    const pipeline = (device, pipeline, module, layout, pCode) => {
        assert.equal(call("vkCreateShaderModule", { device, pShaderModule: module,
            pCreateInfo: { sType: 16, pCode, codeSize: pCode.byteLength } }).ret, 0);
        assert.equal(call("vkCreatePipelineLayout", { device, pPipelineLayout: layout, pCreateInfo: { sType: 30 } }).ret, 0);
        return { device, createInfoCount: 1, pPipelines: [pipeline], pCreateInfos: [{ sType: 29, layout,
            stage: { sType: 18, module, pName: "main", stage: 32 } }] };
    };
    const ordinary = pipeline(DEVICE, ordinary_pipeline, 0x3093, 0x3094, control);
    const compatible = pipeline(device, compatible_pipeline, 0x3098, 0x3099, control);
    const unsupported = pipeline(device, rejected_pipeline, 0x3095, 0x3096, shader("vulkan-memory-model"));
    const objects = gpu.venus.contexts.get(CTX).objects;
    const cache_batch = (stop, first) => {
        const requested = [first, first + 1, first + 2];
        const create = ordinary.pCreateInfos[0];
        return call("vkCreateComputePipelines", { ...ordinary, pPipelines: requested, createInfoCount: 3,
            pCreateInfos: [create, { ...create, flags: stop ? 0x300 : 0x100 }, create] });
    };
    const continued = cache_batch(false, 0x309a);
    assert.deepEqual([continued.ret, ...continued.pPipelines], [1000297000, 0x309a, 0, 0x309c]);
    const stopped = cache_batch(true, 0x309d);
    assert.deepEqual([stopped.ret, ...stopped.pPipelines], [1000297000, 0x309d, 0, 0]);
    assert.ok(objects.has(0x309c) && !objects.has(0x309e) && !objects.has(0x309f));
    ring_write(encode(["vkCreateComputePipelines", ordinary], ["vkCreateComputePipelines", compatible]));
    assert.equal(read32(ring_base + HEAD), tail, "ordinary no-reply pipeline creation succeeds");
    assert.ok(objects.has(ordinary_pipeline));
    assert.ok(objects.has(compatible_pipeline), "an experimental device still accepts ordinary GLSL450 compute shaders");
    const missing = { ...unsupported, pCreateInfos: [ { ...unsupported.pCreateInfos[0],
        stage: { ...unsupported.pCreateInfos[0].stage, module: 0 } } ] };
    assert.equal(call("vkCreateComputePipelines", missing).ret, -8, "a missing shader cannot enter the ordinary path");
    reply = call("vkCreateComputePipelines", unsupported);
    assert.deepEqual([reply.ret, ...reply.pPipelines], [-8, 0], "synchronous experimental rejection");
    assert.equal(read32(ring_base + STATUS) & 2, 0, "the synchronous rejection leaves the ring available");
    assert.ok(!objects.has(rejected_pipeline));
    ring_write(encode(["vkCreateComputePipelines", unsupported]));
    assert.equal(read32(ring_base + STATUS) & 2, 2, "the asynchronous experimental rejection is fatal");
    assert.equal(gpu.venus.stats.failures.vkCreateComputePipelines, -8);
    assert.match(gpu.venus.stats.last_error, /vkCreateComputePipelines:.*unsupported storage member layout/);
    assert.ok(!objects.has(rejected_pipeline));
    model.experimental_serial_compute = false;
}
console.log("PASS: experimental serial compute pipeline rejection through the Venus ring");

// Destroying the context
assert.equal(command(0x0201), OK, "CTX_DESTROY");
assert.ok(!gpu.venus.contexts.has(CTX));
assert.equal(command(0x0102, RING_RES, 0), OK, "RESOURCE_UNREF");
console.log("PASS: CTX_DESTROY");

emulator.destroy();
