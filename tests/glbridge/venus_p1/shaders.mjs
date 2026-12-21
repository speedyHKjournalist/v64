import "../../../src/browser/glbridge/vx/vx_executor.js";
import { runDeviceScopePrototype } from "./device-scope.mjs";
import { runPhasedFragment } from "./fragment-device-scope.mjs";
import { runBoundedLoop, runControlBarrier, runQueueFamily, runSerialCompute } from "./serial-compute.mjs";
import { compileSpirv } from "./descriptor-mapping.mjs";
import { STAGE } from "../../../src/gles/glslang.js";

const capability = {
    Shader: 1, Int16: 22, SampledImageArrayDynamicIndexing: 29, Int8: 39, GroupNonUniform: 61, GroupNonUniformBallot: 64, GroupNonUniformClustered: 67,
    StorageBuffer16BitAccess: 4433, VariablePointersStorageBuffer: 4441, VariablePointers: 4442,
    StorageBuffer8BitAccess: 4448, VulkanMemoryModel: 5345, VulkanMemoryModelDeviceScope: 5346,
    PhysicalStorageBufferAddresses: 5347, GroupNonUniformRotateKHR: 6026,
};
const memoryCapabilities = ["VulkanMemoryModel", "VulkanMemoryModelDeviceScope"];
const fixtures = {
    "control": [[], [0, 1]],
    "sampled-image-array-dynamic": [["SampledImageArrayDynamicIndexing"], [0, 1]],
    "int8-storage": [["StorageBuffer8BitAccess"], [0, 1]],
    "int8-arithmetic": [["Int8", "StorageBuffer8BitAccess"], [0, 1]],
    "int16-storage": [["StorageBuffer16BitAccess"], [0, 1]],
    "int16-arithmetic": [["Int16", "StorageBuffer16BitAccess"], [0, 1]],
    "scalar-block-layout": [[], [0, 1]],
    "variable-pointers": [["VariablePointersStorageBuffer", "VariablePointers"], [0, 1]],
    "subgroup-rotate": [["GroupNonUniform", "GroupNonUniformBallot", "GroupNonUniformRotateKHR"], [0, 1]],
    "subgroup-clustered": [["GroupNonUniform", "GroupNonUniformBallot", "GroupNonUniformClustered"], [0, 1]],
    "buffer-device-address": [["PhysicalStorageBufferAddresses"], [5348, 1]],
    "vulkan-memory-model": [memoryCapabilities, [0, 3]],
    "vulkan-memory-model-relaxed": [memoryCapabilities, [0, 3]],
};
const executors = new WeakMap();
const vxPath = "VXExecutor.translate -> vx_naga.wasm";
const prototypePath = "hand-written WGSL via WebGPU";

function same(check, actual, expected, label)
{
    check(actual.length === expected.length && actual.every((value, i) => value === expected[i]),
        label + ": got [" + actual + "], expected [" + expected + "]");
}

