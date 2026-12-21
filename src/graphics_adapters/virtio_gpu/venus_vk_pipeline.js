// The Venus device's shaders, pipelines, descriptor sets, render passes and
// framebuffers (venus_vk.js runs them). Shader modules go to the renderer
// as SPIR-V (it translates them with naga); pipelines as a description of
// their state, which the renderer turns into WebGPU pipelines; descriptor
// sets stay here and are sent, resolved, when a submission binds them.

import { VX } from "../renderer_protocol.js";
import { VK_SUCCESS, VK_ERROR_FEATURE_NOT_PRESENT, VK_ERROR_OUT_OF_HOST_MEMORY, REMAINING, out_array, properties, STYPE,
    DESCRIPTOR_INLINE_UNIFORM_BLOCK, MAX_INLINE_UNIFORM_BLOCK_SIZE, MAX_PER_SET_DESCRIPTORS,
    EXPERIMENTAL_MAX_VIEWPORTS, MAX_PUSH_DESCRIPTORS } from "./venus_device_info.js";
import { LEGACY_ADDRESS_SET, lower_address_module } from "./venus_address.js";
import { GLSL_MEMORY_MODEL, VULKAN_MEMORY_MODEL, lower_bidirectional_stage_memory_model, lower_ordered_stage_memory_model, lower_ordered_compute, lower_single_lane_shared, lower_uniform_shared, lower_parallel_memory_model, lower_serial_stage_memory_model, prepare_serial_compute,
    spirv_memory_model } from "./venus_serial_compute.js";

const PIPELINE_COMPILE_REQUIRED = 1000297000;
const PIPELINE_FAIL_ON_COMPILE = 0x100, PIPELINE_EARLY_RETURN = 0x200;
const STYPE_PIPELINE_CREATE_FLAGS_2 = 1000470005;
const STYPE_SHADER_MODULE_CREATE_INFO = 16;

// The fixed-function test runs before the guest fragment for EarlyFragmentTests
// and during presentation for late depth. Shader-controlled coverage is separate.
function depth_replay_mode(code)
{
    const view = new DataView(code.buffer, code.byteOffset, code.byteLength);
    let early = false;
    for(let at = 20; at < view.byteLength;)
    {
        const word = view.getUint32(at, true), count = word >>> 16, op = word & 0xffff;
        if(!count || at + count * 4 > view.byteLength) return false;
        if(op === 16 || op === 331) // ExecutionMode or ExecutionModeId
        {
            if(count < 3) return false;
            const mode = view.getUint32(at + 8, true);
            if(mode === 9) early = true; // EarlyFragmentTests
            if(mode >= 12 && mode <= 16 || mode === 5017) return false; // Depth replacement or opportunistic early/late tests
        }
        if(op === 71 || op === 72) // Decorate or MemberDecorate
        {
            const decoration = op === 71 ? 2 : 3;
            if(count > decoration + 1 && view.getUint32(at + 4 * decoration, true) === 11 &&
                [20, 22, 5014].includes(view.getUint32(at + 4 * (decoration + 1), true))) return false; // SampleMask, FragDepth, FragStencilRef
        }
        if(op === 252 || op === 4416 || op === 5380) return false; // Kill, TerminateInvocation, DemoteToHelperInvocation
        at += count * 4;
    }
    return early ? "early" : "late";
}

function pipeline_flags(info)
{
    let next = info.pNext;
    while(next && next.sType !== STYPE_PIPELINE_CREATE_FLAGS_2) next = next.pNext;
    return next?.flags ?? info.flags;
}

function render_area_granularity(vk, ctx, a)
{
    a.pGranularity = { width: 1, height: 1 };
    return null;
}

function pipeline_attempts(a)
{
    let stop = false;
    a.ret = VK_SUCCESS;
    return (a.pCreateInfos || []).flatMap((info, i) => {
        const flags = pipeline_flags(info);
        // VX has no reusable Vulkan pipeline cache. Even an identical
        // pipeline can require WebGPU compilation in the current context.
        if(!stop && !(flags & PIPELINE_FAIL_ON_COMPILE)) return [{ info, i }];
        a.pPipelines[i] = 0;
        if(!stop) a.ret = PIPELINE_COMPILE_REQUIRED;
        stop = stop || !!(flags & PIPELINE_EARLY_RETURN);
        return [];
    });
}

// Cache actual VX pipelines only for independently creatable, fully
// specified stages. Handle numbers can be recycled, so include the
// lifetime of every shader, layout and render pass in the key.
function cached_pipelines(vk, ctx, a, graphics, handler)
{
    const cache = ctx.objects.get(a.pipelineCache);
    const infos = a.pCreateInfos || [];
    if(!vk.experimental_core14 || cache?.type !== "pipeline_cache" ||
        infos.some(info => pipeline_flags(info) & 4 || info.pNext ||
            (graphics ? info.pStages : [info.stage]).some(stage => !stage.module || stage.pNext ||
                ctx.objects.get(stage.module)?.address)))
        return handler(vk, ctx, a) || null;

    const entries = cache.entries ?? (cache.entries = new Map());
    const lifetime = id => {
        const obj = ctx.objects.get(id);
        return obj && (obj.cache_identity ?? (obj.cache_identity = vk.new_rid()));
    };
    a.ret = VK_SUCCESS;
    for(const [i, info] of infos.entries())
    {
        const flags = pipeline_flags(info);
        const stages = graphics ? info.pStages : [info.stage];
        const key = JSON.stringify([graphics, lifetime(info.layout), info.renderPass && lifetime(info.renderPass),
            stages.map(stage => ctx.objects.get(stage.module)?.rid),
            { ...info, flags: flags & ~(PIPELINE_FAIL_ON_COMPILE | PIPELINE_EARLY_RETURN) }]);
        const hit = entries.get(key);
        const id = a.pPipelines[i];
        if(hit)
        {
            ctx.objects.set(id, { ...hit });
            continue;
        }
        const request = { ...a, createInfoCount: 1, pCreateInfos: [info], pPipelines: [id] };
        handler(vk, ctx, request);
        if(request.ret !== VK_SUCCESS)
        {
            a.ret = request.ret;
            a.pPipelines[i] = 0;
            if(request.experimental_pipeline_error) a.experimental_pipeline_error = request.experimental_pipeline_error;
            if(flags & PIPELINE_EARLY_RETURN || request.ret < 0)
            {
                a.pPipelines.fill(0, i + 1);
                break;
            }
            continue;
        }
        const pipeline = ctx.objects.get(id);
        if(pipeline && !pipeline.address_deferred && entries.size < 64 && key.length <= 65536)
        {
            pipeline.cached = true;
            entries.set(key, { ...pipeline });
        }
    }
    return null;
}

// A cached RID can outlive either the cache or any individual handle.
// Reference it by number so the same ownership survives JSON snapshots.
function release_cached_pipeline(vk, ctx, rid)
{
    for(const obj of ctx.objects.values())
    {
        if(obj.type === "pipeline" && obj.rid === rid) return;
        if(obj.type === "pipeline_cache" && obj.entries)
            for(const entry of obj.entries.values()) if(entry.rid === rid) return;
    }
    vk.vx.command(VX.DESTROY, [rid]);
}

/** Resolve the inline stages through the same shader lifetime as separately created modules. */
export function with_inline_shaders(vk, ctx, a, graphics, handler)
{
    const temporary = [];
    try
    {
        for(const info of a.pCreateInfos || [])
        {
            const flags = pipeline_flags(info);
            if(flags & PIPELINE_FAIL_ON_COMPILE)
            {
                if(flags & PIPELINE_EARLY_RETURN) break;
                continue;
            }
            for(const stage of graphics ? info.pStages || [] : [info.stage])
            {
                if(stage.module) continue;
                let create = stage.pNext;
                while(create && create.sType !== STYPE_SHADER_MODULE_CREATE_INFO) create = create.pNext;
                if(!create) continue;
                // A negative handle is local to this request. Guest handles are unsigned.
                const args = { device: a.device, pCreateInfo: create, pShaderModule: -vk.next_rid, ret: VK_SUCCESS };
                PIPELINE_HANDLERS.vkCreateShaderModule(vk, ctx, args);
                if(args.ret !== VK_SUCCESS)
                {
                    a.pPipelines?.fill(0);
                    a.ret = args.ret;
                    a.experimental_pipeline_error = args.experimental_pipeline_error;
                    return null;
                }
                temporary.push([stage, stage.module]);
                stage.module = args.pShaderModule;
            }
        }
        return cached_pipelines(vk, ctx, a, graphics, handler);
    }
    finally
    {
        for(const [stage, original] of temporary)
        {
            PIPELINE_HANDLERS.vkDestroyShaderModule(vk, ctx, { shaderModule: stage.module });
            stage.module = original;
        }
    }
}

