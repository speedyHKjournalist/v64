import "../../../src/browser/glbridge/d3d9-webgpu/d9wg_frame_replayer.js";
import "../../../src/browser/glbridge/vx/precise_occlusion.js";
import "../../../src/browser/glbridge/vx/vx_executor.js";
import { STAGE } from "../../../src/gles/glslang.js";
import { FORMATS } from "../../../src/graphics_adapters/virtio_gpu/venus_device_info.js";
import { GXWriter, VX, VX_MAGIC } from "../../../src/graphics_adapters/renderer_protocol.js";
import { compileSpirv } from "../venus_p1/descriptor-mapping.mjs";

export const cases = { "p3.texel-buffer-formats": async ({ device, check, readBytes }) => {
    const source = `#version 450
layout(local_size_x=1) in;
layout(set=0,binding=0) uniform usamplerBuffer uintViews[2];
layout(set=0,binding=1) uniform isamplerBuffer intViews[2];
layout(set=0,binding=2) uniform samplerBuffer floatViews[4];
layout(set=0,binding=3,rgba8ui) writeonly uniform uimageBuffer byteViews[2];
layout(set=0,binding=4,rgba16i) writeonly uniform iimageBuffer shortView;
layout(set=0,binding=5,std430) buffer Result { uvec4 words[16]; } result;
void main() {
    int i = int(gl_WorkGroupID.x), pair = i & 1;
    result.words[4 * i] = texelFetch(uintViews[pair], i);
    result.words[4 * i + 1] = uvec4(texelFetch(intViews[pair], i));
    result.words[4 * i + 2] = floatBitsToUint(texelFetch(floatViews[i], i == 0 ? 1 : 0));
    result.words[4 * i + 3] = uvec4(textureSize(uintViews[pair]), textureSize(intViews[pair]), textureSize(floatViews[i]), 0);
    imageStore(byteViews[pair], 1 + (i >> 1), uvec4(240 + i, 37 + i, 191 - i, 255));
    imageStore(shortView, i + 1, ivec4(-32768 + i, 32767 - i, -64 - i, 40 + i));
}`;
    const [{ words }] = await compileSpirv([{ stage: STAGE.compute, source }], check);
    const vx = new globalThis.V86VXExecutor.VXExecutor({
        device, formats: FORMATS, nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href,
    });
    try {
        const stream = new GXWriter(VX_MAGIC);
        const uniformViews = [
            [0, 0, 13, 5, [13, 31, 99, 181, 251]],
            [0, 1, 20, 6, [21, 22, 43, 44, 61, 62]],
            [1, 0, 75, 6, [0x00, 0x80, 0x01, 0x00, 0xf9, 0xff]],
            [1, 1, 82, 12, [1, 0, 2, 0, 0x78, 0xec, 0x29, 0x09, 3, 0, 4, 0]],
            [2, 0, 76, 6, [0x00, 0x3c, 0x00, 0xc0, 0x00, 0x38]],
            [2, 1, 44, 4, [255, 0, 0, 255]],
            [2, 2, 64, 4, [255, 3, 0, 192]],
            [2, 3, 122, 4, [0xc0, 0x03, 0x20, 0x70]],
        ];
        const stride = device.limits.minStorageBufferOffsetAlignment;
        const descriptors = [];
        stream.command(VX.MEMORY_CREATE, [1, uniformViews.length * stride, 0]);
        for(const [i, [binding, element, format, size, raw]] of uniformViews.entries()) {
            const bytes = new Uint8Array((raw.length + 3) & ~3).fill(0xa5);
            bytes.set(raw);
            stream.command(VX.MEMORY_WRITE, [1, i * stride, 0, bytes.length], bytes);
            descriptors.push(binding, element, 4, 1, format, i * stride, 0, size);
        }
        const poison = new Uint8Array(2 * stride + 48).fill(0xa5);
        stream.command(VX.MEMORY_CREATE, [2, poison.length, 0]);
        stream.command(VX.MEMORY_WRITE, [2, 0, 0, poison.length], poison);
        stream.command(VX.MEMORY_CREATE, [3, 256, 0]);
        descriptors.push(3, 0, 5, 2, 41, 0, 0, 16, 3, 1, 5, 2, 55, stride, 0, 16,
            4, 0, 5, 2, 96, 2 * stride, 0, 48, 5, 0, 7, 3, 0, 0, 0, 256);
        stream.command(VX.SHADER_CREATE, [4, words.byteLength], new Uint8Array(words.buffer, words.byteOffset, words.byteLength));
        stream.command(VX.PIPELINE_CREATE, [5], new TextEncoder().encode(JSON.stringify({
            kind: "compute", stages: [{ shader: 4, stage: 32, entry: "main", constants: {} }],
            set_count: 1, push_size: 0, texel_buffers: true,
        })));
        stream.command(VX.BIND_PIPELINE, [5]);
        stream.command(VX.SET_BIND_GROUP, [65536, descriptors.length / 8, ...descriptors]);
        stream.command(VX.DISPATCH, [4, 1, 1]);
        await vx.submit(stream.finish(), { writeResponse() {} });
        check(vx.errors === 0 && vx.stats.dispatches === 1 && !vx.warnings.length, vx.warnings.join("\n"));

        const expected = [
            [13, 0, 0, 1], [-32768, 0, 0, 1], [0xc0000000, 0, 0, 0x3f800000], [5, 3, 3, 0],
            [43, 44, 0, 1], [-5000, 2345, 0, 1], [0, 0, 0x3f800000, 0x3f800000], [3, 3, 1, 0],
            [99, 0, 0, 1], [-7, 0, 0, 1], [0x3f800000, 0, 0, 0x3f800000], [5, 3, 1, 0],
            [0, 0, 0, 1], [0, 0, 0, 1], [0x3f800000, 0x40000000, 0x3f000000, 0x3f800000], [3, 3, 1, 0],
        ];
        const values = new Uint32Array((await readBytes(device, vx.memory(3).buffer, 256)).buffer);
        check(values.join() === expected.flat().map(value => value >>> 0).join(), "decoded texels and lengths: " + values);
        const bytes = await readBytes(device, vx.memory(2).buffer, poison.length);
        const expectedStores = poison.slice();
        const store = new DataView(expectedStores.buffer);
        for(let i = 0; i < 4; i++) {
            expectedStores.set([240 + i, 37 + i, 191 - i, 255], (i & 1) * stride + (1 + (i >> 1)) * 4);
            [-32768 + i, 32767 - i, -64 - i, 40 + i].forEach((channel, c) => {
                store.setInt16(2 * stride + (i + 1) * 8 + c * 2, channel, true);
            });
        }
        check(bytes.every((value, i) => value === expectedStores[i]), "packed image stores or adjacent bytes differ");
        return { mode: "emulated", evidence: { loads: expected.length / 4 * 3, stores: 8, verifiedBytes: bytes.length } };
    } finally {
        vx.reset();
    }
} };