async function translate({ device, check }, name)
{
    const response = await fetch(new URL("./spirv/" + name + ".spv", import.meta.url));
    check(response.ok, name + ": HTTP " + response.status);
    const spirv = new Uint8Array(await response.arrayBuffer());
    const view = new DataView(spirv.buffer);
    const word = i => view.getUint32(i * 4, true);
    check(spirv.length >= 20 && spirv.length % 4 === 0 && word(0) === 0x07230203 &&
        word(1) === 0x00010600, name + ": expected SPIR-V 1.6");
    const capabilities = [], memoryModel = [], atomics = [], constants = new Map();
    for(let i = 5; i < spirv.length / 4;)
    {
        const instruction = word(i), words = instruction >>> 16, op = instruction & 0xffff;
        check(words && i + words <= spirv.length / 4, name + ": invalid SPIR-V instruction length");
        if(op === 17) capabilities.push(word(i + 1)); // OpCapability
        if(op === 14) memoryModel.push(word(i + 1), word(i + 2)); // OpMemoryModel
        if(op === 43 && words === 4) constants.set(word(i + 2), word(i + 3)); // OpConstant
        if(op === 227 || op === 234) atomics.push([word(i + 4), word(i + 5)]); // OpAtomicLoad, OpAtomicIAdd
        if(op === 228) atomics.push([word(i + 2), word(i + 3)]); // OpAtomicStore
        i += words;
    }
    const [extraCapabilities, expectedMemoryModel] = fixtures[name];
    const names = ["Shader", ...extraCapabilities];
    same(check, capabilities, names.map(key => capability[key]), name + " capabilities");
    same(check, memoryModel, expectedMemoryModel, name + " memory model");
    const atomicSemantics = atomics.map(([, semantics]) => constants.get(semantics));
    if(expectedMemoryModel[1] === 3)
    {
        same(check, atomics.map(([scope]) => constants.get(scope)), [1, 1, 1, 1, 1], name + " Device scopes");
        same(check, atomicSemantics, name.endsWith("-relaxed") ? [0, 0, 0, 0, 0] :
            [0, 0, 0x2044, 0x4042, 0], name + " atomic semantics");
    }
    if(!executors.has(device))
    {
        executors.set(device, new globalThis.V86VXExecutor.VXExecutor({
            device,
            nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href,
        }));
    }
    let translated, validation;
    device.pushErrorScope("validation");
    try
    {
        translated = await executors.get(device).translate({ spirv, translations: new Map() }, 1);
    }
    finally { validation = await device.popErrorScope(); }
    if(validation && (device.features.has("subgroups") || !translated.wgsl?.includes("enable subgroups;")))
    {
        check(false, validation.message);
    }
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", spirv));
    return {
        ...translated,
        validation,
        evidence: {
            path: vxPath, fixture: name + ".spv", spirv: "1.6", capabilities: names, memoryModel,
            sha256: Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join(""),
            ...(atomics.length ? { atomicSemantics } : {}),
        },
    };
}

function blocked(context, translated, expected)
{
    context.check(expected.test(translated.error), translated.evidence.fixture + ": " + translated.error);
    return { mode: "blocked", reason: translated.error, evidence: translated.evidence };
}

function storage(device, data)
{
    const buffer = device.createBuffer({
        size: data.byteLength, mappedAtCreation: true,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    });
    new Uint8Array(buffer.getMappedRange()).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    buffer.unmap();
    return buffer;
}

function pipeline({ device }, translated)
{
    const module = translated.module || device.createShaderModule({ code: translated.wgsl });
    return device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
}

function submit(device, compute, buffers, bindings, groups)
{
    const entries = buffers.map((buffer, i) => ({ binding: bindings[i], resource: { buffer } }));
    const group = device.createBindGroup({ layout: compute.getBindGroupLayout(0), entries });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(compute);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(groups);
    pass.end();
    device.queue.submit([encoder.finish()]);
}

async function dispatch(context, shader, data, groups = 1)
{
    const { device, readBytes } = context;
    const compute = await pipeline(context, shader);
    const buffers = data.map(words => storage(device, words));
    const bindings = shader.entries ? shader.entries.find(entry => entry.name === "main").bindings.map(b => b[1]) :
        buffers.map((_, i) => i);
    try
    {
        submit(device, compute, buffers, bindings, groups);
        return await Promise.all(buffers.map((buffer, i) => readBytes(device, buffer, data[i].byteLength)));
    }
    finally { buffers.forEach(buffer => buffer.destroy()); }
}

const words = bytes => [...new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4)];

async function spirvControl(context)
{
    const translated = await translate(context, "control");
    context.check(!translated.error, translated.error);
    const [out] = await dispatch(context, translated, [new Uint32Array([31])]);
    same(context.check, words(out), [41], "SPIR-V control");
    return { mode: "native", evidence: { ...translated.evidence, before: 31, after: words(out)[0] } };
}

