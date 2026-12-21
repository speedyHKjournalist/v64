// The Venus device's memory and the objects in it (venus_vk.js runs them):
// a VkDeviceMemory is a GPU buffer of the renderer's (VX), and while the
// guest maps it, also pages of the host visible memory (BAR4) -- the pages
// the guest writes go to the GPU buffer before each submission, what the GPU
// writes comes back before the submission completes. A VkBuffer is a range
// of its memory. Compatible optimal images can share a renderer texture.

import { buffer_address, reserve_address_slot } from "./venus_address.js";
import { VX } from "../renderer_protocol.js";
import * as INFO from "./venus_device_info.js";
import { VK_SUCCESS, VK_ERROR_OUT_OF_DEVICE_MEMORY, VK_ERROR_FORMAT_NOT_SUPPORTED, VK_ERROR_INVALID_EXTERNAL_HANDLE,
    VK_ERROR_INITIALIZATION_FAILED,
    WHOLE, REMAINING, out_array } from "./venus_device_info.js";

const STYPE_MEMORY_DEDICATED_REQUIREMENTS = 1000127000;
const STYPE_BIND_IMAGE_PLANE_MEMORY_INFO = 1000156002;
const STYPE_IMAGE_PLANE_MEMORY_REQUIREMENTS_INFO = 1000156003;
const STYPE_IMPORT_MEMORY_RESOURCE_INFO_MESA = 1000384002;
const STYPE_MEMORY_RESOURCE_ALLOCATION_SIZE_PROPERTIES_MESA = 1000384003;

/** what memory of buffers and images is aligned to (WebGPU's binding offsets) */
const ALIGNMENT = 256;

const align = (value, to) => Math.ceil(value / to) * to;
const lo = value => value % 0x100000000 >>> 0;
const hi = value => Math.floor(value / 0x100000000) >>> 0;

/**
 * A VkDeviceMemory
 * @constructor
 */
export function Memory(rid, size, type_index)
{
    this.type = "memory";
    this.rid = rid;
    this.size = size;
    this.type_index = type_index;
    this.host_visible = type_index !== INFO.MEMORY_DEVICE_LOCAL;
    /** @type {Object} the blob exporting it (mapped by the guest at its map_offset) */
    this.blob = null;
    /** the GPU wrote it since the guest last saw it */
    this.gpu_written = false;
}

/**
 * The bytes an image's memory says it has: every mip of every layer
 * @param {!Object} image
 */
export function image_size(image)
{
    const [, , , texel = 4, block = 1] = INFO.FORMATS[image.format] || [];
    let size = 0;
    for(let mip = 0; mip < image.mips; mip++)
    {
        const w = Math.max(1, image.width >> mip), h = Math.max(1, image.height >> mip), d = Math.max(1, image.depth >> mip);
        size += Math.ceil(w / block) * Math.ceil(h / block) * d * texel;
    }
    return align(size * image.layers * image.samples, ALIGNMENT);
}

/** @return {Object} VkMemoryRequirements of a buffer */
function buffer_requirements(size)
{
    return { size: align(size, 4), alignment: ALIGNMENT, memoryTypeBits: 7 };
}

function* image_textures(ctx)
{
    for(const object of ctx.objects.values())
    {
        if(object.type !== "image") continue;
        if(object.plane_images) yield* object.plane_images;
        else yield object;
    }
}

// A private tightly packed layout for optimal transfer aliases. Keep it
// separate from the layout Vulkan exposes for linear images. The texture
// remains current so a later compatible sampled/attachment alias can take
// over the backing without needing an asynchronous copy at bind time.
function transfer_layout(image)
{
    if(image.samples !== 1 || image.usage & ~3) return null;
    // A texture round trip must preserve every byte of the allocation.
    // Exclude emulated packed formats, compressed blocks, depth/stencil
    // and shared exponents whose encoding may change on texture writes.
    const [gpu, caps, , bytes, block = 1] = INFO.FORMATS[image.format] || [];
    if(!gpu || block !== 1 || /[pd]/.test(caps) || image.format === 123 || bytes !== image.texel_bytes) return null;
    const levels = [];
    let offset = 0;
    for(let mip = 0; mip < image.mips; mip++)
    {
        const row_pitch = Math.max(1, image.width >> mip) * image.texel_bytes;
        const depth_pitch = row_pitch * Math.max(1, image.height >> mip);
        const size = depth_pitch * Math.max(1, image.depth >> mip);
        levels.push({ offset, size, rowPitch: row_pitch, depthPitch: depth_pitch, arrayPitch: size });
        offset += size * image.layers;
    }
    return { levels, size: offset };
}

/**
 * An image bound to its memory; memory imported from a virtio-gpu resource
 * makes the image that resource's GX surface (VX.TEXTURE_IMPORT)
 */
