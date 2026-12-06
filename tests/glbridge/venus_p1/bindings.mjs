import { tiledArrayViews } from "./array-views.mjs";
import { mappedDescriptors, descriptorStorageLimit } from "./descriptor-mapping.mjs";
import { vxRuntimeDescriptorIndexing, mappedNarrowStorage } from "./descriptor-indexing.mjs";

const fullscreenVertex = `
    @vertex fn vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
        let position = array(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
        return vec4f(position[i], 0, 1);
    }`;

const limits14 = "https://docs.vulkan.org/refpages/latest/refpages/source/VK_VERSION_1_4.html";
const pushBytes = 256;
const logicalLayers = 2048;
const logicalUniformCount = 15;
const vxHostUniformCount = 12;

function checkedValues(actual, expected, check, label) {
    check(actual.length === expected.length, `${label}: expected ${expected.length} values, got ${actual.length}`);
    for (const [i, value] of actual.entries()) {
        check(value === expected[i], `${label}[${i}]: expected ${expected[i]}, got ${value}`);
    }
    return actual;
}

function uints(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return Array.from({ length: bytes.byteLength / 4 }, (_, i) => view.getUint32(i * 4, true));
}

function initializedBuffer(device, usage, words) {
    const data = new Uint32Array(words);
    const buffer = device.createBuffer({ size: data.byteLength, usage: usage | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(buffer, 0, data);
    return buffer;
}

function writeRGBA(device, texture, origin, width, rgba) {
    device.queue.writeTexture({ texture, origin }, new Uint8Array(rgba), {}, [width, 1, 1]);
}

async function storagePressureError(device, check, required) {
    device.pushErrorScope("validation");
    let error;
    try {
        const layout = device.createBindGroupLayout({ entries: Array.from({ length: required }, (_, binding) => ({
            binding, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "read-only-storage" },
        })) });
        device.createPipelineLayout({ bindGroupLayouts: [layout] });
    } finally {
        error = await device.popErrorScope();
    }
    check(error && /storage.?buffer|storage buffer/i.test(error.message),
        `expected a storage-buffer layout limit error, got ${error?.message}`);
    return error.message;
}

async function sevenSetsPush256({ device, adapter, readBytes, check }, logicalStorageBuffers = 0) {
    const logicalSets = [2, 2, 2, 2, 2, 2, 3];
    const limits = device.limits;
    const uniformSlots = Math.min(vxHostUniformCount, limits.maxUniformBuffersPerShaderStage) - 1;
    const spillSlots = logicalUniformCount - uniformSlots;
    const availableStorage = limits.maxStorageBuffersInFragmentStage ?? limits.maxStorageBuffersPerShaderStage;
    const adapterStorage = adapter.limits.maxStorageBuffersInFragmentStage ?? adapter.limits.maxStorageBuffersPerShaderStage;
    const requiredStorage = logicalStorageBuffers + spillSlots;
    const evidence = {
        spec: limits14, logicalSets: logicalSets.length, pushBytes,
        maxBindGroups: limits.maxBindGroups, uniformSlots, spillSlots, availableStorage, adapterStorage,
        logicalStorageBuffers, requiredStorage,
    };
    if (limits.maxBindGroups < 4) {
        return { mode: "blocked", evidence,
            reason: "This Vulkan set remap requires four WebGPU bind groups." };
    }
    if (requiredStorage > availableStorage) {
        const validation = await storagePressureError(device, check, requiredStorage);
        return { mode: "blocked", evidence: { ...evidence, validation },
            reason: `The spill strategy needs ${requiredStorage} fragment storage bindings, device limit ${availableStorage}, adapter limit ${adapterStorage}.` };
    }

    // Keep split-sampler bindings at 2b and 2b + 1. Each logical set owns
    // eight binding numbers in its host group. Sets 2 and 6 share group 2.
    const descriptors = logicalSets.flatMap((count, set) => Array.from({ length: count }, (_, binding) => ({
        set, binding, group: set % 4, slot: Math.floor(set / 4) * 8 + 2 * binding,
    })));
    const pushGroup = 2;
    const pushSlot = 16;
    const imageSlot = 14;
    const samplerSlot = imageSlot + 1;
    const firstWords = descriptors.map(({ set, binding }) => (set + 1) * 100 + binding);
    const secondWords = descriptors.map(({ set }, i) => firstWords[i] + (set === 6 ? 1000 : 0));
    const oldPush = Array.from({ length: pushBytes / 4 }, (_, i) => 0xa5c00000 + i);
    const push = new Uint32Array(oldPush);
    const stride = Math.max(pushBytes, limits.minUniformBufferOffsetAlignment);
    const pushBuffer = device.createBuffer({ size: stride + pushBytes,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(pushBuffer, 0, push);

    const groupEntries = Array.from({ length: 4 }, () => []);
    const changedEntries = new Map();
    const buffers = [];
    const declarations = descriptors.map(({ set, group, slot }, i) => {
        const uniform = i < uniformSlots;
        const usage = uniform ? GPUBufferUsage.UNIFORM : GPUBufferUsage.STORAGE;
        const buffer = initializedBuffer(device, usage, [firstWords[i], 0, 0, 0]);
        buffers.push(buffer);
        groupEntries[group].push({ binding: slot, resource: { buffer } });
        if (set === 6) {
            const replacement = initializedBuffer(device, usage, [secondWords[i], 0, 0, 0]);
            buffers.push(replacement);
            changedEntries.set(slot, { buffer: replacement });
        }
        return `@group(${group}) @binding(${slot}) var<${uniform ? "uniform" : "storage, read"}> d${i}: vec4u;`;
    });
    const storageWords = Array.from({ length: logicalStorageBuffers }, (_, i) => 800 + i);
    for (const [i, word] of storageWords.entries()) {
        const slot = 16 + i * 2;
        const buffer = initializedBuffer(device, GPUBufferUsage.STORAGE, [word, 0, 0, 0]);
        buffers.push(buffer);
        groupEntries[3].push({ binding: slot, resource: { buffer } });
        declarations.push(`@group(3) @binding(${slot}) var<storage, read> s${i}: vec4u;`);
    }

    const makeSample = (r0, r1, addressModeU) => {
        const texture = device.createTexture({ size: [2, 1], format: "rgba8unorm",
            usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING });
        writeRGBA(device, texture, [0, 0, 0], 2, [r0, 0, 0, 255, r1, 0, 0, 255]);
        return { texture, sampler: device.createSampler({ addressModeU }) };
    };
    const firstSample = makeSample(31, 49, "clamp-to-edge");
    const secondSample = makeSample(67, 83, "repeat");
    groupEntries[pushGroup].push({ binding: imageSlot, resource: firstSample.texture.createView() },
        { binding: samplerSlot, resource: firstSample.sampler },
        { binding: pushSlot, resource: { buffer: pushBuffer, size: pushBytes } });
    changedEntries.set(imageSlot, secondSample.texture.createView());
    changedEntries.set(samplerSlot, secondSample.sampler);
    changedEntries.set(pushSlot, { buffer: pushBuffer, offset: stride, size: pushBytes });

    const expressions = [...descriptors.map((_, i) => `d${i}.x`), ...storageWords.map((_, i) => `s${i}.x`)];
    expressions.push("sampled", "push.words[0].x", "push.words[8].x", "push.words[15].z", "push.words[15].w");
    const pixelsPerDraw = expressions.length / 4;
    const fragmentCases = Array.from({ length: pixelsPerDraw }, (_, i) =>
        `case ${i}u: { return vec4u(${expressions.slice(i * 4, i * 4 + 4).join(", ")}); }`);
    const module = device.createShaderModule({ code: `${fullscreenVertex}
        ${declarations.join("\n")}
        struct Push { words: array<vec4u, 16> };
        @group(${pushGroup}) @binding(${pushSlot}) var<uniform> push: Push;
        @group(${pushGroup}) @binding(${imageSlot}) var img: texture_2d<f32>;
        @group(${pushGroup}) @binding(${samplerSlot}) var imgSampler: sampler;
        @fragment fn fragment(@builtin(position) p: vec4f) -> @location(0) vec4u {
            let sampled = u32(round(textureSampleLevel(img, imgSampler, vec2f(1.25, 0.5), 0).r * 255));
            switch u32(p.x) {
                ${fragmentCases.join("\n")}
                default: { return vec4u(0); }
            }
        }` });
    const format = "rgba32uint";
    const pipeline = await device.createRenderPipelineAsync({
        layout: "auto", vertex: { module, entryPoint: "vertex" },
        fragment: { module, entryPoint: "fragment", targets: [{ format }] },
    });
    const groups = groupEntries.map((entries, group) => device.createBindGroup({
        layout: pipeline.getBindGroupLayout(group), entries,
    }));
    const updatedGroup = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(pushGroup),
        entries: groupEntries[pushGroup].map(({ binding, resource }) =>
            ({ binding, resource: changedEntries.get(binding) ?? resource })),
    });
    const newTail = 0xb6d000ff;
    // Like VX, capture a full push-bank snapshot at each draw so both draws
    // can use different values in one submission. The guest updates only 4 bytes.
    push[63] = newTail;
    device.queue.writeBuffer(pushBuffer, stride, push);

    const pixels = device.createTexture({ size: [pixelsPerDraw, 2], format,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    const rowPitch = 256;
    const output = device.createBuffer({ size: 2 * rowPitch,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({ colorAttachments: [{
        view: pixels.createView(), loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0],
    }] });
    pass.setPipeline(pipeline);
    groups.forEach((group, i) => pass.setBindGroup(i, group));
    pass.setScissorRect(0, 0, pixelsPerDraw, 1);
    pass.draw(3);
    pass.setBindGroup(pushGroup, updatedGroup);
    pass.setScissorRect(0, 1, pixelsPerDraw, 1);
    pass.draw(3);
    pass.end();
    encoder.copyTextureToBuffer({ texture: pixels }, { buffer: output, bytesPerRow: rowPitch }, [pixelsPerDraw, 2]);
    device.queue.submit([encoder.finish()]);

    try {
        const bytes = await readBytes(device, output, output.size);
        const rowSize = pixelsPerDraw * 16;
        const first = checkedValues(uints(bytes.subarray(0, rowSize)),
            [...firstWords, ...storageWords, 49, oldPush[0], oldPush[32], oldPush[62], oldPush[63]], check, "first draw");
        const second = checkedValues(uints(bytes.subarray(rowPitch, rowPitch + rowSize)),
            [...secondWords, ...storageWords, 67, oldPush[0], oldPush[32], oldPush[62], newTail], check, "second draw");
        return { mode: "emulated", evidence: { ...evidence,
            stage: "fragment", logicalUniformBuffers: descriptors.length, hostGroups: groups.length,
            logicalSetToHostGroup: logicalSets.map((_, i) => i % 4), reboundSet: 6,
            reboundHostGroup: pushGroup, changedPushByteRange: [252, 255],
            outputOrder: ["15 UBOs in set and binding order", ...logicalStorageBuffers ? ["8 storage buffers"] : [],
                "combined sampler red", "push words at 0, 128, 248, 252"],
            first, second,
            scope: "WGSL prototype. The VX executor still uses Vulkan set numbers as host group numbers and has no remap for sets 4–6.",
        } };
    } finally {
        output.destroy();
        pixels.destroy();
        firstSample.texture.destroy();
        secondSample.texture.destroy();
        pushBuffer.destroy();
        buffers.forEach(buffer => buffer.destroy());
    }
}

// Enumerate texture subresources that a logical view overlaps. The same
// layer translation is used by views, attachments and copies.
function layerSlices(textures, layersPerTexture, base, count) {
    const end = base + count;
    const first = Math.floor(base / layersPerTexture);
    const last = Math.floor((end - 1) / layersPerTexture);
    return textures.slice(first, last + 1).map((texture, i) => {
        const shard = first + i;
        const shardBase = shard * layersPerTexture;
        const start = Math.max(base, shardBase);
        return { texture, shard, start: start - shardBase, length: Math.min(end, shardBase + layersPerTexture) - start };
    });
}

function sampleLayerViews(device, slices, indices, sampler) {
    const textures = slices.map((_, i) => `@group(0) @binding(${i}) var img${i}: texture_2d_array<f32>;`);
    let base = 0;
    const branches = slices.map(({ length }, i) => {
        const sample = `return vec4u(round(textureSampleLevel(img${i}, pointSampler, vec2f(0.5), i32(layer - ${base}u), 0) * 255));`;
        const branch = slices.length === 1 ? sample : `if layer < ${base + length}u { ${sample} }`;
        base += length;
        return branch;
    });
    const samplerSlot = textures.length;
    const input = initializedBuffer(device, GPUBufferUsage.STORAGE, indices);
    const output = device.createBuffer({ size: indices.length * 16,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const module = device.createShaderModule({ code: `
        ${textures.join("\n")}
        @group(0) @binding(${samplerSlot}) var pointSampler: sampler;
        @group(0) @binding(${samplerSlot + 1}) var<storage, read> indices: array<u32>;
        @group(0) @binding(${samplerSlot + 2}) var<storage, read_write> colors: array<vec4u>;
        fn sample(layer: u32) -> vec4u {
            ${branches.join("\n")}
            ${slices.length > 1 ? "return vec4u(0);" : ""}
        }
        @compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3u) {
            colors[id.x] = sample(indices[id.x]);
        }` });
    const pipeline = device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "main" } });
    const entries = slices.map(({ texture, start, length }, binding) => ({ binding,
        resource: texture.createView({ dimension: "2d-array", baseArrayLayer: start, arrayLayerCount: length }) }));
    entries.push({ binding: samplerSlot, resource: sampler },
        { binding: samplerSlot + 1, resource: { buffer: input } },
        { binding: samplerSlot + 2, resource: { buffer: output } });
    const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries });
    return { input, output, encode(encoder) {
        const pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(indices.length);
        pass.end();
    } };
}

async function arrayLayers2048({ device, adapter, readBytes, check }) {
    const { maxTextureArrayLayers, maxSampledTexturesPerShaderStage } = device.limits;
    const native = maxTextureArrayLayers >= logicalLayers;
    const layersPerTexture = native ? logicalLayers : Math.min(256, maxTextureArrayLayers);
    const shards = Math.ceil(logicalLayers / layersPerTexture);
    const evidence = {
        spec: limits14, logicalLayers, adapterMaxTextureArrayLayers: adapter.limits.maxTextureArrayLayers,
        deviceMaxTextureArrayLayers: maxTextureArrayLayers, layersPerTexture, shards,
        maxSampledTexturesPerShaderStage, hostSampledBindingsPerFullView: shards,
        maxFullViewsPerStage: Math.floor(maxSampledTexturesPerShaderStage / shards),
    };
    if (shards > maxSampledTexturesPerShaderStage) {
        return { mode: "blocked", evidence,
            reason: "The full logical view needs one sampled texture binding per backing texture, above the device's stage limit." };
    }

    const use = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST;
    const createBackings = () => Array.from({ length: shards }, (_, i) => device.createTexture({
        size: [1, 1, Math.min(layersPerTexture, logicalLayers - i * layersPerTexture)], format: "rgba8unorm", usage: use,
    }));
    const src = createBackings();
    const dst = createBackings();
    const ranges = [[253, 254, 4], [2045, 2046, 2]];
    const layers = [254, 255, 256, 257, 2046, 2047];
    const updatedLayers = [255, 256, 2047];
    const srcColor = i => [17 + i * 13, 83 - i * 5, 13 + i * 17, 255];
    const afterCopy = layers.map((_, i) => srcColor(i));
    const attachmentColors = [[219, 7, 45, 255], [40, 237, 61, 255], [189, 77, 241, 255]];
    const afterDraw = afterCopy.slice();
    for (const [i, layer] of updatedLayers.entries()) afterDraw[layers.indexOf(layer)] = attachmentColors[i];
    const fullView = layerSlices(dst, layersPerTexture, 0, logicalLayers);
    const acrossSeam = layerSlices(dst, layersPerTexture, 255, 2);
    const pointSampler = device.createSampler();
    const before = sampleLayerViews(device, fullView, layers, pointSampler);
    const after = sampleLayerViews(device, fullView, layers, pointSampler);
    // A nonzero base layer tests view-relative indexing, including a logical
    // view whose two layers live on different backing textures when sharded.
    const narrow = sampleLayerViews(device, acrossSeam, [1, 0], pointSampler);
    const module = device.createShaderModule({ code: `
        struct VertexResult {
            @builtin(position) position: vec4f,
            @location(0) @interpolate(flat) layerIndex: u32,
        };
        @vertex fn vertex(@builtin(vertex_index) i: u32, @builtin(instance_index) layerIndex: u32) -> VertexResult {
            let position = array(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
            return VertexResult(vec4f(position[i], 0, 1), layerIndex);
        }
        @fragment fn fragment(@location(0) @interpolate(flat) layerIndex: u32) -> @location(0) vec4f {
            let colors = array(${attachmentColors.map(color => `vec4f(${color.join(",")})`).join(",")});
            return colors[layerIndex] / 255;
        }` });
    const pipeline = await device.createRenderPipelineAsync({
        layout: "auto", vertex: { module, entryPoint: "vertex" },
        fragment: { module, entryPoint: "fragment", targets: [{ format: "rgba8unorm" }] },
    });
    const imagePitch = 256;
    const copyback = device.createBuffer({ size: imagePitch * layers.length,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    const encoder = device.createCommandEncoder();
    const copies = [];
    let colorIndex = 0;
    for (const [srcBase, dstBase, count] of ranges) {
        for (const { texture, start, length } of layerSlices(src, layersPerTexture, srcBase, count)) {
            for (let layer = 0; layer < length; layer++) {
                writeRGBA(device, texture, [0, 0, start + layer], 1, srcColor(colorIndex++));
            }
        }
        let remaining = count;
        let from = srcBase;
        let to = dstBase;
        while (remaining) {
            const [source] = layerSlices(src, layersPerTexture, from, remaining);
            const [destination] = layerSlices(dst, layersPerTexture, to, remaining);
            const length = Math.min(source.length, destination.length);
            encoder.copyTextureToTexture({ texture: source.texture, origin: [0, 0, source.start] },
                { texture: destination.texture, origin: [0, 0, destination.start] }, [1, 1, length]);
            copies.push({ from, to, length, sourceShard: source.shard, destinationShard: destination.shard });
            remaining -= length;
            from += length;
            to += length;
        }
    }
    before.encode(encoder);
    for (const [i, layer] of updatedLayers.entries()) {
        const [{ texture, start }] = layerSlices(dst, layersPerTexture, layer, 1);
        const view = texture.createView({ dimension: "2d", baseArrayLayer: start, arrayLayerCount: 1 });
        const pass = encoder.beginRenderPass({ colorAttachments: [{ view, loadOp: "load", storeOp: "store" }] });
        pass.setPipeline(pipeline);
        pass.draw(3, 1, 0, i);
        pass.end();
    }
    after.encode(encoder);
    narrow.encode(encoder);
    let offset = 0;
    for (const [, base, count] of ranges) {
        for (const { texture, start, length } of layerSlices(dst, layersPerTexture, base, count)) {
            encoder.copyTextureToBuffer({ texture, origin: [0, 0, start] },
                { buffer: copyback, offset, bytesPerRow: imagePitch, rowsPerImage: 1 }, [1, 1, length]);
            offset += imagePitch * length;
        }
    }
    device.queue.submit([encoder.finish()]);

    try {
        const beforeColors = checkedValues(uints(await readBytes(device, before.output, before.output.size)),
            afterCopy.flat(), check, "full array view after copy");
        const afterColors = checkedValues(uints(await readBytes(device, after.output, after.output.size)),
            afterDraw.flat(), check, "full array view after drawing to layer attachments");
        const relativeColors = checkedValues(uints(await readBytes(device, narrow.output, narrow.output.size)),
            [...attachmentColors[1], ...attachmentColors[0]], check, "array view base 255, relative indices 1 and 0");
        const data = await readBytes(device, copyback, copyback.size);
        const copiedColors = layers.flatMap((_, i) => Array.from(data.subarray(i * imagePitch, i * imagePitch + 4)));
        checkedValues(copiedColors, afterDraw.flat(), check, "texture-to-buffer copy");
        return { mode: native ? "native" : "emulated", evidence: {
            ...evidence, layers, updatedLayers, copies, beforeColors, afterColors, relativeColors, copiedColors,
            fullViewSlices: fullView.map(({ shard, start, length }) => ({ shard, start, length })),
            scope: native ? "One WebGPU rgba8unorm 2D array with 2048 layers." :
                "Prototype 2D-array sampling, copies and single-layer attachments. A cube view whose six faces straddle backings cannot be bound as one WebGPU cube view; VX has no cross-backing cube sampling or layered attachment lowering.",
        } };
    } finally {
        [before, after, narrow].forEach(({ input, output }) => { input.destroy(); output.destroy(); });
        copyback.destroy();
        [...src, ...dst].forEach(texture => texture.destroy());
    }
}

async function runtimeDescriptorIndexing({ device, readBytes, check }) {
    const selections = [1, 0, 1];
    const descriptors = [
        { uniform: 10, rgba: [71, 83], addressModeU: "clamp-to-edge", storage: [300, 301, 302, 303],
            image: 400, uniformTexels: [501, 502, 503], storageTexels: [601, 602, 603] },
        { uniform: 20, rgba: [187, 193], addressModeU: "repeat", storage: [350, 351, 352, 353],
            image: 450, uniformTexels: [551, 552, 553], storageTexels: [651, 652, 653] },
    ];
    const readwrite = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC;
    const index = initializedBuffer(device, GPUBufferUsage.UNIFORM, [0, 0, 0, 0]);
    const output = device.createBuffer({ size: 7 * 4, usage: readwrite });
    const copiedImages = device.createBuffer({ size: 2 * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    const entries = [{ binding: 0, resource: { buffer: index } }, { binding: 1, resource: { buffer: output } }];
    const declarations = [];
    const branches = [];
    const resources = descriptors.map((descriptor, i) => {
        const uniform = initializedBuffer(device, GPUBufferUsage.UNIFORM, [descriptor.uniform, 0, 0, 0]);
        const storage = initializedBuffer(device, readwrite, descriptor.storage);
        const uniformTexels = initializedBuffer(device, GPUBufferUsage.STORAGE, descriptor.uniformTexels);
        const storageTexels = initializedBuffer(device, readwrite, descriptor.storageTexels);
        const sampledImage = device.createTexture({ size: [2, 1], format: "rgba8unorm",
            usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING });
        writeRGBA(device, sampledImage, [0, 0, 0], 2, descriptor.rgba.flatMap(r => [r, 0, 0, 255]));
        const sampler = device.createSampler({ addressModeU: descriptor.addressModeU });
        const storageImage = device.createTexture({ size: [1, 1], format: "r32uint",
            usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC });
        device.queue.writeTexture({ texture: storageImage }, new Uint32Array([descriptor.image]), {}, [1, 1, 1]);
        const element = [
            ["ubo", "vec4u", "<uniform>", { buffer: uniform }],
            ["sampled", "texture_2d<f32>", "", sampledImage.createView()],
            ["sampleSampler", "sampler", "", sampler],
            ["ssbo", "array<u32>", "<storage, read_write>", { buffer: storage }],
            ["stored", "texture_storage_2d<r32uint, write>", "", storageImage.createView()],
            ["uniformTexels", "array<u32>", "<storage, read>", { buffer: uniformTexels }],
            ["storageTexels", "array<u32>", "<storage, read_write>", { buffer: storageTexels }],
        ];
        const slots = 2 + i * element.length;
        for (const [j, [name, type, space, resource]] of element.entries()) {
            const binding = slots + j;
            declarations.push(`@group(0) @binding(${binding}) var${space} ${name}${i}: ${type};`);
            entries.push({ binding, resource });
        }
        // This is the scalarization a translator can emit once it has proven
        // the fixed descriptor count. The shader reads the index at dispatch.
        branches.push(`case ${i}u: {
            let u = ubo${i}.x;
            let s = ssbo${i}[1];
            let texel = storageTexels${i}[1];
            let color = textureSampleLevel(sampled${i}, sampleSampler${i}, vec2f(1.25, 0.5), 0);
            results[0] = index.x;
            results[1] = u;
            results[2] = u32(round(color.r * 255));
            results[3] = ssbo${i}[0];
            results[4] = s;
            results[5] = uniformTexels${i}[1];
            results[6] = texel;
            ssbo${i}[1] = s + u;
            storageTexels${i}[1] = texel + s;
            textureStore(stored${i}, vec2i(0, 0), vec4u(s + texel, 0, 0, 0));
        }`);
        return { uniform, storage, uniformTexels, storageTexels, sampledImage, storageImage };
    });
    const module = device.createShaderModule({ code: `
        @group(0) @binding(0) var<uniform> index: vec4u;
        @group(0) @binding(1) var<storage, read_write> results: array<u32>;
        ${declarations.join("\n")}
        @compute @workgroup_size(1) fn main() {
            switch index.x {
                ${branches.join("\n")}
                default: {}
            }
        }` });
    const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
    const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries });

    const observations = [];
    try {
        for (const selected of selections) {
            const d = descriptors[selected];
            const expected = [selected, d.uniform, d.rgba[d.addressModeU === "repeat" ? 0 : 1],
                d.storage[0], d.storage[1], d.uniformTexels[1], d.storageTexels[1]];
            d.image = d.storage[1] + d.storageTexels[1];
            d.storageTexels[1] += d.storage[1];
            d.storage[1] += d.uniform;
            device.queue.writeBuffer(index, 0, new Uint32Array([selected]));
            const encoder = device.createCommandEncoder();
            const pass = encoder.beginComputePass();
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, group);
            pass.dispatchWorkgroups(1);
            pass.end();
            for (const [i, { storageImage }] of resources.entries()) {
                encoder.copyTextureToBuffer({ texture: storageImage }, { buffer: copiedImages, offset: i * 4 }, [1, 1, 1]);
            }
            device.queue.submit([encoder.finish()]);

            const values = checkedValues(uints(await readBytes(device, output, output.size)), expected, check, "runtime descriptor reads");
            const images = checkedValues(uints(await readBytes(device, copiedImages, copiedImages.size)),
                descriptors.map(({ image }) => image), check, "storage image writes");
            const storage = [];
            const storageTexels = [];
            for (const [i, resource] of resources.entries()) {
                storage.push(checkedValues(uints(await readBytes(device, resource.storage, resource.storage.size)),
                    descriptors[i].storage, check, `storage buffer ${i}`));
                storageTexels.push(checkedValues(uints(await readBytes(device, resource.storageTexels, resource.storageTexels.size)),
                    descriptors[i].storageTexels, check, `R32_UINT storage texel buffer ${i}`));
            }
            observations.push({ selected, values, images, storage, storageTexels });
        }
        return { mode: "emulated", evidence: {
            spec: limits14, descriptorArrayLength: descriptors.length,
            outputOrder: ["index", "uniform buffer", "combined image sampler", "storage buffer head",
                "storage buffer word 1", "R32_UINT uniform texel 1", "R32_UINT storage texel 1"],
            mechanism: "A dynamically uniform index selects statically bound WGSL resources. Texel buffers use 32-bit storage words.",
            scope: "Fixed arrays and in-range indices. Current VX blockarrays.rs lowers only constant access-chain indices and has no runtime descriptor selection.",
            observations,
        } };
    } finally {
        [index, output, copiedImages].forEach(buffer => buffer.destroy());
        resources.forEach(resource => Object.values(resource).forEach(gpuObject => gpuObject.destroy()));
    }
}

export const cases = {
    "bindings.tiled-array-views": tiledArrayViews,
    "bindings.vx-descriptor-mapping": mappedDescriptors,
    "bindings.vx-compact-descriptor-mapping": context => mappedDescriptors(context, { compact: true }),
    "bindings.vx-descriptor-mapping-uniform-bank": context => mappedDescriptors(context, { uniformBank: true, large: "one" }),
    "bindings.vx-large-descriptor-mapping": context => mappedDescriptors(context, { large: "all" }),
    "bindings.vx-descriptor-storage-limit": descriptorStorageLimit,
    "bindings.vx-runtime-buffer-descriptor-indexing": vxRuntimeDescriptorIndexing,
    "bindings.vx-mapped-int8-storage": mappedNarrowStorage,
    "bindings.seven-sets-push256": sevenSetsPush256,
    // Venus already advertises eight per-stage storage buffers. Check that
    // adding the 1.4 uniform limit and push bank preserves those eight slots.
    "bindings.uniform-storage-pressure": context => sevenSetsPush256(context, 8),
    "bindings.array-layers-2048": arrayLayers2048,
    "bindings.runtime-descriptor-indexing": runtimeDescriptorIndexing,
};