async function nonUniformSampledImageShader(device, check)
{
    const [{ words }] = await compileSpirv([{ stage: STAGE.compute, source: `#version 450
        #extension GL_EXT_nonuniform_qualifier : require
        layout(local_size_x=6) in;
        layout(set=0,binding=0) uniform sampler2D textures[3];
        layout(set=0,binding=1,std430) readonly buffer Selectors { uint value[]; } indices;
        layout(set=0,binding=2,std430) writeonly buffer Colors { vec4 value[]; } outputBuffer;
        void main() {
            uint x = gl_GlobalInvocationID.x;
            outputBuffer.value[x] = textureLod(textures[nonuniformEXT(indices.value[x])], vec2(1.25, 0.5), 0);
        }
    ` }], check);
    let nonUniform = false;
    for(let i = 5; i < words.length; i += words[i] >>> 16)
        nonUniform ||= (words[i] & 0xFFFF) === 71 && words[i + 2] === 5300;
    check(nonUniform, "the GLSL shader must include a SPIR-V NonUniform decoration");
    const spirv = new Uint8Array(words.buffer, words.byteOffset, words.byteLength);
    const vx = new globalThis.V86VXExecutor.VXExecutor({
        device, nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href,
    });
    return { ...await vx.translate({ spirv, translations: new Map() }, 1), evidence: { path: vxPath, nonUniform } };
}

async function sampledImageArray({ device, readBytes, check }, nonUniform = false)
{
    const shader = nonUniform ? await nonUniformSampledImageShader(device, check) :
        await translate({ device, check }, "sampled-image-array-dynamic");
    check(!shader.error, shader.error);
    const entry = shader.entries.find(entry => entry.name === "main");
    check(shader.wgsl.includes("switch") && shader.wgsl.includes("textureSampleLevel"),
        "runtime descriptor indices did not lower to explicit sampling cases");
    const bindingNumbers = entry.bindings.map(binding => binding[1]).sort((a, b) => a - b);
    same(check, bindingNumbers, [0, 1, 2, 4, 302, 303, 304, 305], "split sampled-image bindings");
    const compute = await pipeline({ device }, shader);
    const texels = [
        [19, 177, 31, 255, 29, 113, 43, 255],
        [47, 89, 57, 255, 61, 127, 71, 255],
        [73, 151, 79, 255, 83, 181, 91, 255],
    ];
    const modes = ["repeat", "clamp-to-edge", "repeat"];
    const textureBindings = [0, 302, 304];
    const textures = texels.map((texel, i) => {
        const texture = device.createTexture({ size: [2, 1], format: "rgba8unorm",
            usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING });
        device.queue.writeTexture({ texture }, Uint8Array.from(texel), { bytesPerRow: 8 }, [2, 1]);
        const sampler = device.createSampler({ addressModeU: modes[i] });
        return { texture, sampler, descriptor: textureBindings[i] };
    });
    const immutableEntries = textures.flatMap(({ texture, sampler, descriptor }) => [
        { binding: descriptor, resource: texture.createView() },
        { binding: descriptor + 1, resource: sampler },
    ]);
    const inputs = [[2, 0, 1, 2, 1, 0], [1, 0, 0, 2, 2, 1]], readbacks = [];
    try
    {
        for(const indices of inputs)
        {
            const input = storage(device, Uint32Array.from(indices));
            const output = storage(device, new Float32Array(4 * indices.length));
            try
            {
                const bindings = device.createBindGroup({ layout: compute.getBindGroupLayout(0),
                    entries: [...immutableEntries, { binding: 2, resource: { buffer: input } },
                        { binding: 4, resource: { buffer: output } }] });
                const encoder = device.createCommandEncoder();
                const pass = encoder.beginComputePass();
                pass.setPipeline(compute);
                pass.setBindGroup(0, bindings);
                pass.dispatchWorkgroups(nonUniform ? 1 : indices.length);
                pass.end();
                device.queue.submit([encoder.finish()]);
                const bytes = await readBytes(device, output, output.size);
                const decoded = Array.from(new Float32Array(bytes.buffer), channel => Math.round(channel * 255));
                const expected = indices.flatMap(i => modes[i] === "repeat" ? texels[i].slice(0, 4) : texels[i].slice(4));
                same(check, decoded, expected, "runtime image and sampler combinations");
                readbacks.push(decoded);
            }
            finally { input.destroy(); output.destroy(); }
        }
    }
    finally { textures.forEach(({ texture }) => texture.destroy()); }
    return { mode: "emulated", evidence: { ...shader.evidence, bindingNumbers, modes, inputs, readbacks } };
}

