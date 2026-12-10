// The Venus device's shaders, pipelines, descriptor sets, render passes and
// framebuffers (venus_vk.js runs them). Shader modules go to the renderer
// as SPIR-V (it translates them with naga); pipelines as a description of
// their state, which the renderer turns into WebGPU pipelines; descriptor
// sets stay here and are sent, resolved, when a submission binds them.

import { VX } from "../renderer_protocol.js";
import { VK_SUCCESS, VK_ERROR_FEATURE_NOT_PRESENT, VK_ERROR_OUT_OF_HOST_MEMORY, REMAINING, out_array, properties, STYPE,
    DESCRIPTOR_INLINE_UNIFORM_BLOCK, MAX_INLINE_UNIFORM_BLOCK_SIZE, MAX_PER_SET_DESCRIPTORS,
    EXPERIMENTAL_MAX_VIEWPORTS } from "./venus_device_info.js";
import { LEGACY_ADDRESS_SET, lower_address_module } from "./venus_address.js";
import { GLSL_MEMORY_MODEL, VULKAN_MEMORY_MODEL, lower_parallel_memory_model, prepare_serial_compute,
    spirv_memory_model } from "./venus_serial_compute.js";

const PIPELINE_COMPILE_REQUIRED = 1000297000;
const PIPELINE_FAIL_ON_COMPILE = 0x100, PIPELINE_EARLY_RETURN = 0x200;

function pipeline_attempts(a)
{
    let stop = false;
    a.ret = VK_SUCCESS;
    return (a.pCreateInfos || []).flatMap((info, i) => {
        // VX has no reusable Vulkan pipeline cache. Even an identical
        // pipeline can require WebGPU compilation in the current context.
        if(!stop && !(info.flags & PIPELINE_FAIL_ON_COMPILE)) return [{ info, i }];
        a.pPipelines[i] = 0;
        if(!stop) a.ret = PIPELINE_COMPILE_REQUIRED;
        stop = stop || !!(info.flags & PIPELINE_EARLY_RETURN);
        return [];
    });
}

const STYPE_RENDER_PASS_MULTIVIEW = 1000053000;
const STYPE_PIPELINE_RENDERING_CREATE_INFO = 1000044002;
// VkPipelineRasterizationProvokingVertexStateCreateInfoEXT
const STYPE_PROVOKING_VERTEX_STATE = 1000254001;
const STYPE_LINE_RASTERIZATION_STATE = 1000259001;
// VkSubpassDescriptionDepthStencilResolve
const STYPE_DEPTH_STENCIL_RESOLVE = 1000199001;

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
        const { x, y, width, height, minDepth, maxDepth } = state.pViewports[i];
        const { offset: { x: sx, y: sy }, extent: { width: sw, height: sh } } = state.pScissors[i];
        if(![x, y, width, height, sx, sy, sw, sh].every(Number.isSafeInteger) ||
            ![minDepth, maxDepth].every(Number.isFinite) || minDepth < 0 || minDepth > maxDepth || maxDepth > 1 ||
            x < 0 || y < 0 || width <= 0 || height <= 0 || sw <= 0 || sh <= 0 ||
            sx < x || sy < y || sx + sw > x + width || sy + sh > y + height ||
            regions.some(({ scissor: [ox, oy, ow, oh] }) => sx < ox + ow && ox < sx + sw && sy < oy + oh && oy < sy + sh)) return null;
        regions.push({ viewport: [x, y, width, height, minDepth, maxDepth], scissor: [sx, sy, sw, sh] });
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

/**
 * A graphics pipeline's state, as the renderer wants it
 * @param {!Object} ctx
 * @param {!Object} info VkGraphicsPipelineCreateInfo
 */
