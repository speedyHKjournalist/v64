import { STAGE } from "../../../src/gles/glslang.js";
import { GXWriter, VX, VX_MAGIC } from "../../../src/graphics_adapters/renderer_protocol.js";
import { compileSpirv } from "../venus_p1/descriptor-mapping.mjs";

export async function standardLayout({ device, check, readBytes })
{
    const source = `#version 450
#extension GL_EXT_scalar_block_layout : require
layout(local_size_x=1) in;
layout(set=0,binding=0,std430) uniform Data { uvec2 pairs[5]; } inputData;
layout(set=0,binding=1,std430) buffer Result { uint result[5]; };
void main() {
    uint i = gl_GlobalInvocationID.x;
    result[i] = inputData.pairs[4u-i].x + inputData.pairs[i].y;
}`;
    const [{ words }] = await compileSpirv([{ stage: STAGE.compute, source }], check);
    const vx = new globalThis.V86VXExecutor.VXExecutor({ device,
        nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href });
    const batch = new GXWriter(VX_MAGIC);
    try {
        batch.command(VX.SHADER_CREATE, [1, words.byteLength], new Uint8Array(words.buffer, words.byteOffset, words.byteLength));
        batch.command(VX.PIPELINE_CREATE, [2], new TextEncoder().encode(JSON.stringify({ kind: "compute",
            stages: [{ stage: 32, shader: 1, entry: "main", constants: {} }], set_count: 1, push_size: 0 })));
        const input = Uint32Array.of(10, 7, 20, 9, 30, 3, 40, 23, 50, 11);
        batch.command(VX.MEMORY_CREATE, [3, 40, 0]);
        batch.command(VX.MEMORY_CREATE, [4, 20, 0]);
        batch.command(VX.MEMORY_WRITE, [3, 0, 0, 40], new Uint8Array(input.buffer));
        batch.command(VX.BIND_PIPELINE, [2]);
        batch.command(VX.SET_BIND_GROUP, [1 << 16, 2, 0, 0, 6, 3, 0, 0, 0, 40, 1, 0, 7, 4, 0, 0, 0, 20]);
        batch.command(VX.DISPATCH, [5, 1, 1]);
        batch.command(VX.END, []);
        await vx.submit(batch.finish(), { writeResponse() {} });
        check(vx.stats.dispatches === 1 && vx.errors === 0 && !vx.warnings.length, vx.warnings.join(" "));
        const result = Array.from(new Uint32Array((await readBytes(device, vx.memory(4).buffer, 20)).buffer));
        check(result.join() === "57,49,33,43,21", "Uniform std430 uvec2 array: " + result);
        const native = navigator.gpu.wgslLanguageFeatures.has("uniform_buffer_standard_layout");
        const kind = vx.objects.get(2).groups.get(0).get(0);
        check(kind === (native ? "uniform" : "storage"), "Unexpected std430 resource binding: " + kind);
        return { mode: native ? "native" : "emulated", evidence: { feature: native, binding: kind, strideBytes: 8, result } };
    } finally { vx.reset(); }
}