async function narrowStorage(context, bits, path)
{
    const prototype = path === "prototype";
    const bytes = bits === 8 ? [0x91, 0xee, 0x67, 0xac, 0x1d, 0x3b, 0x67, 0x9e] :
        [0x12, 0x34, 0xf1, 0xff, 0x55, 0xaa, 0x6c, 0x29];
    const expected = bits === 8 ? [0x91, 0x1b, 0x94, 0xac, 0x1d, 0x3b, 0x67, 0x9e] :
        [0x12, 0x34, 0x1e, 0x00, 0x82, 0xaa, 0x6c, 0x29];
    const shader = prototype ? { evidence: { path: prototypePath }, wgsl: `
        @group(0) @binding(0) var<storage, read_write> data: array<atomic<u32>>;
        @compute @workgroup_size(2)
        fn main(@builtin(local_invocation_index) lane: u32) {
            let bit = (lane + 1u) * ${bits}u;
            let shift = bit % 32u;
            let mask = ${(1 << bits) - 1}u;
            let word = &data[bit / 32u];
            var old = atomicLoad(word);
            loop {
                let field = ((old >> shift) + 45u) & mask;
                let updated = (old & ~(mask << shift)) | (field << shift);
                let result = atomicCompareExchangeWeak(word, old, updated);
                if (result.exchanged) { break; }
                old = result.old_value;
            }
        }` } : await translate(context, "int" + bits + "-" + path);
    context.check(!shader.error, shader.error);
    context.check(prototype || (shader.lowering === "compute" && shader.wgsl.includes("atomicCompareExchangeWeak")),
        "narrow storage did not use the packed compute lowering");
    const [out] = await dispatch(context, shader, [Uint8Array.from(bytes)]);
    same(context.check, [...out], expected, "int" + bits + " adjacent bytes");
    return { mode: "emulated", evidence: { ...shader.evidence, bits, before: bytes, after: [...out] } };
}

async function scalarBlockLayout(context, prototype)
{
    const shader = prototype ? { evidence: { path: prototypePath }, wgsl: `
        @group(0) @binding(0) var<storage, read_write> data: array<u32>;
        @compute @workgroup_size(1) fn main() {
            let first = data[1];
            data[1] = data[2];
            data[2] = data[3];
            data[3] = first;
            let pair = 5u + (data[0] & 1u) * 2u;
            let x = data[pair];
            data[pair] = data[pair + 1u];
            data[pair + 1u] = x;
        }` } : await translate(context, "scalar-block-layout");
    context.check(!shader.error, shader.error);
    context.check(prototype || shader.lowering === "compute", "scalar layout did not use the compute lowering");
    const inputs = [
        [1, 10, 20, 30, 0xabcdef01, 40, 50, 60, 70, 0xfedcba98],
        [0, 31, 23, 18, 0xbcdef012, 55, 41, 67, 75, 0xdedcba90],
    ];
    const expected = [
        [1, 20, 30, 10, 0xabcdef01, 40, 50, 70, 60, 0xfedcba98],
        [0, 23, 18, 31, 0xbcdef012, 41, 55, 67, 75, 0xdedcba90],
    ];
    const readbacks = await Promise.all(inputs.map(async before => {
        const [out] = await dispatch(context, shader, [new Uint32Array(before)]);
        return words(out);
    }));
    readbacks.forEach((after, i) => same(context.check, after, expected[i], "scalar block words"));
    return { mode: "emulated", evidence: { ...shader.evidence, before: inputs[0], after: readbacks[0],
        otherIndexBefore: inputs[1], otherIndexAfter: readbacks[1] } };
}

