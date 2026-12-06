import "../../../src/browser/glbridge/vx/vx_executor.js";
import { create_glslang, compile_glslang, STAGE } from "../../../src/gles/glslang.js";
import { GXWriter, VX, VX_MAGIC } from "../../../src/graphics_adapters/renderer_protocol.js";
import { FORMATS } from "../../../src/graphics_adapters/virtio_gpu/venus_device_info.js";
import { PIPELINE_HANDLERS } from "../../../src/graphics_adapters/virtio_gpu/venus_vk_pipeline.js";
import { translate } from "../../../src/graphics_adapters/virtio_gpu/venus_vk_commands.js";

const uniform = 6, storageBuffer = 7, uniformDynamic = 8, storageDynamic = 9, combined = 1;
const fragment = 16, vertex = 1, attachmentFormat = 107;
const width = 8, height = 2, stride = 256;
const counts = [2, 2, 2, 2, 2, 2, 3];
const uniformRange = 65536, lastUniformWord = uniformRange - 16;
const uniformSlots = counts.flatMap((count, set) => Array.from({ length: count }, (_, i) =>
    ({ set, binding: i * 3, type: set === 6 ? uniformDynamic : uniform })));
const storage = Array.from({ length: 8 }, (_, i) => ({
    set: i % 4, binding: 11 + 4 * (i >> 2), type: i < 4 ? storageDynamic : storageBuffer,
}));
const sampleSlot = { set: 6, binding: 10, type: combined };
const push = Array.from({ length: 64 }, (_, i) => 0x71bc0000 + i);
const newTail = 0x92cd1234;

export async function compileSpirv(shaders, check)
{
    const response = await fetch(new URL("../../../bios/glslang.wasm", import.meta.url));
    check(response.ok, "glslang module was unavailable");
    const glslang = await create_glslang(await compile_glslang(await response.arrayBuffer()));
    const result = glslang.program_spirv(shaders);
    check(result.ok, result.log);
    return result.modules;
}

function descriptorLayout(compact, large)
{
    const position = d => compact ? { ...d, set: d.set % 4, binding: d.binding + 24 * Math.floor(d.set / 4) } : d;
    const uniforms = uniformSlots.map((d, i) => ({ ...position(d), wide: large === "all" || large === "one" && i === 12 }));
    return { uniforms, sample: position(sampleSlot), setCount: compact ? 4 : counts.length, highSet: position(sampleSlot).set };
}

async function stages({ uniforms, sample }, check)
{
    const ubo = (d, i) => `layout(std140, set=${d.set}, binding=${d.binding}) uniform Block${i} {
        uvec4 value;
        ${d.wide ? "uvec4 padding[4095];" : ""}
    } u${i};`;
    const value = (d, i) => d.wide ? `u${i}.padding[4094].x` : `u${i}.value.x`;
    const ssbo = (d, i) => `layout(std430, set=${d.set}, binding=${d.binding}) buffer Storage${i} { uvec4 value; } s${i};`;
    const bank = "layout(push_constant) uniform Push { uvec4 words[16]; } pc;";
    const values = [
        ...uniforms.map(value),
        ...storage.map((_, i) => `s${i}.value.x`),
        "uint(round(textureLod(sampled, vec2(1.25, 0.5), 0).r * 255.0))",
        "pc.words[0].x", "pc.words[8].x", "pc.words[15].z", "pc.words[15].w", "witness", "0u", "0u", "0u",
    ];
    return compileSpirv([
        { stage: STAGE.vertex, source: `#version 450
            ${ubo(uniforms[14], 14)}
            ${bank}
            layout(location=0) flat out uint witness;
            void main() {
                vec2 positions[3] = vec2[](vec2(-1,-1), vec2(3,-1), vec2(-1,3));
                gl_Position = vec4(positions[gl_VertexIndex], 0, 1);
                witness = ${value(uniforms[14], 14)} + pc.words[15].w;
            }` },
        { stage: STAGE.fragment, source: `#version 450
            ${uniforms.map(ubo).join("\n")}
            ${storage.map(ssbo).join("\n")}
            ${bank}
            layout(set=${sample.set}, binding=${sample.binding}) uniform sampler2D sampled;
            layout(location=0) flat in uint witness;
            layout(location=0) out uvec4 pixel;
            void main() {
                uint x = uint(gl_FragCoord.x);
                if (x == 0u) {
                    uint word = uint(gl_FragCoord.y) + 1u;
                    ${storage.map((_, i) => `s${i}.value[word] = s${i}.value.x + ${value(uniforms[i], i)} + pc.words[15].w;`).join("\n")}
                }
                switch (x) {
                    ${Array.from({ length: width }, (_, i) => `case ${i}u: pixel = uvec4(${values.slice(i * 4, (i + 1) * 4).join(", ")}); break;`).join("\n")}
                    default: pixel = uvec4(0);
                }
            }` },
    ], check);
}

