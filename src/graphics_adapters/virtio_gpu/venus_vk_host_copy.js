// The P1 host copy experiment, restricted to single-sampled optimal 2D RGBA8
// transfer images. Reuse the ordinary VX buffer/image copies and readbacks.

import { READBACK_MAX_BYTES, VX } from "../renderer_protocol.js";
import { REMAINING, VK_SUCCESS, VK_ERROR_DEVICE_LOST, VK_ERROR_FEATURE_NOT_PRESENT,
    VK_ERROR_INITIALIZATION_FAILED, VK_ERROR_OUT_OF_HOST_MEMORY, out_array } from "./venus_device_info.js";

export const HOST_COPY_EXTENSION = "VK_EXT_host_image_copy";
export const HOST_COPY_FEATURES = 1000270000;
export const HOST_COPY_PROPERTIES = 1000270001;
export const HOST_COPY_PERFORMANCE = 1000270009;
const UNDEFINED = 0, GENERAL = 1;
const COLOR = 1;
const HOST_MEMCPY = 1;
const HOST_MEMCPY_SIZE = 1000270008;
const LAYOUT_UUID = new TextEncoder().encode("v86-p1-rgba8copy");

export function host_copy_properties(out)
{
    for(const [count, array] of [["copySrcLayoutCount", "pCopySrcLayouts"], ["copyDstLayoutCount", "pCopyDstLayouts"]])
    {
        // These properties have Vulkan's two-call count/array convention but no VkResult.
        const result = { [count]: out[count], [array]: out[array] };
        out_array(result, count, array, [GENERAL]);
        out[count] = result[count];
    }
    out.optimalTilingLayoutUUID = LAYOUT_UUID;
    out.identicalMemoryTypeRequirements = 1;
}

function host_image(ctx, device, id)
{
    const image = ctx.objects.get(id);
    return image?.host_layouts && image.device === device && image.memory?.type === "memory" && !image.resource_id ? image : null;
}

function range_of(image, range)
{
    const { aspectMask, baseMipLevel, baseArrayLayer } = range;
    const mips = range.levelCount === REMAINING ? image.mips - baseMipLevel : range.levelCount;
    const layers = range.layerCount === REMAINING ? image.layers - baseArrayLayer : range.layerCount;
    if(aspectMask !== COLOR || mips < 1 || layers < 1 || baseMipLevel + mips > image.mips || baseArrayLayer + layers > image.layers) return null;
    return { mips, layers, first_mip: baseMipLevel, first_layer: baseArrayLayer };
}

export function track_host_copy_layout(ctx, barrier)
{
    const image = ctx.objects.get(barrier.image);
    if(!image?.host_layouts || barrier.oldLayout === barrier.newLayout) return;
    const range = range_of(image, barrier.subresourceRange);
    if(!range) return;
    for(let mip = range.first_mip; mip < range.first_mip + range.mips; mip++)
    {
        const start = mip * image.layers + range.first_layer;
        image.host_layouts.fill(barrier.newLayout, start, start + range.layers);
    }
}

function copy_region(image, layout, subresource, offset, extent)
{
    if(!image || layout !== GENERAL) return null;
    const { mipLevel, baseArrayLayer, layerCount, aspectMask } = subresource;
    const layers = layerCount === REMAINING ? image.layers - baseArrayLayer : layerCount;
    if(aspectMask !== COLOR || mipLevel >= image.mips || layers < 1 || baseArrayLayer + layers > image.layers) return null;
    const { width, height, depth } = extent, { x, y, z } = offset;
    const mip_width = Math.max(1, image.width >> mipLevel), mip_height = Math.max(1, image.height >> mipLevel);
    if(z !== 0 || depth !== 1 || x < 0 || y < 0 || !width || !height || x + width > mip_width || y + height > mip_height) return null;
    const first = mipLevel * image.layers + baseArrayLayer;
    for(let index = first; index < first + layers; index++) if(image.host_layouts[index] !== layout) return null;
    return { image, mipLevel, baseArrayLayer, layers, x, y, width, height, mip_width, mip_height };
}

