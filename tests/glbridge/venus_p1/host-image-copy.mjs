import "../../../src/browser/glbridge/vx/vx_executor.js";
import { Venus } from "../../../src/graphics_adapters/virtio_gpu/venus.js";
import { FORMATS, HOST_TRANSFER_FORMAT_FEATURE, HOST_TRANSFER_USAGE, VK_ERROR_FEATURE_NOT_PRESENT,
    VK_ERROR_FORMAT_NOT_SUPPORTED, VK_ERROR_INITIALIZATION_FAILED } from "../../../src/graphics_adapters/virtio_gpu/venus_device_info.js";
import { VulkanModel } from "../../../src/graphics_adapters/virtio_gpu/venus_vk.js";
import { HOST_COPY_EXTENSION, HOST_COPY_FEATURES, HOST_COPY_PROPERTIES } from "../../../src/graphics_adapters/virtio_gpu/venus_vk_host_copy.js";
import { Virgl } from "../../../src/graphics_adapters/virtio_gpu/virgl.js";
import { GUEST, VenusReader, VenusWriter } from "../../devices/venus_guest_protocol.js";

const IMAGE = { width: 8, height: 8, depth: 1, layers: 3, mips: 2 };
const REGION = {
    imageSubresource: { aspectMask: 1, mipLevel: 1, baseArrayLayer: 1, layerCount: 2 },
    imageOffset: { x: 1, y: 1, z: 0 },
    imageExtent: { width: 2, height: 2, depth: 1 },
};
const SOURCE = { memoryRowLength: 5, memoryImageHeight: 4 };
const DESTINATION = { memoryRowLength: 7, memoryImageHeight: 3 };

const ROWS = [
    [19, 31, 47, 53, 71, 83, 97, 113],
    [127, 139, 151, 163, 173, 191, 199, 211],
    [229, 239, 251, 7, 11, 23, 37, 41],
    [61, 73, 89, 103, 109, 131, 149, 167],
];

function compareBytes(check, actual, expected, label)
{
    check(actual.length === expected.length, label + " length");
    for(let i = 0; i < actual.length; i++)
    {
        check(actual[i] === expected[i], `${label} byte ${i}: got ${actual[i]}, expected ${expected[i]}`);
    }
}

function makeCpuMemory(layout, fill)
{
    const { width, height } = REGION.imageExtent;
    const bytesPerRow = layout.memoryRowLength * 4;
    const layerBytes = layout.memoryImageHeight * bytesPerRow;
    const layers = REGION.imageSubresource.layerCount;
    const bytes = new Uint8Array((layers - 1) * layerBytes + (height - 1) * bytesPerRow + width * 4).fill(fill);
    return { bytes, bytesPerRow, layerBytes };
}

function makeHostSource()
{
    const source = makeCpuMemory(SOURCE, 0xa5);
    for(const [i, offset] of [0, 20, 80, 100].entries()) source.bytes.set(ROWS[i], offset);
    return source;
}

