import { STAGE } from "../../../src/gles/glslang.js";
import { GXWriter, VX, VX_MAGIC } from "../../../src/graphics_adapters/renderer_protocol.js";
import { FORMATS } from "../../../src/graphics_adapters/virtio_gpu/venus_device_info.js";
import { compileSpirv } from "../venus_p1/descriptor-mapping.mjs";

const source = `#version 450
layout(local_size_x=1) in;
layout(set=0,binding=0) uniform usampler2DArray sampled;
layout(set=0,binding=1,r32ui) uniform uimage2D dest;
layout(set=0,binding=2,std430) buffer Output { ivec4 coords[7]; uint words[19]; } result;
layout(set=0,binding=3) uniform usampler2DMS multisampled;
void main() {
    for (uint i = 0; i < 7; ++i) {
        ivec4 query = result.coords[i];
        result.words[i] = texelFetch(sampled, query.xyz, query.w).x;
        result.words[i + 7] = imageLoad(dest, query.xy).x;
    }
    imageStore(dest, ivec2(1, 1), uvec4(99));
    imageStore(dest, ivec2(2, 0), uvec4(81));
    imageStore(dest, ivec2(0, 2), uvec4(82));
    imageStore(dest, ivec2(-1, 0), uvec4(83));
    result.words[14] = texelFetch(sampled, ivec3(0), 2147483647).x;
    result.words[15] = texelFetch(multisampled, ivec2(1), 3).x;
    result.words[16] = texelFetch(multisampled, ivec2(1), -1).x;
    result.words[17] = texelFetch(multisampled, ivec2(1), 4).x;
    result.words[18] = texelFetch(multisampled, ivec2(2), 1).x;
}`;

export async function robustImages({ device, check, readBytes })
{
    const [{ words }] = await compileSpirv([{ stage: STAGE.compute, source }], check);
    const vx = new globalThis.V86VXExecutor.VXExecutor({ device, formats: FORMATS,
        nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href });
    const batch = new GXWriter(VX_MAGIC);
    const out = new Int32Array(48);
    out.set([1, 0, 0, 0, 1, 0, 1, 0, 2, 0, 0, 0, 0, 1, 0, 0,
        -1, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, -1]);
    const data = Uint32Array.of(36, 37, 46, 47, 51, 60, 61, 62);
    try
    {
        batch.command(VX.SHADER_CREATE, [1, words.byteLength], new Uint8Array(words.buffer, words.byteOffset, words.byteLength));
        batch.command(VX.PIPELINE_CREATE, [2], new TextEncoder().encode(JSON.stringify({ kind: "compute", robust_images: true,
            stages: [{ shader: 1, stage: 32, entry: "main", constants: {} }], set_count: 1, push_size: 0 })));
        for(const [id, bytes] of [[3, data], [4, out], [5, new Uint32Array(4)]])
        {
            batch.command(VX.MEMORY_CREATE, [id, bytes.byteLength, 0]);
            batch.command(VX.MEMORY_WRITE, [id, 0, 0, bytes.byteLength], new Uint8Array(bytes.buffer));
        }
        batch.command(VX.TEXTURE_CREATE, [6, 98, 1, 4, 2, 1, 2, 3, 1, 7, 0]);
        batch.command(VX.VIEW_CREATE, [7, 6, 5, 98, 1, 1, 1, 1, 2, 0, 0, 0, 0]);
        batch.command(VX.COPY_BUFFER_IMAGE, [1, 3, 0, 0, 0, 0, 6, 1, 1, 1, 2, 0, 0, 0, 2, 1, 1]);
        batch.command(VX.TEXTURE_CREATE, [8, 98, 1, 2, 2, 1, 1, 1, 1, 11, 0]);
        batch.command(VX.VIEW_CREATE, [9, 8, 1, 98, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
        batch.command(VX.COPY_BUFFER_IMAGE, [1, 3, 16, 0, 0, 0, 8, 1, 0, 0, 1, 0, 0, 0, 2, 2, 1]);
        batch.command(VX.TEXTURE_CREATE, [10, 41, 1, 2, 2, 1, 1, 1, 4, 0x15, 0]);
        batch.command(VX.VIEW_CREATE, [11, 10, 1, 41, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
        batch.command(VX.CLEAR_IMAGE, [10, 1, 0, 1, 0, 1, 45, 0, 0, 1]);
        batch.command(VX.BIND_PIPELINE, [2]);
        batch.command(VX.SET_BIND_GROUP, [1 << 16, 4, 0, 0, 2, 7, 0, 0, 0, 0,
            1, 0, 3, 9, 0, 0, 0, 0, 2, 0, 7, 4, 0, 0, 0, out.byteLength, 3, 0, 2, 11, 0, 0, 0, 0]);
        batch.command(VX.DISPATCH, [1, 1, 1]);
        batch.command(VX.COPY_BUFFER_IMAGE, [0, 5, 0, 0, 0, 0, 8, 1, 0, 0, 1, 0, 0, 0, 2, 2, 1]);
        batch.command(VX.END, []);
        await vx.submit(batch.finish(), { writeResponse() {} });
        check(vx.stats.dispatches === 1 && vx.errors === 0 && !vx.warnings.length, vx.warnings.join(" "));
        const read = async (id, len) => Array.from(new Uint32Array((await readBytes(device, vx.memory(id).buffer, len)).buffer));
        const result = (await read(4, out.byteLength)).slice(28, 47), image = await read(5, 16);
        check(result.join() === "37,47,0,0,0,0,0,60,60,0,61,0,51,51,0,45,0,0,0", "Image bounds reads " + result);
        check(image.join() === "51,60,61,99", "Image bounds writes " + image);
        return { mode: "emulated", evidence: { readback: result, image } };
    }
    finally { vx.reset(); }
}