async function variablePointers(context, prototype)
{
    const shader = prototype ? { evidence: { path: prototypePath }, wgsl: `
        @group(0) @binding(0) var<storage, read_write> left: array<u32>;
        @group(0) @binding(1) var<storage, read_write> right: array<u32>;
        @compute @workgroup_size(2) fn main(@builtin(local_invocation_index) lane: u32) {
            let slot = select(1u, 0u, lane == 0u);
            let index = 1u + slot;
            switch slot {
                case 0u: { left[index] += 31u; }
                default: { right[index] += 31u; }
            }
        }` } : await translate(context, "variable-pointers");
    context.check(!shader.error, shader.error);
    context.check(prototype || shader.lowering === "compute", "variable pointers did not use the compute lowering");
    const before = [[101, 7, 103], [201, 202, 19]];
    const after = (await dispatch(context, shader, before.map(row => new Uint32Array(row)))).map(words);
    same(context.check, after[0], [101, 38, 103], "variable pointer to left");
    same(context.check, after[1], [201, 202, 50], "variable pointer to right");
    return { mode: "emulated", evidence: { ...shader.evidence, before, after } };
}

const subgroupWorkgroupSize = 130;
const subgroupWorkgroups = 3;
const untouched = 0xcdcdcdcd;

function subgroupWGSL(clustered)
{
    const operation = clustered ? `
        var sum = 0u;
        for (var offset = 0u; offset < 4u; offset++) {
            let source = (lane & ~3u) + offset;
            let live = is_live(mask, source);
            let member = subgroupShuffle(value, select(lane, source, live));
            sum += select(0u, member, live);
        }
        output[row + 3u] = sum;` : `
        let delta = group.x + 1u;
        let full = (lane + delta) % size;
        let cluster = (lane & ~3u) | ((lane + delta) & 3u);
        output[row + 3u] = subgroupShuffle(value, select(lane, full, is_live(mask, full)));
        output[row + 4u] = subgroupShuffle(value, select(lane, cluster, is_live(mask, cluster)));`;
    return `
        enable subgroups;
        @group(0) @binding(0) var<storage, read> input: array<u32>;
        @group(0) @binding(1) var<storage, read_write> output: array<u32>;
        fn is_live(mask: vec4<u32>, lane: u32) -> bool {
            return (mask[lane / 32u] & (1u << (lane % 32u))) != 0u;
        }
        @compute @workgroup_size(${subgroupWorkgroupSize})
        fn main(@builtin(global_invocation_id) id: vec3<u32>,
                @builtin(workgroup_id) group: vec3<u32>,
                @builtin(subgroup_invocation_id) lane: u32,
                @builtin(subgroup_size) size: u32) {
            let row = id.x * 5u;
            let value = input[id.x];
            let mask = subgroupBallot(true);
            output[row] = subgroupBroadcastFirst(id.x);
            output[row + 1u] = lane;
            output[row + 2u] = size;
            ${operation}
        }`;
}

