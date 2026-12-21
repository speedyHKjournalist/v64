import { STAGE } from "../../../src/gles/glslang.js";
import "../../../src/browser/glbridge/d3d9-webgpu/d9wg_formats.js";
import { FORMATS } from "../../../src/graphics_adapters/virtio_gpu/venus_device_info.js";
import { GXWriter, VX, VX_MAGIC } from "../../../src/graphics_adapters/renderer_protocol.js";
import { compileSpirv } from "../venus_p1/descriptor-mapping.mjs";

async function nativeSample(device, format, block, readBytes)
{
    const texture = device.createTexture({ format, size: [4, 4], usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING });
    const output = device.createBuffer({ size: 8, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.STORAGE });
    try
    {
        device.queue.writeTexture({ texture }, block, {}, [4, 4]);
        const module = device.createShaderModule({ code: `
@group(0) @binding(0) var image: texture_2d<f32>;
@group(0) @binding(1) var smp: sampler;
@group(0) @binding(2) var<storage, read_write> observed: array<u32>;
@compute @workgroup_size(1) fn main() {
    observed[0] = pack4x8unorm(textureLoad(image, vec2i(0), 0));
    observed[1] = pack4x8unorm(textureSampleLevel(image, smp, vec2f(0.375, 0.125), 0.0));
}` });
        const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module } });
        const entries = [{ binding: 0, resource: texture.createView() }, { binding: 1, resource: device.createSampler() },
            { binding: 2, resource: { buffer: output } }];
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }));
        pass.dispatchWorkgroups(1);
        pass.end();
        device.queue.submit([encoder.finish()]);
        return [...await readBytes(device, output, 8)];
    }
    finally { texture.destroy(); output.destroy(); }
}

