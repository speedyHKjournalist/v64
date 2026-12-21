// The Vulkan model of the Venus device (venus.js runs the transport): the
// guest driver's Vulkan objects, by the ids it gives them, and the commands
// on them. Queries are answered here, from venus_device_info.js; what
// draws and copies goes to the WebGPU executor (the renderer).

import * as INFO from "./venus_device_info.js";
import { DEVICE_FEATURE_FIELDS, EXTENSIONS } from "./venus_protocol.js";
import { GXWriter, READBACK_MAX_BYTES, VX, VX_MAGIC } from "../renderer_protocol.js";
import { RESOURCE_HANDLERS, lo, hi } from "./venus_vk_resources.js";
import { COMMAND_HANDLERS, translate, command_state } from "./venus_vk_commands.js";
import { PIPELINE_HANDLERS, with_inline_shaders } from "./venus_vk_pipeline.js";
import { dbg_log } from "../../log.js";
import { LOG_VIRTIO } from "../../const.js";

import { VK_SUCCESS, VK_NOT_READY, VK_TIMEOUT, VK_INCOMPLETE, VK_ERROR_OUT_OF_HOST_MEMORY, VK_ERROR_OUT_OF_DEVICE_MEMORY,
    VK_ERROR_INITIALIZATION_FAILED, VK_ERROR_DEVICE_LOST, VK_ERROR_LAYER_NOT_PRESENT, VK_ERROR_EXTENSION_NOT_PRESENT,
    VK_ERROR_FEATURE_NOT_PRESENT, VK_ERROR_FORMAT_NOT_SUPPORTED, out_array } from "./venus_device_info.js";

import { ADDRESS_EXTENSION } from "./venus_address.js";
import { HOST_COPY_EXTENSION, HOST_COPY_PROPERTIES, HOST_COPY_PERFORMANCE,
    HOST_COPY_HANDLERS, host_copy_properties, handle_host_copy } from "./venus_vk_host_copy.js";

const PAGE = 4096;
/** the VX commands that make renderer objects (what a snapshot makes again) */
const CREATIONS = new Set([VX.MEMORY_CREATE, VX.TEXTURE_CREATE, VX.VIEW_CREATE, VX.SAMPLER_CREATE, VX.SHADER_CREATE,
    VX.PIPELINE_CREATE, VX.QUERY_POOL_CREATE, VX.TEXTURE_COMPOSE]);
const STYPE_DEVICE_QUEUE_TIMELINE_INFO_MESA = 1000384005;
const STYPE_DEVICE_QUEUE_GLOBAL_PRIORITY = 1000174000;
const STYPE_QUEUE_FAMILY_GLOBAL_PRIORITY = 1000388001;
const GLOBAL_PRIORITY_MEDIUM = 256;
// VkExternal{Semaphore,Fence}FeatureFlagBits
const EXTERNAL_EXPORTABLE = 1, EXTERNAL_IMPORTABLE = 2;

/**
 * @constructor
 * @param {!Object} options { host_visible_size, gpu: the VirtioGPU (its renderer channel and host visible memory) }
 */
export function VulkanModel(options)
{
    // The x64 CTS harness enables the serial compute experiment on its own device.
    this.experimental_serial_compute = false;
    this.experimental_stage_ordering = false;
    this.experimental_address = false;
    this.experimental_descriptors = false;
    this.experimental_descriptor_counts = false;
    this.experimental_buffer_array_indexing = false;
    this.experimental_image_array_indexing = false;
    this.experimental_narrow_integers = false;
    this.experimental_scalar_layout = false;
    this.experimental_native_storage_images = false;
    this.experimental_host_image_copy = !!options.experimental_host_image_copy;
    this.experimental_transfer_queue = false;
    this.experimental_compute_queue = false;
    this.experimental_sync2 = !!options.experimental_sync2;
    this.experimental_uniform_layout = !!options.experimental_uniform_layout;
    this.experimental_dynamic_state = !!options.experimental_dynamic_state;
    this.experimental_separate_depth_stencil = !!options.experimental_separate_depth_stencil;
    this.experimental_multiview = !!options.experimental_multiview;
    this.experimental_maintenance4 = !!options.experimental_maintenance4;
    this.experimental_core12 = false;
    this.experimental_core13 = false;
    this.experimental_core14 = false;
    this.max_image_dimension_3d = INFO.MAX_IMAGE_DIMENSION_3D;
    this.experimental_spirv14 = !!options.experimental_spirv14;
    this.experimental_non_semantic_info = !!options.experimental_non_semantic_info;
    this.experimental_null_descriptor = !!options.experimental_null_descriptor;
    this.experimental_robust_images = !!options.experimental_robust_images;
    this.experimental_geometry = false;
    this.experimental_multi_viewport = false;
    this.experimental_cull_distances = false;
    this.experimental_clip_distances = false;
    this.experimental_non_solid = false;
    this.experimental_large_points = false;
    this.experimental_push_descriptor = false;
    this.experimental_expect_assume = false;
    this.experimental_global_priority = false;
    this.experimental_maintenance6 = false;
    this.experimental_index_uint8 = false;
    this.experimental_native_array_layers = false;
    this.experimental_rendering_local_read = false;
    this.experimental_subgroup_rotate = false;
    this.experimental_indirect_first_instance = false;
    this.experimental_linear_transfer = false;
    this.experimental_texel_buffers = false;
    this.experimental_maintenance5 = false;
    this.experimental_lod_bias = false;
    this.experimental_vertex_divisor = false;
    this.experimental_load_store_none = false;
    this.experimental_pipeline_robustness = false;
    this.experimental_bresenham_lines = false;
    this.experimental_ycbcr = false;
    this.experimental_float_controls2 = false;
    this.experimental_float16 = false;
    this.experimental_wide_points = false;
    this.experimental_variable_pointers = false;
    this.experimental_gather_offsets = false;
    this.experimental_gpu_timestamps = false;
    this.experimental_subgroup_clustered = false;
    this.experimental_precise_occlusion = false;
    this.experimental_helper_query = false;
    this.experimental_robust_buffers = false;
    this.experimental_mirror_clamp = false;
    this.experimental_depth_clamp = !!options.experimental_depth_clamp;
    this.experimental_bc = !!options.experimental_bc;
    this.experimental_bc_native = false;
    this.experimental_sample_rate_shading = !!options.experimental_sample_rate_shading;
    this.experimental_integer_dot = !!options.experimental_integer_dot;
    this.experimental_subgroup_size_control = !!options.experimental_subgroup_size_control;
    this.experimental_terminate_invocation = !!options.experimental_terminate_invocation;
    this.experimental_pipeline_cache_control = !!options.experimental_pipeline_cache_control;
    this.experimental_zero_workgroup = !!options.experimental_zero_workgroup;
    this.guest_private_data = !!options.guest_private_data;
    this.experimental_inline_uniform_block = !!options.experimental_inline_uniform_block;
    this.host_visible_size = options.host_visible_size || 0;
    this.gpu = options.gpu || null;
    this.stats = { unimplemented: {}, submissions: 0, batches: 0, readbacks: 0 };
    this.warned = new Set();
    /** @type {!Array<string>} the first warnings, for test harnesses */
    this.warnings = [];
    /** the VX batch being written: object creations, then a submission's commands */
    this.vx = new GXWriter(VX_MAGIC);
    /** @type {!Map<number, !Array>} the renderer's objects as made: rid -> [op, dwords, bytes], for snapshots */
    this.created = new Map();
    /** @type {!Map<number, !Array>} shaders destroyed while pipelines made of them may live (they are made again for those) */
    this.retired = new Map();
    /** @type {!Map<number, !Array<number>>} images that are virtio-gpu resources' GX surfaces: rid -> [rid, resource id] */
    this.imports = new Map();
    this.vx.listener = (op, dwords, bytes) => {
        if(CREATIONS.has(op)) this.created.set(dwords[0], [op, Array.from(dwords), bytes ? bytes.slice() : null]);
        else if(op === VX.TEXTURE_IMPORT) this.imports.set(dwords[0], Array.from(dwords));
        else if(op === VX.DESTROY)
        {
            this.imports.delete(dwords[0]);
            const entry = this.created.get(dwords[0]);
            if(entry && entry[0] === VX.SHADER_CREATE)
            {
                this.retired.set(dwords[0], entry);
                if(this.retired.size > 256) this.prune_retired();
            }
            this.created.delete(dwords[0]);
        }
    };
    this.next_rid = 1;
    this.host_allocated = 0;
    this.device_allocated = 0;
    /** @type {!Set<!Object>} queues with submissions */
    this.queues = new Set();
    /** @type {!Array<{check: function():boolean, deadline: number, then: function(boolean)}>} */
    this.waiters = [];
    /** the machine's time (ms), from the last timer */
    this.now = 0;
    /** @type {?function(string)} a harness's hook: uploads, submissions, readbacks */
    this.debug = null;
}

// ---------------------------------------------------------------------------
// Snapshots: the renderer's objects are made again from their creation
// commands, with the contents the GPU had (read back before the save)

/**
 * The contents of the renderer's memories and images, read back (the GPU
 * has done its work)
 * @return {!Promise}
 */
