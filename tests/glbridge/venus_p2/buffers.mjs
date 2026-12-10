// Submit real SPIR-V through the VX executor with a descriptor whose bound
// range ends before nonzero guard words in the same allocation.
import "../../../src/browser/glbridge/d3d9-webgpu/d9wg_frame_replayer.js";
import "../../../src/browser/glbridge/vx/precise_occlusion.js";
import { varyingPrefixes } from "./varyings.mjs";
import { blockCompression, nativeBCVolume } from "./bc-textures.mjs";
import { singletonBroadcast } from "./subgroups.mjs";
import { standardLayout } from "./uniform-layout.mjs";
import { nullBufferBindings } from "./null-buffers.mjs";
import { clipDistances } from "./clip-distances.mjs";
import { geometry } from "./geometry.mjs";
import { multiViewport } from "./multi-viewport.mjs";
import { cullDistances } from "./cull-distances.mjs";
import { nonSolid } from "./non-solid.mjs";
import { largePoints } from "./large-points.mjs";
import { scaledVertex } from "./scaled-vertex.mjs";
import { specializedSampler } from "./specialized-sampler.mjs";
import { demote } from "./demote.mjs";
import { preciseOcclusion } from "./precise-occlusion.mjs";
import { robustImages } from "./robust-images.mjs";
import { spirv16 } from "./spirv16.mjs";
import { helperQuery } from "./helper-query.mjs";
import { STAGE } from "../../../src/gles/glslang.js";
import { GXWriter, VX, VX_MAGIC } from "../../../src/graphics_adapters/renderer_protocol.js";
import { compileSpirv } from "../venus_p1/descriptor-mapping.mjs";

const source = `#version 450
layout(local_size_x=1) in;
layout(set=0, binding=0, std430) buffer Input { uvec2 v[]; } data;
layout(set=0, binding=1, std430) buffer Output { uint ix[4]; uvec2 observed[4]; } outp;
void main() {
    uint i = gl_LocalInvocationIndex;
    for (uint k = i; k < 4u; ++k) {
        uint index = outp.ix[k];
        outp.observed[k] = data.v[index];
        data.v[index] = uvec2(300u+k,400u+k);
    }
}`;

async function runBounds({ device, check, readBytes }, shader, data, out, descriptorBytes, expectedRead, expectedData, guard, { type = 7, fixed = false } = {})
{
    const vx = new globalThis.V86VXExecutor.VXExecutor({ device,
        nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href });
    const batch = new GXWriter(VX_MAGIC);
    try
    {
        batch.command(VX.SHADER_CREATE, [1, shader.byteLength], shader);
        const pipeline = { kind: "compute", robust_fixed_buffers: fixed, stages: [{ shader: 1, stage: 32, entry: "main", constants: {} }],
            set_count: 1, push_size: 0 };
        batch.command(VX.PIPELINE_CREATE, [2], new TextEncoder().encode(JSON.stringify(pipeline)));
        for(const [id, bytes] of [[3, data], [4, out]])
        {
            batch.command(VX.MEMORY_CREATE, [id, bytes.byteLength, 0]);
            batch.command(VX.MEMORY_WRITE, [id, 0, 0, bytes.byteLength], new Uint8Array(bytes.buffer));
        }
        batch.command(VX.BIND_PIPELINE, [2]);
        batch.command(VX.SET_BIND_GROUP, [1 << 16, 2, 0, 0, type, 3, 0, 0, 0, descriptorBytes,
            1, 0, 7, 4, 0, 0, 0, out.byteLength]);
        batch.command(VX.DISPATCH, [1, 1, 1]);
        await vx.submit(batch.finish(), { writeResponse() {} });
        check(vx.errors === 0 && vx.stats.dispatches === 1 && !vx.warnings.length, "SSBO dispatch: " + vx.warnings.join(" "));
        const translations = vx.objects.get(2).stageSources[0].shader.translations;
        check(Array.from(translations.values()).some(guard), "Missing range guard");
        const result = async (id, bytes) =>
            Array.from(new bytes.constructor((await readBytes(device, vx.memory(id).buffer, bytes.byteLength)).buffer));
        const observed = (await result(4, out)).slice(4);
        const after = await result(3, data);
        check(observed.join() === expectedRead.join(), "Out-of-range reads: " + observed);
        check(after.join() === expectedData.join(), "Out-of-range writes: " + after);
        return { mode: "emulated", evidence: { descriptorBytes, allocatedBytes: data.byteLength, observed, after } };
    }
    finally { vx.reset(); }
}