const STYPE_RENDER_PASS_MULTIVIEW = 1000053000;
const STYPE_PIPELINE_RENDERING_CREATE_INFO = 1000044002;
// VkPipelineRasterizationProvokingVertexStateCreateInfoEXT
const STYPE_PROVOKING_VERTEX_STATE = 1000254001;
const STYPE_LINE_RASTERIZATION_STATE = 1000259001;
// VkSubpassDescriptionDepthStencilResolve
const STYPE_DEPTH_STENCIL_RESOLVE = 1000199001;
const STYPE_DESCRIPTOR_SET_LAYOUT_BINDING_FLAGS = 1000161000;
const STYPE_RENDERING_ATTACHMENT_LOCATIONS = 1000232001;
const PUSH_DESCRIPTOR_LAYOUT = 1;
const UNIFORM_BUFFER_DYNAMIC = 8, STORAGE_BUFFER_DYNAMIC = 9;

function layout_key(ctx, info, bindings)
{
    let flags = info.pNext;
    while(flags && flags.sType !== STYPE_DESCRIPTOR_SET_LAYOUT_BINDING_FLAGS) flags = flags.pNext;
    const binding_flags = new Map((info.pBindings || []).map((binding, i) => [binding.binding, flags?.pBindingFlags?.[i] || 0]));
    const definitions = [...bindings].sort(([a], [b]) => a - b).map(([binding, b]) =>
        [binding, b.type, b.count, b.stages, binding_flags.get(binding), b.immutable?.map(id => ctx.objects.get(id)?.layout_key ?? id)]);
    return JSON.stringify([info.flags, definitions]);
}

// VX reserves logical bindings starting at 150 for array elements.
// Vulkan binding numbers can be sparse uint32s. Keep ordinary bindings
// stable and assign high bindings the same unused slots for every
// compatible layout, irrespective of pBindings order.
function compact_bindings(bindings)
{
    const used = [...bindings].filter(([, b]) => b.count).map(([binding]) => binding);
    if(!used.some(binding => binding >= 150)) return;
    const occupied = new Set(used);
    const slots = new Map();
    let next = 0;
    for(const binding of used.sort((a, b) => a - b))
    {
        if(binding < 150) continue;
        while(occupied.has(next)) next++;
        if(next >= 150) break;
        slots.set(binding, next++);
    }
    return slots;
}

function remap_shader(bytes, layout)
{
    if(!bytes || !layout?.set_layouts?.some(set => set?.slots)) return bytes;
    const result = bytes.slice();
    const words = new Uint32Array(result.buffer, result.byteOffset, result.byteLength >>> 2);
    const groups = new Map(), bindings = new Map();
    for(let at = 5; at < words.length;)
    {
        const count = words[at] >>> 16;
        if(!count || at + count > words.length) break;
        if(words[at] === 0x40047) // OpDecorate
        {
            if(words[at + 2] === 34) groups.set(words[at + 1], words[at + 3]);
            if(words[at + 2] === 33) bindings.set(words[at + 1], at + 3);
        }
        at += count;
    }
    for(const [id, pos] of bindings)
    {
        const slot = layout.set_layouts[groups.get(id)]?.slots?.get(words[pos]);
        if(slot !== undefined) words[pos] = slot;
    }
    return result;
}

function emit_pipeline(vk, pipeline, desc, modules, layout)
{
    const temporary = [];
    for(const [i, module] of modules.entries())
    {
        if(!module?.sparse_spirv) continue;
        const bytes = remap_shader(module.sparse_spirv, layout);
        if(bytes === module.sparse_spirv) continue;
        const rid = vk.new_rid();
        vk.vx.command(VX.SHADER_CREATE, [rid, bytes.length], bytes);
        desc.stages[i].shader = rid;
        temporary.push(rid);
    }
    vk.vx.command(VX.PIPELINE_CREATE, [pipeline.rid], json_bytes(desc));
    for(const rid of temporary) vk.vx.command(VX.DESTROY, [rid]);
}

// Consecutive writes and copies skip absent and empty bindings. Source
// and destination arrays can have different lengths and binding numbers.
function descriptor_cursor(set, binding, element)
{
    const bindings = set.layout.bindings;
    return { binding, element, layout: bindings.get(binding), bindings };
}

function next_descriptor(cursor)
{
    if(!cursor.layout) return;
    if(cursor.element >= cursor.layout.count)
    {
        let next = Infinity;
        for(const [binding, layout] of cursor.bindings)
        {
            if(binding > cursor.binding && binding < next && layout.count) next = binding;
        }
        cursor.binding = next;
        cursor.layout = cursor.bindings.get(next);
        cursor.element = 0;
        if(!cursor.layout) return;
    }
    return cursor.binding * 1024 + cursor.element++;
}

export function write_descriptor(set, w)
{
    set.version++;
    if(w.descriptorType === DESCRIPTOR_INLINE_UNIFORM_BLOCK)
    {
        let data = w.pNext;
        while(data && data.sType !== STYPE.WRITE_DESCRIPTOR_SET_INLINE_UNIFORM_BLOCK) data = data.pNext;
        if(data?.pData) write_inline(inline_ranges(set, w.dstBinding, w.dstArrayElement, w.descriptorCount), data.pData);
        return;
    }
    const cursor = descriptor_cursor(set, w.dstBinding, w.dstArrayElement);
    for(let i = 0; i < w.descriptorCount; i++)
    {
        const key = next_descriptor(cursor);
        if(key === undefined) break;
        const layout = cursor.layout, element = cursor.element - 1;
        const d = { type: w.descriptorType };
        const image = w.pImageInfo?.[i], buffer = w.pBufferInfo?.[i];
        if(image)
        {
            d.view = image.imageView;
            d.sampler = layout.immutable ? layout.immutable[element] : image.sampler;
        }
        else if(layout.immutable) d.sampler = layout.immutable[element];
        if(buffer) { d.buffer = buffer.buffer; d.offset = buffer.offset; d.range = buffer.range; }
        if(w.pTexelBufferView?.[i]) d.texel = w.pTexelBufferView[i];
        set.descriptors.set(key, d);
    }
}

/** UTF-8 of a JSON description, for the renderer */
function json_bytes(object)
{
    return new TextEncoder().encode(JSON.stringify(object));
}

function queries_helper_invocation(words, length)
{
    for(let i = 5; i < length;)
    {
        const count = words[i] >>> 16;
        if(!count || count > length - i) break;
        const op = words[i] & 0xffff;
        // OpIsHelperInvocationEXT or OpDecorate BuiltIn HelperInvocation.
        if(op === 5381 || op === 71 && count === 4 && words[i + 2] === 11 && words[i + 3] === 23) return true;
        i += count;
    }
    return false;
}