function setup(device, modules, { uniforms, sample, setCount }, check)
{
    const vx = new globalThis.V86VXExecutor.VXExecutor({
        device, formats: FORMATS, nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href,
    });
    const writer = new GXWriter(VX_MAGIC);
    let next = 0;
    const id = () => ++next;
    const vk = { vx: writer, new_rid: id };
    const ctx = { objects: new Map() };
    const call = (name, args) => {
        PIPELINE_HANDLERS[name](vk, ctx, args);
        if(args.ret !== undefined) check(args.ret === 0, `${name}: ${args.ret}`);
    };
    const descriptors = [...uniforms, ...storage, sample];
    const setLayouts = Array.from({ length: setCount }, (_, set) => {
        const layout = id();
        call("vkCreateDescriptorSetLayout", { pSetLayout: layout, pCreateInfo: {
            pBindings: descriptors.filter(d => d.set === set).map(d => ({
                binding: d.binding, descriptorType: d.type, descriptorCount: 1,
                stageFlags: d === uniforms[14] ? vertex | fragment : fragment,
            })),
        } });
        return layout;
    });
    const layout = id(), pipeline = id();
    call("vkCreatePipelineLayout", { pPipelineLayout: layout, pCreateInfo: { pSetLayouts: setLayouts,
        pPushConstantRanges: [{ stageFlags: vertex | fragment, offset: 0, size: 256 }] } });
    const pipelineStages = modules.map(({ stage, words }) => {
        const shader = id();
        call("vkCreateShaderModule", { pShaderModule: shader, pCreateInfo: { codeSize: words.byteLength, pCode: words } });
        return { stage: stage === STAGE.vertex ? vertex : fragment, module: shader, pName: "main" };
    });
    call("vkCreateGraphicsPipelines", { pPipelines: [pipeline], pCreateInfos: [{
        layout, pStages: pipelineStages,
        pNext: { sType: 1000044002, pColorAttachmentFormats: [attachmentFormat] },
        pInputAssemblyState: { topology: 3 }, pDynamicState: { pDynamicStates: [0, 1] },
    }] });
    const send = () => vx.submit(writer.finish(), { writeResponse() {} });
    return { vx, writer, id, vk, ctx, call, layout, setLayouts, pipeline, send,
        rendererPipeline: () => vx.objects.get(ctx.objects.get(pipeline).rid) };
}

const equal = (check, actual, expected, label) => {
    check(actual.length === expected.length && actual.every((v, i) => v === expected[i]),
        `${label}: expected ${expected}, got ${actual}`);
};
const words = bytes => Array.from(new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4));

