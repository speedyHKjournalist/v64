// Host copies use the same Vulkan texel/block representation as GPU transfers.

import { READBACK_MAX_BYTES, VX } from "../renderer_protocol.js";
import { REMAINING, VK_SUCCESS, VK_ERROR_DEVICE_LOST, VK_ERROR_FEATURE_NOT_PRESENT, VK_ERROR_INITIALIZATION_FAILED,
    VK_ERROR_OUT_OF_HOST_MEMORY, host_memcpy_size, host_subresource_shape, out_array, ycbcr_planes } from "./venus_device_info.js";
import { hi, lo, subresource_layout } from "./venus_vk_resources.js";

export const HOST_COPY_EXTENSION = "VK_EXT_host_image_copy";
export const HOST_COPY_FEATURES = 1000270000;
export const HOST_COPY_PROPERTIES = 1000270001;
export const HOST_COPY_PERFORMANCE = 1000270009;
const UNDEFINED = 0, GENERAL = 1, PREINITIALIZED = 8;
const TRANSFER_LAYOUTS = [GENERAL, 6, 7]; // GENERAL, TRANSFER_SRC_OPTIMAL, TRANSFER_DST_OPTIMAL
const COLOR = 1;
const HOST_MEMCPY = 1;
const LAYOUT_UUID = new TextEncoder().encode("v86-p1-rgba8copy");

export function host_copy_properties(out, core14)
{
    for(const [count, array] of [["copySrcLayoutCount", "pCopySrcLayouts"], ["copyDstLayoutCount", "pCopyDstLayouts"]])
    {
        // These properties have Vulkan's two-call count/array convention but no VkResult.
        const result = { [count]: out[count], [array]: out[array] };
        out_array(result, count, array, core14 ? TRANSFER_LAYOUTS : [GENERAL]);
        out[count] = result[count];
    }
    out.optimalTilingLayoutUUID = LAYOUT_UUID;
    out.identicalMemoryTypeRequirements = 1;
}

function host_image(ctx, device, id)
{
    const image = ctx.objects.get(id);
    if(!image?.host_layouts || image.device !== device || image.resource_id) return null;
    return (image.plane_images || [image]).every(plane => plane.memory?.type === "memory" && !plane.resource_id) ? image : null;
}

function range_of(image, range)
{
    const { aspectMask: aspect_mask, baseMipLevel: base_mip_level, baseArrayLayer: base_array_layer } = range;
    const mips = range.levelCount === REMAINING ? image.mips - base_mip_level : range.levelCount;
    const layers = range.layerCount === REMAINING ? image.layers - base_array_layer : range.layerCount;
    const count = ycbcr_planes(image.format) || 1;
    const planes = Array.from({ length: count }, (_, index) => index)
        .filter(index => aspect_mask === COLOR || count > 1 && (aspect_mask & (16 << index)));
    if(!planes.length || aspect_mask !== COLOR && (aspect_mask & ~((16 << count) - 16)) ||
        mips < 1 || layers < 1 || base_mip_level + mips > image.mips || base_array_layer + layers > image.layers) return null;
    return { mips, layers, planes, first_mip: base_mip_level, first_layer: base_array_layer };
}

export function track_host_copy_layout(ctx, barrier)
{
    const image = ctx.objects.get(barrier.image);
    if(!image?.host_layouts || barrier.oldLayout === barrier.newLayout) return;
    const range = range_of(image, barrier.subresourceRange);
    if(!range) return;
    for(const plane of range.planes) for(let mip = range.first_mip; mip < range.first_mip + range.mips; mip++)
    {
        const start = (plane * image.mips + mip) * image.layers + range.first_layer;
        image.host_layouts.fill(barrier.newLayout, start, start + range.layers);
    }
}

function copy_region(image, layout, subresource, offset, extent)
{
    if(!image || !TRANSFER_LAYOUTS.includes(layout)) return null;
    const { mipLevel: mip_level, baseArrayLayer: base_array_layer, layerCount: layer_count, aspectMask: aspect_mask } = subresource;
    const layers = layer_count === REMAINING ? image.layers - base_array_layer : layer_count;
    const shape = mip_level < image.mips && host_subresource_shape(image.format, image, mip_level, aspect_mask);
    if(!shape || layers < 1 || base_array_layer + layers > image.layers) return null;
    const { width, height, depth } = extent, { x, y, z } = offset;
    const { mip_width, mip_height, mip_depth, block, plane } = shape;
    if(x < 0 || y < 0 || z < 0 || !width || !height || !depth || x + width > mip_width || y + height > mip_height ||
        z + depth > mip_depth || x % block || y % block || width % block && x + width !== mip_width ||
        height % block && y + height !== mip_height) return null;
    const first = (plane * image.mips + mip_level) * image.layers + base_array_layer;
    for(let index = first; index < first + layers; index++) if(image.host_layouts[index] !== layout) return null;
    return { image, mipLevel: mip_level, baseArrayLayer: base_array_layer, layers, aspectMask: aspect_mask, x, y, z, width, height, depth, ...shape };
}