// With singleton subgroups, an initial helper cannot contribute a value to
// another lane in these shaders. WebGPU already suppresses its stores and
// atomics. Keep the scratch-query path for dependent derivatives, implicit LOD,
// quads, demote, loops and any instruction outside this closed set.
function lower_isolated_helper_input(bytes, ordered = false)
{
    const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 2);
    let builtin = 0, bool = 0, input = 0, fragments = 0, group = false, body = false;
    const subgroup_scopes = new Set();
    let entry = 0, initial_block = false;
    for(let i = 5; i < words.length;)
    {
        const n = words[i] >>> 16, op = words[i] & 65535;
        if(!n || i + n > words.length) return null;
        if(op === 15) { if(words[i + 1] !== 4) return null; entry = words[i + 2]; fragments++; }
        if(op === 20) bool = words[i + 1]; // OpTypeBool
        if(op === 71 && n === 4 && words[i + 2] === 11 && words[i + 3] === 23) builtin = words[i + 1];
        if(op === 43 && n === 4 && words[i + 3] === 3) subgroup_scopes.add(words[i + 2]);
        if(op === 32 && words[i + 2] === 1 && words[i + 3] === bool) input = words[i + 1];
        if(op === 54)
        {
            body = true;
            initial_block = words[i + 2] === entry;
        }
        if(body)
        {
            // Derivatives before the first helper load in the entry block
            // cannot depend on that input. End the proof at a call or branch.
            if(op === 57 || op >= 249 && op <= 254 || op === 61 && words[i + 3] === builtin)
                initial_block = false;
            if(initial_block && op >= 207 && op <= 215) { i += n; continue; }
            if(op >= 333 && op <= 364 && subgroup_scopes.has(words[i + 3])) group = true;
            // Subgroup-scoped memory barriers cannot communicate between
            // singleton groups. Storage image reads and writes have explicit
            // coordinates and no implicit derivatives, just like buffer I/O.
            else if(!(op === 224 && subgroup_scopes.has(words[i + 1]) && subgroup_scopes.has(words[i + 2]) ||
                op === 225 && subgroup_scopes.has(words[i + 1]) ||
                op >= 227 && op <= 242 || op >= 109 && op <= 200 || op === 98 || op === 99 ||
                [54, 55, 56, 57, 59, 61, 62, 65, 66, 79, 80, 81, 82, 83, 245, 247, 248, 249, 250, 253, 254].includes(op)))
                return null;
            if(words.subarray(i + 1, i + n).includes(builtin) && !(op === 61 && n === 4 && words[i + 3] === builtin))
                return null;
        }
        i += n;
    }
    if(fragments !== 1 || !group && !ordered || !input || !builtin) return null;
    const result = Array.from(words.subarray(0, 5)), private_pointer = result[3]++;
    for(let i = 5; i < words.length;)
    {
        const n = words[i] >>> 16, op = words[i] & 65535, instruction = words.subarray(i, i + n);
        i += n;
        if(op === 71 && instruction[1] === builtin && instruction[2] === 11) continue;
        if(op === 15 && words[1] < 0x10400)
        {
            let end = 3;
            while(end < n && ![0, 8, 16, 24].some(shift => !(instruction[end] >>> shift & 255))) end++;
            const ids = instruction.subarray(end + 1).filter(id => id !== builtin);
            result.push((end + 1 + ids.length) << 16 | op, ...instruction.subarray(1, end + 1), ...ids);
        }
        else if(op === 59 && instruction[2] === builtin)
        {
            if(n !== 4 || instruction[1] !== input || instruction[3] !== 1) return null;
            const initial = result[3]++;
            result.push(4 << 16 | 32, private_pointer, 6, bool, 3 << 16 | 42, bool, initial,
                5 << 16 | 59, private_pointer, builtin, 6, initial);
        }
        else result.push(...instruction);
    }
    return new Uint8Array(Uint32Array.from(result).buffer);
}

function lower_expect_assume(bytes)
{
    const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.length >>> 2);
    const suffix = new TextEncoder().encode("SPV_KHR_expect_assume\0");
    let result = null, output = 5;
    for(let i = 5; i < words.length;)
    {
        const count = words[i] >>> 16, op = words[i] & 0xffff;
        if(!count || count > words.length - i) return bytes;
        // Drop the optimization hints. OpExpectKHR still returns its Value operand.
        const expect = op === 5631 && count === 5;
        const remove = op === 5630 && count === 2 || op === 17 && count === 2 && words[i + 1] === 5629 ||
            op === 10 && count === 1 + Math.ceil(suffix.length / 4) &&
                suffix.every((byte, j) => byte === bytes[i * 4 + 4 + j]);
        if((expect || remove) && !result) result = words.slice();
        if(!remove)
        {
            const length = expect ? 4 : count;
            if(result)
            {
                result.set(words.subarray(i, i + length), output);
                if(expect) result[output] = 4 << 16 | 83; // OpCopyObject
            }
            output += length;
        }
        i += count;
    }
    return result ? new Uint8Array(result.buffer, 0, output * 4) : bytes;
}

function viewport_shader_info(words, length)
{
    let viewport_index = false, independent_fragment = true;
    for(let i = 5; i < length;)
    {
        const count = words[i] >>> 16, op = words[i] & 0xffff;
        if(!count || count > length - i || op === 54) break;
        // BuiltIn ViewportIndex.
        if(op === 71 && count === 4 && words[i + 2] === 11 && words[i + 3] === 10 ||
            op === 72 && count === 5 && words[i + 3] === 11 && words[i + 4] === 10) viewport_index = true;
        // Subgroups, and variables backed by descriptors or push constants.
        if(op === 17 && words[i + 1] >= 61 && words[i + 1] <= 68 ||
            op === 59 && [0, 2, 9, 12].includes(words[i + 3])) independent_fragment = false;
        i += count;
    }
    return { viewport_index, independent_fragment };
}

function static_viewport_regions(state)
{
    const count = state?.viewportCount;
    if(!count || count > EXPERIMENTAL_MAX_VIEWPORTS || state.scissorCount !== count ||
        state.pViewports?.length !== count || state.pScissors?.length !== count) return null;
    const regions = [];
    for(let i = 0; i < count; i++)
    {
        const { x, y, width, height, minDepth: min_depth, maxDepth: max_depth } = state.pViewports[i];
        const { offset: { x: sx, y: sy }, extent: { width: sw, height: sh } } = state.pScissors[i];
        if(![x, y, width, height, sx, sy, sw, sh].every(Number.isSafeInteger) ||
            ![min_depth, max_depth].every(Number.isFinite) || min_depth < 0 || min_depth > max_depth || max_depth > 1 ||
            x < 0 || y < 0 || width <= 0 || height <= 0 || sw <= 0 || sh <= 0 ||
            sx < x || sy < y || sx + sw > x + width || sy + sh > y + height ||
            regions.some(({ scissor: [ox, oy, ow, oh] }) => sx < ox + ow && ox < sx + sw && sy < oy + oh && oy < sy + sh)) return null;
        regions.push({ viewport: [x, y, width, height, min_depth, max_depth], scissor: [sx, sy, sw, sh] });
    }
    return regions;
}

/** VkSpecializationInfo: constant ID to its bit pattern, using two u32s for 64-bit values. */
function specialization(info)
{
    if(!info || !info.pMapEntries || !info.pData) return {};
    const out = {};
    const view = new DataView(info.pData.buffer, info.pData.byteOffset, info.pData.byteLength);
    for(const entry of info.pMapEntries)
    {
        const offset = entry.offset;
        if(offset + entry.size > view.byteLength) continue;
        if(entry.size === 8) out[entry.constantID] = [view.getUint32(offset, true), view.getUint32(offset + 4, true)];
        else if(entry.size === 4) out[entry.constantID] = view.getUint32(offset, true);
        else if(entry.size === 2) out[entry.constantID] = view.getUint16(offset, true);
        else if(entry.size === 1) out[entry.constantID] = view.getUint8(offset);
    }
    return out;
}

/** Byte ranges across consecutive inline bindings, skipping empty bindings. */
function inline_ranges(set, first, offset, count)
{
    const ranges = [];
    for(const [binding, info] of [...set.layout.bindings].sort((a, b) => a[0] - b[0]))
    {
        if(binding < first || !info.count) continue;
        if(info.type !== DESCRIPTOR_INLINE_UNIFORM_BLOCK || !count) break;
        const start = binding === first ? offset : 0;
        const end = Math.min(start + count, info.count);
        const block = set.descriptors.get(binding * 1024);
        if(block && end > start) ranges.push(block.bytes.subarray(start, end));
        count -= end - start;
    }
    return ranges;
}

function write_inline(ranges, bytes)
{
    let offset = 0;
    for(const range of ranges)
    {
        range.set(bytes.subarray(offset, offset + range.length));
        offset += range.length;
    }
}

/**
 * A render pass from VkRenderPassCreateInfo or ...2 (the fields both have)
 * @param {!Object} info
 * @param {boolean} two
 */
function render_pass(info, two)
{
    let multiview = null;
    for(let next = info.pNext; next; next = next.pNext)
    {
        if(next.sType === STYPE_RENDER_PASS_MULTIVIEW) multiview = next;
    }
    const ref = r => {
        if(!r) return null;
        let stencil_layout = r.layout;
        for(let n = r.pNext; n; n = n.pNext) if(n.sType === 1000241001) stencil_layout = n.stencilLayout;
        return { attachment: r.attachment, layout: r.layout, stencil_layout, aspect: r.aspectMask || 0 };
    };
    return {
        type: "render_pass",
        attachments: (info.pAttachments || []).map(a => ({
            format: a.format, samples: a.samples, load: a.loadOp, store: a.storeOp,
            stencil_load: a.stencilLoadOp, stencil_store: a.stencilStoreOp,
        })),
        subpasses: (info.pSubpasses || []).map((s, index) => ({
            colors: (s.pColorAttachments || []).map(ref),
            resolves: s.pResolveAttachments ? s.pResolveAttachments.map(ref) : null,
            inputs: (s.pInputAttachments || []).map(ref),
            depth: ref(s.pDepthStencilAttachment),
            // (VkSubpassDescriptionDepthStencilResolve: the depth and stencil resolved, sample zero)
            depth_resolve: (() => {
                for(let n = s.pNext; n; n = n.pNext)
                {
                    if(n.sType === STYPE_DEPTH_STENCIL_RESOLVE && n.pDepthStencilResolveAttachment)
                    {
                        return { attachment: n.pDepthStencilResolveAttachment.attachment, depth: n.depthResolveMode, stencil: n.stencilResolveMode };
                    }
                }
                return null;
            })(),
            view_mask: two ? s.viewMask : multiview?.pViewMasks?.[index] || 0,
        })),
    };
}