function bind_image(vk, ctx, image, memory, offset)
{
    if(image.alias_key && memory && !memory.resource_id)
    {
        if(vk.experimental_core14) image.transfer_layout = transfer_layout(image);
        for(const peer of image_textures(ctx))
        {
            if(peer !== image && peer.memory === memory && peer.offset === offset &&
                compatible_alias(peer, image))
            {
                // Vulkan requires the memory binding before any views are created.
                if(image.rid !== peer.rid)
                {
                    vk.vx.command(VX.DESTROY, [image.rid]);
                    image.rid = peer.rid;
                }
                if(!peer.transfer_layout || !image.transfer_layout)
                {
                    image.transfer_layout = null;
                    for(const alias of image_textures(ctx))
                        if(alias.rid === peer.rid) alias.transfer_layout = null;
                }
                break;
            }
        }
    }
    image.memory = memory;
    image.offset = offset;
    if(memory && memory.resource_id && !image.resource_id)
    {
        image.resource_id = memory.resource_id;
        vk.vx.command(VX.TEXTURE_IMPORT, [image.rid, memory.resource_id]);
    }
}

/** VkMemoryRequirements of an image: device local memory (images are textures) */
function image_requirements(image, aspect = 0)
{
    if(disjoint_planes(image))
    {
        const index = [16, 32, 64].indexOf(aspect);
        if(index < 0 || index >= disjoint_planes(image)) return {};
        const plane = image.plane_images?.[index] || plane_image(image, index);
        return { size: image_size(plane), alignment: ALIGNMENT, memoryTypeBits: 1 << INFO.MEMORY_DEVICE_LOCAL };
    }
    if(image.tiling === 1) return { size: image.layout.size, alignment: ALIGNMENT, memoryTypeBits: 7 };
    return { size: image_size(image), alignment: ALIGNMENT, memoryTypeBits: 1 << INFO.MEMORY_DEVICE_LOCAL };
}

/** fill VkMemoryRequirements2's chain */
function requirements2(out, requirements)
{
    out.memoryRequirements = requirements;
    for(let s = out.pNext; s; s = s.pNext)
    {
        if(s.sType === STYPE_MEMORY_DEDICATED_REQUIREMENTS)
        {
            s.prefersDedicatedAllocation = 0;
            s.requiresDedicatedAllocation = 0;
        }
    }
}

/**
 * The bytes a virtio-gpu resource Venus imports holds: its blob's size, or
 * its texels (the bits in its virgl format's name), aligned as images' memory
 * @param {!Object} resource a virgl Resource3D
 */
function resource_size(resource)
{
    if(resource.blob_size > 0) return resource.blob_size;
    // (the name is the SVGA3D format's: SVGA3D_R8G8B8A8_UNORM)
    const bits = resource.info ? (resource.info.name.replace(/^SVGA3D_/, "").match(/\d+/g) || []).reduce((sum, n) => sum + +n, 0) : 32;
    const texel = Math.max(1, Math.ceil((bits || 32) / 8));
    return align(Math.max(1, resource.width) * Math.max(1, resource.height) * Math.max(1, resource.depth) *
        Math.max(1, resource.array_size) * texel, ALIGNMENT);
}

/** the virtio-gpu resource an import names, when Venus can import it: a virgl resource with a GX surface */
function importable_resource(vk, id)
{
    const resource = vk.gpu && vk.gpu.resources ? vk.gpu.resources.get(id) : null;
    return resource && resource.three_d && resource.info ? resource : null;
}

/** an image from its create info */
function image_of(rid, info)
{
    const layout = image_layout(info);
    return {
        type: "image", rid,
        format: info.format, image_type: info.imageType,
        width: info.extent.width, height: info.extent.height, depth: info.extent.depth,
        mips: info.mipLevels, layers: info.arrayLayers, samples: info.samples,
        texel_bytes: INFO.FORMATS[info.format] ? INFO.FORMATS[info.format][3] : 4,
        tiling: info.tiling, usage: info.usage, flags: info.flags,
        memory: null, offset: 0, layout,
    };
}

function disjoint_planes(image)
{
    return image.flags & INFO.IMAGE_CREATE_DISJOINT ? INFO.ycbcr_planes(image.format) : 0;
}

function plane_image(image, index)
{
    const format = INFO.ycbcr_plane_bytes(image.format, 16 << index) === 2 ? 16 : 9;
    const { image_type, depth, mips, layers, samples, tiling, usage, flags } = image;
    return { type: "image", rid: 0, format, image_type, width: image.width >> Number(index > 0),
        height: image.height >> Number(index > 0), depth, mips, layers, samples, tiling, usage, flags, memory: null, offset: 0 };
}