VulkanModel.prototype.save_contents = function()
{
    const saved = this.saved = new Map();
    const reads = [];
    const read = (op, words, then) => reads.push(new Promise(resolve => {
        const id = this.gpu.virgl.request(bytes => { then(bytes); resolve(undefined); });
        this.vx.command(op, [...words, id]);
    }));
    for(const [rid, entry] of this.created)
    {
        const op = entry[0], words = entry[1];
        if(op === VX.MEMORY_CREATE)
        {
            const size = words[1] + words[2] * 0x100000000;
            if(size) reads.push(new Promise((resolve, reject) => {
                this.read({ rid }, 0, size, data => {
                    if(!data) { reject(new Error("Failed to snapshot Venus memory " + rid)); return; }
                    saved.set(rid, data);
                    resolve(undefined);
                });
            }));
        }
        // (an imported image's texels are its resource's: virgl saves them)
        else if(op === VX.TEXTURE_CREATE && !this.imports.has(/** @type {number} */ (rid)))
        {
            const [, format, type, , , depth, mips, layers, samples] = words;
            const entry = INFO.FORMATS[format];
            const planes = INFO.ycbcr_planes(format);
            if(samples > 1 || !planes && !entry?.[0]) continue;
            const gpu_format = entry?.[0] || "";
            // VkImageAspectFlagBits: color, depth, stencil
            const aspects = planes ? Array.from({ length: planes }, (_, i) => 16 << i) :
                /^depth/.test(gpu_format) ? (/stencil/.test(gpu_format) ? [2, 4] : [2]) : gpu_format === "stencil8" ? [4] : [1];
            const images = [];
            saved.set(rid, images);
            for(let mip = 0; mip < mips; mip++)
            {
                const count = type === 2 ? Math.max(1, depth >> mip) : layers;
                for(let layer = 0; layer < count; layer++)
                {
                    for(const aspect of aspects)
                    {
                        read(VX.TEXTURE_READ, [rid, aspect, mip, layer], data => { if(data) images.push([aspect, mip, layer, data]); });
                    }
                }
            }
        }
    }
    this.send();
    return Promise.all(reads);
};

/** The shaders the live pipelines are made of, by rid */
VulkanModel.prototype.pipeline_shaders = function()
{
    const used = new Set();
    for(const [op, , bytes] of this.created.values())
    {
        if(op !== VX.PIPELINE_CREATE || !bytes) continue;
        let end = bytes.length;
        while(end && !bytes[end - 1]) end--;
        for(const stage of JSON.parse(new TextDecoder().decode(bytes.subarray(0, end)))["stages"] || []) used.add(stage["shader"]);
    }
    return used;
};

/** Forget the destroyed shaders no live pipeline is made of */
VulkanModel.prototype.prune_retired = function()
{
    const used = this.pipeline_shaders();
    for(const rid of [...this.retired.keys()]) if(!used.has(rid)) this.retired.delete(rid);
};

// A snapshot of an opt-in guest can only resume on the same experimental
// profile. A missing seventh field identifies the historical default format.
function experimental_profile(vk)
{
    return (vk.experimental_serial_compute ? 1 : 0) | (vk.experimental_address ? 2 : 0) |
        (vk.experimental_descriptors ? 4 : 0) | (vk.experimental_host_image_copy ? 8 : 0) |
        (vk.experimental_transfer_queue ? 16 : 0) | (vk.experimental_sync2 ? 32 : 0) | (vk.experimental_mirror_clamp ? 64 : 0) |
        (vk.experimental_dynamic_state ? 128 : 0) | (vk.experimental_uniform_layout ? 256 : 0) |
        (vk.experimental_separate_depth_stencil ? 512 : 0) | (vk.experimental_multiview ? 1024 : 0) | (vk.experimental_zero_workgroup ? 8192 : 0) | (vk.experimental_pipeline_cache_control ? 16384 : 0) | (vk.experimental_terminate_invocation ? 65536 : 0) | (vk.experimental_subgroup_size_control ? 131072 : 0) | (vk.experimental_integer_dot ? 262144 : 0) | (vk.experimental_null_descriptor ? 524288 : 0) |
        (vk.experimental_inline_uniform_block ? 4096 : 0) |
        (vk.experimental_maintenance4 ? 32768 : 0) | (vk.experimental_depth_clamp ? 1048576 : 0) |
        (vk.experimental_sample_rate_shading ? 2097152 : 0) | (vk.experimental_bc ? 4194304 : 0) |
        (vk.experimental_spirv14 ? 8388608 : 0) | (vk.experimental_robust_images ? 16777216 : 0) |
        (vk.experimental_geometry ? 33554432 : 0) | (vk.experimental_core12 ? 67108864 : 0) |
        (vk.experimental_precise_occlusion ? 134217728 : 0) | (vk.experimental_cull_distances ? 268435456 : 0) |
        (vk.experimental_non_semantic_info ? 536870912 : 0) | (vk.experimental_robust_buffers ? 1073741824 : 0) |
        (vk.experimental_non_solid ? 0x80000000 : 0);
}

/** The isolated 1.2 conformance candidate used by the x64 guest runner. */
VulkanModel.prototype.enable_core12_candidate = function()
{
    this.experimental_core12 = true;
    this.experimental_uniform_layout = true;
    this.experimental_separate_depth_stencil = true;
    this.experimental_multiview = true;
};

/** Compose the isolated 1.3 paths for development testing on a single device. */
VulkanModel.prototype.enable_core13_candidate = function()
{
    if(!this.guest_private_data) throw new Error("Vulkan 1.3 candidate requires the Venus private-data runtime");
    this.enable_core12_candidate();
    this.experimental_core13 = true;
    this.experimental_non_semantic_info = true;
    this.experimental_helper_query = true;
    this.experimental_serial_compute = true;
    this.experimental_address = true;
    this.experimental_sync2 = true;
    this.experimental_dynamic_state = true;
    this.experimental_maintenance4 = true;
    this.experimental_robust_images = true;
    this.experimental_pipeline_cache_control = true;
    this.experimental_terminate_invocation = true;
    this.experimental_zero_workgroup = true;
    this.experimental_subgroup_size_control = true;
    this.experimental_integer_dot = true;
    this.experimental_inline_uniform_block = true;
};

/** Select the combined P3 development capabilities from the actual GPUDevice. */
VulkanModel.prototype.enable_p3_candidate = function(webgpu, core14 = false)
{
    const features = webgpu["features"], limits = webgpu["limits"];
    if(core14)
    {
        // The ordinary device and the 1.3 development profile can run on a
        // smaller GPUDevice. CTS must exercise the actual tier-2 texture path.
        const needed = ["timestamp-query", "shader-f16", "texture-formats-tier2", "indirect-first-instance", "depth-clip-control", "rg11b10ufloat-renderable"];
        const minimum = { "maxTextureArrayLayers": 2048, "maxTextureDimension2D": 8192, "maxTextureDimension3D": 512,
            "maxUniformBufferBindingSize": 65536, "maxColorAttachments": 8, "maxComputeInvocationsPerWorkgroup": 256,
            "maxComputeWorkgroupSizeX": 256, "maxComputeWorkgroupSizeY": 256, "maxComputeWorkgroupSizeZ": 64 };
        for(const name of needed) if(!features.includes(name)) throw new Error("Vulkan 1.4 candidate requires " + name);
        for(const [name, value] of Object.entries(minimum))
            if(!(limits[name] >= value)) throw new Error("Vulkan 1.4 candidate requires " + name + " >= " + value);
        const bc = ["texture-compression-bc", "texture-compression-bc-sliced-3d", "texture-compression-unaligned", "texture-component-swizzle"];
        if(webgpu["adapter"]?.["isFallbackAdapter"] !== false || !bc.every(name => features.includes(name)))
            throw new Error("Vulkan 1.4 candidate requires a complete native BC format family");
    }
    this.enable_core13_candidate();
    this.experimental_core14 = core14;
    if(limits["maxTextureDimension3D"])
        this.max_image_dimension_3d = Math.min(limits["maxTextureDimension3D"], INFO.MAX_IMAGE_DIMENSION_3D);
    const enabled = [
        "descriptors", "descriptor_counts", "buffer_array_indexing", "image_array_indexing", "scalar_layout", "narrow_integers",
        "transfer_queue", "compute_queue", "global_priority", "maintenance5", "maintenance6",
        "push_descriptor", "texel_buffers", "index_uint8", "linear_transfer",
        "rendering_local_read", "load_store_none", "pipeline_robustness", "float_controls2",
        "expect_assume", "subgroup_rotate", "subgroup_clustered", "vertex_divisor", "bresenham_lines",
        "ycbcr", "large_points", "wide_points", "variable_pointers", "gather_offsets", "lod_bias",
        "sample_rate_shading", "mirror_clamp", "stage_ordering", "host_image_copy",
    ];
    if(webgpu["limits"]["maxTextureArrayLayers"] >= 2048) enabled.push("native_array_layers");
    if(core14) enabled.push("bc_native");
    if(features.includes("timestamp-query")) enabled.push("gpu_timestamps");
    if(features.includes("shader-f16")) enabled.push("float16");
    if(features.includes("texture-formats-tier2")) enabled.push("native_storage_images");
    if(features.includes("indirect-first-instance")) enabled.push("indirect_first_instance");
    if(features.includes("depth-clip-control")) enabled.push("depth_clamp");
    for(const name of enabled)
    {
        const field = "experimental_" + name;
        this[field] = true;
    }
};

/** The DXVK 2.4 x86 development profile on the feature-checked WebGPU adapter. */
VulkanModel.prototype.enable_dxvk_candidate = function()
{
    this.enable_core13_candidate();
    this.experimental_null_descriptor = true;
    this.experimental_robust_buffers = true;
    this.experimental_mirror_clamp = true;
    this.experimental_geometry = true;
    this.experimental_cull_distances = true;
    this.experimental_clip_distances = true;
    this.experimental_non_solid = true;
    this.experimental_large_points = true;
    this.experimental_multi_viewport = true;
    this.experimental_depth_clamp = true;
    this.experimental_sample_rate_shading = true;
    this.experimental_bc = true;
    this.experimental_bc_native = true;
    this.experimental_precise_occlusion = true;
};