function apply_pipeline_robustness(desc, device, info, stages)
{
    if(device?.robust_buffers) desc.robust_fixed_buffers = true;
    if(device?.robust_images) desc.robust_images = true;
    if(!device?.pipeline_robustness) return;

    const robustness = chain => {
        for(let s = chain; s; s = s.pNext) if(s.sType === 1000068000) return s;
        return null;
    };
    const fixed = robustness(info.pNext);
    if(desc.kind === "graphics" && fixed?.vertexInputs >= 2) desc.robust_vertex_inputs = true;
    stages.forEach((stage, index) => {
        const override = robustness(stage.pNext) || fixed;
        if(override?.storageBuffers >= 2 || override?.uniformBuffers >= 2) desc.robust_fixed_buffers = true;
        desc.stages[index].robust_images = override?.images ? override.images >= 2 : !!device.robust_images;
    });
    if(desc.stages.some(stage => stage.robust_images)) desc.robust_images = true;
}

/**
 * A graphics pipeline's state, as the renderer wants it
 * @param {!Object} ctx
 * @param {!Object} info VkGraphicsPipelineCreateInfo
 * @param {boolean=} local_read
 * @param {boolean=} vertex_divisor
 */
function graphics_pipeline(ctx, info, local_read = false, vertex_divisor = false)
{
    const pass = ctx.objects.get(info.renderPass);
    const subpass = pass && pass.subpasses[info.subpass] || { colors: [], depth: null };
    const layout = ctx.objects.get(info.layout) || { sets: [], push_size: 0 };
    const vi = info.pVertexInputState || {}, ia = info.pInputAssemblyState || {}, rs = info.pRasterizationState || {};
    const ms = info.pMultisampleState || {}, ds = info.pDepthStencilState, cb = info.pColorBlendState || {};
    let formats, depth, samples, view_mask, color_outputs;
    let use_depth = true, use_stencil = true;
    if(pass)
    {
        view_mask = subpass.view_mask;
        formats = subpass.colors.map(r => r && r.attachment !== REMAINING && pass.attachments[r.attachment] ? pass.attachments[r.attachment].format : 0);
        depth = subpass.depth && subpass.depth.attachment !== REMAINING && pass.attachments[subpass.depth.attachment];
        samples = subpass.colors.concat([subpass.depth]).map(r => r && r.attachment !== REMAINING && pass.attachments[r.attachment])
            .filter(a => a).map(a => a.samples)[0] || 1;
    }
    else
    {
        // dynamic rendering: the formats are the pipeline's (VkPipelineRenderingCreateInfo)
        let rendering = null;
        for(let s = info.pNext; s; s = s.pNext) if(s.sType === STYPE_PIPELINE_RENDERING_CREATE_INFO) rendering = s;
        view_mask = rendering?.viewMask || 0;
        formats = rendering ? Array.from(rendering.pColorAttachmentFormats || []) : [];
        if(local_read)
        {
            let locations = info.pNext;
            while(locations && locations.sType !== STYPE_RENDERING_ATTACHMENT_LOCATIONS) locations = locations.pNext;
            let mask = 0;
            formats.forEach((format, attachment) => {
                const location = locations?.pColorAttachmentLocations?.[attachment] ?? attachment;
                if(format && location < 8) mask |= (attachment + 1) << (location * 4);
            });
            // Zero leaves ordinary translations alone. All ones discards every color output.
            color_outputs = mask >>> 0 || REMAINING;
        }
        // A combined format can back only one active aspect. The other
        // test is disabled even when pipeline state enables it dynamically.
        use_depth = !!rendering?.depthAttachmentFormat;
        use_stencil = !!rendering?.stencilAttachmentFormat;
        const depth_format = rendering ? rendering.depthAttachmentFormat || rendering.stencilAttachmentFormat : 0;
        depth = depth_format ? { format: depth_format } : null;
        samples = ms.rasterizationSamples || 1;
    }
    // VK_EXT_provoking_vertex: the last vertex of a primitive (GL's) for flat varyings
    let provoking_last = false;
    for(let s = rs.pNext; s; s = s.pNext) if(s.sType === STYPE_PROVOKING_VERTEX_STATE) provoking_last = s.provokingVertexMode === 1;
    const stencil = s => s && { fail: s.failOp, pass: s.passOp, depth_fail: s.depthFailOp, compare: s.compareOp,
        read_mask: s.compareMask, write_mask: s.writeMask, reference: s.reference };
    const dynamic = Array.from(info.pDynamicState?.pDynamicStates || []).filter(state =>
        (use_depth || state !== 1000267006) && (use_stencil || state !== 1000267010));
    const divisors = new Map();
    if(vertex_divisor)
    {
        for(let s = vi.pNext; s; s = s.pNext)
        {
            if(s.sType !== 1000190001) continue; // VK_STRUCTURE_TYPE_PIPELINE_VERTEX_INPUT_DIVISOR_STATE_CREATE_INFO
            for(const d of s.pVertexBindingDivisors || []) divisors.set(d.binding, d.divisor);
        }
    }
    const depth_bias_values = { constant: rs.depthBiasConstantFactor, clamp: rs.depthBiasClamp, slope: rs.depthBiasSlopeFactor };
    return {
        kind: "graphics",
        view_mask, color_outputs,
        stages: (info.pStages || []).map(s => ({ shader: (ctx.objects.get(s.module) || {}).rid || 0, stage: s.stage, entry: s.pName,
            constants: specialization(s.pSpecializationInfo) })),
        buffers: (vi.pVertexBindingDescriptions || []).map(b => {
            const divisor = b.inputRate ? divisors.get(b.binding) : undefined;
            return { binding: b.binding, stride: b.stride, rate: b.inputRate, divisor };
        }),
        attributes: (vi.pVertexAttributeDescriptions || []).map(a => ({ location: a.location, binding: a.binding, format: a.format, offset: a.offset })),
        topology: ia.topology || 0, restart: !!ia.primitiveRestartEnable,
        cull: rs.cullMode || 0, front: rs.frontFace || 0, polygon: rs.polygonMode || 0, depth_clamp: !!rs.depthClampEnable, provoking_last,
        discard: !dynamic.includes(1000377001) && !!rs.rasterizerDiscardEnable,
        depth_bias: rs.depthBiasEnable ? depth_bias_values : null,
        depth_bias_values,
        samples, sample_mask: ms.pSampleMask ? ms.pSampleMask[0] : 0xFFFFFFFF, alpha_to_coverage: !!ms.alphaToCoverageEnable,
        depth: ds && depth ? { test: use_depth && !!ds.depthTestEnable, write: use_depth && !!ds.depthWriteEnable, compare: ds.depthCompareOp,
            stencil: use_stencil && !!ds.stencilTestEnable, front: stencil(ds.front), back: stencil(ds.back) } : null,
        depth_format: depth ? depth.format : 0,
        targets: formats.map((format, i) => {
            const a = (cb.pAttachments || [])[i] || {};
            return { format, blend: !!a.blendEnable, src_color: a.srcColorBlendFactor, dst_color: a.dstColorBlendFactor, color_op: a.colorBlendOp,
                src_alpha: a.srcAlphaBlendFactor, dst_alpha: a.dstAlphaBlendFactor, alpha_op: a.alphaBlendOp,
                write_mask: a.colorWriteMask === undefined ? 0xF : a.colorWriteMask };
        }),
        blend_constants: cb.blendConstants ? Array.from(cb.blendConstants) : [0, 0, 0, 0],
        dynamic,
        viewport: info.pViewportState && info.pViewportState.pViewports ? info.pViewportState.pViewports[0] : null,
        scissor: info.pViewportState && info.pViewportState.pScissors ? info.pViewportState.pScissors[0] : null,
        set_count: layout.sets.length, push_size: layout.push_size, push_ranges: layout.staged_push_ranges,
    };
}

