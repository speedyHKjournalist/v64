import "../../../src/browser/glbridge/vx/vx_executor.js";
import { GXWriter, VX, VX_MAGIC } from "../../../src/graphics_adapters/renderer_protocol.js";
import { VK_SUCCESS, VK_ERROR_FEATURE_NOT_PRESENT } from "../../../src/graphics_adapters/virtio_gpu/venus_device_info.js";
import { PIPELINE_HANDLERS } from "../../../src/graphics_adapters/virtio_gpu/venus_vk_pipeline.js";

function instruction(words, op)
{
    for(let i = 5; i < words.length; i += words[i] >>> 16)
    {
        if((words[i] & 0xFFFF) === op) return i;
    }
    throw new Error("Missing test fixture instruction " + op);
}

function workgroupScope(code)
{
    const copy = new Uint32Array(code);
    const barrier = instruction(copy, 225);
    const type = copy[instruction(copy, 43) + 1];
    // Change the first memory fence from Device to Workgroup scope.
    const scope = copy[3]++;
    copy[barrier + 1] = scope;
    const index = instruction(copy, 54);
    return new Uint32Array([...copy.subarray(0, index), 4 << 16 | 43, type, scope, 2, ...copy.subarray(index)]);
}

function queueFamilyScope(code)
{
    const copy = new Uint32Array(code);
    const scope = copy[3]++;
    const type = copy[instruction(copy, 43) + 1];
    for(let i = 5; i < copy.length; i += copy[i] >>> 16)
    {
        const op = copy[i] & 0xFFFF;
        if(op === 225) copy[i + 1] = scope; // OpMemoryBarrier
        if(op === 227) copy[i + 4] = scope; // OpAtomicLoad
        if(op === 228) copy[i + 2] = scope; // OpAtomicStore
    }
    const index = instruction(copy, 54);
    return new Uint32Array([...copy.subarray(0, index), 4 << 16 | 43, type, scope, 5, ...copy.subarray(index)]);
}

function withLoop(code)
{
    const entry = instruction(code, 248) + 2;
    const condition = code[instruction(code, 41) + 2];
    const [loop, body, back, done] = [0, 1, 2, 3].map(i => code[3] + i);
    const out = new Uint32Array([
        ...code.subarray(0, entry),
        2 << 16 | 249, loop,                    // Branch
        2 << 16 | 248, loop,                    // Label
        4 << 16 | 246, done, back, 0,           // LoopMerge
        2 << 16 | 249, body,
        2 << 16 | 248, body,
        4 << 16 | 250, condition, done, back,   // BranchConditional
        2 << 16 | 248, back,
        2 << 16 | 249, loop,
        2 << 16 | 248, done,
        ...code.subarray(entry),
    ]);
    out[3] += 4;
    return out;
}

function stalledCounter(code)
{
    const copy = new Uint32Array(code);
    const phi = instruction(copy, 245);
    const zero = copy[phi + 3], increment = copy[phi + 5];
    for(let i = phi; i < copy.length; i += copy[i] >>> 16)
    {
        if((copy[i] & 0xFFFF) === 128 && copy[i + 2] === increment)
        {
            copy[i + 4] = zero;
            return copy;
        }
    }
    throw new Error("Missing bounded loop increment");
}