function texture_create(vk, image)
{
    vk.vx.command(VX.TEXTURE_CREATE, [image.rid, image.format, image.image_type, image.width, image.height, image.depth,
        image.mips, image.layers, image.samples, image.usage, image.flags]);
}

// Compare the effective creation parameters independently of the pNext
// order. Never treat an unrecognized layout constraint as an empty chain.
function alias_parameters(info)
{
    const seen = new Set();
    const params = { formats: "", stencil: info.usage, external: 0 };
    for(let s = info.pNext; s; s = s.pNext)
    {
        if(seen.has(s.sType)) return null;
        seen.add(s.sType);
        switch(s.sType)
        {
            case INFO.STYPE.IMAGE_FORMAT_LIST_CREATE_INFO:
                if((s.pViewFormats?.length || 0) !== s.viewFormatCount) return null;
                params.formats = s.pViewFormats?.join(",") || "";
                break;
            case 1000246000: // VkImageStencilUsageCreateInfo
                params.stencil = s.stencilUsage;
                break;
            case 1000072001: // VkExternalMemoryImageCreateInfo
                params.external = s.handleTypes;
                break;
            default: return null;
        }
    }
    return params;
}

function image_alias_key(image, params, sharing)
{
    const key = [image.format, image.image_type, image.width, image.height, image.depth,
        image.mips, image.layers, image.usage, image.flags];
    // Keep the original key for existing snapshots with these creation parameters.
    if(image.samples !== 1 || params.formats)
        key.push(image.samples, params.formats);
    if(params.stencil !== image.usage) key.push("stencil", params.stencil);
    if(params.external) key.push("external", params.external);
    if(sharing) key.push("concurrent", sharing.join(","));
    return key.join(":");
}

// VX always allocates copy and sampling usage on color textures, and
// attachment usage when renderable. Storage textures may use an integer
// carrier or a separate sampling mirror. Preserve that choice on both sides.
function compatible_alias(peer, image)
{
    if(peer.alias_key === image.alias_key) return true;
    if(!peer.alias_key || peer.samples !== image.samples) return false;
    const reinterpret = peer.format !== image.format;
    if(reinterpret)
    {
        const required = INFO.IMAGE_CREATE_DISJOINT | INFO.IMAGE_CREATE_MUTABLE_FORMAT;
        const bytes = INFO.plane_compatible_bytes(image.format);
        if((peer.flags & image.flags & required) !== required || !bytes ||
            bytes !== INFO.plane_compatible_bytes(peer.format) || (peer.usage | image.usage) & ~7) return false;
    }
    const different = peer.usage ^ image.usage;
    if(different)
    {
        if(image.samples !== 1 || !INFO.FORMATS[image.format] || INFO.FORMATS[image.format][1].includes("d") ||
            INFO.ycbcr_planes(image.format) || different & ~(1 | 2 | 4 | 16 | 128)) return false;
        const mirror = usage => !!(usage & (4 | 16 | 128));
        if(image.usage & 8 && mirror(peer.usage) !== mirror(image.usage)) return false;
    }
    // Only the view-format list and concurrent queue-family list use commas.
    // Compare them as sets, including keys restored from older snapshots,
    // without changing their serialization or mutating guest arrays.
    const normalized = key => {
        const fields = key.split(":");
        if(reinterpret) fields[0] = "";
        fields[7] = "";
        return fields.map(field => field.includes(",") ? field.split(",").sort().join(",") : field).join(":");
    };
    return normalized(peer.alias_key) === normalized(image.alias_key);
}

function plane_aspect(info, stype)
{
    for(let s = info.pNext; s; s = s.pNext)
        if(s.sType === stype) return s.planeAspect;
    return 0;
}

function image_layout(info)
{
    if(info.tiling === 1)
    {
        const count = INFO.ycbcr_planes(info.format);
        if(count)
        {
            let offset = 0;
            const planes = [];
            for(let i = 0; i < count; i++)
            {
                const aspect = 16 << i;
                const width = info.extent.width >> Number(i > 0);
                const height = info.extent.height >> Number(i > 0);
                const texel = INFO.ycbcr_plane_bytes(info.format, aspect);
                const row_pitch = align(width * texel, ALIGNMENT);
                const size = row_pitch * height;
                planes.push({ aspect, width, height, texel, offset, size, rowPitch: row_pitch, arrayPitch: size, depthPitch: size });
                offset += size;
            }
            return { size: offset, planes };
        }
        const texel = INFO.FORMATS[info.format]?.[3] || 4;
        let offset = 0;
        const levels = [];
        for(let mip = 0; mip < info.mipLevels; mip++)
        {
            const row_pitch = align(Math.max(1, info.extent.width >> mip) * texel, ALIGNMENT);
            const depth_pitch = row_pitch * Math.max(1, info.extent.height >> mip);
            const size = depth_pitch * Math.max(1, info.extent.depth >> mip);
            levels.push({ offset, size, rowPitch: row_pitch, arrayPitch: size, depthPitch: depth_pitch });
            offset += size * info.arrayLayers;
        }
        // Keep the layout format of single-subresource images saved by older versions.
        return levels.length === 1 && info.arrayLayers === 1 ? levels[0] : { size: offset, levels };
    }
    for(let s = info.pNext; s; s = s.pNext)
    {
        if(s.sType === INFO.STYPE.IMAGE_DRM_FORMAT_MODIFIER_EXPLICIT_CREATE_INFO && s.pPlaneLayouts)
            return s.pPlaneLayouts[0];
    }
    return undefined;
}