function host_region(image, layout, info, raw)
{
    const copy = copy_region(image, layout, info.imageSubresource, info.imageOffset, info.imageExtent);
    if(!copy) return null;
    const { memoryRowLength, memoryImageHeight } = info;
    const { width, height, layers, x, y, mip_width, mip_height } = copy;
    if(raw && (memoryRowLength || memoryImageHeight || x || y || width !== mip_width || height !== mip_height)) return null;
    if(memoryRowLength && memoryRowLength < width || memoryImageHeight && memoryImageHeight < height) return null;
    const row_length = memoryRowLength || width, image_height = memoryImageHeight || height;
    const size = ((layers - 1) * row_length * image_height + (height - 1) * row_length + width) * 4;
    return Number.isSafeInteger(size) ? { copy, row_length, image_height, size } : null;
}

function buffer_copy(vk, to_image, rid, copy, row_length, image_height)
{
    const { image, mipLevel, baseArrayLayer, layers, x, y, width, height } = copy;
    vk.vx.command(VX.COPY_BUFFER_IMAGE, [+to_image, rid, 0, 0, row_length, image_height, image.rid, COLOR,
        mipLevel, baseArrayLayer, layers, x, y, 0, width, height, 1]);
}

function host_upload(vk, a, regions, done)
{
    for(const { copy, row_length, image_height, size, data } of regions)
    {
        const rid = vk.new_rid();
        vk.vx.command(VX.MEMORY_CREATE, [rid, size, 0]);
        vk.vx.command(VX.MEMORY_WRITE, [rid, 0, 0, size], data);
        buffer_copy(vk, true, rid, copy, row_length, image_height);
        vk.vx.command(VX.DESTROY, [rid]);
    }
    a.ret = VK_SUCCESS;
    vk.after(done);
}

function host_download(vk, a, { copy, row_length, image_height, size }, done)
{
    const rid = vk.new_rid();
    vk.vx.command(VX.MEMORY_CREATE, [rid, size, 0]);
    buffer_copy(vk, false, rid, copy, row_length, image_height);
    vk.read({ rid }, 0, size, bytes => {
        a.ret = bytes?.length === size ? VK_SUCCESS : VK_ERROR_DEVICE_LOST;
        // The MESA reply carries the whole pitched span. The request has no
        // destination bytes, so the wire padding comes from the staging buffer.
        if(a.ret === VK_SUCCESS) a.pData = bytes;
        done();
    });
    vk.vx.command(VX.DESTROY, [rid]);
    vk.send();
}

