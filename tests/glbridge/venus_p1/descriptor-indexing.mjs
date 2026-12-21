import { STAGE } from "../../../src/gles/glslang.js";
import { GXWriter, VX, VX_MAGIC } from "../../../src/graphics_adapters/renderer_protocol.js";
import { PIPELINE_HANDLERS } from "../../../src/graphics_adapters/virtio_gpu/venus_vk_pipeline.js";
import { translate } from "../../../src/graphics_adapters/virtio_gpu/venus_vk_commands.js";
import { compileSpirv } from "./descriptor-mapping.mjs";

export async function mappedNarrowStorage({ device, check, readBytes })
{
    const fixture = await fetch(new URL("./spirv/int8-storage.spv", import.meta.url));
    check(fixture.ok, "Cannot load int8-storage.spv");
    const code = new Uint32Array(await fixture.arrayBuffer());
    // Move the fixture's single SSBO to set 6, binding 9. This forces the
    // physical descriptor remap and the packed byte-store lowering together.
    for(let i = 5; i < code.length; i += code[i] >>> 16)
    {
        if((code[i] & 65535) !== 71) continue; // OpDecorate
        if(code[i + 2] === 34) code[i + 3] = 6; // DescriptorSet
        if(code[i + 2] === 33) code[i + 3] = 9; // Binding
    }
    const vx = new globalThis.V86VXExecutor.VXExecutor({
        device, nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href,
    });
    try
    {
        const input = Uint8Array.of(17, 240, 211, 81, 13, 173, 0, 255);
        const batch = new GXWriter(VX_MAGIC);
        batch.command(VX.SHADER_CREATE, [1, code.byteLength], new Uint8Array(code.buffer));
        const pipeline = { kind: "compute", stages: [{ shader: 1, stage: 32, entry: "main", constants: {} }],
            set_count: 7, push_size: 0 };
        batch.command(VX.PIPELINE_CREATE, [2], new TextEncoder().encode(JSON.stringify(pipeline)));
        batch.command(VX.MEMORY_CREATE, [3, input.length, 0]);
        batch.command(VX.MEMORY_WRITE, [3, 0, 0, input.length], input);
        batch.command(VX.BIND_PIPELINE, [2]);
        batch.command(VX.SET_BIND_GROUP, [(1 << 16) | 6, 1, 9, 0, 7, 3, 0, 0, 0, input.length]);
        batch.command(VX.DISPATCH, [1, 1, 1]);
        await vx.submit(batch.finish(), { writeResponse() {} });
        check(vx.errors === 0 && vx.stats.dispatches === 1 && vx.descriptorMappings.has(vx.objects.get(2).groups),
            "Mapped int8 dispatch: " + vx.warnings.join(" "));
        const observed = Array.from(await readBytes(device, vx.memory(3).buffer, input.length));
        check(observed.join() === "17,29,0,81,13,173,0,255", "Mapped narrow storage readback: " + observed);
        return { mode: "emulated", evidence: { set: 6, binding: 9, before: Array.from(input), observed } };
    }
    finally { vx.reset(); }
}

const source = `#version 450
    layout(local_size_x=1) in;
    layout(std140, set=0, binding=1) uniform Selector { uvec4 words; } selector;
    layout(std140, set=0, binding=3) uniform Input { uvec4 words; } inputs[2];
    layout(std430, set=0, binding=6) buffer Writable { uvec4 words; } writable[2];
    layout(std430, set=0, binding=9) buffer Result { uvec4 words[3]; } result;
    void main() {
        for (uint i = 0u; i <= (selector.words.z & 1u); i++) {
            uint index = selector.words.x;
            uint amount = inputs[index].words.x;
            uint old = writable[index].words.y;
            writable[index].words.y = old + amount;
            result.words[selector.words.y] = uvec4(index, amount, old, writable[index].words.y);
        }
    }
`;