export async function blockCompression({ device, check, readBytes })
{
    if(!device.features.has("texture-compression-bc"))
        return { mode: "blocked", reason: "Device lacks texture-compression-bc", evidence: { adapter: device.adapterInfo.vendor } };
    const rawMips = new URLSearchParams(location.search).get("bc-mip");
    const mip = rawMips === "0" ? 0 : 2;
    const source = `#version 450
layout(local_size_x=1) in;
layout(set=0,binding=0) uniform sampler2D image;
layout(set=0,binding=1,std430) buffer Output { uint color; int width; int height; } result;
void main() {
    vec2 uv = vec2(1.5, 0.5) / vec2(textureSize(image, 0));
    result.color = packUnorm4x8(textureLod(image, uv, 0.0));
    ivec2 size = textureSize(image, 2147483647);
    result.width = size.x;
    result.height = size.y;
}`;
    const [{ words }] = await compileSpirv([{ stage: STAGE.compute, source }], check);
    const vx = new globalThis.V86VXExecutor.VXExecutor({ device, formats: FORMATS,
        nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href });
    const batch = new GXWriter(VX_MAGIC);
    const bytes = new Uint8Array(words.buffer, words.byteOffset, words.byteLength);
    batch.command(VX.SHADER_CREATE, [1, bytes.length], bytes);
    batch.command(VX.PIPELINE_CREATE, [2], new TextEncoder().encode(JSON.stringify({ kind: "compute",
        stages: [{ shader: 1, stage: 32, entry: "main", constants: {} }], set_count: 1, push_size: 0 })));
    batch.command(VX.SAMPLER_CREATE, [3, 0, 0, 0, 2, 2, 2, 0, 0, 0, 0, 0, 0x40000000]);
    const checks = [[133, []], [135, [0x38, 0, 0, 0, 0, 0, 0, 0]], [137, [255, 10, 0x1c, 0, 0, 0, 0, 0]]].map(([format, alpha], i) => {
        const [upload, download, output, src, dst, view] = Array.from({ length: 6 }, (_, j) => 10 + i * 6 + j);
        const encoded = Uint8Array.from([...alpha, 0x00, 0xf8, 0, 0, 0, 0, 0, 0]);
        const restored = Uint8Array.from([...alpha, 0xe0, 0x07, 0x00, 0xf8, 8, 0, 0, 0]);
        const d3d = globalThis.D9WGFormats;
        const expected = d3d.expandBCBlocks([d3d.D3DFMT_DXT1, d3d.D3DFMT_DXT3, d3d.D3DFMT_DXT5][i],
            restored, 4, 4, 1, restored.length, restored.length).slice(4, 8);
        batch.command(VX.MEMORY_CREATE, [upload, 64, 0]);
        batch.command(VX.MEMORY_WRITE, [upload, 16, 0, encoded.length], encoded);
        batch.command(VX.MEMORY_CREATE, [download, 64, 0]);
        batch.command(VX.MEMORY_WRITE, [download, 0, 0, 64], new Uint8Array(64).fill(0xa5));
        batch.command(VX.MEMORY_CREATE, [output, 12, 0]);
        for(const id of [src, dst]) batch.command(VX.TEXTURE_CREATE, [id, format, 1, mip ? 8 : 4, 4, 1, mip + 1, 1, 1, 7, 0]);
        const width = mip ? 2 : 4, height = mip ? 1 : 4;
        batch.command(VX.COPY_BUFFER_IMAGE, [1, upload, 16, 0, 12, 8, src, 1, mip, 0, 1, 0, 0, 0, width, height, 1]);
        batch.command(VX.COPY_IMAGE, [src, 1, mip, 0, 0, 0, 0, dst, 1, mip, 0, 0, 0, 0, width, height, 1, 1]);
        batch.command(VX.COPY_BUFFER_IMAGE, [0, download, 32, 0, 12, 8, dst, 1, mip, 0, 1, 0, 0, 0, width, height, 1]);
        batch.command(VX.TEXTURE_READ, [dst, 1, mip, 0, format]);
        batch.command(VX.TEXTURE_WRITE, [dst, 1, mip, 0, restored.length], restored);
        batch.command(VX.TEXTURE_READ, [dst, 1, mip, 0, format + 1000]);
        batch.command(VX.VIEW_CREATE, [view, dst, 1, format, 1, mip, 1, 0, 1, 0, 0, 0, 0]);
        batch.command(VX.BIND_PIPELINE, [2]);
        batch.command(VX.SET_BIND_GROUP, [1 << 16, 2, 0, 0, 1, view, 3, 0, 0, 0, 1, 0, 7, output, 0, 0, 0, 12]);
        batch.command(VX.DISPATCH, [1, 1, 1]);
        return { format, encoded, restored, expected, download, output, view };
    });
    const snapshots = new Map();
    try
    {
        await vx.submit(batch.finish(), { writeResponse(_offset, bytes) {
            snapshots.set(new DataView(bytes.buffer, bytes.byteOffset).getUint32(0, true), bytes.slice(16));
        } });
        check(vx.errors === 0 && !vx.warnings.length && vx.stats.dispatches === 3, vx.warnings.join(" "));
        const evidence = [];
        let blocked = false;
        for(const { format, encoded, restored, expected: expectedPixel, download, output, view } of checks)
        {
            const copied = await readBytes(device, vx.memory(download).buffer, 64);
            const expected = new Uint8Array(64).fill(0xa5);
            expected.set(encoded, 32);
            check(copied.join() === expected.join(), "BC buffer copy changed bytes outside the block for " + format);
            check(snapshots.get(format)?.join() === encoded.join(), "Wrong BC snapshot bytes for " + format);
            check(snapshots.get(format + 1000)?.join() === restored.join(), "Wrong BC restore bytes for " + format);
            const read = await readBytes(device, vx.memory(output).buffer, 12);
            const pixel = read.subarray(0, 4), largeLodDimensions = Array.from(new Uint32Array(read.buffer).subarray(1));
            check(largeLodDimensions.join() === "1,1", "Oversized textureSize level produced " + largeLodDimensions);
            const decoded = !!vx.objects.get(view)?.bcRead;
            check(decoded === (device.adapterInfo.architecture === "swiftshader"), "Wrong BC sampling path");
            const result = { format, mip, encoded: Array.from(encoded), pixel: Array.from(pixel), decoded, largeLodDimensions };
            if(pixel.some((value, i) => Math.abs(value - expectedPixel[i]) > 1))
            {
                const native = await nativeSample(device, FORMATS[format][0], restored, readBytes);
                check(!decoded && native.slice(4).join() === pixel.join() && native.slice(4).join() !== expectedPixel.join(),
                    "Wrong VX BC pixel for " + format + ": " + pixel + ", expected: " + expectedPixel + ", native: " + native);
                result.nativeSample = native;
                blocked = true;
            }
            evidence.push(result);
        }
        return { mode: blocked ? "blocked" : evidence.some(format => format.decoded) ? "emulated" : "native", evidence: { formats: evidence },
            ...(blocked ? { reason: "The device also returns incorrect pixels from the direct WGSL BC sampling control." } : {}) };
    }
    finally { vx.reset(); }
}

