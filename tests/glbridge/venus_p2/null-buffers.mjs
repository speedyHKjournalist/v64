import { STAGE } from "../../../src/gles/glslang.js";
import { FORMATS } from "../../../src/graphics_adapters/virtio_gpu/venus_device_info.js";
import { GXWriter, VX, VX_MAGIC } from "../../../src/graphics_adapters/renderer_protocol.js";
import { compileSpirv } from "../venus_p1/descriptor-mapping.mjs";

export async function nullBufferBindings({ device, check, readBytes })
{
    const source = `#version 450
layout(local_size_x=1) in;
layout(set=0,binding=0,std430) buffer Data { uint words[]; } data;
layout(set=0,binding=1,std140) uniform Constants { uvec4 value; } params;
layout(set=0,binding=2,std430) buffer Result { uint step; uint records[20]; } result;
layout(set=0,binding=3) uniform sampler2D sampledImage;
void main() {
    uint base = 5u * result.step++;
    result.records[base] = data.words[0];
    atomicExchange(data.words[0], 43u);
    result.records[base+1u] = data.words[0];
    result.records[base+2u] = params.value.y;
    result.records[base+3u] = uint(data.words.length());
    result.records[base+4u] = packUnorm4x8(textureLod(sampledImage, vec2(0.5), 0.0));
}`;
    const [{ words }] = await compileSpirv([{ stage: STAGE.compute, source }], check);
    const vx = new globalThis.V86VXExecutor.VXExecutor({ device, formats: FORMATS,
        nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href });
    const batch = new GXWriter(VX_MAGIC);
    try
    {
        batch.command(VX.SHADER_CREATE, [1, words.byteLength], new Uint8Array(words.buffer, words.byteOffset, words.byteLength));
        batch.command(VX.PIPELINE_CREATE, [2], new TextEncoder().encode(JSON.stringify({ kind: "compute",
            null_descriptors: true, stages: [{ shader: 1, stage: 32, entry: "main", constants: {} }], set_count: 1, push_size: 0 })));
        for(const [id, words] of [[3, [97, 101]], [4, [1, 13, 2, 3]], [5, Array(21).fill(0)], [6, [0xff5a1e0a]]])
        {
            const bytes = new Uint8Array(Uint32Array.from(words).buffer);
            batch.command(VX.MEMORY_CREATE, [id, bytes.length, 0]);
            batch.command(VX.MEMORY_WRITE, [id, 0, 0, bytes.length], bytes);
        }
        batch.command(VX.TEXTURE_CREATE, [7, 37, 1, 1, 1, 1, 1, 1, 1, 0x7, 0]);
        batch.command(VX.VIEW_CREATE, [8, 7, 1, 37, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
        batch.command(VX.COPY_BUFFER_IMAGE, [1, 6, 0, 0, 0, 0, 7, 1, 0, 0, 1, 0, 0, 0, 1, 1, 1]);
        batch.command(VX.SAMPLER_CREATE, [9, 0, 0, 0, 2, 2, 2, 0, 0, 0, 0, 0, 0]);
        batch.command(VX.BIND_PIPELINE, [2]);
        for(const uniformRange of [0, 16, 0, 4])
        {
            const live = uniformRange > 0;
            batch.command(VX.SET_BIND_GROUP, [1 << 16, 4,
                0, 0, 7, live ? 3 : 0, 0, 0, 0, live ? 8 : 0,
                1, 0, 6, live ? 4 : 0, 0, 0, 0, uniformRange,
                2, 0, 7, 5, 0, 0, 0, 84,
                3, 0, 1, live ? 8 : 0, 9, 0, 0, 0]);
            batch.command(VX.DISPATCH, [1, 1, 1]);
        }
        batch.command(VX.END, []);
        await vx.submit(batch.finish(), { writeResponse() {} });
        check(vx.stats.dispatches === 4 && vx.errors === 0 && !vx.warnings.length, vx.warnings.join(" "));
        const read = async (id, size) => Array.from(new Uint32Array((await readBytes(device, vx.memory(id).buffer, size)).buffer));
        const observed = await read(5, 84), live = await read(3, 8);
        check(observed.join() === [4, 0, 0, 0, 0, 0, 97, 43, 13, 2, 0xff5a1e0a,
            0, 0, 0, 0, 0, 43, 43, 0, 2, 0xff5a1e0a].join(), "Null and short range observation: " + observed);
        check(live.join() === "43,101", "Unaffected neighbor: " + live);
        return { mode: "emulated", evidence: { observed, live } };
    }
    finally { vx.reset(); }
}