async function subgroups(context, clustered, prototype)
{
    const { check, device, adapter } = context;
    const name = clustered ? "subgroup-clustered" : "subgroup-rotate";
    const shader = prototype ? { evidence: { path: prototypePath }, wgsl: subgroupWGSL(clustered) } :
        await translate(context, name);
    check(!shader.error, shader.error);
    check(prototype || (shader.lowering === "compute" && shader.wgsl.includes("subgroupShuffle")),
        "subgroup operation did not use the compute lowering");
    const declaredMin = adapter.info.subgroupMinSize, declaredMax = adapter.info.subgroupMaxSize;
    if(!device.features.has("subgroups")) return {
        mode: "blocked", reason: "The WebGPU device lacks the subgroups feature",
        evidence: { ...shader.evidence, adapterHasSubgroups: adapter.features.has("subgroups"), declaredMin, declaredMax },
    };
    const n = subgroupWorkgroups * subgroupWorkgroupSize;
    const input = Uint32Array.from({ length: n }, (_, i) => ((i * 29 + 17) ^ (i * i + 101)) >>> 0);
    const [, got] = await dispatch(context, shader, [input, new Uint32Array(n * 5).fill(untouched)], subgroupWorkgroups);
    const out = words(got), groups = new Map(), sizes = new Set();
    for(let i = 0; i < n; i++)
    {
        const base = i * 5, first = out[base], lane = out[base + 1], size = out[base + 2];
        check(size >= 4 && size <= 128 && (size & (size - 1)) === 0 && lane < size,
            "invalid subgroup size or lane for invocation " + i);
        check((!declaredMin || size >= declaredMin) && (!declaredMax || size <= declaredMax),
            "observed subgroup size " + size + " outside adapter range [" + declaredMin + ", " + declaredMax + "]");
        const workgroup = Math.floor(i / subgroupWorkgroupSize);
        check(Math.floor(first / subgroupWorkgroupSize) === workgroup, "subgroup broadcast crosses workgroups");
        if(!groups.has(first)) groups.set(first, { size, workgroup, lanes: new Map() });
        const group = groups.get(first);
        check(group.size === size && !group.lanes.has(lane), "invalid subgroup at invocation " + i);
        group.lanes.set(lane, i);
        sizes.add(size);
    }
    let fullComparisons = 0, clusterComparisons = 0, undefinedSources = 0, partialSubgroups = 0;
    for(const [first, { size, workgroup, lanes }] of groups)
    {
        check(lanes.get(Math.min(...lanes.keys())) === first, "subgroupBroadcastFirst selected a non-first lane");
        if(lanes.size < size) partialSubgroups++;
        for(const [lane, id] of lanes)
        {
            const index = id * 5;
            const clusterBase = lane & ~3;
            if(clustered)
            {
                let sum = 0;
                for(let s = clusterBase; s < clusterBase + 4; s++)
                {
                    if(lanes.has(s)) sum += input[lanes.get(s)];
                }
                check(out[index + 3] === (sum >>> 0) && out[index + 4] === untouched,
                    "clustered sum or adjacent output for invocation " + id);
                clusterComparisons++;
            }
            else
            {
                const shifted = lane + workgroup + 1;
                const source = lanes.get(shifted % size);
                const clusterSource = lanes.get(clusterBase | (shifted & 3));
                if(source !== undefined)
                {
                    check(out[index + 3] === input[source], "subgroup rotation at invocation " + id);
                    fullComparisons++;
                }
                else undefinedSources++;
                if(clusterSource !== undefined)
                {
                    check(out[index + 4] === input[clusterSource], "clustered rotation at invocation " + id);
                    clusterComparisons++;
                }
                else undefinedSources++;
            }
        }
    }
    check(partialSubgroups >= subgroupWorkgroups, "partial subgroups were not exercised");
    check(clusterComparisons > 0 && (clustered || fullComparisons > 0), "no defined subgroup results checked");
    return {
        mode: "emulated",
        evidence: { ...shader.evidence, workgroups: subgroupWorkgroups, activeLanes: n, declaredMin, declaredMax,
            subgroupSizes: [...sizes].sort((a, b) => a - b), subgroups: groups.size, partialSubgroups,
            fullComparisons, clusterComparisons, undefinedSources },
    };
}

async function bufferDeviceAddress(context)
{
    const translated = await translate(context, "buffer-device-address");
    return blocked(context, translated, /UnsupportedStorageClass\(5349\)|UnsupportedInstruction.*Bitcast/);
}

const addressWGSL = `
    struct Address { low: u32, high: u32, offset: u32, delta: u32 }
    struct Range { low: u32, high: u32, length: u32, slot: u32 }
    @group(0) @binding(0) var<storage, read_write> addresses: array<Address>;
    @group(0) @binding(1) var<storage, read> ranges: array<Range>;
    @group(0) @binding(2) var<storage, read_write> first: array<u32>;
    @group(0) @binding(3) var<storage, read_write> second: array<u32>;
    @compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
        let address = addresses[id.x];
        let low = address.low + address.offset;
        let high = address.high + select(0u, 1u, low < address.low);
        for (var i = 0u; i < arrayLength(&ranges); i++) {
            let range = ranges[i];
            let relativeLow = low - range.low;
            let relativeHigh = high - range.high - select(0u, 1u, low < range.low);
            if (relativeHigh == 0u && relativeLow < range.length && (relativeLow & 3u) == 0u) {
                let index = relativeLow / 4u;
                switch range.slot {
                    case 0u: { first[index] += address.delta; }
                    default: { second[index] += address.delta; }
                }
                addresses[id.x].low = low;
                addresses[id.x].high = high;
                return;
            }
        }
    }`;