async function run(context, fixed = false)
{
    const shaderSource = fixed ? source.replace("v[]", "v[4]") : source;
    const [{ words }] = await compileSpirv([{ stage: STAGE.compute, source: shaderSource }], context.check);
    const data = Uint32Array.of(51, 61, 52, 62, 53, 63, 54, 64);
    const out = new Uint32Array(12);
    out.set([1, 2, 0xffffffff, 0]);
    const shader = new Uint8Array(words.buffer, words.byteOffset, words.byteLength);
    return runBounds(context, shader, data, out, 16, [52, 62, 0, 0, 0, 0, 51, 61], [303, 403, 300, 400, 53, 63, 54, 64],
        t => t.wgsl?.includes("arrayLength("), { fixed });
}

async function packedBounds(context)
{
    const response = await fetch(new URL("./spirv/packed-buffer-bounds.spv", import.meta.url));
    context.check(response.ok, "Cannot load packed bounds SPIR-V shader");
    const shader = new Uint8Array(await response.arrayBuffer());
    const data = Uint16Array.of(0x1234, 0x5678, 0x1111, 0x2222, 0x4545, 0x5454);
    const out = new Uint32Array(8);
    out.set([1, 0x80000000, 0xffffffff, 2]);
    return runBounds(context, shader, data, out, 8, [0x2222, 0, 0, 0], [0x1234, 0x5678, 0x1111, 0x3333, 0x4545, 0x5454],
        t => t.lowering === "compute" && t.wgsl?.includes("vx_offset_mul("));
}

async function atomicBounds(context)
{
    const declaration = `#version 450
layout(local_size_x=1) in;
layout(set=0, binding=0, std430) buffer Input { uint v[3]; } data;
layout(set=0, binding=1, std430) buffer Output { uint ix[4]; uint observed[4]; } outp;
void main() {
    outp.observed[0] = atomicAdd(data.v[outp.ix[0]], 5u);
    outp.observed[1] = atomicExchange(data.v[outp.ix[1]], 400u);
    outp.observed[2] = atomicAdd(data.v[outp.ix[2]], 90u);
    outp.observed[3] = atomicOr(data.v[outp.ix[3]], 0u);
}`;
    const [{ words }] = await compileSpirv([{ stage: STAGE.compute, source: declaration }], context.check);
    const shader = new Uint8Array(words.buffer, words.byteOffset, words.byteLength);
    const input = Uint32Array.of(51, 52, 53, 54);
    const out = new Uint32Array(8);
    out.set([1, 2, 3, 1]);
    const guard = t => t.wgsl?.includes("arrayLength(") && t.wgsl.includes("atomicExchange(");
    const short = await runBounds(context, shader, input, out, 8, [52, 0, 0, 57], [51, 57, 53, 54], guard, { fixed: true });
    const long = await runBounds(context, shader, input, out, 16, [52, 53, 0, 57], [51, 57, 400, 54], guard, { fixed: true });
    return { mode: "emulated", evidence: { short: short.evidence, long: long.evidence } };
}

async function scalarUniform(context)
{
    const source = `#version 450
#extension GL_EXT_scalar_block_layout : require
layout(local_size_x=1) in;
layout(set=0, binding=0, scalar) uniform Input { uint prefix; uvec3 value; uint suffix; } data;
layout(set=0, binding=1, std430) buffer Output { uint sentinel[4]; uint observed[5]; } outp;
void main() {
    outp.observed[0] = data.value.z;
    outp.observed[1] = data.value.x;
    outp.observed[2] = data.value.y;
    outp.observed[3] = data.prefix;
    outp.observed[4] = data.suffix;
}`;
    const [{ words }] = await compileSpirv([{ stage: STAGE.compute, source }], context.check);
    const input = Uint32Array.of(17, 29, 37, 41, 51, 99);
    const shader = new Uint8Array(words.buffer, words.byteOffset, words.byteLength);
    return runBounds(context, shader, input, new Uint32Array(9), 16, [41, 29, 37, 17, 0], input,
        t => t.lowering === "compute" && t.wgsl?.includes("arrayLength("), { type: 6 });
}

export const cases = { "p2.storage-buffer-bounds": run, "p2.packed-buffer-bounds": packedBounds,
    "p2.fixed-storage-buffer-bounds": context => run(context, true),
    "p2.atomic-storage-buffer-bounds": atomicBounds,
    "p2.scalar-uniform": scalarUniform,
    "p2.varying-prefix": varyingPrefixes, "p2.null-buffer-bindings": nullBufferBindings,
    "p2.uniform-standard-layout": standardLayout, "p2.singleton-broadcast": singletonBroadcast, "p2.bc-textures": blockCompression,
    "p2.bc-native": nativeBCVolume,
    "p2.clip-distances": clipDistances, "p2.geometry": geometry, "p2.multi-viewport": multiViewport,
    "p2.cull-distances": cullDistances, "p2.non-solid": nonSolid, "p2.large-points": largePoints,
    "p2.scaled-vertex": scaledVertex,
    "p2.specialized-sampler": specializedSampler,
    "p2.fragment-demote": demote, "p2.precise-occlusion": preciseOcclusion,
    "p2.robust-images": robustImages, "p2.spirv16": spirv16, "p2.helper-query": helperQuery };