export async function nativeBCVolume({ device, check, readBytes })
{
    const required = ["texture-compression-bc-sliced-3d", "texture-compression-unaligned"];
    if(!required.every(name => device.features.has(name)) || device.adapterInfo.isFallbackAdapter)
        return { mode: "blocked", reason: "Native unaligned 3D BC is unavailable", evidence: { adapter: device.adapterInfo.architecture } };
    const source = `#version 450
layout(local_size_x=1) in;
layout(set=0,binding=0) uniform sampler3D image;
layout(set=0,binding=1,std430) buffer Output { uint color0, color1, color2, width, height, depth; } result;
void main() {
    result.color0 = packUnorm4x8(textureLod(image, vec3(0.10, 0.5, 0.25), 0.0));
    result.color1 = packUnorm4x8(textureLod(image, vec3(0.90, 0.5, 0.25), 0.0));
    result.color2 = packUnorm4x8(textureLod(image, vec3(0.90, 0.5, 0.75), 0.0));
    uvec3 size = uvec3(textureSize(image, 0));
    result.width = size.x;
    result.height = size.y;
    result.depth = size.z;
}`;
    const [{ words }] = await compileSpirv([{ stage: STAGE.compute, source }], check);
    const vx = new globalThis.V86VXExecutor.VXExecutor({ device, formats: FORMATS,
        nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href });
    const batch = new GXWriter(VX_MAGIC);
    const format = 141, width = 5, height = 3, depth = 2;
    const shader = 1, pipeline = 2, sampler = 3, upload = 4, download = 5, output = 6, src = 7, dst = 8, view = 9;
    const plain = 10, roundtrip = 11;
    const encoded = new Uint8Array(64);
    // Each block selects the first red and green endpoints for all texels.
    encoded[0] = 255;
    encoded[16] = 64;
    encoded[24] = 128;
    encoded[40] = 255;
    encoded[48] = 128;
    encoded[56] = 255;
    const input = new Uint8Array(encoded.length + 32);
    input.fill(0x11, 0, 32);
    input.set(encoded, 32);
    batch.command(VX.SHADER_CREATE, [shader, words.byteLength], new Uint8Array(words.buffer, words.byteOffset, words.byteLength));
    batch.command(VX.PIPELINE_CREATE, [pipeline], new TextEncoder().encode(JSON.stringify({ kind: "compute",
        stages: [{ shader, stage: 32, entry: "main", constants: {} }], set_count: 1, push_size: 0 })));
    batch.command(VX.SAMPLER_CREATE, [sampler, 0, 0, 0, 2, 2, 2, 0, 0, 0, 0, 0, 0x40000000]);
    batch.command(VX.MEMORY_CREATE, [upload, input.length, 0]);
    batch.command(VX.MEMORY_CREATE, [download, encoded.length, 0]);
    batch.command(VX.MEMORY_CREATE, [output, 24, 0]);
    batch.command(VX.MEMORY_WRITE, [upload, 0, 0, input.length], input);
    for(const [id, slices] of [[src, depth + 1], [dst, depth], [roundtrip, depth]])
        batch.command(VX.TEXTURE_CREATE, [id, format, 2, width, height, slices, 1, 1, 1, 7, 0]);
    batch.command(VX.TEXTURE_CREATE, [plain, 107, 1, 4, 1, 1, 1, depth, 1, 3, 0]);
    batch.command(VX.COPY_BUFFER_IMAGE, [1, upload, 0, 0, 0, 0, src, 1, 0, 0, 1, 0, 0, 0, width, height, depth + 1]);
    batch.command(VX.COPY_IMAGE, [src, 1, 0, 0, 0, 0, 1, dst, 1, 0, 0, 0, 0, 0, width, height, depth, 1]);
    batch.command(VX.COPY_IMAGE, [dst, 1, 0, 0, 0, 0, 0, plain, 1, 0, 0, 1, 0, 0, width, height, depth, 1]);
    batch.command(VX.COPY_IMAGE, [plain, 1, 0, 0, 1, 0, 0, roundtrip, 1, 0, 0, 0, 0, 0, 2, 1, depth, depth]);
    batch.command(VX.COPY_BUFFER_IMAGE, [0, download, 0, 0, 0, 0, roundtrip, 1, 0, 0, 1, 0, 0, 0, width, height, depth]);
    batch.command(VX.VIEW_CREATE, [view, roundtrip, 2, format, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
    batch.command(VX.BIND_PIPELINE, [pipeline]);
    batch.command(VX.SET_BIND_GROUP, [1 << 16, 2, 0, 0, 1, view, sampler, 0, 0, 0, 1, 0, 7, output, 0, 0, 0, 24]);
    batch.command(VX.DISPATCH, [1, 1, 1]);
    try
    {
        await vx.submit(batch.finish(), { writeResponse() {} });
        check(vx.errors === 0 && !vx.warnings.length && vx.stats.dispatches === 1, "BC volume: " + vx.warnings.join(" "));
        const copied = await readBytes(device, vx.memory(download).buffer, encoded.length);
        check(copied.every((byte, i) => byte === encoded[i]), "Volume copy did not preserve compressed block data");
        const read = await readBytes(device, vx.memory(output).buffer, 24);
        const texels = Array.from(read.subarray(0, 12));
        const actualSize = Array.from(new Uint32Array(read.buffer, read.byteOffset + 12, 3));
        check(actualSize.join() === [width, height, depth].join(), "Incorrect Vulkan volume size " + actualSize);
        check(texels.join() === "255,0,0,255,64,128,0,255,128,255,0,255", "Incorrect volume texels " + texels);
        return { mode: "native", evidence: { format, actualSize, texels, copiedBytes: copied.length, sourceDepth: depth + 1,
            sourceZ: 1, intermediate: "R32G32B32A32_UINT", intermediateX: 1 } };
    }
    finally { vx.reset(); }
}