async function serialCase({ check, device, readBytes }, options)
{
    const { fixture, width, groups, expected, negative, transform } = options;
    const url = new URL("./spirv/" + fixture + ".spv", import.meta.url);
    const response = await fetch(url);
    check(response.ok, "Could not load serial compute SPIR-V fixture");
    const source = new Uint32Array(await response.arrayBuffer());
    const code = transform ? transform(source) : source;
    const nagaUrl = new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href;
    const executor = new globalThis.V86VXExecutor.VXExecutor({ device, nagaUrl, experimentalSerialCompute: true });
    let rid = 0;
    const pipeline = (words, localSize = width) => {
        const writer = new GXWriter(VX_MAGIC);
        const messages = [];
        const vk = { vx: writer, new_rid: () => ++rid, debug: message => messages.push(message) };
        const ctx = { objects: new Map([[1, { experimental_serial_compute: true }]]) };
        PIPELINE_HANDLERS.vkCreateDescriptorSetLayout(vk, ctx, { pSetLayout: 2, pCreateInfo: {
            pBindings: [0, 1, 2].map(binding => ({ binding, descriptorType: 7, descriptorCount: 1, stageFlags: 32 })),
        } });
        PIPELINE_HANDLERS.vkCreatePipelineLayout(vk, ctx, { pPipelineLayout: 3, pCreateInfo: {
            pSetLayouts: [2], pPushConstantRanges: [{ offset: 0, size: 16, stageFlags: 32 }],
        } });
        PIPELINE_HANDLERS.vkCreateShaderModule(vk, ctx, { device: 1, pShaderModule: 4,
            pCreateInfo: { codeSize: words.byteLength, pCode: words } });
        const info = { device: 1, pPipelines: [5], pCreateInfos: [{ layout: 3, stage: { module: 4, stage: 32,
            pName: "main", pSpecializationInfo: { pMapEntries: [{ constantID: 0, offset: 0, size: 4 }], pData: new Uint32Array([localSize]) },
        } }] };
        PIPELINE_HANDLERS.vkCreateComputePipelines(vk, ctx, info);
        return { writer, info, pipeline: ctx.objects.get(5), messages };
    };
    const rejected = [];
    for(const [input, reason, localSize] of negative(code))
    {
        const result = pipeline(input, localSize);
        check(result.info.ret === VK_ERROR_FEATURE_NOT_PRESENT && result.info.pPipelines[0] === 0 &&
            !result.pipeline && result.writer.count === 1 && result.messages[0]?.includes(reason),
            "Expected pipeline rejection before submission: " + result.messages.join(" "));
        rejected.push(result.messages[0]);
    }

    const result = pipeline(code);
    check(result.info.ret === VK_SUCCESS, "Serial pipeline creation failed: " + result.messages.join(" "));
    const buffers = [++rid, ++rid, ++rid], size = 16;
    for(const buffer of buffers) result.writer.command(VX.MEMORY_CREATE, [buffer, size, 0]);
    result.writer.command(VX.BIND_PIPELINE, [result.pipeline.rid]);
    result.writer.command(VX.SET_BIND_GROUP, [1 << 16, 3,
        ...buffers.flatMap((buffer, binding) => [binding, 0, 7, buffer, 0, 0, 0, size])]);
    result.writer.command(VX.DISPATCH, [groups, 1, 1]);
    const batch = result.writer.finish();
    const disabled = new globalThis.V86VXExecutor.VXExecutor({ device, nagaUrl });
    try
    {
        await disabled.submit(batch, { writeResponse() {} });
        throw new Error("Host opt-in was not enforced");
    }
    catch(error)
    {
        check(error.message.includes("experimental serial compute is disabled") && disabled.stats.dispatches === 0,
            error.message);
    }
    finally { disabled.reset(); }

    try
    {
        await executor.submit(batch, { writeResponse() {} });
        const data = await Promise.all(buffers.map(async id => {
            const bytes = await readBytes(device, executor.memory(id).buffer, size);
            return Array.from(new Uint32Array(bytes.buffer, bytes.byteOffset, size / 4));
        }));
        const [payload, guard, observed] = data;
        check(payload.join() === expected.payload.join(), "Unexpected virtual payload values: " + payload);
        check(guard.join() === "1,1,1,1", "Unexpected atomic guard values: " + guard);
        check(observed.join() === expected.observed.join(), "Unexpected acquire observations: " + observed);
        check(executor.stats.serialDispatches === 1 && executor.errors === 0, "Expected one serial dispatch");
        return { mode: "emulated", evidence: { path: "Venus compute pipeline handlers -> VX -> WGSL",
            virtualWorkgroupSize: [width, 1, 1], virtualDispatch: [groups, 1, 1], payload, guard, observed, rejected, disabledHostDispatches: 0 } };
    }
    finally { executor.reset(); }
}


export function runSerialCompute(context)
{
    return serialCase(context, {
        fixture: "vulkan-device-scope-serial", width: 2, groups: 2,
        expected: { payload: [20, 24, 120, 124], observed: [0xffffffff, 20, 24, 120] },
        negative: code => [[workgroupScope(code), "unsupported scope"], [withLoop(code), "unverified bounded loop"]],
    });
}

export function runQueueFamily(context)
{
    return serialCase(context, {
        fixture: "vulkan-device-scope-serial", width: 2, groups: 2,
        transform: queueFamilyScope,
        expected: { payload: [20, 24, 120, 124], observed: [0xffffffff, 20, 24, 120] },
        negative: code => [[workgroupScope(code), "unsupported scope"]],
    });
}

export function runBoundedLoop(context)
{
    return serialCase(context, {
        fixture: "vulkan-device-scope-bounded-loop", width: 2, groups: 2,
        expected: { payload: [0, 49, 363, 375], observed: [0xffffffff, 0, 49, 363] },
        negative: code => [[stalledCounter(code), "expected a nonzero constant step"]],
    });
}

export function runControlBarrier(context)
{
    return serialCase(context, {
        fixture: "vulkan-device-scope-control-barrier", width: 1, groups: 4,
        expected: { payload: [40, 140, 240, 340], observed: [0xffffffff, 40, 140, 240] },
        negative: code => [[code, "require a single invocation per virtual workgroup", 2]],
    });
}