function additional_experimental_profile(vk)
{
    return ((vk.experimental_helper_query ? 1 : 0) | (vk.experimental_core13 ? 2 : 0) | (vk.experimental_gpu_timestamps ? 4 : 0) |
        (vk.experimental_clip_distances ? 8 : 0) | (vk.experimental_multi_viewport ? 16 : 0) |
        (vk.experimental_bc_native ? 32 : 0) | (vk.experimental_large_points ? 64 : 0) |
        (vk.experimental_push_descriptor ? 128 : 0) | (vk.experimental_expect_assume ? 256 : 0) |
        (vk.experimental_global_priority ? 512 : 0) | (vk.experimental_maintenance6 ? 1024 : 0) |
        (vk.experimental_index_uint8 ? 2048 : 0) | (vk.experimental_native_array_layers ? 4096 : 0) |
        (vk.experimental_rendering_local_read ? 8192 : 0) | (vk.experimental_subgroup_rotate ? 16384 : 0) |
        (vk.experimental_indirect_first_instance ? 32768 : 0) | (vk.experimental_linear_transfer ? 65536 : 0) |
        (vk.experimental_texel_buffers ? 131072 : 0) | (vk.experimental_maintenance5 ? 262144 : 0) |
        (vk.experimental_lod_bias ? 524288 : 0) | (vk.experimental_vertex_divisor ? 1048576 : 0) |
        (vk.experimental_compute_queue ? 2097152 : 0) | (vk.experimental_load_store_none ? 4194304 : 0) |
        (vk.experimental_pipeline_robustness ? 8388608 : 0) | (vk.experimental_bresenham_lines ? 16777216 : 0) |
        (vk.experimental_ycbcr ? 33554432 : 0) | (vk.experimental_float_controls2 ? 67108864 : 0) |
        (vk.experimental_float16 ? 134217728 : 0) | (vk.experimental_wide_points ? 268435456 : 0) |
        (vk.experimental_variable_pointers ? 536870912 : 0) | (vk.experimental_gather_offsets ? 1073741824 : 0) |
        (vk.experimental_subgroup_clustered ? 2147483648 : 0)) >>> 0;
}

function shader_format_profile(vk)
{
    const image_dimension = vk.max_image_dimension_3d === INFO.MAX_IMAGE_DIMENSION_3D ? 0 : vk.max_image_dimension_3d;
    return Number(vk.experimental_descriptor_counts) | Number(vk.experimental_native_storage_images) << 1 |
        Number(vk.experimental_stage_ordering) << 2 | Number(vk.experimental_buffer_array_indexing) << 3 |
        Number(vk.experimental_image_array_indexing) << 4 | Number(vk.experimental_narrow_integers) << 5 |
        Number(vk.experimental_scalar_layout) << 6 | Number(vk.experimental_core14) << 7 | image_dimension << 8;
}

/** @return {!Array} */
VulkanModel.prototype.get_state = function()
{
    this.prune_retired();
    // (the destroyed shaders of live pipelines first, destroyed again once the pipelines are made)
    const retired = [...this.retired.values()];
    const created = retired.concat([...this.created.values()]).map(([op, dwords, bytes]) => [op, dwords, bytes])
        .concat(retired.map(([, dwords]) => [VX.DESTROY, [dwords[0]], null]));
    const contents = this.saved ? [...this.saved] : [];
    this.saved = null;
    const state = [this.next_rid, this.host_allocated, this.device_allocated, created, contents, [...this.imports.values()]];
    const profile = experimental_profile(this);
    const additional_profile = additional_experimental_profile(this);
    const format_profile = shader_format_profile(this);
    // Keep the original 32-bit profile mask in field seven. New experiments
    // with additional bits use field eight, which older snapshots omit.
    if(profile || additional_profile || format_profile) state.push(profile);
    if(additional_profile || format_profile) state.push(additional_profile);
    if(format_profile) state.push(format_profile);
    return state;
};

/**
 * The renderer's objects again (it was reset), then the contexts' objects
 * fixed up: nothing on its way any more
 * @param {!Array} state from get_state
 * @param {!Array<!Object>} contexts the Venus contexts, their objects restored
 */
VulkanModel.prototype.set_state = function(state, contexts)
{
    const [next_rid, host_allocated, device_allocated, created, contents, imports, profile, additional_profile, format_profile] = state;
    // Older Venus snapshots tagged the private-data experiment. Mesa keeps the
    // slots and their values in guest memory, so that tag needs no model state.
    const legacy_private_data = this.guest_private_data ? 2048 : 0;
    if((profile || additional_profile) && (profile & ~legacy_private_data) !== experimental_profile(this) ||
        (additional_profile || 0) !== additional_experimental_profile(this) ||
        (format_profile || 0) !== shader_format_profile(this))
        throw new Error("Venus snapshot requires the same experimental device profile");
    this.next_rid = next_rid;
    this.host_allocated = host_allocated;
    this.device_allocated = device_allocated;
    this.created.clear();
    this.retired.clear();
    this.imports.clear();
    this.queues.clear();
    this.waiters = [];
    if(!this.vx.empty()) this.vx.finish();
    for(const [op, dwords, bytes] of created) this.vx.command(op, dwords, bytes || undefined);
    const CHUNK = 16 << 20;
    for(const [rid, content] of contents)
    {
        if(ArrayBuffer.isView(content))
        {
            const bytes = /** @type {!Uint8Array} */ (content);
            for(let at = 0; at < bytes.length; at += CHUNK)
            {
                const piece = bytes.subarray(at, Math.min(bytes.length, at + CHUNK));
                this.vx.command(VX.MEMORY_WRITE, [rid, at, 0, piece.length], piece);
            }
        }
        else
        {
            for(const [aspect, mip, layer, bytes] of content) this.vx.command(VX.TEXTURE_WRITE, [rid, aspect, mip, layer, bytes.length], bytes);
        }
    }
    // (the resources' GX surfaces are back: virgl's state comes first)
    for(const dwords of imports || []) this.vx.command(VX.TEXTURE_IMPORT, dwords);
    for(const ctx of contexts)
    {
        for(const object of ctx.objects.values())
        {
            if(object.type === "memory")
            {
                object.pending = [];
                if(object.blob) object.blob.memory = object;
            }
            else if(object.type === "queue")
            {
                object.inflight = 0;
                if(object.pending && object.pending.length) this.queues.add(object);
            }
        }
    }
    this.send();
};

/** @return {number} a renderer object's id */
VulkanModel.prototype.new_rid = function()
{
    return this.next_rid++;
};

VulkanModel.prototype.warn_once = function(key, text)
{
    if(this.warned.has(key)) return;
    this.warned.add(key);
    if(this.warnings.length < 100) this.warnings.push(text);
    dbg_log("venus: " + text, LOG_VIRTIO);
};

VulkanModel.prototype.create_context = function(ctx)
{
    ctx.physical_device = 0;
};

VulkanModel.prototype.destroy_context = function(ctx)
{
    // (the renderer's objects of the context go too)
    const plane_rids = new Set();
    for(const object of ctx.objects.values())
    {
        if(object.rid) this.vx.command(VX.DESTROY, [object.rid]);
        for(const plane of object.plane_images || []) plane_rids.add(plane.rid);
        if(object.address_dummy) this.vx.command(VX.DESTROY, [object.address_dummy]);
        if(object.type === "queue") this.queues.delete(object);
        if(object.type === "memory")
        {
            if(object.host_visible) this.host_allocated -= object.size; else this.device_allocated -= object.size;
            if(object.blob) object.blob.memory = null;
        }
    }
    for(const rid of plane_rids) this.vx.command(VX.DESTROY, [rid]);
    ctx.objects.clear();
    this.send();
};

/** whether a command has its handler (gfxstream: an alias's core command) */
VulkanModel.prototype.handles = function(name)
{
    return !!HANDLERS[name];
};

/**
 * A Vulkan command
 * @param {!Object} ctx
 * @param {string} name
 * @param {!Object} a its parameters (outputs and `ret` are set here)
 * @return {?function(function())} when its reply waits
 */