const EMPTY_IMAGE_LAYOUT = { offset: 0, size: 0, rowPitch: 0, arrayPitch: 0, depthPitch: 0 };
export function subresource_layout(layout, aspect, mip = 0, layer = 0)
{
    if(layout?.levels)
    {
        const level = layout.levels[mip];
        return level ? { ...level, offset: level.offset + layer * level.arrayPitch } : EMPTY_IMAGE_LAYOUT;
    }
    return (layout?.planes ? layout.planes.find(plane => plane.aspect === aspect) : layout) || EMPTY_IMAGE_LAYOUT;
}
const STYPE_BUFFER_USAGE_FLAGS_2 = 1000470006;

function buffer_usage(info, fallback)
{
    for(let s = info.pNext; s; s = s.pNext)
        if(s.sType === STYPE_BUFFER_USAGE_FLAGS_2) return s.usage;
    return fallback;
}

/** @type {!Object<string, function(!Object, !Object, !Object): ?function(function())>} */
export const RESOURCE_HANDLERS = {
    // Memory

    "vkAllocateMemory": function(vk, ctx, a)
    {
        const info = a.pAllocateInfo;
        const type = info.memoryTypeIndex, size = info.allocationSize;
        let addressable = false;
        for(let s = info.pNext; s; s = s.pNext)
        {
            if(s.sType === 1000060000 && (s.flags & 2)) addressable = true;
            // (a dma-buf: its virtio-gpu resource, whose GX surface the image
            // bound to it becomes; no GPU buffer of its own)
            if(s.sType !== STYPE_IMPORT_MEMORY_RESOURCE_INFO_MESA) continue;
            if(type !== INFO.MEMORY_DEVICE_LOCAL || !importable_resource(vk, s.resourceId)) { a.ret = VK_ERROR_INVALID_EXTERNAL_HANDLE; return null; }
            const memory = new Memory(vk.new_rid(), size, type);
            memory.resource_id = s.resourceId;
            ctx.objects.set(a.pMemory, memory);
            a.ret = VK_SUCCESS;
            return null;
        }
        if(type > INFO.MEMORY_HOST_CACHED || !size || size > 1 << 30) { a.ret = VK_ERROR_OUT_OF_DEVICE_MEMORY; return null; }
        const host = type !== INFO.MEMORY_DEVICE_LOCAL;
        const heap = host ? vk.host_visible_size : 1 << 30;
        if((host ? vk.host_allocated : vk.device_allocated) + size > heap) { a.ret = VK_ERROR_OUT_OF_DEVICE_MEMORY; return null; }
        const memory = new Memory(vk.new_rid(), size, type);
        const device = ctx.objects.get(a.device);
        if(addressable && device?.experimental_address && !reserve_address_slot(ctx, device, memory))
        {
            a.ret = VK_ERROR_OUT_OF_DEVICE_MEMORY;
            return null;
        }
        if(host) vk.host_allocated += size; else vk.device_allocated += size;
        vk.vx.command(VX.MEMORY_CREATE, [memory.rid, lo(align(size, 4)), hi(align(size, 4))]);
        ctx.objects.set(a.pMemory, memory);
        a.ret = VK_SUCCESS;
        return null;
    },
    "vkFreeMemory": function(vk, ctx, a)
    {
        const memory = ctx.objects.get(a.memory);
        if(!memory) return null;
        if(memory.resource_id)
        {
            ctx.objects.delete(a.memory);
            return null;
        }
        if(memory.host_visible) vk.host_allocated -= memory.size; else vk.device_allocated -= memory.size;
        vk.vx.command(VX.DESTROY, [memory.rid]);
        if(memory.blob) memory.blob.memory = null;
        ctx.objects.delete(a.memory);
        return null;
    },
    "vkGetDeviceMemoryCommitment": function(vk, ctx, a)
    {
        const memory = ctx.objects.get(a.memory);
        a.pCommittedMemoryInBytes = memory ? memory.size : 0;
        return null;
    },
    "vkGetMemoryResourcePropertiesMESA": function(vk, ctx, a)
    {
        const resource = importable_resource(vk, a.resourceId);
        if(!resource)
        {
            a.ret = VK_ERROR_INVALID_EXTERNAL_HANDLE;
            return null;
        }
        const props = a.pMemoryResourceProperties;
        props.memoryTypeBits = 1 << INFO.MEMORY_DEVICE_LOCAL;
        for(let s = props.pNext; s; s = s.pNext)
        {
            if(s.sType === STYPE_MEMORY_RESOURCE_ALLOCATION_SIZE_PROPERTIES_MESA) s.allocationSize = resource_size(resource);
        }
        a.ret = VK_SUCCESS;
        return null;
    },
    // (coherent memory: nothing to do)
    "vkFlushMappedMemoryRanges": function(vk, ctx, a) { a.ret = VK_SUCCESS; return null; },
    "vkInvalidateMappedMemoryRanges": function(vk, ctx, a) { a.ret = VK_SUCCESS; return null; },

    // Buffers

    "vkGetBufferDeviceAddress": function(vk, ctx, a)
    {
        a.ret = buffer_address(ctx.objects.get(a.device), ctx.objects.get(a.pInfo.buffer));
        return null;
    },

    "vkCreateBuffer": function(vk, ctx, a)
    {
        const info = a.pCreateInfo;
        ctx.objects.set(a.pBuffer, { type: "buffer", size: info.size, usage: buffer_usage(info, info.usage),
            flags: info.flags, memory: null, offset: 0 });
        a.ret = VK_SUCCESS;
        return null;
    },
    "vkDestroyBuffer": function(vk, ctx, a)
    {
        ctx.objects.delete(a.buffer);
        return null;
    },
    "vkGetBufferMemoryRequirements": function(vk, ctx, a)
    {
        const buffer = ctx.objects.get(a.buffer);
        a.pMemoryRequirements = buffer_requirements(buffer ? buffer.size : 0);
        return null;
    },
    "vkGetBufferMemoryRequirements2": function(vk, ctx, a)
    {
        const buffer = ctx.objects.get(a.pInfo.buffer);
        requirements2(a.pMemoryRequirements, buffer_requirements(buffer ? buffer.size : 0));
        return null;
    },
    "vkGetDeviceBufferMemoryRequirements": function(vk, ctx, a)
    {
        requirements2(a.pMemoryRequirements, buffer_requirements(a.pInfo.pCreateInfo.size));
        return null;
    },
    "vkBindBufferMemory": function(vk, ctx, a)
    {
        const buffer = ctx.objects.get(a.buffer);
        if(buffer)
        {
            buffer.memory = ctx.objects.get(a.memory) || null;
            buffer.offset = a.memoryOffset;
        }
        a.ret = VK_SUCCESS;
        return null;
    },
    "vkBindBufferMemory2": function(vk, ctx, a)
    {
        for(const bind of a.pBindInfos || [])
        {
            const buffer = ctx.objects.get(bind.buffer);
            if(!buffer) continue;
            buffer.memory = ctx.objects.get(bind.memory) || null;
            buffer.offset = bind.memoryOffset;
        }
        a.ret = VK_SUCCESS;
        return null;
    },
    "vkCreateBufferView": function(vk, ctx, a)
    {
        const info = a.pCreateInfo;
        const buffer = ctx.objects.get(info.buffer);
        // A multi-purpose buffer can supply a uniform-only texel view.
        // Keep explicit usage requests strict and never bind it for stores.
        const inherited = buffer?.usage;
        const usage = buffer_usage(info, vk.experimental_core14 && inherited & 4 &&
            !INFO.texel_buffer_bytes(info.format, true) ? inherited & ~8 : inherited);
        if(vk.experimental_texel_buffers && (!INFO.texel_buffer_bytes(info.format) ||
            usage & 8 && !INFO.texel_buffer_bytes(info.format, true)))
        {
            a.ret = VK_ERROR_FORMAT_NOT_SUPPORTED;
            return null;
        }
        ctx.objects.set(a.pView, { type: "buffer_view", buffer: info.buffer, format: info.format, offset: info.offset, range: info.range,
            usage });
        a.ret = VK_SUCCESS;
        return null;
    },
    "vkDestroyBufferView": function(vk, ctx, a)
    {
        ctx.objects.delete(a.bufferView);
        return null;
    },

    // Images

    "vkCreateImage": function(vk, ctx, a)
    {
        const info = a.pCreateInfo;
        const host_copy = ctx.objects.get(a.device)?.experimental_host_image_copy;
        const props = INFO.image_format_properties(info.format, info.imageType, info.tiling, info.usage, info.flags, host_copy,
            vk.experimental_bc, vk.experimental_bc_native, vk.experimental_native_array_layers, vk.experimental_linear_transfer,
            vk.experimental_ycbcr, vk.experimental_native_storage_images, vk.max_image_dimension_3d, vk.experimental_core14);
        const block = INFO.FORMATS[info.format]?.[4];
        const multiplanar = INFO.ycbcr_planes(info.format);
        const { width, height, depth } = info.extent;
        if(!props || !info.samples || (props.sampleCounts & info.samples) !== info.samples ||
            info.arrayLayers < 1 || info.arrayLayers > props.maxArrayLayers ||
            width < 1 || width > props.maxExtent.width || height < 1 || height > props.maxExtent.height ||
            depth < 1 || depth > props.maxExtent.depth ||
            info.mipLevels < 1 || info.mipLevels > props.maxMipLevels ||
            info.mipLevels > 1 + Math.floor(Math.log2(Math.max(width, height, depth))) ||
            multiplanar && (width % 2 || height % 2) ||
            block && !vk.experimental_bc_native && (width % block || height % block || depth !== 1) ||
            info.usage & INFO.HOST_TRANSFER_USAGE && info.initialLayout !== 0 && !(vk.experimental_core14 && info.initialLayout === 8))
        {
            a.ret = VK_ERROR_FORMAT_NOT_SUPPORTED;
            return null;
        }
        const image = image_of(vk.new_rid(), info);
        if((image.layout?.size ?? image_size(image)) > props.maxResourceSize)
        {
            a.ret = VK_ERROR_OUT_OF_DEVICE_MEMORY;
            return null;
        }
        const params = info.flags & INFO.IMAGE_CREATE_ALIAS ? alias_parameters(info) : null;
        const sharing = info.sharingMode === 1 ? info.pQueueFamilyIndices : null;
        const alias = params && info.tiling === 0 &&
            (info.sharingMode === 0 || sharing?.length >= 2 && sharing.length === info.queueFamilyIndexCount) &&
            info.initialLayout === 0;
        if(info.usage & INFO.HOST_TRANSFER_USAGE)
        {
            image.device = a.device;
            image.host_layouts = new Uint32Array(image.mips * image.layers * (multiplanar || 1)).fill(info.initialLayout);
        }
        const planes = disjoint_planes(image);
        if(planes)
        {
            image.plane_images = Array.from({ length: planes }, (_, index) => {
                const plane = plane_image(image, index);
                plane.rid = vk.new_rid();
                if(alias) plane.alias_key = image_alias_key(plane, params, sharing);
                texture_create(vk, plane);
                return plane;
            });
        }
        else
        {
            if(alias) image.alias_key = image_alias_key(image, params, sharing);
            texture_create(vk, image);
        }
        ctx.objects.set(a.pImage, image);
        a.ret = VK_SUCCESS;
        return null;
    },
    "vkDestroyImage": function(vk, ctx, a)
    {
        const image = ctx.objects.get(a.image);
        ctx.objects.delete(a.image);
        if(!image) return null;
        if(image.composed) vk.vx.command(VX.DESTROY, [image.rid]);
        const textures = new Set((image.plane_images || [image]).map(plane => plane.rid));
        if(image.alias_key || image.plane_images)
            for(const peer of image_textures(ctx)) textures.delete(peer.rid);
        for(const rid of textures) vk.vx.command(VX.DESTROY, [rid]);
        return null;
    },
    "vkGetImageMemoryRequirements": function(vk, ctx, a)
    {
        const image = ctx.objects.get(a.image);
        a.pMemoryRequirements = image ? image_requirements(image) : {};
        return null;
    },
    "vkGetImageMemoryRequirements2": function(vk, ctx, a)
    {
        const image = ctx.objects.get(a.pInfo.image);
        requirements2(a.pMemoryRequirements, image ?
            image_requirements(image, plane_aspect(a.pInfo, STYPE_IMAGE_PLANE_MEMORY_REQUIREMENTS_INFO)) : {});
        return null;
    },
    "vkGetDeviceImageMemoryRequirements": function(vk, ctx, a)
    {
        requirements2(a.pMemoryRequirements, image_requirements(image_of(0, a.pInfo.pCreateInfo), a.pInfo.planeAspect));
        return null;
    },
    "vkGetImageSparseMemoryRequirements": function(vk, ctx, a)
    {
        out_array(a, "pSparseMemoryRequirementCount", "pSparseMemoryRequirements", []);
        return null;
    },
    "vkGetImageSparseMemoryRequirements2": function(vk, ctx, a)
    {
        out_array(a, "pSparseMemoryRequirementCount", "pSparseMemoryRequirements", []);
        return null;
    },
    "vkGetDeviceImageSparseMemoryRequirements": function(vk, ctx, a)
    {
        out_array(a, "pSparseMemoryRequirementCount", "pSparseMemoryRequirements", []);
        return null;
    },
    "vkBindImageMemory": function(vk, ctx, a)
    {
        const image = ctx.objects.get(a.image);
        if(image) bind_image(vk, ctx, image, ctx.objects.get(a.memory) || null, a.memoryOffset);
        a.ret = VK_SUCCESS;
        return null;
    },
    "vkBindImageMemory2": function(vk, ctx, a)
    {
        const bindings = [], disjoint = new Map();
        for(const bind of a.pBindInfos || [])
        {
            const image = ctx.objects.get(bind.image);
            if(!image) continue;
            const memory = ctx.objects.get(bind.memory) || null;
            let texture = image;
            if(image.plane_images)
            {
                const index = [16, 32, 64].indexOf(plane_aspect(bind, STYPE_BIND_IMAGE_PLANE_MEMORY_INFO));
                texture = image.plane_images[index];
                if(!disjoint.has(image)) disjoint.set(image, new Set());
                const planes = disjoint.get(image);
                if(!texture || !memory || memory.resource_id || image.composed || planes.has(index))
                {
                    a.ret = VK_ERROR_INITIALIZATION_FAILED;
                    return null;
                }
                planes.add(index);
            }
            bindings.push([texture, memory, bind.memoryOffset]);
        }
        for(const [image, planes] of disjoint)
        {
            if(planes.size === image.plane_images.length) continue;
            a.ret = VK_ERROR_INITIALIZATION_FAILED;
            return null;
        }
        for(const [image, memory, offset] of bindings) bind_image(vk, ctx, image, memory, offset);
        for(const image of disjoint.keys())
        {
            vk.vx.command(VX.TEXTURE_COMPOSE, [image.rid, image.format, image.width, image.height,
                ...image.plane_images.map(plane => plane.rid)]);
            image.composed = true;
        }
        a.ret = VK_SUCCESS;
        return null;
    },
    "vkGetImageSubresourceLayout": function(vk, ctx, a)
    {
        // (optimal tiling: no layout to speak of; an imported buffer's is the guest's)
        const image = ctx.objects.get(a.image);
        const s = a.pSubresource;
        a.pLayout = subresource_layout(image?.layout, s?.aspectMask, s?.mipLevel, s?.arrayLayer);
        return null;
    },
    "vkGetImageSubresourceLayout2": function(vk, ctx, a)
    {
        const s = a.pSubresource?.imageSubresource;
        a.pLayout.subresourceLayout = subresource_layout(ctx.objects.get(a.image)?.layout, s?.aspectMask, s?.mipLevel, s?.arrayLayer);
        return null;
    },
    "vkGetDeviceImageSubresourceLayout": function(vk, ctx, a)
    {
        const s = a.pInfo.pSubresource?.imageSubresource;
        const info = a.pInfo.pCreateInfo;
        a.pLayout.subresourceLayout = subresource_layout(image_layout(info), s?.aspectMask, s?.mipLevel, s?.arrayLayer);
        if(ctx.objects.get(a.device)?.experimental_host_image_copy && info.usage & INFO.HOST_TRANSFER_USAGE && s)
            INFO.host_memcpy_size(a.pLayout, INFO.host_subresource_shape(info.format, info.extent, s.mipLevel, s.aspectMask));
        return null;
    },
    "vkGetImageDrmFormatModifierPropertiesEXT": function(vk, ctx, a)
    {
        a.pProperties.drmFormatModifier = INFO.DRM_FORMAT_MOD_LINEAR;
        a.ret = VK_SUCCESS;
        return null;
    },
    "vkCreateImageView": function(vk, ctx, a)
    {
        const info = a.pCreateInfo;
        const image = ctx.objects.get(info.image);
        if(!image) { a.ret = VK_ERROR_OUT_OF_DEVICE_MEMORY; return null; }
        const range = info.subresourceRange;
        const mips = range.levelCount === REMAINING ? image.mips - range.baseMipLevel : range.levelCount;
        const layers = range.layerCount === REMAINING ? image.layers - range.baseArrayLayer : range.layerCount;
        const view = { type: "image_view", rid: vk.new_rid(), image: info.image, image_rid: image.rid, view_type: info.viewType,
            format: info.format, aspect: range.aspectMask, base_mip: range.baseMipLevel, mips, base_layer: range.baseArrayLayer, layers,
            width: Math.max(1, image.width >> range.baseMipLevel), height: Math.max(1, image.height >> range.baseMipLevel),
            samples: image.samples };
        const c = info.components;
        const words = [view.rid, image.rid, info.viewType, info.format, range.aspectMask, range.baseMipLevel, mips,
            range.baseArrayLayer, layers, c.r, c.g, c.b, c.a];
        if(INFO.ycbcr_planes(image.format))
        {
            let ycbcr = null;
            for(let s = info.pNext; s; s = s.pNext)
                if(s.sType === 1000156001) ycbcr = ctx.objects.get(s.conversion);
            const index = [16, 32, 64].indexOf(range.aspectMask);
            if(index >= 0 && index < INFO.ycbcr_planes(image.format) && image.flags & INFO.IMAGE_CREATE_MUTABLE_FORMAT &&
                !ycbcr && info.viewType === 1 &&
                INFO.plane_compatible_bytes(info.format) === INFO.ycbcr_plane_bytes(image.format, range.aspectMask))
            {
                if(index > 0) { view.width >>= 1; view.height >>= 1; }
            }
            else if(ycbcr?.format === image.format && range.aspectMask === 1 && info.viewType === 1 && info.format === image.format)
                words.push(ycbcr.model, ycbcr.range, ...ycbcr.components);
            else
            {
                a.ret = VK_ERROR_FORMAT_NOT_SUPPORTED;
                return null;
            }
        }
        vk.vx.command(VX.VIEW_CREATE, words);
        ctx.objects.set(a.pView, view);
        a.ret = VK_SUCCESS;
        return null;
    },
    "vkDestroyImageView": function(vk, ctx, a)
    {
        const view = ctx.objects.get(a.imageView);
        if(view) vk.vx.command(VX.DESTROY, [view.rid]);
        ctx.objects.delete(a.imageView);
        return null;
    },
    "vkCreateSamplerYcbcrConversion": function(vk, ctx, a)
    {
        const info = a.pCreateInfo;
        if(!ctx.objects.get(a.device)?.sampler_ycbcr || !INFO.ycbcr_planes(info.format) ||
            info.chromaFilter !== 0 || info.forceExplicitReconstruction)
        {
            a.ret = VK_ERROR_FORMAT_NOT_SUPPORTED;
            return null;
        }
        const c = info.components;
        ctx.objects.set(a.pYcbcrConversion, { type: "ycbcr_conversion", format: info.format,
            model: info.ycbcrModel, range: info.ycbcrRange, components: [c.r, c.g, c.b, c.a] });
        a.ret = VK_SUCCESS;
        return null;
    },
    "vkDestroySamplerYcbcrConversion": function(vk, ctx, a)
    {
        ctx.objects.delete(a.ycbcrConversion);
        return null;
    },
    "vkCreateSampler": function(vk, ctx, a)
    {
        const info = a.pCreateInfo;
        const sampler = { type: "sampler", rid: vk.new_rid() };
        if(vk.experimental_push_descriptor)
            sampler.layout_key = JSON.stringify([info.flags, info.magFilter, info.minFilter, info.mipmapMode,
                info.addressModeU, info.addressModeV, info.addressModeW, info.mipLodBias, info.anisotropyEnable,
                info.maxAnisotropy, info.compareEnable, info.compareOp, info.minLod, info.maxLod,
                info.borderColor, info.unnormalizedCoordinates, info.pNext]);
        const f32 = new Float32Array(4);
        f32[0] = info.mipLodBias;
        f32[1] = info.anisotropyEnable ? info.maxAnisotropy : 1;
        f32[2] = info.minLod;
        f32[3] = info.maxLod;
        const bits = new Uint32Array(f32.buffer);
        const mirror = ctx.objects.get(a.device)?.mirror_clamp ? 1 : 0;
        const args = [sampler.rid, info.magFilter, info.minFilter, info.mipmapMode, info.addressModeU,
            info.addressModeV, info.addressModeW, bits[0], bits[1], info.compareEnable, info.compareOp, bits[2], bits[3], mirror, info.borderColor];
        if(vk.experimental_core14 && info.unnormalizedCoordinates) args.push(+!!vk.experimental_lod_bias, 1);
        else if(vk.experimental_lod_bias) args.push(1);
        vk.vx.command(VX.SAMPLER_CREATE, args);
        ctx.objects.set(a.pSampler, sampler);
        a.ret = VK_SUCCESS;
        return null;
    },
    "vkDestroySampler": function(vk, ctx, a)
    {
        const sampler = ctx.objects.get(a.sampler);
        if(sampler) vk.vx.command(VX.DESTROY, [sampler.rid]);
        ctx.objects.delete(a.sampler);
        return null;
    },
};

/** The size of a buffer range (VK_WHOLE_SIZE: to its end) */
export function range_size(buffer, offset, size)
{
    return size >= WHOLE ? buffer.size - offset : size;
}

export { lo, hi, align };