function host_region(image, layout, info, raw)
{
    const copy = copy_region(image, layout, info.imageSubresource, info.imageOffset, info.imageExtent);
    if(!copy) return null;
    const { memoryRowLength: memory_row_length, memoryImageHeight: memory_image_height } = info;
    const { width, height, depth, layers, x, y, z, mip_width, mip_height, mip_depth, block, bytes } = copy;
    if(raw && (memory_row_length || memory_image_height || x || y || z || width !== mip_width || height !== mip_height || depth !== mip_depth)) return null;
    if(raw && image.tiling === 1)
    {
        const layout = subresource_layout(image.layout, copy.aspectMask, copy.mipLevel, copy.baseArrayLayer);
        return { copy, row_length: 0, image_height: 0, size: layout.size * layers, raw: true };
    }
    if(memory_row_length && (memory_row_length < width || memory_row_length % block) ||
        memory_image_height && (memory_image_height < height || memory_image_height % block)) return null;
    const row_length = memory_row_length || width, image_height = memory_image_height || height;
    const pitch = Math.ceil(row_length / block) * bytes;
    const size = ((layers * depth - 1) * Math.ceil(image_height / block) + Math.ceil(height / block) - 1) * pitch +
        Math.ceil(width / block) * bytes;
    return Number.isSafeInteger(size) ? { copy, row_length, image_height, size } : null;
}

function buffer_copy(vk, to_image, rid, copy, row_length, image_height, written, raw = false)
{
    const { image, mipLevel: mip_level, baseArrayLayer: base_array_layer, layers, aspectMask: aspect_mask, x, y, z, width, height, depth, bytes } = copy;
    if(image.tiling === 1)
    {
        const slices = raw ? 1 : depth;
        for(let index = 0; index < layers * slices; index++)
        {
            const layer = Math.floor(index / slices);
            const layout = subresource_layout(image.layout, aspect_mask, mip_level, base_array_layer + layer);
            const row = raw ? layout.size : width * bytes;
            const rows = raw ? 1 : height, img_pitch = raw ? row : layout.rowPitch;
            const pitch = raw ? row : (row_length || width) * bytes;
            const staging = index * pitch * (raw ? 1 : image_height || height);
            const offset = image.offset + layout.offset + (z + index % slices) * layout.depthPitch + y * layout.rowPitch + x * bytes;
            const texels = [image.memory.rid, lo(offset), hi(offset)], host = [rid, lo(staging), hi(staging)];
            vk.vx.command(VX.COPY_BUFFER_ROWS, to_image ?
                [...host, ...texels, row, rows, pitch, img_pitch] : [...texels, ...host, row, rows, img_pitch, pitch]);
            if(to_image && image.memory.host_visible)
            {
                if(!written.has(image.memory)) written.set(image.memory, []);
                const ranges = written.get(image.memory);
                if(row === img_pitch) ranges.push([offset, offset + rows * row]);
                else for(let i = 0; i < rows; i++) ranges.push([offset + i * img_pitch, offset + i * img_pitch + row]);
            }
        }
        return;
    }
    vk.vx.command(VX.COPY_BUFFER_IMAGE, [+to_image, rid, 0, 0, row_length, image_height, image.rid, aspect_mask,
        mip_level, base_array_layer, layers, x, y, z, width, height, depth]);
}

function host_upload(vk, a, regions, done)
{
    const written = new Map();
    if(regions.some(region => region.copy.image.tiling === 1)) vk.gpu.upload_hostmem();
    for(const { copy, row_length, image_height, size, data, raw } of regions)
    {
        const rid = vk.new_rid();
        const allocation = Math.ceil(size / 4) * 4;
        vk.vx.command(VX.MEMORY_CREATE, [rid, lo(allocation), hi(allocation)]);
        for(let offset = 0; offset < size; offset += READBACK_MAX_BYTES)
        {
            let chunk = data.subarray(offset, offset + READBACK_MAX_BYTES);
            // Only this private staging allocation may be padded. The
            // subsequent copy still uses the exact Vulkan region size.
            if(chunk.length % 4)
            {
                const padded = new Uint8Array(Math.ceil(chunk.length / 4) * 4);
                padded.set(chunk);
                chunk = padded;
            }
            vk.vx.command(VX.MEMORY_WRITE, [rid, offset, Math.floor(offset / 0x100000000), chunk.length], chunk);
            if(offset + chunk.length < size) vk.send();
        }
        buffer_copy(vk, true, rid, copy, row_length, image_height, written, raw);
        vk.vx.command(VX.DESTROY, [rid]);
    }
    a.ret = VK_SUCCESS;
    const publish = vk.read_back(written);
    vk.after(() => { publish(); done(); });
}