async function repackAndCopy({ device, readBytes, check }, source)
{
    const { width, height } = REGION.imageExtent;
    const layers = REGION.imageSubresource.layerCount;
    const origin = [REGION.imageOffset.x, REGION.imageOffset.y, REGION.imageSubresource.baseArrayLayer];
    const extent = [width, height, layers];
    const bytesPerRow = 256;
    const rowSize = width * 4;
    const rowOffset = (rowSize, imageSize, layer, row) => layer * imageSize + row * rowSize;
    // Different GPU rowsPerImage on the upload and download exercise both
    // repacking directions independently of the host's texel strides.
    const uploadRows = 3, downloadRows = 4;
    const texture = device.createTexture({
        size: [IMAGE.width, IMAGE.height, IMAGE.layers], mipLevelCount: IMAGE.mips, format: "rgba8unorm",
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC,
    });
    const upload = device.createBuffer({
        size: bytesPerRow * uploadRows * layers, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    });
    const download = device.createBuffer({
        size: bytesPerRow * downloadRows * layers, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    });
    const fullMip = device.createBuffer({
        size: bytesPerRow * 4 * IMAGE.layers, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    });
    try
    {
        const hostUpload = new Uint8Array(upload.size).fill(0x5a);
        const untouchedDownload = new Uint8Array(download.size).fill(0xe7);
        for(let layer = 0; layer < layers; layer++)
        {
            for(let row = 0; row < height; row++)
            {
                const from = rowOffset(source.bytesPerRow, source.layerBytes, layer, row);
                const to = rowOffset(bytesPerRow, bytesPerRow * uploadRows, layer, row);
                hostUpload.set(source.bytes.subarray(from, from + rowSize), to);
            }
        }
        device.queue.writeBuffer(upload, 0, hostUpload);
        device.queue.writeBuffer(download, 0, untouchedDownload);
        const encoder = device.createCommandEncoder();
        const view = { texture, mipLevel: REGION.imageSubresource.mipLevel, origin };
        encoder.copyBufferToTexture({ buffer: upload, bytesPerRow, rowsPerImage: uploadRows }, view, extent);
        encoder.copyTextureToBuffer(view, { buffer: download, bytesPerRow, rowsPerImage: downloadRows }, extent);

        // Read the full copied mip including layer zero and the border around
        // the copy rectangle. A wrong origin or base layer can survive a
        // round trip through matching incorrect upload/download coordinates.
        encoder.copyTextureToBuffer({ texture, mipLevel: 1 }, { buffer: fullMip, bytesPerRow, rowsPerImage: 4 }, [4, 4, IMAGE.layers]);
        device.queue.submit([encoder.finish()]);

        const actual = await readBytes(device, download, download.size);
        const full = await readBytes(device, fullMip, fullMip.size);
        const destination = makeCpuMemory(DESTINATION, 0x6d);
        for(let layer = 0; layer < layers; layer++)
        {
            for(let row = 0; row < height; row++)
            {
                const from = rowOffset(bytesPerRow, bytesPerRow * downloadRows, layer, row);
                const to = rowOffset(destination.bytesPerRow, destination.layerBytes, layer, row);
                destination.bytes.set(actual.subarray(from, from + rowSize), to);
            }
        }
        const expected = new Uint8Array(120).fill(0x6d);
        for(const [i, offset] of [0, 28, 84, 112].entries()) expected.set(ROWS[i], offset);
        compareBytes(check, destination.bytes, expected, "host image readback");
        for(const [i, offset] of [0, 256, 1024, 1280].entries()) untouchedDownload.set(ROWS[i], offset);
        compareBytes(check, actual, untouchedDownload, "GPU staging row and layer padding");

        const mipExpected = new Uint8Array(fullMip.size);
        for(const [i, offset] of [1284, 1540, 2308, 2564].entries()) mipExpected.set(ROWS[i], offset);
        compareBytes(check, full, mipExpected, "full second mip and untouched array layer");
        return {
            scope: "WebGPU staging and CPU repacking",
            mipLevel: 1, origin, extent,
            hostSourceLayout: SOURCE, hostDestinationLayout: DESTINATION,
            gpuBytesPerRow: bytesPerRow, gpuRowsPerImage: { upload: uploadRows, download: downloadRows },
            hostDestinationBytes: Array.from(destination.bytes),
            fullMipPixelsChecked: 4 * 4 * IMAGE.layers,
        };
    }
    finally
    {
        texture.destroy();
        for(const buffer of [upload, download, fullMip]) buffer.destroy();
    }
}