async function addressTablePrototype(context)
{
    const { device, readBytes, check } = context;
    const compute = await pipeline(context, { wgsl: addressWGSL });
    const original = {
        addresses: [0xfffffffc, 0x12345678, 8, 11, 0x1000, 0x92345678, 4, 3],
        ranges: [0xfffffff8, 0x12345678, 24, 0, 0x1000, 0x92345678, 24, 1],
        first: [901, 80, 2, 14, 30, 902],
        second: [803, 15, 18, 23, 41, 804],
    };
    const restore = data => Object.values(data).map(value => storage(device, new Uint32Array(value)));
    const dispatchAndRead = async current => {
        submit(device, compute, current, [0, 1, 2, 3], 2);
        const output = await Promise.all(current.map(buffer => readBytes(device, buffer, buffer.size)));
        return Object.fromEntries(Object.keys(original).map((name, i) => [name, words(output[i])]));
    };
    const update = (current, offsetA, deltaA, offsetB, deltaB) => {
        device.queue.writeBuffer(current[0], 8, new Uint32Array([offsetA, deltaA]));
        device.queue.writeBuffer(current[0], 24, new Uint32Array([offsetB, deltaB]));
    };
    let buffers = restore(original);
    try
    {
        const first = await dispatchAndRead(buffers);
        same(check, first.addresses, [4, 0x12345679, 8, 11, 0x1004, 0x92345678, 4, 3], "first GPU address update");
        same(check, first.first, [901, 80, 2, 25, 30, 902], "first GPU buffer A");
        same(check, first.second, [803, 18, 18, 23, 41, 804], "first GPU buffer B");
        same(check, first.ranges, original.ranges, "original address table");

        update(buffers, 4, 7, 8, 9);
        const second = await dispatchAndRead(buffers);
        same(check, second.addresses, [8, 0x12345679, 4, 7, 0x100c, 0x92345678, 8, 9], "second GPU address update");
        same(check, second.first, [901, 80, 2, 25, 37, 902], "second GPU buffer A");
        same(check, second.second, [803, 18, 18, 32, 41, 804], "second GPU buffer B");
        same(check, second.ranges, original.ranges, "address table across submissions");

        // The serialized GPU bytes survive destruction and a change to both binding slots.
        const snapshot = JSON.parse(JSON.stringify(second));
        buffers.forEach(buffer => buffer.destroy());
        snapshot.ranges[3] = 1;
        snapshot.ranges[7] = 0;
        [snapshot.first, snapshot.second] = [snapshot.second, snapshot.first];
        buffers = restore(snapshot);
        update(buffers, 0, 8, 4, 2);
        const rebuilt = await dispatchAndRead(buffers);
        same(check, rebuilt.addresses, [8, 0x12345679, 0, 8, 0x1010, 0x92345678, 4, 2], "restored GPU addresses");
        same(check, rebuilt.first, [803, 18, 18, 32, 43, 804], "restored GPU buffer B");
        same(check, rebuilt.second, [901, 80, 2, 25, 45, 902], "restored GPU buffer A");
        same(check, rebuilt.ranges, snapshot.ranges, "restored address table");
        return { mode: "emulated", evidence: { path: prototypePath, computeSubmissions: 3,
            addressRecordsAfterEach: [first.addresses, second.addresses, rebuilt.addresses],
            slotMappingAfterEach: [[0, 1], [0, 1], [1, 0]], rebuiltTargets: [rebuilt.second, rebuilt.first],
        } };
    }
    finally { buffers.forEach(buffer => buffer.destroy()); }
}