export async function vxRuntimeDescriptorIndexing({ device, check, readBytes })
{
    const [{ words }] = await compileSpirv([{ stage: STAGE.compute, source }], check);
    const vx = new globalThis.V86VXExecutor.VXExecutor({
        device, nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href,
    });
    const writer = new GXWriter(VX_MAGIC);
    const ctx = { objects: new Map() };
    let next = 0;
    const id = () => ++next;
    const vk = { vx: writer, new_rid: id, warn_once() {} };
    const call = (name, args) => {
        PIPELINE_HANDLERS[name](vk, ctx, args);
        if(args.ret !== undefined) check(args.ret === 0, `${name}: ${args.ret}`);
    };
    try
    {
        const setLayout = id(), layout = id(), pool = id(), set = id(), shader = id(), pipeline = id();
        const descriptors = [
            { binding: 1, type: 6, buffers: [[0, 0, 0xface, 0x1234]] },
            { binding: 3, type: 6, buffers: [[20, 21, 22, 23], [50, 51, 52, 53]] },
            { binding: 6, type: 7, buffers: [[100, 101, 102, 103], [200, 201, 202, 203]] },
            { binding: 9, type: 7, buffers: [Array(12).fill(0)] },
        ];
        call("vkCreateDescriptorSetLayout", { pSetLayout: setLayout, pCreateInfo: {
            pBindings: descriptors.map(d => ({ binding: d.binding, descriptorType: d.type, descriptorCount: d.buffers.length, stageFlags: 32 })),
        } });
        call("vkCreatePipelineLayout", { pPipelineLayout: layout, pCreateInfo: { pSetLayouts: [setLayout] } });
        call("vkCreateDescriptorPool", { pDescriptorPool: pool });
        call("vkAllocateDescriptorSets", { pDescriptorSets: [set], pAllocateInfo: { descriptorPool: pool, pSetLayouts: [setLayout] } });
        for(const d of descriptors)
        {
            d.memory = d.buffers.map(data => {
                const buffer = id(), memory = { rid: id() }, size = data.length * 4;
                ctx.objects.set(buffer, { memory, size, offset: 0 });
                writer.command(VX.MEMORY_CREATE, [memory.rid, size, 0]);
                writer.command(VX.MEMORY_WRITE, [memory.rid, 0, 0, size], new Uint8Array(Uint32Array.from(data).buffer));
                return { buffer, range: size, offset: 0 };
            });
        }
        call("vkUpdateDescriptorSets", { pDescriptorWrites: descriptors.map(d => ({
            dstSet: set, dstBinding: d.binding, dstArrayElement: 0, descriptorType: d.type,
            descriptorCount: d.buffers.length, pBufferInfo: d.memory,
        })) });
        call("vkCreateShaderModule", { pShaderModule: shader, pCreateInfo: { codeSize: words.byteLength, pCode: words } });
        call("vkCreateComputePipelines", { pPipelines: [pipeline], pCreateInfos: [{ layout, stage: { stage: 32, module: shader, pName: "main" } }] });
        const selector = descriptors[0].memory[0].buffer;
        const indices = [1, 0, 1];
        translate(vk, ctx, [
            ["vkCmdBindPipeline", { pipeline }],
            ["vkCmdBindDescriptorSets", { pipelineBindPoint: 1, firstSet: 0, layout, pDescriptorSets: [set] }],
            ...indices.flatMap((index, slot) => [
                ["vkCmdUpdateBuffer", { dstBuffer: selector, dstOffset: 0, dataSize: 8,
                    pData: new Uint8Array(Uint32Array.from([index, slot]).buffer) }],
                ["vkCmdDispatch", { groupCountX: 1, groupCountY: 1, groupCountZ: 1 }],
            ]),
        ], { written: new Map() });
        await vx.submit(writer.finish(), { writeResponse() {} });
        await device.queue.onSubmittedWorkDone();
        check(vx.stats.dispatches === 3 && vx.errors === 0 && !vx.warnings.length, vx.warnings.join("\n"));
        const load = async ({ buffer, range }) => {
            const gpu = vx.memory(ctx.objects.get(buffer).memory.rid).buffer;
            const bytes = await readBytes(device, gpu, range);
            return Array.from(new Uint32Array(bytes.buffer, bytes.byteOffset, range / 4));
        };
        const observed = await load(descriptors[3].memory[0]);
        const expected = [1, 50, 201, 251, 0, 20, 101, 121, 1, 50, 251, 301];
        const writable = await Promise.all(descriptors[2].memory.map(load));
        check(observed.join() === expected.join(), "Dynamic descriptor reads: " + observed);
        check(writable[0].join() === "100,121,102,103" && writable[1].join() === "200,301,202,203",
            "Runtime index must write only the selected descriptor's word: " + writable);
        return { mode: "emulated", evidence: {
            path: "Vulkan SPIR-V generated from GLSL -> VX block-array scalarization -> Naga WGSL -> WebGPU",
            workgroupSize: [1, 1, 1], descriptorArrayLengths: [2, 2], indices, observed, writable,
            scope: "Loads and stores in a loop into fixed uniform and storage buffer arrays with a 32-bit index.",
        } };
    }
    finally { vx.reset(); }
}