VulkanModel.prototype.handle = function(ctx, name, a)
{
    const handler = HANDLERS[name];
    if(this.experimental_maintenance5 && (name === "vkCreateGraphicsPipelines" || name === "vkCreateComputePipelines"))
        return with_inline_shaders(this, ctx, a, name === "vkCreateGraphicsPipelines", handler);
    if(this.experimental_host_image_copy && HOST_COPY_HANDLERS[name] &&
        (!handler || ctx.objects.get(a.device)?.experimental_host_image_copy))
        return handle_host_copy(this, ctx, name, a);
    if(handler) return handler(this, ctx, a) || null;
    if(name.startsWith("vkCmd"))
    {
        // recorded; the submission turns it into VX
        const cb = ctx.objects.get(a.commandBuffer);
        if(cb)
        {
            if(this.experimental_maintenance6)
            {
                if(name === "vkCmdPushConstants2")
                {
                    if(a.pPushConstantsInfo) cb.commands.push(["vkCmdPushConstants", a.pPushConstantsInfo]);
                    return null;
                }
                if(name === "vkCmdBindDescriptorSets2" || name === "vkCmdPushDescriptorSet2")
                {
                    const push = name === "vkCmdPushDescriptorSet2";
                    const info = push ? a.pPushDescriptorSetInfo : a.pBindDescriptorSetsInfo;
                    if(!info) return null;
                    const command = push ? "vkCmdPushDescriptorSet" : "vkCmdBindDescriptorSets";
                    const pipeline_layout = ctx.objects.get(info.layout);
                    if(info.stageFlags & 0x1f) cb.commands.push([command, { ...info, pipeline_layout, pipelineBindPoint: 0 }]);
                    if(info.stageFlags & 0x20) cb.commands.push([command, { ...info, pipeline_layout, pipelineBindPoint: 1 }]);
                    return null;
                }
            }
            if(this.experimental_push_descriptor &&
                (name === "vkCmdBindDescriptorSets" || name === "vkCmdPushDescriptorSet"))
                a.pipeline_layout = ctx.objects.get(a.layout);
            cb.commands.push([name, a]);
        }
        return null;
    }
    this.stats.unimplemented[name] = (this.stats.unimplemented[name] || 0) + 1;
    if(this.stats.unimplemented[name] === 1) dbg_log("venus: " + name + " is not implemented", LOG_VIRTIO);
    a.ret = VK_ERROR_FEATURE_NOT_PRESENT;
    return null;
};

// ---------------------------------------------------------------------------
// The renderer

/** Send the VX batch written so far */
VulkanModel.prototype.send = function()
{
    if(this.vx.empty() || !this.gpu || !this.gpu.virgl) return;
    this.stats.batches++;
    this.gpu.virgl.submit_stream(this.vx.finish(), "vx");
};

/**
 * Read a memory's bytes back from the GPU (in the batch, after what is before it)
 * @param {!Object} memory
 * @param {number} offset
 * @param {number} length
 * @param {function(Uint8Array)} answer
 */
VulkanModel.prototype.read = function(memory, offset, length, answer)
{
    const virgl = this.gpu.virgl;
    // Queue all reads before any following fence or memory destruction.
    // Replies can arrive out of order, each within the response arena.
    const chunks = Math.max(1, Math.ceil(length / READBACK_MAX_BYTES));
    let remaining = chunks, failed = false;
    const output = chunks > 1 ? new Uint8Array(length) : null;
    for(let index = 0; index < chunks; index++)
    {
        const at = index * READBACK_MAX_BYTES, count = Math.min(length - at, READBACK_MAX_BYTES);
        const id = virgl.request(bytes => {
            if(bytes?.length !== count) failed = true;
            else if(output) output.set(bytes, at);
            if(--remaining === 0) answer(failed ? null : output || bytes);
        });
        this.stats.readbacks++;
        this.vx.command(VX.MEMORY_READ, [memory.rid, lo(offset + at), hi(offset + at), count, id]);
    }
};

/**
 * Run `then` when everything sent so far has run
 * @param {function()} then
 */
VulkanModel.prototype.after = function(then)
{
    this.send();
    this.gpu.virgl.after_work(then);
};

// ---------------------------------------------------------------------------
// Host visible memory: the guest's mappings

/** the largest page a guest's kernel may round a blob to (Arm's 64 KiB granule) */
const GUEST_PAGE_MAX = 65536;

/** RESOURCE_CREATE_BLOB of a VkDeviceMemory: host visible memory only */
VulkanModel.prototype.export_memory = function(ctx, memory, blob)
{
    // (the guest's kernel makes blobs of whole pages: 4, 16 or 64 KiB)
    if(memory.type !== "memory" || !memory.host_visible || memory.blob || blob.blob_size > Math.ceil(memory.size / GUEST_PAGE_MAX) * GUEST_PAGE_MAX) return false;
    memory.blob = blob;
    return true;
};

/**
 * MAP_BLOB: the mapping gets the memory's contents (zeros when nothing wrote it)
 * @return {?function(function())}
 */
VulkanModel.prototype.map_memory = function(memory, blob)
{
    const gpu = this.gpu;
    gpu.take_hostmem_dirty();
    gpu.for_pages(blob.map_offset, blob.blob_size, page => { gpu.hostmem_pending[page >>> 5] &= ~(1 << (page & 31)); });
    if(memory.fresh !== false)
    {
        gpu.hostmem_bytes().fill(0, blob.map_offset, blob.map_offset + blob.blob_size);
        return null;
    }
    // (the GPU wrote it: what it has now)
    let finished = false, finish = null;
    gpu.hostmem_bytes().fill(0, blob.map_offset, blob.map_offset + blob.blob_size);
    this.read(memory, 0, Math.min(blob.blob_size, memory.size), data => {
        if(data && blob.memory === memory && blob.map_offset >= 0) gpu.hostmem_bytes().set(data, blob.map_offset);
        finished = true;
        if(finish) finish();
    });
    this.send();
    return done => { if(finished) done(); else finish = done; };
};

/** The blob goes away (its mapping's last writes were uploaded before) */
VulkanModel.prototype.unexport_memory = function(memory, blob)
{
    if(memory.blob === blob) memory.blob = null;
};

/**
 * Pages the guest wrote through a mapping (VirtioGPU.upload_hostmem):
 * except the bytes the GPU has written and the device has not read back
 * yet (they would be older than the GPU's)
 * @param {!Object} blob
 * @param {number} x where in the blob
 * @param {!Uint8Array} bytes
 */
VulkanModel.prototype.upload_blob = function(blob, x, bytes)
{
    const memory = blob.memory;
    // (past the memory: the rest of the blob's last page)
    if(!memory || x >= memory.size) return;
    if(x + bytes.length > memory.size) bytes = bytes.subarray(0, memory.size - x);
    memory.fresh = false;
    let runs = [[x, x + bytes.length]];
    for(const [start, end] of memory.pending || [])
    {
        runs = runs.flatMap(([a, b]) => end <= a || start >= b ? [[a, b]] : [[a, Math.min(b, start)], [Math.max(a, end), b]].filter(r => r[1] > r[0]));
    }
    for(const [a, b] of runs)
    {
        // (whole dwords: the GPU buffer's writes are of them)
        const from = a & ~3, to = Math.min(memory.size, b + 3 & ~3);
        if(this.debug) this.debug("upload memory " + memory.rid + " [" + from + ", " + to + ") " + Array.from(bytes.subarray(from - x, Math.min(to - x, from - x + 16))).join(","));
        this.vx.command(VX.MEMORY_WRITE, [memory.rid, lo(from), hi(from), to - from], bytes.subarray(from - x, to - x));
    }
};

/**
 * After a submission: the ranges the GPU wrote come back into their
 * mappings (the guest may have written other bytes of their pages)
 * @param {!Map<!Object, !Array<!Array<number>>>} written memory -> [start, end) ranges
 * @return {function()} publishes all mapped writes together at submission completion
 */