async function vulkanMemoryModel(context)
{
    const { check } = context;
    const strict = await translate(context, "vulkan-memory-model");
    const relaxed = await translate(context, "vulkan-memory-model-relaxed");
    check(!strict.error && !relaxed.error, strict.error || relaxed.error);
    check(strict.wgsl === relaxed.wgsl && strict.wgsl.includes("atomicStore") && strict.wgsl.includes("atomicLoad"),
        "device-scope translation changed; inspect generated WGSL and update the test");
    const pairs = 256, repetitions = 3, magic = 0x12345678;
    let published = 0, notPublished = 0, stale = 0;
    for(let repeat = 0; repeat < repetitions; repeat++)
    {
        const [state, results] = (await dispatch(context, strict, [
            new Uint32Array(pairs * 3), new Uint32Array(pairs * 2 * 3).fill(untouched),
        ], pairs * 2)).map(words);
        for(let pair = 0; pair < pairs; pair++)
        {
            const offset = pair * 3, producer = 2 * pair + (pair % 2), consumer = producer ^ 1;
            same(check, state.slice(offset, offset + 3), [2, magic + pair, 1], "pair final state");
            same(check, [results[producer * 3], results[consumer * 3]].sort(), [0, 1], "pair atomic tickets");
            same(check, results.slice(producer * 3 + 1, producer * 3 + 3), [untouched, untouched], "producer guard");
            const seen = results[consumer * 3 + 1], value = results[consumer * 3 + 2];
            if(seen === 0)
            {
                check(value === 0xffffffff, "unexpected value for an unpublished payload");
                notPublished++;
            }
            else
            {
                check(seen === 1 && (value === 0 || value === magic + pair), "invalid atomic observation");
                published++;
                if(value === 0) stale++;
            }
        }
    }
    return {
        mode: "blocked",
        reason: "VX/Naga emits identical WGSL for Device-scope acquire/release with availability and visibility and the relaxed SPIR-V variant",
        evidence: { ...strict.evidence, relaxedFixture: relaxed.evidence.fixture, relaxedSha256: relaxed.evidence.sha256,
            relaxedAtomicSemantics: relaxed.evidence.atomicSemantics, identicalWGSL: true,
            competingWorkgroupsPerDispatch: pairs * 2, repetitions,
            verifiedTicketPairs: pairs * repetitions, published, notPublished, stale },
    };
}

export const cases = {
    "shaders.spirv16-control": spirvControl,
    "shaders.sampled-image-array-dynamic": sampledImageArray,
    "shaders.sampled-image-array-non-uniform": context => sampledImageArray(context, true),
    "shaders.int8-storage": context => narrowStorage(context, 8, "storage"),
    "shaders.int8-arithmetic": context => narrowStorage(context, 8, "arithmetic"),
    "shaders.int8-packed-prototype": context => narrowStorage(context, 8, "prototype"),
    "shaders.int16-storage": context => narrowStorage(context, 16, "storage"),
    "shaders.int16-arithmetic": context => narrowStorage(context, 16, "arithmetic"),
    "shaders.int16-packed-prototype": context => narrowStorage(context, 16, "prototype"),
    "shaders.scalar-block-layout": context => scalarBlockLayout(context, false),
    "shaders.scalar-layout-prototype": context => scalarBlockLayout(context, true),
    "shaders.variable-pointers": context => variablePointers(context, false),
    "shaders.variable-pointer-prototype": context => variablePointers(context, true),
    "shaders.subgroup-rotate": context => subgroups(context, false, false),
    "shaders.subgroup-rotate-prototype": context => subgroups(context, false, true),
    "shaders.subgroup-clustered": context => subgroups(context, true, false),
    "shaders.subgroup-clustered-prototype": context => subgroups(context, true, true),
    "shaders.buffer-device-address": bufferDeviceAddress,
    "shaders.buffer-device-address-table-prototype": addressTablePrototype,
    "shaders.vulkan-memory-model": vulkanMemoryModel,
    "shaders.vulkan-device-scope-serial": runSerialCompute,
    "shaders.vulkan-memory-model-queue-family": runQueueFamily,
    "shaders.vulkan-device-scope-bounded-loop": runBoundedLoop,
    "shaders.vulkan-device-scope-control-barrier": runControlBarrier,
    "shaders.vulkan-device-scope-fragment-phased": runPhasedFragment,
    "shaders.vulkan-device-scope-phased-prototype": context => runDeviceScopePrototype(context, storage),
};