function verifyMesaWire(check, sourceBytes)
{
    const shared = new Uint8Array(4096), batches = [];
    const gpu = {
        hostmem_bytes: () => shared,
        resources: new Map(),
        virgl: { submit_stream: bytes => batches.push(bytes) },
    };
    const model = new VulkanModel({ gpu });
    const venus = new Venus(gpu, model);
    const context = 1, resourceId = 1;
    venus.create_context(context);
    const blob = venus.create_blob(resourceId, context, 1, 0, shared.length);
    blob.map_offset = 0;
    gpu.resources.set(resourceId, blob);
    const submit = commands => {
        const writer = new VenusWriter(512);
        for(const [name, args] of commands) GUEST[name][0](writer, args);
        check(venus.submit(context, writer.result()) === null, "unexpected wait in Venus host copy probe");
        check(venus.stats.errors === 0, venus.stats.last_error);
    };
    submit([["vkSetReplyCommandStreamMESA", { pStream: { resourceId, offset: 0, size: shared.length } }]]);
    const call = (name, args) => {
        shared.fill(0xcc);
        const replies = venus.stats.replies;
        submit([["vkSeekReplyCommandStreamMESA", { position: 0 }], [name, { ...args, cmd_flags: 1 }]]);
        check(venus.stats.replies === replies + 1, name + " reply was not written");
        return GUEST[name][1](new VenusReader(shared));
    };

    const instance = 1, physicalDevice = 2, device = 3, image = 4, memory = 5;
    check(call("vkCreateInstance", { pCreateInfo: { sType: 1 }, pInstance: instance }).ret === 0, "create wire instance");
    const physical = call("vkEnumeratePhysicalDevices", { instance, pPhysicalDeviceCount: 1, pPhysicalDevices: [physicalDevice] });
    check(physical.ret === 0 && physical.pPhysicalDevices[0] === physicalDevice, "enumerate wire physical device");
    const { pFeatures } = call("vkGetPhysicalDeviceFeatures2", {
        physicalDevice, pFeatures: { sType: 1000059000, pNext: { sType: 1000270000 } },
    });
    const hostImageCopy = pFeatures.pNext.hostImageCopy;
    check(hostImageCopy === 0, "Venus hostImageCopy capability changed");
    const { pQueueFamilyProperties } = call("vkGetPhysicalDeviceQueueFamilyProperties", {
        physicalDevice, pQueueFamilyPropertyCount: 2, pQueueFamilyProperties: [{}, {}],
    });
    const queues = pQueueFamilyProperties.map(({ queueCount, queueFlags }) => ({ queueCount, queueFlags }));
    check(queues.length === 1 && queues[0].queueCount === 1 && (queues[0].queueFlags & 5) === 5,
        "Venus no longer has exactly one graphics/transfer queue");

    const logicalDevice = call("vkCreateDevice", { physicalDevice, pDevice: device, pCreateInfo: {
        sType: 3, queueCreateInfoCount: 1,
        pQueueCreateInfos: [{ sType: 2, queueFamilyIndex: 0, queueCount: 1, pQueuePriorities: [1] }],
    } });
    check(logicalDevice.ret === 0 && logicalDevice.pDevice === device, "create wire logical device");
    const imageCreate = {
        sType: 14, imageType: 1, format: 37, extent: IMAGE, mipLevels: IMAGE.mips, arrayLayers: IMAGE.layers,
        samples: 1, tiling: 0, usage: 3, initialLayout: 0,
    };
    check(call("vkCreateImage", { device, pImage: image, pCreateInfo: { ...imageCreate, usage: 3 | HOST_TRANSFER_USAGE } }).ret ===
        VK_ERROR_FORMAT_NOT_SUPPORTED, "default wire device allowed host transfer usage");
    const imageReply = call("vkCreateImage", { device, pImage: image, pCreateInfo: imageCreate });
    check(imageReply.ret === 0 && imageReply.pImage === image, "create ordinary wire image");
    const { pMemoryRequirements } = call("vkGetImageMemoryRequirements", { device, image, pMemoryRequirements: {} });
    check(pMemoryRequirements.size >= 768 && (pMemoryRequirements.memoryTypeBits & 1), "wire image memory requirements");
    check(call("vkAllocateMemory", { device, pMemory: memory, pAllocateInfo: {
        sType: 5, allocationSize: pMemoryRequirements.size, memoryTypeIndex: 0,
    } }).ret === 0, "allocate wire image memory");
    check(call("vkBindImageMemory", { device, image, memory, memoryOffset: 0 }).ret === 0, "bind wire host-transfer image");
    check(venus.contexts.get(context).objects.get(image)?.memory === venus.contexts.get(context).objects.get(memory),
        "wire image has to be bound before testing the missing commands");
    model.send();
    check(batches.length === 1, "expected one VX batch of object creations");

    // Deliberately issue these wire commands despite the feature query. The
    // setup used real device, image and memory handles; the production decoder
    // and reply encoder are exercised on both MESA copy directions.
    const decoded = {};
    venus.on_command = (name, args) => { decoded[name] = args; };
    const transition = call("vkTransitionImageLayout", { device, transitionCount: 1, pTransitions: [{
        image, oldLayout: 0, newLayout: 1, subresourceRange: { aspectMask: 1, baseMipLevel: 1, levelCount: 1, baseArrayLayer: 1, layerCount: 2 },
    }] });
    const toImage = call("vkCopyMemoryToImageMESA", { device, pCopyMemoryToImageInfo: {
        dstImage: image, dstImageLayout: 1, regionCount: 1,
        pRegions: [{ ...SOURCE, ...REGION, dataSize: sourceBytes.length, pData: sourceBytes }],
    } });
    const fromImageSize = makeCpuMemory(DESTINATION, 0).bytes.length;
    const fromImage = call("vkCopyImageToMemoryMESA", {
        device, pCopyImageToMemoryInfo: { srcImage: image, srcImageLayout: 1, ...DESTINATION, ...REGION },
        dataSize: fromImageSize, pData: true,
    });
    for(const [name, command, reply] of [
        ["vkTransitionImageLayout", 296, transition], ["vkCopyMemoryToImageMESA", 298, toImage], ["vkCopyImageToMemoryMESA", 297, fromImage],
    ])
    {
        check(reply.command === command && reply.ret === VK_ERROR_FEATURE_NOT_PRESENT,
            name + " no longer returns VK_ERROR_FEATURE_NOT_PRESENT");
        check(model.stats.unimplemented[name] === 1, name + " was not rejected by Vulkan model dispatch");
    }
    const decodedTo = decoded.vkCopyMemoryToImageMESA.pCopyMemoryToImageInfo;
    const decodedFrom = decoded.vkCopyImageToMemoryMESA.pCopyImageToMemoryInfo;
    const decodedTransition = decoded.vkTransitionImageLayout.pTransitions[0];
    check(decodedTo.dstImage === image && decodedTo.dstImageLayout === 1 &&
        decodedFrom.srcImage === image && decodedFrom.srcImageLayout === 1 &&
        decodedTransition.image === image && decodedTransition.oldLayout === 0 && decodedTransition.newLayout === 1,
        "decoded host copy image handles and layouts");
    const compareRegion = (region, layout) => {
        check(region.memoryRowLength === layout.memoryRowLength && region.memoryImageHeight === layout.memoryImageHeight &&
            Object.keys(REGION).every(name =>
                Object.keys(REGION[name]).every(key => region[name][key] === REGION[name][key])),
            "decoded host copy row stride and image region");
    };
    compareRegion(decodedTo.pRegions[0], SOURCE);
    compareRegion(decodedFrom, DESTINATION);
    check(decodedTo.pRegions[0].dataSize === sourceBytes.length, "decoded upload size");
    compareBytes(check, decodedTo.pRegions[0].pData, sourceBytes, "decoded MESA upload payload");
    check(decoded.vkCopyImageToMemoryMESA.dataSize === fromImageSize && fromImage.pData === null,
        "rejected MESA download supplied output");
    model.send();
    check(batches.length === 1, "rejected host copies unexpectedly emitted a VX batch");
    return {
        scope: "Venus command byte stream and Vulkan model", hostImageCopy, queues,
        imageBound: true, layoutTransition: ["UNDEFINED", "GENERAL"],
        uploadBytes: sourceBytes.length, requestedReadBytes: fromImageSize,
        replies: { vkTransitionImageLayout: transition.ret, vkCopyMemoryToImageMESA: toImage.ret, vkCopyImageToMemoryMESA: fromImage.ret },
        hostCopyVxBatches: batches.length - 1,
    };
}