function host_download(vk, a, { copy, row_length, image_height, size, raw }, done)
{
    const rid = vk.new_rid();
    vk.vx.command(VX.MEMORY_CREATE, [rid, size, Math.floor(size / 0x100000000)]);
    if(copy.image.tiling === 1) vk.gpu.upload_hostmem();
    buffer_copy(vk, false, rid, copy, row_length, image_height, null, raw);
    try
    {
        vk.read({ rid }, 0, size, bytes => {
            if(bytes) a.pData = bytes;
            a.ret = bytes ? VK_SUCCESS : VK_ERROR_DEVICE_LOST;
            done();
        });
    }
    catch(error)
    {
        if(!(error instanceof RangeError)) throw error;
        a.ret = VK_ERROR_OUT_OF_HOST_MEMORY;
        vk.vx.command(VX.DESTROY, [rid]);
        vk.after(done);
        return;
    }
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
            const layouts = vk.experimental_core14 ? TRANSFER_LAYOUTS : [GENERAL];
            if(!image || !layouts.includes(transition.newLayout) ||
                !layouts.includes(transition.oldLayout) && transition.oldLayout !== UNDEFINED && transition.oldLayout !== PREINITIALIZED ||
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
        return done => host_download(vk, a, region, done);
    },

    vkCopyImageToImage(vk, ctx, a)
    {
        const info = a.pCopyImageToImageInfo;
        const src = host_image(ctx, a.device, info?.srcImage), dst = host_image(ctx, a.device, info?.dstImage);
        a.ret = VK_ERROR_INITIALIZATION_FAILED;
        if(!src || !dst || !info.pRegions?.length || info.regionCount !== info.pRegions.length || info.flags & ~HOST_MEMCPY) return null;
        const pairs = [];
        for(const region of info.pRegions)
        {
            const from = copy_region(src, info.srcImageLayout, region.srcSubresource, region.srcOffset, region.extent);
            const to = copy_region(dst, info.dstImageLayout, region.dstSubresource, region.dstOffset, region.extent);
            if(!from || !to || from.layers !== to.layers || from.block !== to.block || from.bytes !== to.bytes) return null;
            if(info.flags & HOST_MEMCPY && [from, to].some(c => c.x || c.y || c.z || c.width !== c.mip_width ||
                c.height !== c.mip_height || c.depth !== c.mip_depth)) return null;
            pairs.push({ from, to });
        }
        return done => {
            const written = new Map();
            if(src.tiling === 1 || dst.tiling === 1) vk.gpu.upload_hostmem();
            for(const { from, to } of pairs)
            {
                const { width, height, depth, layers, block, bytes } = from;
                const raw = !!(info.flags & HOST_MEMCPY) && src.tiling === 1;
                const size = raw ? subresource_layout(src.layout, from.aspectMask, from.mipLevel, from.baseArrayLayer).size * layers :
                    Math.ceil(width / block) * Math.ceil(height / block) * depth * layers * bytes;
                // Distinct VkImages may address the same WebGPU subresource.
                const rid = vk.new_rid();
                vk.vx.command(VX.MEMORY_CREATE, [rid, size, Math.floor(size / 0x100000000)]);
                buffer_copy(vk, false, rid, from, 0, 0, null, raw);
                buffer_copy(vk, true, rid, to, 0, 0, written, raw);
                vk.vx.command(VX.DESTROY, [rid]);
            }
            a.ret = VK_SUCCESS;
            const publish = vk.read_back(written);
            vk.after(() => { publish(); done(); });
        };
    },

    vkGetImageSubresourceLayout2(vk, ctx, a)
    {
        const image = ctx.objects.get(a.image);
        if(a.pLayout)
        {
            const s = a.pSubresource?.imageSubresource;
            a.pLayout.subresourceLayout = subresource_layout(image?.layout, s?.aspectMask, s?.mipLevel, s?.arrayLayer);
            host_memcpy_size(a.pLayout, image?.host_layouts && s?.mipLevel < image.mips &&
                host_subresource_shape(image.format, image, s.mipLevel, s.aspectMask));
        }
        return null;
    },
};

export function handle_host_copy(vk, ctx, name, a)
{
    const handler = HOST_COPY_HANDLERS[name];
    if(ctx.objects.get(a.device)?.experimental_host_image_copy) return handler(vk, ctx, a);
    a.ret = VK_ERROR_FEATURE_NOT_PRESENT;
    return null;
}