VulkanModel.prototype.read_back = function(written)
{
    const gpu = this.gpu, results = [];
    for(const [memory, ranges] of written)
    {
        memory.fresh = false;
        const blob = memory.blob;
        if(!memory.host_visible || !blob || blob.map_offset < 0)
        {
            if(this.debug && memory.host_visible) this.debug("readback skipped memory " + memory.rid + " " + JSON.stringify(ranges.slice(0, 4)) +
                (blob ? " (not mapped)" : " (no blob)"));
            continue;
        }
        // merged, in whole dwords, within the memory
        const sorted = ranges.map(([a, b]) => [a & ~3, Math.min(memory.size, b + 3 & ~3)]).filter(r => r[1] > r[0]).sort((p, q) => p[0] - q[0]);
        const merged = [];
        for(const r of sorted)
        {
            const last = merged[merged.length - 1];
            if(last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
            else merged.push(r.slice());
        }
        if(!memory.pending) memory.pending = [];
        const offset = blob.map_offset;
        for(const range of merged)
        {
            memory.pending.push(range);
            const result = { memory, blob, offset, range, data: null };
            results.push(result);
            this.read(memory, range[0], range[1] - range[0], data => {
                if(this.debug) this.debug("readback memory " + memory.rid + " [" + range + ") " + (data ? Array.from(data.subarray(0, 16)).join(",") : "failed") +
                    " mapped at " + blob.map_offset + (memory.blob === blob ? "" : " (not the blob's any more)"));
                result.data = data;
            });
        }
    }
    // Mesa polls its fence feedback through the same host-visible mappings.
    // Independent mapAsync replies can arrive in either order. Publish only
    // after the entire batch returns so that a signaled fence sees all bytes.
    return () => {
        for(const { memory, blob, offset, range, data } of results)
        {
            memory.pending.splice(memory.pending.indexOf(range), 1);
            if(data && memory.blob === blob && blob.map_offset === offset) gpu.hostmem_bytes().set(data, offset + range[0]);
        }
    };
};

// ---------------------------------------------------------------------------
// Submissions and waits

/**
 * vkQueueSubmit(2): in the queue's order, when its timeline waits are met
 * @param {!Object} ctx
 * @param {number} queue_id
 * @param {!Array<{waits: !Array, command_buffers: !Array<number>, signals: !Array}>} submits
 * @param {number} fence_id
 */
VulkanModel.prototype.submit = function(ctx, queue_id, submits, fence_id)
{
    const queue = ctx.objects.get(queue_id);
    if(!queue) return;
    const fence = fence_id ? ctx.objects.get(fence_id) : null;
    if(fence) { fence.signaled = false; fence.pending++; }
    const generation = fence ? fence.generation : 0;
    if(submits.length > 1)
    {
        // A later batch in the same call can wait for work made runnable
        // by an earlier batch. Put the fence on the final batch only.
        for(let i = 0; i < submits.length; i++)
        {
            queue.pending.push({ ctx, submits: [submits[i]], fence: i === submits.length - 1 ? fence : null, generation });
        }
    }
    else queue.pending.push({ ctx, submits, fence, generation });
    queue.ctx = ctx;
    this.queues.add(queue);
    this.pump();
};

/** Send the submissions whose waits are met */
VulkanModel.prototype.pump = function()
{
    for(const queue of this.queues)
    {
        while(queue.pending.length)
        {
            const entry = queue.pending[0];
            const ready = entry.submits.every(s => s.waits.every(([id, value]) => {
                const semaphore = entry.ctx.objects.get(id);
                return !semaphore || (semaphore.timeline ? timeline_ready(semaphore, value) : !queue.independent || semaphore.signaled);
            }));
            if(!ready) break;
            queue.pending.shift();
            this.run_submission(queue, entry);
        }
    }
};

function timeline_ready(semaphore, value)
{
    return semaphore.value >= value || semaphore.submitted >= value;
}

VulkanModel.prototype.run_submission = function(queue, entry)
{
    const ctx = entry.ctx;
    this.stats.submissions++;
    if(queue.family === 1 && this.experimental_transfer_queue && queue.independent)
        this.stats.transfer_queue_submissions = (this.stats.transfer_queue_submissions || 0) + 1;
    // the guest's writes through its mappings first
    this.gpu.upload_hostmem();
    const state = { written: new Map(), after: [], queries: new Map(), inline_uniforms: new Map(),
        precise_occlusion: !!ctx.objects.get(queue.device)?.precise_occlusion };
    const signals = [];
    for(const submit of entry.submits)
    {
        for(const [id] of submit.waits)
        {
            const semaphore = ctx.objects.get(id);
            if(semaphore && !semaphore.timeline) semaphore.signaled = false;
        }
        // (a WebGPU command buffer for each: one WebGPU refuses drops only its own
        // commands, not the next one's, as Mesa's fence and semaphore feedback)
        for(const id of submit.command_buffers)
        {
            const cb = ctx.objects.get(id);
            state.cb = command_state();
            this.vx.command(VX.BEGIN, []);
            if(cb) translate(this, ctx, cb.commands, state);
            this.vx.command(VX.END, []);
        }
        for(const [id, value] of submit.signals)
        {
            const semaphore = ctx.objects.get(id);
            if(!semaphore) continue;
            if(semaphore.timeline && value > semaphore.submitted) semaphore.submitted = value;
            signals.push([semaphore, value, semaphore.generation]);
        }
    }
    for(const rid of state.inline_uniforms.values()) this.vx.command(VX.DESTROY, [rid]);
    const publish = this.read_back(state.written);
    this.read_queries(state.queries);
    // (the resources Venus draws into: what the GPU has is newer than what
    // the device last copied, for the display and the guest's transfers)
    for(const [, resource_id] of this.imports.values())
    {
        const resource = this.gpu && this.gpu.resources ? this.gpu.resources.get(resource_id) : null;
        if(resource && resource.three_d) this.gpu.virgl.wrote(resource);
    }
    if(this.debug) this.debug("submission of " + entry.submits.map(s => s.command_buffers.join("+")).join(", ") + ": writes " +
        [...state.written].map(([m, r]) => m.rid + ":" + JSON.stringify(r)).join(" "));
    queue.inflight++;
    this.after(() => {
        publish();
        queue.inflight--;
        for(const run of state.after) run();
        // (not the signals a sync file took: their objects' generation moved on)
        for(const [semaphore, value, generation] of signals)
        {
            if(semaphore.timeline)
            {
                if(value > semaphore.value) semaphore.value = value;
            }
            else if(semaphore.generation === generation) semaphore.signaled = true;
        }
        if(entry.fence && entry.fence.generation === entry.generation && !--entry.fence.pending) entry.fence.signaled = true;
        this.wake();
    });
};

/**
 * The results of the queries a submission touched, into their pools (before
 * its fence: the answers come before the batch's completion)
 * @param {!Map} queries pool -> query generations
 */
VulkanModel.prototype.read_queries = function(queries)
{
    for(const [pool, generations] of queries)
    {
        const list = [...generations.keys()].filter(q => generations.get(q) === pool.generation[q]).sort((p, q) => p - q);
        if(!list.length) continue;
        const first = list[0], count = list[list.length - 1] - first + 1;
        // (values a query: two for transform feedback's)
        const values = pool.values || 1, bytes = 8 * values;
        this.read(pool.memory, first * bytes, count * bytes, data => {
            const view = data && data.length >= count * bytes ? new DataView(data.buffer, data.byteOffset, data.length) : null;
            for(const q of list)
            {
                if(generations.get(q) !== pool.generation[q]) continue;
                for(let k = 0; k < values && view; k++)
                {
                    const at = (q - first) * bytes + 8 * k;
                    const low = view.getUint32(at, true), high = view.getUint32(at + 4, true);
                    if(pool.result_words)
                    {
                        pool.result_words[q * 2] = low;
                        pool.result_words[q * 2 + 1] = high;
                    }
                    else pool.results[q * values + k] = low + high * 0x100000000;
                }
                pool.available[q] = 1;
            }
        });
    }
};

/** Milliseconds, for timestamps */
VulkanModel.prototype.clock = function()
{
    return typeof performance !== "undefined" ? performance.now() : Date.now();
};

/**
 * Whether the GPU has done all of a timeline's (a queue's) submissions
 * @param {!Object} ctx
 * @param {number} ring_idx
 */
VulkanModel.prototype.timeline_idle = function(ctx, ring_idx)
{
    for(const queue of this.queues)
    {
        if(queue.ring_idx === ring_idx && queue.ctx === ctx && (queue.pending.length || queue.inflight)) return false;
    }
    return true;
};

/**
 * A command waits until `check` holds or `timeout` (ns) passes
 * @param {function():boolean} check
 * @param {number} timeout
 * @param {function(boolean)} then
 */
VulkanModel.prototype.add_waiter = function(check, timeout, then)
{
    const deadline = timeout >= 2 ** 63 ? Infinity : this.now + timeout / 1e6;
    this.waiters.push({ check, deadline, then });
};

/** Something completed or was signaled: the waits it ends, the submissions it lets go */
VulkanModel.prototype.wake = function()
{
    const waiters = this.waiters;
    this.waiters = [];
    for(const w of waiters)
    {
        if(w.check()) w.then(true);
        else this.waiters.push(w);
    }
    this.pump();
};

/** The machine's time: waits time out */
VulkanModel.prototype.timer = function(now)
{
    this.now = now;
    if(!this.waiters.length) return;
    const waiters = this.waiters;
    this.waiters = [];
    for(const w of waiters)
    {
        if(w.check()) w.then(true);
        else if(now >= w.deadline) w.then(false);
        else this.waiters.push(w);
    }
};

// ---------------------------------------------------------------------------
// The handlers

const memory_model_extension = "VK_KHR_vulkan_memory_model";
const sync2_extension = "VK_KHR_synchronization2";
const uniform_layout_extension = "VK_KHR_uniform_buffer_standard_layout";
const maintenance4_extension = "VK_KHR_maintenance4";

function device_extensions(vk)
{
    const extensions = Object.assign(Object.create(null), INFO.DEVICE_EXTENSIONS);
    // Mesa forwards the Vulkan 1.1 alias when Wine enables FD semaphore sharing.
    extensions.VK_KHR_external_semaphore = EXTENSIONS.VK_KHR_external_semaphore[1];
    // Deferred swapchain image binding can explicitly request both
    // Vulkan 1.1 aliases even on a single-device group.
    if(vk.experimental_core14)
    {
        extensions.VK_KHR_bind_memory2 = EXTENSIONS.VK_KHR_bind_memory2[1];
        extensions.VK_KHR_device_group = EXTENSIONS.VK_KHR_device_group[1];
    }
    if(vk.experimental_address) extensions[ADDRESS_EXTENSION] = EXTENSIONS[ADDRESS_EXTENSION][1];
    if(vk.experimental_serial_compute) extensions[memory_model_extension] = EXTENSIONS[memory_model_extension][1];
    if(vk.experimental_host_image_copy) extensions[HOST_COPY_EXTENSION] = EXTENSIONS[HOST_COPY_EXTENSION][1];
    if(vk.experimental_push_descriptor) extensions.VK_KHR_push_descriptor = EXTENSIONS.VK_KHR_push_descriptor[1];
    if(vk.experimental_expect_assume) extensions.VK_KHR_shader_expect_assume = EXTENSIONS.VK_KHR_shader_expect_assume[1];
    if(vk.experimental_global_priority) extensions.VK_KHR_global_priority = EXTENSIONS.VK_KHR_global_priority[1];
    if(vk.experimental_maintenance6) extensions.VK_KHR_maintenance6 = EXTENSIONS.VK_KHR_maintenance6[1];
    if(vk.experimental_maintenance5) extensions.VK_KHR_maintenance5 = EXTENSIONS.VK_KHR_maintenance5[1];
    if(vk.experimental_index_uint8) extensions.VK_KHR_index_type_uint8 = EXTENSIONS.VK_KHR_index_type_uint8[1];
    if(vk.experimental_vertex_divisor) extensions.VK_KHR_vertex_attribute_divisor = EXTENSIONS.VK_KHR_vertex_attribute_divisor[1];
    if(vk.experimental_load_store_none) extensions.VK_KHR_load_store_op_none = EXTENSIONS.VK_KHR_load_store_op_none[1];
    if(vk.experimental_pipeline_robustness) extensions.VK_EXT_pipeline_robustness = EXTENSIONS.VK_EXT_pipeline_robustness[1];
    if(vk.experimental_bresenham_lines) extensions.VK_KHR_line_rasterization = EXTENSIONS.VK_KHR_line_rasterization[1];
    if(vk.experimental_ycbcr) extensions.VK_KHR_sampler_ycbcr_conversion = EXTENSIONS.VK_KHR_sampler_ycbcr_conversion[1];
    if(vk.experimental_float_controls2) extensions.VK_KHR_shader_float_controls2 = EXTENSIONS.VK_KHR_shader_float_controls2[1];
    if(vk.experimental_float16)
    {
        extensions.VK_KHR_16bit_storage = EXTENSIONS.VK_KHR_16bit_storage[1];
    }
    if(vk.experimental_narrow_integers) extensions.VK_KHR_8bit_storage = EXTENSIONS.VK_KHR_8bit_storage[1];
    if(vk.experimental_float16 || vk.experimental_narrow_integers)
        extensions.VK_KHR_shader_float16_int8 = EXTENSIONS.VK_KHR_shader_float16_int8[1];
    if(vk.experimental_variable_pointers) extensions.VK_KHR_variable_pointers = EXTENSIONS.VK_KHR_variable_pointers[1];
    if(vk.experimental_rendering_local_read)
        extensions.VK_KHR_dynamic_rendering_local_read = EXTENSIONS.VK_KHR_dynamic_rendering_local_read[1];
    if(vk.experimental_subgroup_rotate) extensions.VK_KHR_shader_subgroup_rotate = EXTENSIONS.VK_KHR_shader_subgroup_rotate[1];
    if(vk.experimental_sync2) extensions[sync2_extension] = EXTENSIONS[sync2_extension][1];
    if(vk.experimental_separate_depth_stencil)
        extensions.VK_KHR_separate_depth_stencil_layouts = EXTENSIONS.VK_KHR_separate_depth_stencil_layouts[1];
    if(vk.experimental_uniform_layout) extensions[uniform_layout_extension] = EXTENSIONS[uniform_layout_extension][1];
    if(vk.experimental_maintenance4) extensions[maintenance4_extension] = EXTENSIONS[maintenance4_extension][1];
    if(vk.experimental_spirv14 || vk.experimental_core12)
    {
        extensions.VK_KHR_spirv_1_4 = EXTENSIONS.VK_KHR_spirv_1_4[1];
        extensions.VK_KHR_shader_float_controls = EXTENSIONS.VK_KHR_shader_float_controls[1];
    }
    if(vk.experimental_non_semantic_info) extensions.VK_KHR_shader_non_semantic_info = EXTENSIONS.VK_KHR_shader_non_semantic_info[1];
    if(vk.experimental_null_descriptor || vk.experimental_robust_buffers)
        extensions.VK_EXT_robustness2 = EXTENSIONS.VK_EXT_robustness2[1];
    if(vk.experimental_robust_buffers || vk.experimental_scalar_layout) extensions.VK_EXT_scalar_block_layout = EXTENSIONS.VK_EXT_scalar_block_layout[1];
    if(vk.experimental_mirror_clamp) extensions.VK_KHR_sampler_mirror_clamp_to_edge = EXTENSIONS.VK_KHR_sampler_mirror_clamp_to_edge[1];
    if(vk.experimental_robust_images) extensions.VK_EXT_image_robustness = EXTENSIONS.VK_EXT_image_robustness[1];
    if(vk.experimental_integer_dot) extensions.VK_KHR_shader_integer_dot_product = EXTENSIONS.VK_KHR_shader_integer_dot_product[1];
    if(vk.experimental_subgroup_size_control) extensions.VK_EXT_subgroup_size_control = EXTENSIONS.VK_EXT_subgroup_size_control[1];
    if(vk.experimental_terminate_invocation) extensions.VK_KHR_shader_terminate_invocation = EXTENSIONS.VK_KHR_shader_terminate_invocation[1];
    if(vk.experimental_helper_query)
        extensions.VK_EXT_shader_demote_to_helper_invocation = EXTENSIONS.VK_EXT_shader_demote_to_helper_invocation[1];
    if(vk.experimental_pipeline_cache_control) extensions.VK_EXT_pipeline_creation_cache_control = EXTENSIONS.VK_EXT_pipeline_creation_cache_control[1];
    if(vk.experimental_zero_workgroup) extensions.VK_KHR_zero_initialize_workgroup_memory = EXTENSIONS.VK_KHR_zero_initialize_workgroup_memory[1];
    if(vk.experimental_multiview) extensions.VK_KHR_multiview = EXTENSIONS.VK_KHR_multiview[1];
    // Mesa Venus implements slots and private data in the guest's common Vulkan runtime.
    if(vk.guest_private_data) extensions.VK_EXT_private_data = EXTENSIONS.VK_EXT_private_data[1];
    if(vk.experimental_inline_uniform_block) extensions.VK_EXT_inline_uniform_block = EXTENSIONS.VK_EXT_inline_uniform_block[1];
    if(vk.experimental_dynamic_state)
    {
        extensions.VK_EXT_extended_dynamic_state = EXTENSIONS.VK_EXT_extended_dynamic_state[1];
        extensions.VK_EXT_extended_dynamic_state2 = EXTENSIONS.VK_EXT_extended_dynamic_state2[1];
    }
    if(vk.experimental_host_image_copy || vk.experimental_sync2) extensions.VK_KHR_copy_commands2 = EXTENSIONS.VK_KHR_copy_commands2[1];
    return extensions;
}

function queue_families(vk)
{
    let families = vk.experimental_transfer_queue ? INFO.TRANSFER_QUEUE_FAMILIES : INFO.QUEUE_FAMILIES;
    if(vk.experimental_compute_queue) families = [...families, INFO.COMPUTE_QUEUE_FAMILY];
    return vk.experimental_gpu_timestamps ? families.map(family => ({ ...family, timestampValidBits: 64 })) : families;
}

function get_queue(ctx, id, device, family, index, ring_idx)
{
    ctx.objects.set(id, { type: "queue", device, family, index, ring_idx, pending: [], inflight: 0,
        independent: !!ctx.objects.get(device)?.independent_queues });
}
/** @type {!Object<string, function(!VulkanModel, !Object, !Object): ?function(function())>} */
const HANDLERS = {
    // The device and its queues

    "vkCreateDevice": function(vk, ctx, a)
    {
        const info = a.pCreateInfo;
        const families = queue_families(vk), queue_infos = info.pQueueCreateInfos || [];
        if(queue_infos.some(q => !families[q.queueFamilyIndex] || q.queueCount > families[q.queueFamilyIndex].queueCount))
        {
            a.ret = VK_ERROR_INITIALIZATION_FAILED;
            return null;
        }
        const extensions = new Set(info.ppEnabledExtensionNames || []);
        const available_extensions = device_extensions(vk);
        for(const name of extensions)
        {
            if(!available_extensions[name])
            {
                vk.debug?.("vkCreateDevice rejected extension " + name);
                a.ret = VK_ERROR_EXTENSION_NOT_PRESENT;
                return null;
            }
        }
        const supported = INFO.features(vk);
        let asked = info.pEnabledFeatures;
        const enabled = {};
        for(let s = info.pNext; s; s = s.pNext)
        {
            if(s.sType === INFO.STYPE.PHYSICAL_DEVICE_FEATURES_2) asked = s.features;
            const fields = DEVICE_FEATURE_FIELDS[s.sType];
            if(!fields) continue;
            const values = INFO.chain_features(s.sType, vk);
            for(const name of fields)
            {
                if(!s[name]) continue;
                if(!values[name]) { a.ret = VK_ERROR_FEATURE_NOT_PRESENT; return null; }
                enabled[name] = true;
            }
        }
        for(const name in asked || {})
        {
            if(asked[name] && !supported[name]) { a.ret = VK_ERROR_FEATURE_NOT_PRESENT; return null; }
        }
        if(extensions.has("VK_KHR_global_priority"))
        {
            for(const queue of queue_infos)
            {
                let request = queue.pNext;
                while(request && request.sType !== STYPE_DEVICE_QUEUE_GLOBAL_PRIORITY) request = request.pNext;
                if(request && request.globalPriority !== GLOBAL_PRIORITY_MEDIUM)
                {
                    a.ret = VK_ERROR_INITIALIZATION_FAILED;
                    return null;
                }
            }
        }
        if(enabled.vulkanMemoryModelDeviceScope && !enabled.vulkanMemoryModel ||
            enabled.vulkanMemoryModel && !vk.experimental_core12 && !extensions.has(memory_model_extension) ||
            enabled.bufferDeviceAddress && !vk.experimental_core12 && !extensions.has(ADDRESS_EXTENSION) ||
            !vk.experimental_core14 && (enabled.hostImageCopy && !extensions.has(HOST_COPY_EXTENSION) ||
                enabled.shaderExpectAssume && !extensions.has("VK_KHR_shader_expect_assume") ||
                enabled.globalPriorityQuery && !extensions.has("VK_KHR_global_priority") ||
                enabled.maintenance6 && !extensions.has("VK_KHR_maintenance6") ||
                enabled.maintenance5 && !extensions.has("VK_KHR_maintenance5") ||
                enabled.indexTypeUint8 && !extensions.has("VK_KHR_index_type_uint8") ||
                enabled.dynamicRenderingLocalRead && !extensions.has("VK_KHR_dynamic_rendering_local_read") ||
                (enabled.shaderSubgroupRotate || enabled.shaderSubgroupRotateClustered) && !extensions.has("VK_KHR_shader_subgroup_rotate")) ||
            enabled.synchronization2 && !vk.experimental_core13 && !extensions.has(sync2_extension) ||
            enabled.maintenance4 && !vk.experimental_core13 && !extensions.has(maintenance4_extension) ||
            enabled.shaderDemoteToHelperInvocation && !vk.experimental_core13 && !extensions.has("VK_EXT_shader_demote_to_helper_invocation") ||
            enabled.uniformBufferStandardLayout && !vk.experimental_core12 && !extensions.has(uniform_layout_extension))
        {
            a.ret = VK_ERROR_FEATURE_NOT_PRESENT;
            return null;
        }
        const device = { type: "device" };
        if(asked?.sampleRateShading) device.sample_rate_shading = true;
        if(asked?.geometryShader) device.experimental_geometry = true;
        if(asked?.multiViewport) device.experimental_multi_viewport = true;
        if(asked?.shaderCullDistance) device.experimental_cull_distances = true;
        if(asked?.fillModeNonSolid) device.experimental_non_solid = true;
        if(vk.experimental_large_points) device.experimental_large_points = true;
        if(asked?.occlusionQueryPrecise) device.precise_occlusion = true;
        if(enabled.shaderDemoteToHelperInvocation) device.experimental_helper_query = true;
        if(enabled.shaderExpectAssume) device.experimental_expect_assume = true;
        if(enabled.vertexAttributeInstanceRateDivisor) device.vertex_divisor = true;
        if(enabled.dynamicRenderingLocalRead) device.experimental_rendering_local_read = true;
        if(enabled.vulkanMemoryModel) device.experimental_serial_compute = true;
        if(enabled.vulkanMemoryModelDeviceScope) device.memory_model_device_scope = true;
        if(asked?.fragmentStoresAndAtomics) device.memory_model_fragment_atomics = true;
        if(vk.experimental_stage_ordering && enabled.vulkanMemoryModelDeviceScope &&
            (asked?.vertexPipelineStoresAndAtomics || asked?.fragmentStoresAndAtomics))
            device.experimental_stage_ordering = true;
        if(enabled.bufferDeviceAddress) device.experimental_address = true;
        if(enabled.hostImageCopy) device.experimental_host_image_copy = true;
        if(enabled.synchronization2) device.experimental_sync2 = true;
        if(enabled.uniformBufferStandardLayout) device.experimental_uniform_layout = true;
        if(enabled.multiview) device.experimental_multiview = true;
        if(enabled.nullDescriptor) device.experimental_null_descriptor = true;
        if(enabled.robustImageAccess) device.robust_images = true;
        if(enabled.pipelineRobustness) device.pipeline_robustness = true;
        if(enabled.bresenhamLines) device.bresenham_lines = true;
        if(enabled.samplerYcbcrConversion) device.sampler_ycbcr = true;
        if(enabled.robustBufferAccess2 || vk.experimental_core14 && asked?.robustBufferAccess) device.robust_buffers = true;
        if(enabled.samplerMirrorClampToEdge || extensions.has("VK_KHR_sampler_mirror_clamp_to_edge")) device.mirror_clamp = true;
        if(queue_infos.some(q => q.queueFamilyIndex !== 0)) device.independent_queues = true;
        ctx.objects.set(a.pDevice, device);
        a.ret = VK_SUCCESS;
        return null;
    },
    "vkDestroyDevice": function(vk, ctx, a)
    {
        const dummy = ctx.objects.get(a.device)?.address_dummy;
        if(dummy) vk.vx.command(VX.DESTROY, [dummy]);
        for(const [id, object] of ctx.objects)
        {
            if(object.type === "queue" && object.device === a.device) { vk.queues.delete(object); ctx.objects.delete(id); }
        }
        ctx.objects.delete(a.device);
        return null;
    },
    "vkGetDeviceQueue": function(vk, ctx, a)
    {
        get_queue(ctx, a.pQueue, a.device, a.queueFamilyIndex, a.queueIndex, 0);
        return null;
    },
    "vkGetDeviceQueue2": function(vk, ctx, a)
    {
        const info = a.pQueueInfo;
        let ring_idx = 0;
        for(let s = info.pNext; s; s = s.pNext) if(s.sType === STYPE_DEVICE_QUEUE_TIMELINE_INFO_MESA) ring_idx = s.ringIdx;
        get_queue(ctx, a.pQueue, a.device, info.queueFamilyIndex, info.queueIndex, ring_idx);
        return null;
    },
    "vkGetDeviceGroupPeerMemoryFeatures": function(vk, ctx, a)
    {
        // (one device: copy, generic src and dst)
        a.pPeerMemoryFeatures = 0xF;
        return null;
    },

    // The instance

    "vkEnumerateInstanceVersion": function(vk, ctx, a)
    {
        a.pApiVersion = INFO.api_version(vk);
        a.ret = VK_SUCCESS;
    },
    "vkEnumerateInstanceExtensionProperties": function(vk, ctx, a)
    {
        if(a.pLayerName) { a.ret = VK_ERROR_LAYER_NOT_PRESENT; return; }
        out_array(a, "pPropertyCount", "pProperties", []);
    },
    "vkEnumerateInstanceLayerProperties": function(vk, ctx, a)
    {
        out_array(a, "pPropertyCount", "pProperties", []);
    },
    "vkCreateInstance": function(vk, ctx, a)
    {
        // (the driver enables no instance extension of the renderer's)
        if(a.pCreateInfo.enabledExtensionCount) { a.ret = VK_ERROR_EXTENSION_NOT_PRESENT; return; }
        ctx.objects.set(a.pInstance, { type: "instance" });
        a.ret = VK_SUCCESS;
    },
    "vkDestroyInstance": function(vk, ctx, a)
    {
        ctx.objects.delete(a.instance);
    },
    "vkEnumeratePhysicalDevices": function(vk, ctx, a)
    {
        // one; the driver names it (its id is in the array)
        if(!a.pPhysicalDevices)
        {
            a.pPhysicalDeviceCount = 1;
            a.ret = VK_SUCCESS;
            return;
        }
        a.pPhysicalDevices.length = Math.min(1, a.pPhysicalDevices.length);
        a.pPhysicalDeviceCount = a.pPhysicalDevices.length;
        a.ret = a.pPhysicalDevices.length ? VK_SUCCESS : VK_INCOMPLETE;
        if(a.pPhysicalDevices.length)
        {
            ctx.physical_device = a.pPhysicalDevices[0];
            ctx.objects.set(ctx.physical_device, { type: "physical_device" });
        }
    },
    "vkEnumeratePhysicalDeviceGroups": function(vk, ctx, a)
    {
        out_array(a, "pPhysicalDeviceGroupCount", "pPhysicalDeviceGroupProperties", [ctx.physical_device], (group, id) => {
            group.physicalDeviceCount = 1;
            group.physicalDevices = [id];
            group.subsetAllocation = 0;
        });
    },

    // The physical device

    "vkGetPhysicalDeviceProperties": function(vk, ctx, a)
    {
        a.pProperties = INFO.profile_properties(vk);
    },
    "vkGetPhysicalDeviceProperties2": function(vk, ctx, a)
    {
        INFO.properties2(a.pProperties, vk);
        if(vk.experimental_host_image_copy)
        {
            for(let s = a.pProperties.pNext; s; s = s.pNext)
            {
                if(s.sType === HOST_COPY_PROPERTIES || s.sType === INFO.STYPE.VULKAN_1_4_PROPERTIES) host_copy_properties(s, vk.experimental_core14);
            }
        }
    },
    "vkGetPhysicalDeviceFeatures": function(vk, ctx, a)
    {
        a.pFeatures = INFO.features(vk);
    },
    "vkGetPhysicalDeviceFeatures2": function(vk, ctx, a)
    {
        INFO.features2(a.pFeatures, vk);
    },
    "vkEnumerateDeviceExtensionProperties": function(vk, ctx, a)
    {
        if(a.pLayerName) { a.ret = VK_ERROR_LAYER_NOT_PRESENT; return; }
        const extensions = Object.entries(device_extensions(vk));
        out_array(a, "pPropertyCount", "pProperties", extensions, (out, entry) => {
            const pair = /** @type {!Array} */ (entry);
            out.extensionName = pair[0];
            out.specVersion = pair[1];
        });
    },
    "vkEnumerateDeviceLayerProperties": function(vk, ctx, a)
    {
        out_array(a, "pPropertyCount", "pProperties", []);
    },
    "vkGetPhysicalDeviceQueueFamilyProperties": function(vk, ctx, a)
    {
        out_array(a, "pQueueFamilyPropertyCount", "pQueueFamilyProperties", queue_families(vk), (out, family) => Object.assign(out, /** @type {!Object} */ (family)));
    },
    "vkGetPhysicalDeviceQueueFamilyProperties2": function(vk, ctx, a)
    {
        out_array(a, "pQueueFamilyPropertyCount", "pQueueFamilyProperties", queue_families(vk), (out, family) => {
            out.queueFamilyProperties = family;
            if(vk.experimental_global_priority)
            {
                for(let s = out.pNext; s; s = s.pNext)
                {
                    if(s.sType !== STYPE_QUEUE_FAMILY_GLOBAL_PRIORITY) continue;
                    s.priorityCount = 1;
                    s.priorities = [GLOBAL_PRIORITY_MEDIUM];
                }
            }
        });
    },
    "vkGetPhysicalDeviceMemoryProperties": function(vk, ctx, a)
    {
        a.pMemoryProperties = INFO.memory_properties(vk.host_visible_size);
    },
    "vkGetPhysicalDeviceMemoryProperties2": function(vk, ctx, a)
    {
        a.pMemoryProperties.memoryProperties = INFO.memory_properties(vk.host_visible_size);
    },
    "vkGetPhysicalDeviceFormatProperties": function(vk, ctx, a)
    {
        a.pFormatProperties = INFO.format_properties(a.format, vk.experimental_bc, vk.experimental_bc_native,
            vk.experimental_linear_transfer, vk.experimental_texel_buffers, vk.experimental_ycbcr, vk.experimental_native_storage_images, vk.experimental_core14);
    },
    "vkGetPhysicalDeviceFormatProperties2": function(vk, ctx, a)
    {
        const props = INFO.format_properties(a.format, vk.experimental_bc, vk.experimental_bc_native,
            vk.experimental_linear_transfer, vk.experimental_texel_buffers, vk.experimental_ycbcr, vk.experimental_native_storage_images, vk.experimental_core14);
        const optimal_features2 = INFO.format_image_features2(a.format, props.optimalTilingFeatures);
        a.pFormatProperties.formatProperties = props;
        for(let s = a.pFormatProperties.pNext; s; s = s.pNext)
        {
            if(s.sType === INFO.STYPE.FORMAT_PROPERTIES_3)
            {
                Object.assign(s, props, { optimalTilingFeatures: optimal_features2 });
                if((props.optimalTilingFeatures & 1) && vk.experimental_host_image_copy &&
                    INFO.host_copy_configuration(a.format, 1, 0, INFO.HOST_TRANSFER_USAGE, 0, vk.experimental_core14))
                {
                    s.optimalTilingFeatures += INFO.HOST_TRANSFER_FORMAT_FEATURE;
                }
                if(props.linearTilingFeatures && vk.experimental_host_image_copy &&
                    INFO.host_copy_configuration(a.format, 1, 1, INFO.HOST_TRANSFER_USAGE, 0, vk.experimental_core14))
                    s.linearTilingFeatures += INFO.HOST_TRANSFER_FORMAT_FEATURE;
            }
            if(s.sType !== INFO.STYPE.DRM_FORMAT_MODIFIER_PROPERTIES_LIST && s.sType !== INFO.STYPE.DRM_FORMAT_MODIFIER_PROPERTIES_LIST_2) continue;
            // (the linear modifier, with optimal tiling's features)
            const modifiers = props.optimalTilingFeatures && !INFO.FORMATS[a.format]?.[4] ? [{ drmFormatModifier: INFO.DRM_FORMAT_MOD_LINEAR, drmFormatModifierPlaneCount: 1,
                drmFormatModifierTilingFeatures: s.sType === INFO.STYPE.DRM_FORMAT_MODIFIER_PROPERTIES_LIST_2 ?
                    optimal_features2 : props.optimalTilingFeatures }] : [];
            if(s.pDrmFormatModifierProperties)
            {
                s.drmFormatModifierCount = Math.min(s.drmFormatModifierCount, modifiers.length);
                s.pDrmFormatModifierProperties = modifiers.slice(0, s.drmFormatModifierCount);
            }
            else s.drmFormatModifierCount = modifiers.length;
        }
    },
    "vkGetPhysicalDeviceImageFormatProperties": function(vk, ctx, a)
    {
        const props = INFO.image_format_properties(a.format, a.type, a.tiling, a.usage, a.flags, vk.experimental_host_image_copy,
            vk.experimental_bc, vk.experimental_bc_native, vk.experimental_native_array_layers, vk.experimental_linear_transfer,
            vk.experimental_ycbcr, vk.experimental_native_storage_images, vk.max_image_dimension_3d, vk.experimental_core14);
        a.pImageFormatProperties = props || {};
        a.ret = props ? VK_SUCCESS : VK_ERROR_FORMAT_NOT_SUPPORTED;
    },
    "vkGetPhysicalDeviceImageFormatProperties2": function(vk, ctx, a)
    {
        const info = a.pImageFormatInfo;
        // (external memory: dma-bufs, imported as their virtio-gpu
        // resources, dedicated; with the linear modifier)
        let handle_type = 0, modifier = INFO.DRM_FORMAT_MOD_LINEAR;
        for(let s = info.pNext; s; s = s.pNext)
        {
            if(s.sType === INFO.STYPE.PHYSICAL_DEVICE_EXTERNAL_IMAGE_FORMAT_INFO) handle_type = s.handleType;
            else if(s.sType === INFO.STYPE.PHYSICAL_DEVICE_IMAGE_DRM_FORMAT_MODIFIER_INFO) modifier = Number(s.drmFormatModifier);
        }
        if(handle_type && handle_type !== INFO.MEMORY_HANDLE_DMA_BUF || modifier !== INFO.DRM_FORMAT_MOD_LINEAR)
        {
            a.ret = VK_ERROR_FORMAT_NOT_SUPPORTED;
            return;
        }
        const host_copy = vk.experimental_host_image_copy && !handle_type;
        const props = INFO.image_format_properties(info.format, info.type, info.tiling, info.usage, info.flags, host_copy,
            vk.experimental_bc && !handle_type, vk.experimental_bc_native && !handle_type,
            vk.experimental_native_array_layers && !handle_type, vk.experimental_linear_transfer && !handle_type,
            vk.experimental_ycbcr && !handle_type, vk.experimental_native_storage_images && !handle_type, vk.max_image_dimension_3d, vk.experimental_core14);
        a.pImageFormatProperties.imageFormatProperties = props || {};
        for(let s = a.pImageFormatProperties.pNext; s; s = s.pNext)
        {
            if(s.sType === INFO.STYPE.SAMPLER_YCBCR_CONVERSION_IMAGE_FORMAT_PROPERTIES)
                s.combinedImageSamplerDescriptorCount = props ? 1 : 0;
            if(s.sType === HOST_COPY_PERFORMANCE)
            {
                // HOST_TRANSFER leaves the renderer's texture or linear backing unchanged.
                s.identicalMemoryLayout = +(!!props && !!(info.usage & INFO.HOST_TRANSFER_USAGE));
                s.optimalDeviceAccess = s.identicalMemoryLayout;
            }
            if(s.sType !== INFO.STYPE.EXTERNAL_IMAGE_FORMAT_PROPERTIES) continue;
            s.externalMemoryProperties = handle_type ? { externalMemoryFeatures: INFO.MEMORY_DEDICATED_ONLY | INFO.MEMORY_IMPORTABLE,
                exportFromImportedHandleTypes: 0, compatibleHandleTypes: INFO.MEMORY_HANDLE_DMA_BUF } :
                { externalMemoryFeatures: 0, exportFromImportedHandleTypes: 0, compatibleHandleTypes: 0 };
        }
        a.ret = props ? VK_SUCCESS : VK_ERROR_FORMAT_NOT_SUPPORTED;
    },
    "vkGetPhysicalDeviceSparseImageFormatProperties": function(vk, ctx, a)
    {
        out_array(a, "pPropertyCount", "pProperties", []);
    },
    "vkGetPhysicalDeviceSparseImageFormatProperties2": function(vk, ctx, a)
    {
        out_array(a, "pPropertyCount", "pProperties", []);
    },
    "vkGetPhysicalDeviceExternalBufferProperties": function(vk, ctx, a)
    {
        a.pExternalBufferProperties.externalMemoryProperties = { externalMemoryFeatures: 0, exportFromImportedHandleTypes: 0, compatibleHandleTypes: 0 };
    },
    // sync files of binary semaphores and of fences: exportable and importable
    "vkGetPhysicalDeviceExternalSemaphoreProperties": function(vk, ctx, a)
    {
        const info = a.pExternalSemaphoreInfo;
        let timeline = false;
        for(let s = info.pNext; s; s = s.pNext)
        {
            if(s.sType === INFO.STYPE.SEMAPHORE_TYPE_CREATE_INFO && s.semaphoreType === 1) timeline = true;
        }
        const types = info.handleType === INFO.SEMAPHORE_SYNC_FD && !timeline ? INFO.SEMAPHORE_SYNC_FD : 0;
        Object.assign(a.pExternalSemaphoreProperties, { exportFromImportedHandleTypes: types, compatibleHandleTypes: types,
            externalSemaphoreFeatures: types ? EXTERNAL_EXPORTABLE | EXTERNAL_IMPORTABLE : 0 });
    },
    "vkGetPhysicalDeviceExternalFenceProperties": function(vk, ctx, a)
    {
        const types = a.pExternalFenceInfo.handleType === INFO.FENCE_SYNC_FD ? INFO.FENCE_SYNC_FD : 0;
        Object.assign(a.pExternalFenceProperties, { exportFromImportedHandleTypes: types, compatibleHandleTypes: types,
            externalFenceFeatures: types ? EXTERNAL_EXPORTABLE | EXTERNAL_IMPORTABLE : 0 });
    },
    "vkGetPhysicalDeviceToolProperties": function(vk, ctx, a)
    {
        out_array(a, "pToolCount", "pToolProperties", []);
    },
};

Object.assign(HANDLERS, RESOURCE_HANDLERS, COMMAND_HANDLERS, PIPELINE_HANDLERS);