function graphics_pipeline(ctx, info)
{
    const pass = ctx.objects.get(info.renderPass);
    const subpass = pass && pass.subpasses[info.subpass] || { colors: [], depth: null };
    const layout = ctx.objects.get(info.layout) || { sets: [], push_size: 0 };
    const vi = info.pVertexInputState || {}, ia = info.pInputAssemblyState || {}, rs = info.pRasterizationState || {};
    const ms = info.pMultisampleState || {}, ds = info.pDepthStencilState, cb = info.pColorBlendState || {};
    let formats, depth, samples, view_mask;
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
        const depth_format = rendering ? rendering.depthAttachmentFormat || rendering.stencilAttachmentFormat : 0;
        depth = depth_format ? { format: depth_format } : null;
        samples = ms.rasterizationSamples || 1;
    }
    // VK_EXT_provoking_vertex: the last vertex of a primitive (GL's) for flat varyings
    let provoking_last = false;
    for(let s = rs.pNext; s; s = s.pNext) if(s.sType === STYPE_PROVOKING_VERTEX_STATE) provoking_last = s.provokingVertexMode === 1;
    const stencil = s => s && { fail: s.failOp, pass: s.passOp, depth_fail: s.depthFailOp, compare: s.compareOp,
        read_mask: s.compareMask, write_mask: s.writeMask, reference: s.reference };
    const dynamic = Array.from(info.pDynamicState?.pDynamicStates || []);
    const depth_bias_values = { constant: rs.depthBiasConstantFactor, clamp: rs.depthBiasClamp, slope: rs.depthBiasSlopeFactor };
    return {
        kind: "graphics",
        view_mask,
        stages: (info.pStages || []).map(s => ({ shader: (ctx.objects.get(s.module) || {}).rid || 0, stage: s.stage, entry: s.pName,
            constants: specialization(s.pSpecializationInfo) })),
        buffers: (vi.pVertexBindingDescriptions || []).map(b => ({ binding: b.binding, stride: b.stride, rate: b.inputRate })),
        attributes: (vi.pVertexAttributeDescriptions || []).map(a => ({ location: a.location, binding: a.binding, format: a.format, offset: a.offset })),
        topology: ia.topology || 0, restart: !!ia.primitiveRestartEnable,
        cull: rs.cullMode || 0, front: rs.frontFace || 0, polygon: rs.polygonMode || 0, depth_clamp: !!rs.depthClampEnable, provoking_last,
        discard: !dynamic.includes(1000377001) && !!rs.rasterizerDiscardEnable,
        depth_bias: rs.depthBiasEnable ? depth_bias_values : null,
        depth_bias_values,
        samples, sample_mask: ms.pSampleMask ? ms.pSampleMask[0] : 0xFFFFFFFF, alpha_to_coverage: !!ms.alphaToCoverageEnable,
        depth: ds && depth ? { test: !!ds.depthTestEnable, write: !!ds.depthWriteEnable, compare: ds.depthCompareOp,
            stencil: !!ds.stencilTestEnable, front: stencil(ds.front), back: stencil(ds.back) } : null,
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
        set_count: layout.sets.length, push_size: layout.push_size,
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
        if(device?.experimental_helper_query && queries_helper_invocation(code, bytes.length >>> 2))
            module.experimental_helper_query = true;
        if(device?.experimental_multi_viewport)
            module.viewport_info = viewport_shader_info(code, bytes.length >>> 2);
        let translated = bytes;
        if(device?.experimental_serial_compute)
        {
            module.serial_memory_model = spirv_memory_model(bytes);
            if(module.serial_memory_model === VULKAN_MEMORY_MODEL)
            {
                const ordinary = lower_parallel_memory_model(bytes, device.memory_model_device_scope, device.memory_model_fragment_atomics);
                if(ordinary)
                {
                    translated = ordinary;
                    module.serial_memory_model = GLSL_MEMORY_MODEL;
                }
                else module.serial_spirv = bytes.slice();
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
            }
            catch(error)
            {
                a.pShaderModule = 0;
                a.ret = VK_ERROR_FEATURE_NOT_PRESENT;
                a.experimental_pipeline_error = String(error);
                return null;
            }
        }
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
        ctx.objects.set(a.pSetLayout, { type: "set_layout", bindings });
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
        a.pSupport.supported = count <= MAX_PER_SET_DESCRIPTORS ? 1 : 0;
        return null;
    },
    "vkCreatePipelineLayout": function(vk, ctx, a)
    {
        const info = a.pCreateInfo;
        const push = (info.pPushConstantRanges || []).reduce((n, r) => Math.max(n, r.offset + r.size), 0);
        ctx.objects.set(a.pPipelineLayout, { type: "pipeline_layout", sets: Array.from(info.pSetLayouts || []), push_size: push });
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
            if(!set) continue;
            set.version++;
            if(w.descriptorType === DESCRIPTOR_INLINE_UNIFORM_BLOCK)
            {
                let data = w.pNext;
                while(data && data.sType !== STYPE.WRITE_DESCRIPTOR_SET_INLINE_UNIFORM_BLOCK) data = data.pNext;
                if(data?.pData) write_inline(inline_ranges(set, w.dstBinding, w.dstArrayElement, w.descriptorCount), data.pData);
                continue;
            }
            // (a write past a binding's count goes on into the next binding)
            let binding = w.dstBinding, element = w.dstArrayElement;
            for(let i = 0; i < w.descriptorCount; i++)
            {
                const b = set.layout.bindings.get(binding);
                if(b && element >= b.count) { binding++; element = 0; }
                const d = { type: w.descriptorType };
                if(w.pImageInfo && w.pImageInfo[i])
                {
                    d.view = w.pImageInfo[i].imageView;
                    d.sampler = w.pImageInfo[i].sampler;
                    const lb = set.layout.bindings.get(binding);
                    if(lb && lb.immutable) d.sampler = lb.immutable[element];
                }
                if(w.pBufferInfo && w.pBufferInfo[i]) { d.buffer = w.pBufferInfo[i].buffer; d.offset = w.pBufferInfo[i].offset; d.range = w.pBufferInfo[i].range; }
                if(w.pTexelBufferView && w.pTexelBufferView[i]) d.texel = w.pTexelBufferView[i];
                set.descriptors.set(binding * 1024 + element, d);
                element++;
            }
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
            for(let i = 0; i < c.descriptorCount; i++)
            {
                const d = src.descriptors.get(c.srcBinding * 1024 + c.srcArrayElement + i);
                if(d) dst.descriptors.set(c.dstBinding * 1024 + c.dstArrayElement + i, Object.assign({}, d));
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
    "vkGetRenderAreaGranularity": function(vk, ctx, a)
    {
        a.pGranularity = { width: 1, height: 1 };
        return null;
    },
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
            const desc = graphics_pipeline(ctx, info);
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
            const desc = routed.get(info) || graphics_pipeline(ctx, info);
            if(geometry(info)) desc.experimental_geometry = true;
            if(device?.experimental_helper_query && (info.pStages || []).some(s =>
                s.stage === 16 && ctx.objects.get(s.module)?.experimental_helper_query))
                desc.experimental_helper_query = true;
            if(device?.experimental_cull_distances) desc.experimental_cull_distances = true;
            if(desc.polygon && device?.experimental_non_solid) desc.experimental_non_solid = true;
            if(device?.experimental_large_points && (desc.topology === 0 || desc.polygon === 2)) desc.experimental_large_points = true;
            if(info.pMultisampleState?.sampleShadingEnable && desc.samples === 4) desc.sample_shading = true;
            if(device?.experimental_null_descriptor) desc.null_descriptors = true;
            if(device?.robust_buffers) desc.robust_fixed_buffers = true;
            if(device?.robust_images) desc.robust_images = true;
            vk.vx.command(VX.PIPELINE_CREATE, [pipeline.rid], json_bytes(desc));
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
                    throw new Error("experimental serial compute requires a separately created shader module with a known memory model");
                const layout = ctx.objects.get(info.layout);
                if(s.stage !== 32 || !layout) throw new Error("unsupported serial compute pipeline layout or stage");
                return prepare_serial_compute(shader.serial_spirv, s.pName, specialization(s.pSpecializationInfo), layout.sets.length);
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
                ...(ctx.objects.get(a.device)?.robust_buffers ? { robust_fixed_buffers: true } : {}),
                ...(ctx.objects.get(a.device)?.robust_images ? { robust_images: true } : {}),
                ...(serial[index] ? { experimental_serial_compute: serial[index] } : {}),
                set_count: pipeline.address_device ? pipeline.address_set + 1 : layout.sets.length, push_size: layout.push_size };
            if(pipeline.address_device)
            {
                pipeline.address_spirv = shader.address_spirv;
                pipeline.address_desc = desc;
            }
            vk.vx.command(VX.PIPELINE_CREATE, [pipeline.rid], json_bytes(desc));
            ctx.objects.set(id, pipeline);
        });
        return null;
    },
    "vkDestroyPipeline": function(vk, ctx, a)
    {
        const pipeline = ctx.objects.get(a.pipeline);
        if(pipeline)
        {
            for(const variant of pipeline.address_variants?.values() || []) vk.vx.command(VX.DESTROY, [variant]);
            vk.vx.command(VX.DESTROY, [pipeline.rid]);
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
    "vkDestroyPipelineCache": function(vk, ctx, a) { ctx.objects.delete(a.pipelineCache); return null; },
    "vkGetPipelineCacheData": function(vk, ctx, a)
    {
        // (nothing kept: an empty cache's header is still the app's to read; none)
        a.pDataSize = 0;
        a.ret = VK_SUCCESS;
        return null;
    },
    "vkMergePipelineCaches": function(vk, ctx, a) { a.ret = VK_SUCCESS; return null; },
};