/** @type {!Object<string, function(!Object, !Object, !Object): ?function(function())>} */
export const PIPELINE_HANDLERS = {
    // Shaders

    "vkCreateShaderModule": function(vk, ctx, a)
    {
        const info = a.pCreateInfo;
        const module = { type: "shader_module", rid: vk.new_rid() };
        const code = info.pCode;
        const bytes = new Uint8Array(code.buffer, code.byteOffset, Math.min(info.codeSize, code.byteLength));
        const device = ctx.objects.get(a.device);
        if(vk.experimental_core14)
        {
            const buffer_pointers = new Set();
            let entry_count = 0;
            for(let at = 5; at < (bytes.length >>> 2);)
            {
                const count = code[at] >>> 16;
                if(!count || at + count > (bytes.length >>> 2)) break;
                const op = code[at] & 0xffff;
                if(op === 15 && ++entry_count > 1) module.multiple_entries = true;
                // Uniform includes legacy BufferBlock. Only a storage
                // buffer can legally be written through these pointers.
                if(op === 32 && (code[at + 2] === 2 || code[at + 2] === 12)) buffer_pointers.add(code[at + 1]);
                if([55, 59, 65, 66, 67, 83].includes(op) && buffer_pointers.has(code[at + 1])) buffer_pointers.add(code[at + 2]);
                if(op === 62 && buffer_pointers.has(code[at + 1])) module.buffer_write = true;
                if(op === 16 && count === 3 && code[at + 2] === 9) module.early_fragment = true;
                if(op === 25 && code[at + 7] === 2) module.storage_image = true;
                if(op === 14 && code[at + 1] === 5348) module.physical = true;
                if(op >= 228 && op <= 242) module.atomic_write = true;
                if(op === 99) // OpImageWrite
                {
                    module.image_write = true;
                }
                if(code[at] === 0x40047 && code[at + 2] === 33 && code[at + 3] >= 150)
                {
                    module.sparse_spirv = true;
                }
                at += count;
            }
        }
        if(device?.experimental_multi_viewport)
            module.viewport_info = viewport_shader_info(code, bytes.length >>> 2);
        let translated = device?.experimental_expect_assume ? lower_expect_assume(bytes) : bytes;
        if((device?.experimental_helper_query || vk.experimental_core14) && queries_helper_invocation(code, bytes.length >>> 2))
        {
            const isolated = vk.experimental_core14 && lower_isolated_helper_input(translated, !!module.atomic_write);
            if(isolated) translated = isolated;
            else module.experimental_helper_query = true;
        }
        if(device?.experimental_serial_compute)
        {
            module.serial_memory_model = spirv_memory_model(translated);
            if(module.serial_memory_model === VULKAN_MEMORY_MODEL)
            {
                const ordinary = lower_parallel_memory_model(translated, device.memory_model_device_scope, device.memory_model_fragment_atomics) ||
                    vk.experimental_core14 && (lower_single_lane_shared(translated) || lower_uniform_shared(translated));
                const groups = !ordinary && vk.experimental_core14 && lower_uniform_shared(translated, true);
                if(ordinary || groups)
                {
                    if(groups) module.replay_compute = module.replay_workgroups = true;
                    translated = ordinary || groups;
                    module.serial_memory_model = GLSL_MEMORY_MODEL;
                }
                else
                {
                    if(device.experimental_stage_ordering)
                    {
                        for(const stage of [1, 16, -1, -16])
                        {
                            const ordered = lower_ordered_stage_memory_model(translated, Math.abs(stage), stage < 0);
                            if(!ordered) continue;
                            module.ordered_memory_stage = stage;
                            translated = ordered;
                            break;
                        }
                        if(!module.ordered_memory_stage)
                        {
                            for(const stage of [1, 16])
                            {
                                const both = lower_bidirectional_stage_memory_model(translated, stage);
                                const code = both || lower_serial_stage_memory_model(translated, stage);
                                if(!code) continue;
                                module.ordered_memory_stage = stage;
                                module.bidirectional_memory_stage = true;
                                module.serialize_memory_stage = !both;
                                if(stage === 16 && !both)
                                {
                                    const depth = depth_replay_mode(code);
                                    module.late_depth_replay = depth === "late";
                                    module.early_depth_replay = depth === "early";
                                }
                                translated = code;
                                break;
                            }
                        }
                    }
                    if(!module.ordered_memory_stage) module.serial_spirv = translated.slice();
                }
            }
        }
        // GLSL450 atomics can carry release/acquire semantics without a fence.
        // The lowering checks for ordered operations and ignores relaxed-only shaders.
        // Physical-address shaders need their descriptor remapping before
        // the renderer can build the replay entry point.
        if(vk.experimental_core14 && !module.replay_compute && module.atomic_write &&
            (spirv_memory_model(translated) === GLSL_MEMORY_MODEL ||
             (module.physical || module.storage_image) && module.serial_spirv))
        {
            const compute = lower_ordered_compute(translated);
            if(compute)
            {
                translated = compute;
                module.replay_compute = true;
                module.serial_memory_model = GLSL_MEMORY_MODEL;
                delete module.serial_spirv;
            }
            else if(!module.physical && device?.experimental_stage_ordering)
            {
                for(const stage of [1, 16])
                {
                    const ordered = lower_serial_stage_memory_model(translated, stage);
                    if(!ordered) continue;
                    module.ordered_memory_stage = stage;
                    module.bidirectional_memory_stage = module.serialize_memory_stage = true;
                    translated = ordered;
                    break;
                }
            }
        }
        if(vk.experimental_core14 && module.ordered_memory_stage && module.experimental_helper_query)
        {
            const isolated = lower_isolated_helper_input(translated, true);
            if(isolated)
            {
                translated = isolated;
                module.experimental_helper_query = false;
            }
        }
        if(device?.experimental_address)
        {
            try
            {
                // Reserve a logical set outside every guest pipeline layout.
                // VX remaps its storage bindings to the available WebGPU sets.
                const address_set = properties(vk.experimental_descriptors).limits.maxBoundDescriptorSets;
                const lowered = lower_address_module(translated, address_set);
                if(lowered)
                {
                    module.address = true;
                    module.address_set = address_set;
                    module.address_spirv = translated.slice();
                    translated = lowered;
                }
                else module.address_companion = translated.slice();
            }
            catch(error)
            {
                a.pShaderModule = 0;
                a.ret = VK_ERROR_FEATURE_NOT_PRESENT;
                a.experimental_pipeline_error = String(error);
                if(vk.debug) vk.debug(a.experimental_pipeline_error);
                return null;
            }
        }
        if(module.sparse_spirv) module.sparse_spirv = translated.slice();
        vk.vx.command(VX.SHADER_CREATE, [module.rid, translated.length], translated);
        ctx.objects.set(a.pShaderModule, module);
        a.ret = VK_SUCCESS;
        return null;
    },
    "vkDestroyShaderModule": function(vk, ctx, a)
    {
        const module = ctx.objects.get(a.shaderModule);
        if(module) vk.vx.command(VX.DESTROY, [module.rid]);
        ctx.objects.delete(a.shaderModule);
        return null;
    },

    // Descriptor set layouts, pipeline layouts

    "vkCreateDescriptorSetLayout": function(vk, ctx, a)
    {
        const bindings = new Map();
        for(const b of a.pCreateInfo.pBindings || [])
        {
            bindings.set(b.binding, { type: b.descriptorType, count: b.descriptorCount, stages: b.stageFlags,
                immutable: b.pImmutableSamplers ? Array.from(b.pImmutableSamplers) : null });
        }
        const layout = { type: "set_layout", bindings };
        if(vk.experimental_core14) layout.slots = compact_bindings(bindings);
        if(vk.experimental_push_descriptor)
        {
            layout.push = !!(a.pCreateInfo.flags & PUSH_DESCRIPTOR_LAYOUT);
            layout.key = layout_key(ctx, a.pCreateInfo, bindings);
        }
        ctx.objects.set(a.pSetLayout, layout);
        a.ret = VK_SUCCESS;
        return null;
    },
    "vkDestroyDescriptorSetLayout": function(vk, ctx, a) { ctx.objects.delete(a.descriptorSetLayout); return null; },
    "vkGetDescriptorSetLayoutSupport": function(vk, ctx, a)
    {
        const bindings = a.pCreateInfo.pBindings || [];
        // Each nonempty inline block counts as one descriptor against this
        // set's capacity. Shader-stage limits apply when it joins a pipeline layout.
        let count = 0;
        for(const binding of bindings)
        {
            count += binding.descriptorType === DESCRIPTOR_INLINE_UNIFORM_BLOCK ?
                Math.min(1, binding.descriptorCount) : binding.descriptorCount;
        }
        const push = a.pCreateInfo.flags & PUSH_DESCRIPTOR_LAYOUT;
        a.pSupport.supported = push ?
            Number(vk.experimental_push_descriptor && count <= MAX_PUSH_DESCRIPTORS &&
                bindings.every(b => b.descriptorType !== UNIFORM_BUFFER_DYNAMIC && b.descriptorType !== STORAGE_BUFFER_DYNAMIC &&
                    b.descriptorType !== DESCRIPTOR_INLINE_UNIFORM_BLOCK)) :
            Number(count <= MAX_PER_SET_DESCRIPTORS);
        return null;
    },
    "vkCreatePipelineLayout": function(vk, ctx, a)
    {
        const info = a.pCreateInfo;
        const ranges = info.pPushConstantRanges || [];
        const push = ranges.reduce((n, r) => Math.max(n, r.offset + r.size), 0);
        const sets = Array.from(info.pSetLayouts || []);
        const layout = { type: "pipeline_layout", sets, push_size: push };
        if(vk.experimental_maintenance6 && ranges.length)
            layout.staged_push_ranges = ranges.map(r => [r.offset, r.size, r.stageFlags]);
        if(vk.experimental_push_descriptor)
        {
            layout.set_layouts = sets.map(id => ctx.objects.get(id));
            layout.push_ranges = JSON.stringify(ranges.map(r => [r.offset, r.size, r.stageFlags]).sort((a, b) =>
                a[0] - b[0] || a[1] - b[1] || a[2] - b[2]));
            layout.independent_sets = !!(info.flags & 2);
        }
        ctx.objects.set(a.pPipelineLayout, layout);
        a.ret = VK_SUCCESS;
        return null;
    },
    "vkDestroyPipelineLayout": function(vk, ctx, a) { ctx.objects.delete(a.pipelineLayout); return null; },

    // Descriptor pools and sets

    "vkCreateDescriptorPool": function(vk, ctx, a)
    {
        ctx.objects.set(a.pDescriptorPool, { type: "descriptor_pool", sets: new Set() });
        a.ret = VK_SUCCESS;
        return null;
    },
    "vkDestroyDescriptorPool": function(vk, ctx, a)
    {
        const pool = ctx.objects.get(a.descriptorPool);
        if(pool) for(const id of pool.sets) ctx.objects.delete(id);
        ctx.objects.delete(a.descriptorPool);
        return null;
    },
    "vkResetDescriptorPool": function(vk, ctx, a)
    {
        const pool = ctx.objects.get(a.descriptorPool);
        if(pool) { for(const id of pool.sets) ctx.objects.delete(id); pool.sets.clear(); }
        a.ret = VK_SUCCESS;
        return null;
    },
    "vkAllocateDescriptorSets": function(vk, ctx, a)
    {
        const info = a.pAllocateInfo;
        const pool = ctx.objects.get(info.descriptorPool);
        (a.pDescriptorSets || []).forEach((id, i) => {
            const layout = ctx.objects.get(info.pSetLayouts[i]) || { bindings: new Map() };
            const set = { type: "descriptor_set", layout, descriptors: new Map(), version: 0 };
            // immutable samplers are there from the start
            for(const [binding, b] of layout.bindings)
            {
                if(b.immutable) b.immutable.forEach((sampler, e) => set.descriptors.set(binding * 1024 + e, { type: b.type, sampler }));
                if(b.type === DESCRIPTOR_INLINE_UNIFORM_BLOCK && b.count && b.count <= MAX_INLINE_UNIFORM_BLOCK_SIZE)
                    set.descriptors.set(binding * 1024, { type: b.type, bytes: new Uint8Array(b.count) });
            }
            ctx.objects.set(id, set);
            if(pool) pool.sets.add(id);
        });
        a.ret = VK_SUCCESS;
        return null;
    },
    "vkFreeDescriptorSets": function(vk, ctx, a)
    {
        const pool = ctx.objects.get(a.descriptorPool);
        for(const id of a.pDescriptorSets || []) { ctx.objects.delete(id); if(pool) pool.sets.delete(id); }
        a.ret = VK_SUCCESS;
        return null;
    },
    "vkUpdateDescriptorSets": function(vk, ctx, a)
    {
        for(const w of a.pDescriptorWrites || [])
        {
            const set = ctx.objects.get(w.dstSet);
            if(set) write_descriptor(set, w);
        }
        for(const c of a.pDescriptorCopies || [])
        {
            const src = ctx.objects.get(c.srcSet), dst = ctx.objects.get(c.dstSet);
            if(!src || !dst) continue;
            dst.version++;
            if(src.layout.bindings.get(c.srcBinding)?.type === DESCRIPTOR_INLINE_UNIFORM_BLOCK)
            {
                const source = inline_ranges(src, c.srcBinding, c.srcArrayElement, c.descriptorCount);
                const bytes = new Uint8Array(source.reduce((n, range) => n + range.length, 0));
                let offset = 0;
                for(const range of source)
                {
                    bytes.set(range, offset);
                    offset += range.length;
                }
                write_inline(inline_ranges(dst, c.dstBinding, c.dstArrayElement, c.descriptorCount), bytes);
                continue;
            }
            const source = descriptor_cursor(src, c.srcBinding, c.srcArrayElement);
            const target = descriptor_cursor(dst, c.dstBinding, c.dstArrayElement);
            for(let i = 0; i < c.descriptorCount; i++)
            {
                const from = next_descriptor(source), to = next_descriptor(target);
                if(from === undefined || to === undefined) break;
                const d = src.descriptors.get(from);
                if(!d) dst.descriptors.delete(to);
                else
                {
                    const copy = { ...d };
                    if(target.layout.immutable) copy.sampler = target.layout.immutable[target.element - 1];
                    dst.descriptors.set(to, copy);
                }
            }
        }
        return null;
    },

    // Render passes, framebuffers

    "vkCreateRenderPass": function(vk, ctx, a)
    {
        ctx.objects.set(a.pRenderPass, render_pass(a.pCreateInfo, false));
        a.ret = VK_SUCCESS;
        return null;
    },
    "vkCreateRenderPass2": function(vk, ctx, a)
    {
        ctx.objects.set(a.pRenderPass, render_pass(a.pCreateInfo, true));
        a.ret = VK_SUCCESS;
        return null;
    },
    "vkDestroyRenderPass": function(vk, ctx, a) { ctx.objects.delete(a.renderPass); return null; },
    "vkGetRenderAreaGranularity": render_area_granularity,
    "vkGetRenderingAreaGranularity": render_area_granularity,
    "vkCreateFramebuffer": function(vk, ctx, a)
    {
        const info = a.pCreateInfo;
        // IMAGELESS_BIT supplies the actual views separately for each render pass instance.
        ctx.objects.set(a.pFramebuffer, { type: "framebuffer", imageless: !!(info.flags & 1),
            attachments: info.flags & 1 ? [] : Array.from(info.pAttachments || []),
            width: info.width, height: info.height, layers: info.layers });
        a.ret = VK_SUCCESS;
        return null;
    },
    "vkDestroyFramebuffer": function(vk, ctx, a) { ctx.objects.delete(a.framebuffer); return null; },

    // Pipelines

    "vkCreateGraphicsPipelines": function(vk, ctx, a)
    {
        const attempts = pipeline_attempts(a);
        const device = ctx.objects.get(a.device);
        const geometry = info => (info.pStages || []).some(stage => stage.stage === 8);
        const routed = new Map();
        const ordered = new Map();
        for(const { info } of attempts)
        {
            const stages = info.pStages || [];
            const phase = stage => ctx.objects.get(stage.module)?.ordered_memory_stage;
            if(!stages.some(phase)) continue;
            const topology = info.pInputAssemblyState;
            const discard = !!info.pRasterizationState?.rasterizerDiscardEnable;
            const vertex_only = discard && stages.length === 1 && stages[0].stage === 1;
            const reverse = !vertex_only && stages.some(stage => phase(stage) < 0 || ctx.objects.get(stage.module)?.bidirectional_memory_stage);
            const desc = graphics_pipeline(ctx, info, !!device?.experimental_rendering_local_read, !!device?.vertex_divisor);
            const fragment = stages.find(stage => stage.stage === 16);
            const fragment_module = ctx.objects.get(fragment?.module);
            const capture_vertex = !!phase(stages.find(stage => stage.stage === 1) || {});
            let rendering = info.pNext;
            while(rendering && rendering.sType !== STYPE_PIPELINE_RENDERING_CREATE_INFO) rendering = rendering.pNext;
            const replay_format = desc.depth_format === 126 ? !desc.depth?.stencil :
                desc.depth_format === 127 ? !desc.depth?.test : desc.depth_format === 129 &&
                    (!rendering || (!desc.depth?.test || rendering.depthAttachmentFormat === 129) &&
                        (!desc.depth?.stencil || rendering.stencilAttachmentFormat === 129));
            const depth_replay = replay_format && desc.depth &&
                !desc.depth_bias && !desc.depth_clamp && !info.pDepthStencilState?.depthBoundsTestEnable &&
                (fragment_module?.late_depth_replay || fragment_module?.early_depth_replay) &&
                desc.targets.filter(target => target.format).length === 1 &&
                desc.dynamic.every(state => [0, 1, 4, 6, 7, 8, 1000267002, 1000267003, 1000267004, 1000377004].includes(state));
            const color_replay = vk.experimental_core14 && !discard && fragment_module?.serialize_memory_stage &&
                [0, 1, 2, 3, 4, 5].includes(topology?.topology) && desc.targets.some(target => target.format) &&
                (!desc.depth_format || depth_replay) && !desc.view_mask && !desc.alpha_to_coverage;
            const replay = vk.experimental_core14 && !vertex_only && !discard && fragment_module?.serialize_memory_stage &&
                !desc.targets.some(target => target.format) && !desc.depth_format && !desc.view_mask;
            if(vk.experimental_core14 && desc.depth_format && fragment_module?.serialize_memory_stage && !color_replay)
            {
                a.pPipelines?.fill(0);
                a.ret = VK_ERROR_FEATURE_NOT_PRESENT;
                a.experimental_pipeline_error = "ordered attachment tests require D32, S8 or D24S8 with one color attachment";
                return null;
            }
            const connected = [2, 4, 5].includes(topology?.topology);
            if(!device?.experimental_stage_ordering || !vertex_only && stages.length !== 2 ||
                stages.some(stage => phase(stage) && Math.abs(phase(stage)) !== stage.stage) ||
                !stages.some(stage => stage.stage === 1) || !vertex_only && !stages.some(stage => stage.stage === 16) ||
                ![0, 1, 2, 3, 4, 5].includes(topology?.topology) ||
                topology.primitiveRestartEnable && !connected ||
                discard && !vertex_only || info.pRasterizationState?.polygonMode ||
                ![1, 4].includes(info.pMultisampleState?.rasterizationSamples || 1) ||
                fragment_module?.serialize_memory_stage && desc.alpha_to_coverage)
            {
                a.pPipelines?.fill(0);
                a.ret = VK_ERROR_FEATURE_NOT_PRESENT;
                a.experimental_pipeline_error = "unsupported ordered graphics Vulkan memory model pipeline";
                return null;
            }
            const serial = stages.filter(stage => ctx.objects.get(stage.module)?.serialize_memory_stage)
                .reduce((mask, stage) => mask | stage.stage, 0);
            ordered.set(info, { reverse, replay, colorReplay: color_replay, depthReplay: depth_replay, earlyDepth: fragment_module?.early_depth_replay,
                captureVertex: capture_vertex, serial: vertex_only ? 1 : serial });
        }
        for(const { info } of attempts)
        {
            const stages = info.pStages || [];
            const shader = stage => ctx.objects.get(stage?.module)?.viewport_info;
            const viewport_stages = stages.filter(stage => shader(stage)?.viewport_index);
            // A counted dynamic viewport still selects slot zero unless the
            // shader routes primitives to another viewport.
            if(!viewport_stages.length &&
                !(info.pViewportState?.viewportCount > 1 || info.pViewportState?.scissorCount > 1)) continue;
            const regions = static_viewport_regions(info.pViewportState);
            const desc = graphics_pipeline(ctx, info, !!device?.experimental_rendering_local_read, !!device?.vertex_divisor);
            if(!device?.experimental_multi_viewport || !regions || viewport_stages.length !== 1 || viewport_stages[0].stage !== 8 ||
                stages.length !== 3 || !shader(stages.find(stage => stage.stage === 16))?.independent_fragment ||
                desc.dynamic.length || desc.view_mask || desc.depth_format || desc.depth_clamp || desc.polygon || desc.discard ||
                desc.samples !== 1 || info.pMultisampleState?.sampleShadingEnable || desc.alpha_to_coverage ||
                desc.targets.length !== 1 || !desc.targets[0].format)
            {
                a.pPipelines?.fill(0);
                a.ret = VK_ERROR_FEATURE_NOT_PRESENT;
                return null;
            }
            desc.experimental_viewports = regions;
            desc.viewport = desc.scissor = null;
            routed.set(info, desc);
        }
        if(attempts.some(({ info }) => {
            const raster = info.pRasterizationState;
            if(!raster?.polygonMode) return false;
            const line = raster.pNext;
            return !device?.experimental_non_solid || ![1, 2].includes(raster.polygonMode) || raster.lineWidth !== 1 ||
                info.pViewportState?.viewportCount > 1 || info.pViewportState?.scissorCount > 1 ||
                (line && (line.sType !== STYPE_LINE_RASTERIZATION_STATE || line.pNext || line.lineRasterizationMode || line.stippledLineEnable));
        }))
        {
            a.pPipelines?.fill(0);
            a.ret = VK_ERROR_FEATURE_NOT_PRESENT;
            return null;
        }
        if(attempts.some(({ info }) => geometry(info) && (!device?.experimental_geometry ||
            ![0, 1, 3, 6, 8].includes(info.pInputAssemblyState?.topology) ||
            info.pInputAssemblyState.primitiveRestartEnable || info.pRasterizationState?.polygonMode ||
            info.pDynamicState?.pDynamicStates?.includes(1000267002))))
        {
            a.pPipelines?.fill(0);
            a.ret = VK_ERROR_FEATURE_NOT_PRESENT;
            return null;
        }
        if(attempts.some(({ info }) => info.pMultisampleState?.sampleShadingEnable && (!device?.sample_rate_shading ||
            ![1, 4].includes(info.pMultisampleState.rasterizationSamples))))
        {
            a.pPipelines?.fill(0);
            a.ret = VK_ERROR_FEATURE_NOT_PRESENT;
            return null;
        }
        if(attempts.some(({ info }) => (info.pStages || []).some(s => ctx.objects.get(s.module)?.serial_spirv)))
        {
            a.pPipelines?.fill(0);
            a.ret = VK_ERROR_FEATURE_NOT_PRESENT;
            a.experimental_pipeline_error = "unsupported graphics Vulkan memory model operations";
            return null;
        }
        for(const { info, i } of attempts)
        {
            const id = a.pPipelines[i];
            const pipeline = { type: "pipeline", rid: vk.new_rid(), bind_point: 0, layout: info.layout };
            const desc = routed.get(info) || graphics_pipeline(ctx, info, !!device?.experimental_rendering_local_read, !!device?.vertex_divisor);
            if(vk.experimental_core14) desc.singleton_subgroups = true;
            if(ordered.has(info))
            {
                desc.experimental_stage_ordering = true;
                const { reverse, replay, colorReplay: color_replay, depthReplay: depth_replay, earlyDepth: early_depth, captureVertex: capture_vertex, serial } = ordered.get(info);
                if(color_replay) desc.experimental_fragment_color_replay = true;
                if(color_replay && depth_replay)
                {
                    if(early_depth) desc.experimental_early_depth_replay = true;
                    else desc.experimental_late_depth_replay = true;
                }
                if(replay)
                {
                    desc.experimental_fragment_replay = true;
                    if(capture_vertex) desc.experimental_capture_ordered_vertex = true;
                }
                if(reverse) desc.experimental_reverse_stage_ordering = true;
                if(serial) desc.experimental_serial_graphics_stages = serial;
            }
            if(device?.bresenham_lines)
            {
                for(let s = info.pRasterizationState?.pNext; s; s = s.pNext)
                {
                    if(s.sType === STYPE_LINE_RASTERIZATION_STATE && s.lineRasterizationMode === 2)
                        desc.bresenham_line = true;
                }
            }
            if(geometry(info)) desc.experimental_geometry = true;
            if((device?.experimental_helper_query || vk.experimental_core14) && (info.pStages || []).some(s =>
                s.stage === 16 && ctx.objects.get(s.module)?.experimental_helper_query))
                desc.experimental_helper_query = true;
            if(device?.experimental_cull_distances) desc.experimental_cull_distances = true;
            if(desc.polygon && device?.experimental_non_solid) desc.experimental_non_solid = true;
            // Static discard still executes vertex image writes. Use capture
            // after descriptor specialization, without expanding point sprites.
            const vertex_discard = vk.experimental_core14 && desc.discard &&
                desc.stages.length === 1 && desc.stages[0].stage === 1;
            if(!vertex_discard && device?.experimental_large_points && (desc.topology === 0 || desc.polygon === 2))
            {
                desc.experimental_large_points = true;
                if(vk.experimental_wide_points) desc.max_point_size = 256;
            }
            if(info.pMultisampleState?.sampleShadingEnable && desc.samples === 4) desc.sample_shading = true;
            if(device?.experimental_null_descriptor) desc.null_descriptors = true;
            if(vk.experimental_texel_buffers) desc.texel_buffers = true;
            apply_pipeline_robustness(desc, device, info, info.pStages || []);
            const modules = (info.pStages || []).map(stage => ctx.objects.get(stage.module));
            if(modules.some(module => module?.multiple_entries)) desc.multiple_entries = true;
            // EarlyFragmentTests gates storage writes even with the GLSL memory model.
            if(vk.experimental_core14 && !ordered.has(info) && desc.depth_format && desc.depth &&
                (desc.depth.test || desc.depth.stencil) && desc.topology === 3 && desc.samples === 1 &&
                desc.targets.some(t => t.format) && info.pStages.some((stage, i) =>
                    stage.stage === 16 && modules[i]?.early_fragment && modules[i]?.atomic_write))
            {
                desc.experimental_stage_ordering = true;
                desc.experimental_fragment_color_replay = true;
                desc.experimental_early_depth_replay = true;
                desc.experimental_reverse_stage_ordering = true;
            }
            // WebGPU disallows storage image writes in a vertex entry point.
            // Execute them during capture even when a fragment stage follows.
            if(vk.experimental_core14 && info.pStages.some((stage, i) => stage.stage === 1 &&
                (modules[i]?.image_write || modules[i]?.atomic_write ||
                    modules[i]?.buffer_write && !modules[i]?.multiple_entries && !modules[i]?.address)))
                desc.experimental_stage_ordering = true;
            const physical = modules.find(module => module?.address);
            if(physical)
            {
                pipeline.address_device = device;
                pipeline.address_set = physical.address_set;
                desc.address_bindings = true;
                if(desc.discard && desc.stages.length === 1 && desc.stages[0].stage === 1)
                    desc.experimental_stage_ordering = true;
                pipeline.address_stages = modules.map(module => ({
                    address: !!module?.address, bytes: remap_shader(module?.address_spirv || module?.address_companion, ctx.objects.get(info.layout)),
                }));
                desc.set_count = pipeline.address_set + 1;
                pipeline.address_desc = desc;
            }
            // Physical-pointer layouts depend on which descriptors alias
            // live allocations. Compile the actual variant at first use.
            if(pipeline.address_device && vk.experimental_core14) pipeline.address_deferred = true;
            else emit_pipeline(vk, pipeline, desc, modules, ctx.objects.get(info.layout));
            ctx.objects.set(id, pipeline);
        }
        return null;
    },
    "vkCreateComputePipelines": function(vk, ctx, a)
    {
        const attempts = pipeline_attempts(a);
        const infos = attempts.map(({ info }) => info);
        let serial;
        try
        {
            for(const info of infos)
            {
                for(let req = info.stage.pNext; req; req = req.pNext)
                {
                    if(req.sType === STYPE.REQUIRED_SUBGROUP_SIZE && req.requiredSubgroupSize !== 1)
                        throw new Error("only compute subgroups of size one are supported");
                }
                const shader = ctx.objects.get(info.stage.module);
                if(shader?.address && ctx.objects.get(info.layout)?.sets.length > (shader.address_set ?? LEGACY_ADDRESS_SET))
                    throw new Error("experimental buffer address layout overlaps the reserved descriptor set");
            }
            const experimental = ctx.objects.get(a.device)?.experimental_serial_compute === true;
            serial = experimental ? infos.map(info => {
                const s = info.stage;
                const shader = ctx.objects.get(s.module);
                if(shader?.type === "shader_module" && (shader.serial_memory_model === GLSL_MEMORY_MODEL || shader.address)) return null;
                if(shader?.type !== "shader_module" || !shader.serial_spirv)
                    throw new Error("experimental serial compute requires a shader module with a known memory model");
                const layout = ctx.objects.get(info.layout);
                if(s.stage !== 32 || !layout) throw new Error("unsupported serial compute pipeline layout or stage");
                return prepare_serial_compute(remap_shader(shader.serial_spirv, layout), s.pName, specialization(s.pSpecializationInfo), layout.sets.length);
            }) : [];
        }
        catch(error)
        {
            a.experimental_pipeline_error = String(error);
            if(vk.debug) vk.debug(a.experimental_pipeline_error);
            a.pPipelines?.fill(0);
            a.ret = VK_ERROR_FEATURE_NOT_PRESENT;
            return null;
        }
        attempts.forEach(({ info, i }, index) => {
            const id = a.pPipelines[i];
            const layout = ctx.objects.get(info.layout) || { sets: [], push_size: 0 };
            const pipeline = { type: "pipeline", rid: vk.new_rid(), bind_point: 1, layout: info.layout };
            const s = info.stage;
            const shader = ctx.objects.get(s.module);
            if(shader?.address)
            {
                pipeline.address_device = ctx.objects.get(a.device);
                pipeline.address_set = shader.address_set ?? LEGACY_ADDRESS_SET;
            }
            const desc = { kind: "compute", singleton_subgroups: !serial[index],
                stages: [{ shader: shader?.rid || 0, stage: s.stage, entry: s.pName, constants: specialization(s.pSpecializationInfo) }],
                ...(ctx.objects.get(a.device)?.experimental_null_descriptor ? { null_descriptors: true } : {}),
                ...(vk.experimental_texel_buffers ? { texel_buffers: true } : {}),
                ...(serial[index] ? { experimental_serial_compute: serial[index] } : {}),
                ...(shader?.replay_compute ? { replay_compute: true, replay_workgroups: !!shader.replay_workgroups } : {}),
                set_count: pipeline.address_device ? pipeline.address_set + 1 : layout.sets.length, push_size: layout.push_size,
                push_ranges: layout.staged_push_ranges };
            if(shader?.multiple_entries) desc.multiple_entries = true;
            apply_pipeline_robustness(desc, ctx.objects.get(a.device), info, [s]);
            if(pipeline.address_device)
            {
                pipeline.address_spirv = remap_shader(shader.address_spirv, layout);
                pipeline.address_desc = desc;
            }
            // Physical-pointer layouts depend on which descriptors alias
            // live allocations. Compile the actual variant at first use.
            if(pipeline.address_device && vk.experimental_core14) pipeline.address_deferred = true;
            else emit_pipeline(vk, pipeline, desc, [shader], layout);
            ctx.objects.set(id, pipeline);
        });
        return null;
    },
    "vkDestroyPipeline": function(vk, ctx, a)
    {
        const pipeline = ctx.objects.get(a.pipeline);
        if(pipeline?.cached)
        {
            ctx.objects.delete(a.pipeline);
            release_cached_pipeline(vk, ctx, pipeline.rid);
            return null;
        }
        if(pipeline)
        {
            for(const variant of pipeline.address_variants?.values() || []) vk.vx.command(VX.DESTROY, [variant]);
            if(!pipeline.address_deferred) vk.vx.command(VX.DESTROY, [pipeline.rid]);
        }
        ctx.objects.delete(a.pipeline);
        return null;
    },
    "vkCreatePipelineCache": function(vk, ctx, a)
    {
        ctx.objects.set(a.pPipelineCache, { type: "pipeline_cache" });
        a.ret = VK_SUCCESS;
        return null;
    },
    "vkDestroyPipelineCache": function(vk, ctx, a)
    {
        const entries = ctx.objects.get(a.pipelineCache)?.entries;
        ctx.objects.delete(a.pipelineCache);
        if(entries) for(const entry of entries.values()) release_cached_pipeline(vk, ctx, entry.rid);
        return null;
    },
    "vkGetPipelineCacheData": function(vk, ctx, a)
    {
        // (nothing kept: an empty cache's header is still the app's to read; none)
        a.pDataSize = 0;
        a.ret = VK_SUCCESS;
        return null;
    },
    "vkMergePipelineCaches": function(vk, ctx, a) { a.ret = VK_SUCCESS; return null; },
};