export const HOST_COPY_HANDLERS = {
    vkTransitionImageLayout(vk, ctx, a)
    {
        const transitions = a.pTransitions;
        a.ret = VK_ERROR_INITIALIZATION_FAILED;
        if(!transitions?.length || transitions.length !== a.transitionCount) return null;
        for(const transition of transitions)
        {
            const image = host_image(ctx, a.device, transition.image);
            if(!image || transition.newLayout !== GENERAL || transition.oldLayout !== GENERAL && transition.oldLayout !== UNDEFINED ||
                !range_of(image, transition.subresourceRange)) return null;
        }
        // WebGPU keeps physical images independent of the Vulkan layout. An
        // UNDEFINED transition may discard old texels but need not erase them.
        for(const transition of transitions) track_host_copy_layout(ctx, transition);
        a.ret = VK_SUCCESS;
        return null;
    },

    vkCopyMemoryToImageMESA(vk, ctx, a)
    {
        const info = a.pCopyMemoryToImageInfo;
        const image = host_image(ctx, a.device, info?.dstImage);
        a.ret = VK_ERROR_INITIALIZATION_FAILED;
        if(!image || !info.pRegions?.length || info.pRegions.length !== info.regionCount || info.flags & ~HOST_MEMCPY) return null;
        const regions = [];
        for(const region of info.pRegions)
        {
            const validated = host_region(image, info.dstImageLayout, region, info.flags & HOST_MEMCPY);
            if(!validated || validated.size !== region.dataSize || validated.size !== region.pData?.length) return null;
            if(validated.size > READBACK_MAX_BYTES) { a.ret = VK_ERROR_OUT_OF_HOST_MEMORY; return null; }
            regions.push({ ...validated, data: region.pData });
        }
        return done => host_upload(vk, a, regions, done);
    },

    vkCopyImageToMemoryMESA(vk, ctx, a)
    {
        const info = a.pCopyImageToMemoryInfo;
        const image = host_image(ctx, a.device, info?.srcImage);
        a.ret = VK_ERROR_INITIALIZATION_FAILED;
        if(!image || info.flags & ~HOST_MEMCPY) return null;
        const region = host_region(image, info.srcImageLayout, info, info.flags & HOST_MEMCPY);
        if(!region || a.dataSize !== region.size || a.pDataLength !== region.size) return null;
        if(region.size > READBACK_MAX_BYTES) { a.ret = VK_ERROR_OUT_OF_HOST_MEMORY; return null; }
        return done => host_download(vk, a, region, done);
    },

    vkCopyImageToImage(vk, ctx, a)
    {
        const info = a.pCopyImageToImageInfo;
        const src = host_image(ctx, a.device, info?.srcImage), dst = host_image(ctx, a.device, info?.dstImage);
        a.ret = VK_ERROR_INITIALIZATION_FAILED;
        if(!src || !dst || !info.pRegions?.length || info.regionCount !== info.pRegions.length || info.flags) return null;
        const pairs = [];
        for(const region of info.pRegions)
        {
            const from = copy_region(src, info.srcImageLayout, region.srcSubresource, region.srcOffset, region.extent);
            const to = copy_region(dst, info.dstImageLayout, region.dstSubresource, region.dstOffset, region.extent);
            if(!from || !to || from.layers !== to.layers) return null;
            pairs.push({ from, to });
        }
        return done => {
            for(const { from, to } of pairs)
            {
                const { width, height, layers } = from;
                if(src === dst)
                {
                    // WebGPU forbids a same-subresource texture copy, even
                    // across disjoint rectangles of that subresource.
                    const rid = vk.new_rid();
                    vk.vx.command(VX.MEMORY_CREATE, [rid, width * height * layers * 4, 0]);
                    buffer_copy(vk, false, rid, from, width, height);
                    buffer_copy(vk, true, rid, to, width, height);
                    vk.vx.command(VX.DESTROY, [rid]);
                }
                else
                {
                    vk.vx.command(VX.COPY_IMAGE, [src.rid, COLOR, from.mipLevel, from.baseArrayLayer, from.x, from.y, 0,
                        dst.rid, COLOR, to.mipLevel, to.baseArrayLayer, to.x, to.y, 0, width, height, 1, layers]);
                }
            }
            a.ret = VK_SUCCESS;
            vk.after(done);
        };
    },

    vkGetImageSubresourceLayout2(vk, ctx, a)
    {
        const image = ctx.objects.get(a.image);
        if(a.pLayout)
        {
            a.pLayout.subresourceLayout = image?.layout || { offset: 0, size: 0, rowPitch: 0, arrayPitch: 0, depthPitch: 0 };
            host_copy_layout_size(image, a.pSubresource, a.pLayout);
        }
        return null;
    },
};

function host_copy_layout_size(image, subresource, layout)
{
    for(let s = layout.pNext; s; s = s.pNext)
    {
        if(s.sType !== HOST_MEMCPY_SIZE) continue;
        const mip = subresource?.imageSubresource?.mipLevel;
        s.size = image?.host_layouts && mip < image.mips ? Math.max(1, image.width >> mip) * Math.max(1, image.height >> mip) * 4 : 0;
    }
}

export function handle_host_copy(vk, ctx, name, a)
{
    const handler = HOST_COPY_HANDLERS[name];
    if(ctx.objects.get(a.device)?.experimental_host_image_copy) return handler(vk, ctx, a);
    a.ret = VK_ERROR_FEATURE_NOT_PRESENT;
    return null;
}