export async function hostImageCopy(ctx)
{
    const source = makeHostSource();
    const staging = await repackAndCopy(ctx, source);
    const wire = verifyMesaWire(ctx.check, source.bytes);
    return {
        mode: "blocked",
        reason: "Venus rejects the layout transition and both MESA copy commands with VK_ERROR_FEATURE_NOT_PRESENT and exposes one queue.",
        evidence: { staging, wire },
    };
}

export async function venusHostImageCopy({ device: gpuDevice, readBytes, check })
{
    const executor = new globalThis.V86VXExecutor.VXExecutor({ device: gpuDevice, formats: FORMATS });
    const shared = new Uint8Array(4096), gpu = { hostmem_bytes: () => shared, resources: new Map() };
    let receive, work = Promise.resolve();
    gpu.virgl = new Virgl(gpu, {
        listen: fn => { receive = fn; },
        post(message) {
            if(message.type !== "submit") return;
            work = work.then(async () => {
                check(message.stream === "vx", "expected a VX batch");
                await executor.submit(message.bytes, { writeResponse: (offset, bytes) => receive({ type: "write", offset, bytes }) });
                receive({ type: "done", seq: message.seq });
            });
        },
    });
    const model = new VulkanModel({ gpu, experimental_host_image_copy: true });
    const venus = new Venus(gpu, model);
    venus.create_context(1);
    const ctx = venus.contexts.get(1);
    const blob = venus.create_blob(1, 1, 0, 0, shared.length);
    blob.map_offset = 0;
    gpu.resources.set(1, blob);
    const submit = async commands => {
        const writer = new VenusWriter(512);
        for(const [name, args] of commands) GUEST[name][0](writer, args);
        const wait = venus.submit(1, writer.result());
        let finished = !wait;
        if(wait) wait(() => { finished = true; });
        await work;
        check(finished && venus.stats.errors === 0, venus.stats.last_error || "unfinished Venus command");
        return !!wait;
    };
    const call = async (name, args, pending = false) => {
        shared.fill(0xcc);
        const replies = venus.stats.replies;
        const waited = await submit([["vkSeekReplyCommandStreamMESA", { position: 0 }], [name, { ...args, cmd_flags: 1 }]]);
        check(waited === pending && venus.stats.replies === replies + 1, name + " reply timing");
        return GUEST[name][1](new VenusReader(shared));
    };

    try
    {
        await submit([["vkSetReplyCommandStreamMESA", { pStream: { resourceId: 1, offset: 0, size: shared.length } }]]);
        const instance = 1, physicalDevice = 2, device = 3, sourceImage = 4, destImage = 6;
        check((await call("vkCreateInstance", { pCreateInfo: { sType: 1 }, pInstance: instance })).ret === 0, "wire instance");
        const physical = await call("vkEnumeratePhysicalDevices", { instance, pPhysicalDeviceCount: 1, pPhysicalDevices: [physicalDevice] });
        check(physical.ret === 0 && physical.pPhysicalDevices[0] === physicalDevice, "wire physical device");
        const { pFeatures } = await call("vkGetPhysicalDeviceFeatures2", {
            physicalDevice, pFeatures: { sType: 1000059000, pNext: { sType: HOST_COPY_FEATURES } },
        });
        check(pFeatures.pNext.hostImageCopy === 1, "prototype hostImageCopy feature");
        const { pQueueFamilyProperties } = await call("vkGetPhysicalDeviceQueueFamilyProperties", {
            physicalDevice, pQueueFamilyPropertyCount: 2, pQueueFamilyProperties: [{}, {}],
        });
        check(pQueueFamilyProperties.length === 1 && pQueueFamilyProperties[0].queueCount === 1, "single queue");
        const properties = async count => (await call("vkGetPhysicalDeviceProperties2", { physicalDevice, pProperties: {
            sType: 1000059001, pNext: { sType: HOST_COPY_PROPERTIES, copySrcLayoutCount: count, copyDstLayoutCount: count,
                pCopySrcLayouts: count ? [0] : null, pCopyDstLayouts: count ? [0] : null },
        } })).pProperties.pNext;
        const counts = await properties(0), layouts = await properties(1);
        check(counts.copySrcLayoutCount === 1 && counts.copyDstLayoutCount === 1 &&
            layouts.pCopySrcLayouts.join() === "1" && layouts.pCopyDstLayouts.join() === "1", "GENERAL copy layouts");
        const format = async format => (await call("vkGetPhysicalDeviceFormatProperties2", {
            physicalDevice, format, pFormatProperties: { sType: 1000059002, pNext: { sType: 1000360000 } },
        })).pFormatProperties.pNext.optimalTilingFeatures;
        check(await format(37) >= HOST_TRANSFER_FORMAT_FEATURE && await format(44) < HOST_TRANSFER_FORMAT_FEATURE,
            "host transfer format feature scope");

        const enable = { sType: 3, enabledExtensionCount: 1, ppEnabledExtensionNames: [HOST_COPY_EXTENSION],
            queueCreateInfoCount: 1, pQueueCreateInfos: [{ sType: 2, queueFamilyIndex: 0, queueCount: 1, pQueuePriorities: [1] }] };
        const create = (pDevice, pNext) => call("vkCreateDevice", { physicalDevice, pDevice, pCreateInfo: { ...enable, pNext } });
        check((await create(device, { sType: HOST_COPY_FEATURES, hostImageCopy: 1 })).ret === 0, "enable host copy");
        check((await create(8, null)).ret === 0, "create extension-only device");

        const createImage = (device, pImage, format = 37) => call("vkCreateImage", { device, pImage, pCreateInfo: {
            sType: 14, imageType: 1, format, extent: IMAGE, mipLevels: IMAGE.mips, arrayLayers: IMAGE.layers,
            samples: 1, tiling: 0, usage: HOST_TRANSFER_USAGE | 3, initialLayout: 0,
        } });
        check((await createImage(device, 9, 44)).ret === VK_ERROR_FORMAT_NOT_SUPPORTED, "unsupported format accepted");
        check((await createImage(8, 9)).ret === VK_ERROR_FORMAT_NOT_SUPPORTED, "feature disabled image accepted");
        for(const image of [sourceImage, destImage])
        {
            check((await createImage(device, image)).ret === 0, "create wire image");
            const { pMemoryRequirements } = await call("vkGetImageMemoryRequirements", { device, image, pMemoryRequirements: {} });
            const memory = image + 1;
            check((await call("vkAllocateMemory", { device, pMemory: memory, pAllocateInfo: {
                sType: 5, allocationSize: pMemoryRequirements.size, memoryTypeIndex: 0,
            } })).ret === 0, "allocate wire image memory");
            check((await call("vkBindImageMemory", { device, image, memory, memoryOffset: 0 })).ret === 0, "bind wire image");
        }

        const sourceBytes = makeHostSource().bytes;
        const transition = (image, newLayout) => call("vkTransitionImageLayout", { device, transitionCount: 1, pTransitions: [{
            image, oldLayout: 0, newLayout,
            subresourceRange: { aspectMask: 1, baseMipLevel: 1, levelCount: 1, baseArrayLayer: 1, layerCount: 2 },
        }] });
        const uploadRegion = { ...SOURCE, ...REGION, dataSize: sourceBytes.length, pData: sourceBytes };
        const upload = (region, pending = false) => call("vkCopyMemoryToImageMESA", { device, pCopyMemoryToImageInfo: {
            dstImage: sourceImage, dstImageLayout: 1, regionCount: 1, pRegions: [region],
        } }, pending);
        const destination = makeCpuMemory(DESTINATION, 0).bytes;
        const download = (image, region, pending = false, dataSize = destination.length) => call("vkCopyImageToMemoryMESA", {
            device, pCopyImageToMemoryInfo: { srcImage: image, srcImageLayout: 1, ...DESTINATION, ...region },
            dataSize, pData: true,
        }, pending);

        check((await upload(uploadRegion)).ret === VK_ERROR_INITIALIZATION_FAILED, "upload before transition");
        check((await transition(sourceImage, 7)).ret === VK_ERROR_INITIALIZATION_FAILED, "unsupported host layout");
        check((await transition(sourceImage, 1)).ret === 0 && (await transition(destImage, 1)).ret === 0, "host layout transitions");
        check((await upload({ ...uploadRegion, memoryRowLength: 1 })).ret === VK_ERROR_INITIALIZATION_FAILED, "invalid upload pitch");
        const short = await download(sourceImage, REGION, false, destination.length - 4);
        check(short.ret === VK_ERROR_INITIALIZATION_FAILED && short.pData === null, "short wire readback reply");
        const untransitioned = await download(sourceImage, { ...REGION,
            imageSubresource: { ...REGION.imageSubresource, baseArrayLayer: 0 },
        });
        check(untransitioned.ret === VK_ERROR_INITIALIZATION_FAILED && !untransitioned.pData, "untouched layer layout");
        check(model.stats.batches === 0, "invalid copies reached VX");
        check((await upload(uploadRegion, true)).ret === 0, "MESA upload");

        const gpuTexture = image => executor.texture(ctx.objects.get(image).rid).texture;
        const fullMip = gpuDevice.createBuffer({ size: 256 * 4 * IMAGE.layers, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
        try
        {
            const encoder = gpuDevice.createCommandEncoder();
            encoder.copyTextureToBuffer({ texture: gpuTexture(sourceImage), mipLevel: 1 },
                { buffer: fullMip, bytesPerRow: 256, rowsPerImage: 4 }, [4, 4, IMAGE.layers]);
            gpuDevice.queue.submit([encoder.finish()]);
            const actual = await readBytes(gpuDevice, fullMip, fullMip.size);
            const expected = new Uint8Array(fullMip.size);
            for(const [i, offset] of [1284, 1540, 2308, 2564].entries()) expected.set(ROWS[i], offset);
            compareBytes(check, actual, expected, "MESA uploaded full mip");
        }
        finally { fullMip.destroy(); }

        const imageToImage = await call("vkCopyImageToImage", { device, pCopyImageToImageInfo: {
            srcImage: sourceImage, srcImageLayout: 1, dstImage: destImage, dstImageLayout: 1, regionCount: 1,
            pRegions: [{ srcSubresource: REGION.imageSubresource, srcOffset: REGION.imageOffset,
                dstSubresource: REGION.imageSubresource, dstOffset: { x: 0, y: 0, z: 0 }, extent: REGION.imageExtent }],
        } }, true);
        check(imageToImage.ret === 0, "host image-to-image");
        const moved = await download(destImage, { ...REGION, imageOffset: { x: 0, y: 0, z: 0 } }, true);
        check(moved.ret === 0, "MESA download after image-to-image");
        for(const [i, offset] of [0, 28, 84, 112].entries()) destination.set(ROWS[i], offset);
        compareBytes(check, moved.pData, destination, "MESA download bytes including staging padding");

        // Seed the source independently on WebGPU so the readback cannot
        // succeed by matching an erroneous origin in both copy directions.
        const gpuBytes = Uint8Array.from({ length: 16 }, (_, i) => 0xf0 - i);
        gpuDevice.queue.writeTexture({ texture: gpuTexture(destImage), mipLevel: 1, origin: [2, 2, 2] },
            gpuBytes, { bytesPerRow: 8, rowsPerImage: 2 }, [2, 2, 1]);
        const tight = await download(destImage, { memoryRowLength: 0, memoryImageHeight: 0,
            imageOffset: { x: 2, y: 2, z: 0 }, imageExtent: REGION.imageExtent,
            imageSubresource: { aspectMask: 1, mipLevel: 1, baseArrayLayer: 2, layerCount: 1 },
        }, true, gpuBytes.length);
        check(tight.ret === 0, "MESA download of independently seeded texels");
        compareBytes(check, tight.pData, gpuBytes, "tight host image readback");
        check(executor.errors === 0 && executor.warnings.length === 0 && gpu.virgl.requests.size === 0,
            "VX errors or pending readbacks: " + executor.warnings.join("\n"));

        return { mode: "emulated", evidence: { scope: "opt-in Venus prototype for optimal 2D RGBA8 transfer images",
            hostImageCopy: pFeatures.pNext.hostImageCopy, queues: 1, layouts: Array.from(layouts.pCopySrcLayouts),
            mipLevel: 1, layers: [1, 2], sourceLayout: SOURCE, destinationLayout: DESTINATION,
            uploadBytes: sourceBytes.length, paddedDownload: Array.from(moved.pData), tightDownload: Array.from(tight.pData),
            vxBatches: model.stats.batches, vxReadbacks: executor.stats.readbacks,
            invalidCommands: ["unsupported format", "feature disabled", "upload before transition", "unsupported layout",
                "short pitch", "short readback", "untransitioned layer"],
        } };
    }
    finally { executor.reset(); }
}