export async function mappedDescriptors({ adapter, device: defaultDevice, check, readBytes }, options = {})
{
    const { compact = false, uniformBank = false, large } = options;
    const layoutSpec = descriptorLayout(compact, large);
    const { uniforms, sample, setCount, highSet } = layoutSpec;
    let device = defaultDevice;
    if(!uniformBank)
    {
        const stageStorage = adapter.limits.maxStorageBuffersInFragmentStage ?? adapter.limits.maxStorageBuffersPerShaderStage;
        check(stageStorage >= 9, "This adapter cannot provide nine fragment storage bindings");
        const requested = await navigator.gpu.requestAdapter();
        check(requested?.info.vendor === adapter.info.vendor && requested.info.architecture === adapter.info.architecture &&
            requested.info.isFallbackAdapter === adapter.info.isFallbackAdapter, "Descriptor mapping selected a different adapter");
        device = await requested.requestDevice({ requiredLimits: { maxStorageBuffersPerShaderStage: 9 } });
    }
    device.pushErrorScope("validation");
    const errors = [];
    device.addEventListener("uncapturederror", event => errors.push(event.error.message));
    let p;
    try
    {
        p = setup(device, await stages(layoutSpec, check), layoutSpec, check);
        const { vx, ctx, writer, id, call, vk, layout, setLayouts, pipeline, send } = p;
        await send();
        const translated = p.rendererPipeline();
        check(translated?.gpu, "Mapped pipeline creation failed: " + translated?.error);
        const put = (memory, offset, data) => {
            const bytes = new Uint8Array(Uint32Array.from(data).buffer);
            writer.command(VX.MEMORY_WRITE, [memory.rid, offset, 0, bytes.length], bytes);
        };
        const buffer = (extra = 0) => {
            const handle = id(), memory = { rid: id() };
            const size = stride * 3 + extra;
            ctx.objects.set(handle, { memory, size, offset: 0 });
            writer.command(VX.MEMORY_CREATE, [memory.rid, size, 0]);
            return { handle, memory };
        };
        const texture = (format, width, height) => {
            const tex = id(), view = id();
            writer.command(VX.TEXTURE_CREATE, [tex, format, 1, width, height, 1, 1, 1, 1, 0x16, 0]);
            writer.command(VX.VIEW_CREATE, [view, tex, 1, format, 1, 0, 1, 0, 1]);
            ctx.objects.set(view, { rid: view, width, height, format });
            return { tex, view };
        };
        const makeSample = (r0, r1, mode) => {
            const image = texture(37, 2, 1), data = buffer(), sampler = id();
            ctx.objects.set(sampler, { rid: sampler });
            put(data.memory, 0, [0xff000000 + r0, 0xff000000 + r1]);
            writer.command(VX.COPY_BUFFER_IMAGE, [1, data.memory.rid, 0, 0, 0, 0, image.tex, 1, 0, 0, 1, 0, 0, 0, 2, 1, 1]);
            writer.command(VX.SAMPLER_CREATE, [sampler, 0, 0, 0, mode, 2, 2, 0, 0, 0, 0, 0, 0]);
            return { imageView: image.view, sampler };
        };
        const firstSample = makeSample(31, 49, 2), secondSample = makeSample(67, 83, 0);
        const writable = storage.map((_, i) => {
            const b = buffer(i === 7 && uniforms[14].wide ? uniformRange : 0);
            put(b.memory, 0, [0xbad0 + i, 0, 0, 0x1234]);
            put(b.memory, stride, [800 + i, 0, 0, 0xc000 + i]);
            return b;
        });
        const initial = uniforms.map((d, i) => {
            const b = i === 14 ? writable[7] : buffer(d.wide ? uniformRange : 0);
            const value = 100 + i * 7;
            const address = d.wide ? lastUniformWord : 0;
            if(i !== 14) put(b.memory, 0, [d.wide || d.type === uniformDynamic ? 0xbaad : value, 0, 0, 0]);
            if(d.type === uniformDynamic || d.wide)
                put(b.memory, (d.type === uniformDynamic ? 2 * stride : 0) + address, [value, 0, 0, 0]);
            return { ...b, value };
        });
        const replacement = buffer(uniforms[12].wide ? uniformRange : 0), changed = 910;
        put(replacement.memory, 0, [0xdead, 0, 0, 0]);
        put(replacement.memory, 2 * stride + (uniforms[12].wide ? lastUniformWord : 0), [changed, 0, 0, 0]);
        const output = texture(attachmentFormat, width, height);
        const copy = buffer();
        const sets = setLayouts.map(() => id()), second = id(), overlap = id();
        const allocated = [...sets, second, overlap];
        const pool = id();
        call("vkCreateDescriptorPool", { pDescriptorPool: pool });
        call("vkAllocateDescriptorSets", { pDescriptorSets: allocated, pAllocateInfo: {
            descriptorPool: pool, pSetLayouts: [...setLayouts, setLayouts[highSet], setLayouts[highSet]],
        } });
        const writeBuffer = (d, handle, set = sets[d.set]) => ({ dstSet: set, dstBinding: d.binding, dstArrayElement: 0,
            descriptorType: d.type, descriptorCount: 1, pBufferInfo: [{ buffer: handle, offset: d.type === storageBuffer ? stride : 0,
                range: d.wide ? uniformRange : 16 }] });
        const writeImage = (resource, set) => ({ dstSet: set, dstBinding: sample.binding, dstArrayElement: 0,
            descriptorType: combined, descriptorCount: 1, pImageInfo: [resource] });
        const update = (pDescriptorWrites, pDescriptorCopies = []) =>
            call("vkUpdateDescriptorSets", { pDescriptorWrites, pDescriptorCopies });
        update([
            ...uniforms.map((d, i) => writeBuffer(d, initial[i].handle)),
            ...storage.map((d, i) => writeBuffer(d, writable[i].handle)),
            writeImage(firstSample, sets[highSet]),
        ]);
        const highBindings = [...uniforms, ...storage, sample].filter(d => d.set === highSet);
        const copySet = set => highBindings.map(({ binding }) => ({
            srcSet: sets[highSet], srcBinding: binding, srcArrayElement: 0, dstSet: set, dstBinding: binding, dstArrayElement: 0, descriptorCount: 1,
        }));
        update([], [...copySet(second), ...copySet(overlap)]);
        update([writeBuffer(uniforms[12], replacement.handle, second), writeImage(secondSample, second),
            writeBuffer(uniforms[14], writable[7].handle, overlap)]);

        const rect = y => ({ offset: { x: 0, y }, extent: { width, height: 1 } });
        const dynamicOffsets = (first, count, alias = false) => [...uniforms, ...storage]
            .filter(d => d.set >= first && d.set < first + count && (d.type === uniformDynamic || d.type === storageDynamic))
            .sort((a, b) => a.set - b.set || a.binding - b.binding)
            .map(d => d.type === storageDynamic || alias && d === uniforms[14] ? stride : 2 * stride);
        const bind = (firstSet, pDescriptorSets, pDynamicOffsets) => ["vkCmdBindDescriptorSets",
            { pipelineBindPoint: 0, layout, firstSet, pDescriptorSets, pDynamicOffsets }];
        const constants = (offset, data) => ["vkCmdPushConstants", { layout, stageFlags: vertex | fragment,
            offset, size: data.length * 4, pValues: new Uint8Array(Uint32Array.from(data).buffer) }];
        const draw = ["vkCmdDraw", { vertexCount: 3, instanceCount: 1, firstVertex: 0, firstInstance: 0 }];
        const state = { written: new Map() };
        translate(vk, ctx, [
            ["vkCmdBeginRendering", { pRenderingInfo: { renderArea: { offset: { x: 0, y: 0 }, extent: { width, height } },
                pColorAttachments: [{ imageView: output.view, loadOp: 1, storeOp: 0 }] } }],
            ["vkCmdBindPipeline", { pipeline }],
            ["vkCmdSetViewport", { pViewports: [{ x: 0, y: height, width, height: -height, minDepth: 0, maxDepth: 1 }] }],
            bind(0, sets, dynamicOffsets(0, setCount)),
            constants(0, push),
            ["vkCmdSetScissor", { pScissors: [rect(0)] }], draw,
            bind(highSet, [second], dynamicOffsets(highSet, 1)),
            constants(252, [newTail]),
            ["vkCmdSetScissor", { pScissors: [rect(1)] }], draw,
            bind(highSet, [overlap], dynamicOffsets(highSet, 1, true)), draw,
            ["vkCmdEndRendering", {}],
        ], state);
        writer.command(VX.COPY_BUFFER_IMAGE, [0, copy.memory.rid, 0, 0, stride / 16, 0, output.tex, 1, 0, 0, 1, 0, 0, 0, width, height, 1]);
        await send();
        await device.queue.onSubmittedWorkDone();
        check(vx.stats.draws === 2 && vx.errors === 0, `VX draws/errors: ${vx.stats.draws}/${vx.errors} ${vx.warnings.join("; ")}`);

        const result = await readBytes(device, vx.memory(copy.memory.rid).buffer, height * stride);
        const first = words(result.subarray(0, width * 16)), secondDraw = words(result.subarray(stride, stride + width * 16));
        const before = initial.map(({ value }) => value), after = before.slice();
        after[12] = changed;
        const storageHeads = writable.map((_, i) => 800 + i);
        equal(check, first, [...before, ...storageHeads, 49, push[0], push[32], push[62], push[63], (before[14] + push[63]) >>> 0, 0, 0, 0], "first draw");
        equal(check, secondDraw, [...after, ...storageHeads, 67, push[0], push[32], push[62], newTail, (after[14] + newTail) >>> 0, 0, 0, 0], "partial update draw");
        const modified = [];
        for(const [i, { memory }] of writable.entries())
        {
            const buffer = vx.memory(memory.rid).buffer;
            const base = words(await readBytes(device, buffer, 16));
            equal(check, base, [0xbad0 + i, 0, 0, 0x1234], "storage guard at static offset " + i);
            const actual = words(await readBytes(device, buffer, 16, stride));
            equal(check, actual, [800 + i, (800 + i + before[i] + push[63]) >>> 0, (800 + i + after[i] + newTail) >>> 0, 0xc000 + i], "dynamic storage " + i);
            check(state.written.get(memory)?.every(range => range[0] === stride && range[1] === stride + 16), "Guest writeback ignored the dynamic offset");
            modified.push(actual);
        }
        const sharedUniform = words(await readBytes(device, vx.memory(writable[7].memory.rid).buffer,
            16, 2 * stride + (uniforms[14].wide ? lastUniformWord : 0)));
        equal(check, sharedUniform, [before[14], 0, 0, 0], "disjoint packed range aliased to a writable backing");
        check(vx.warnings.length === 1 && vx.warnings[0].includes("packed uniform overlaps writable storage"),
            "The overlapping range should be rejected: " + vx.warnings);
        const pipe = p.rendererPipeline(), mapping = vx.descriptorMappings.get(pipe.groups);
        check(pipe.groups.size === 4 && mapping.members.length === 4 + Number(uniformBank) && mapping.uniformBank === uniformBank,
            "Unexpected host group or descriptor bank configuration");
        if(large === "one") check(mapping.members.every(member => member.size < uniformRange), "A 64 KiB block should stay directly bound");
        check(errors.length === 0, errors.join("\n"));
        return { mode: "emulated", evidence: {
            path: "Venus pipeline, descriptor and command handlers -> VX -> Naga -> WebGPU",
            logicalSets: setCount, logicalUniforms: uniforms.length, writableStorageBuffers: modified.length,
            webgpuGroups: pipe.groups.size, storageBindingLimit: device.limits.maxStorageBuffersPerShaderStage,
            bank: mapping.members, bankType: uniformBank ? "uniform" : "read-only storage", bankBytes: mapping.size,
            wideUniformBlocks: uniforms.filter(d => d.wide).length,
            wideUniformReadOffset: large ? lastUniformWord : null,
            bytesOfPushConstants: 256, changedPushBytes: [252, 255],
            first, second: secondDraw, modified, sharedUniform, rejected: vx.warnings[0],
        } };
    }
    finally
    {
        p?.vx.reset();
        const error = await device.popErrorScope();
        if(device !== defaultDevice) device.destroy();
        check(!error, error?.message);
    }
}

export async function descriptorStorageLimit({ device, check })
{
    const layoutSpec = descriptorLayout(false, "all");
    const p = setup(device, await stages(layoutSpec, check), layoutSpec, check);
    try
    {
        await p.send();
        const error = p.rendererPipeline()?.error;
        check(p.vx.errors === 0 && /needs 9 storage bindings in the fragment stage \(host limit 8\).*uniform bank needs \d+ bytes \(host limit 65536\)/.test(error),
            "Unexpected storage limit result: " + error);
        return { mode: "blocked", reason: error, evidence: {
            required: 9, requestedDeviceLimit: device.limits.maxStorageBuffersPerShaderStage, vulkanStorageBuffers: storage.length,
            hostUniformBindingSize: device.limits.maxUniformBufferBindingSize,
            uniformBlockSize: uniformRange, uniformBlocks: uniformSlots.length,
            gpuPipelineCreated: false, validationErrors: p.vx.errors,
        } };
    }
    finally { p.vx.reset(); }
}
