// The Vulkan maintenance4 producer and consumer deliberately declare different
// vector widths. Compile them as independent modules, as a guest application can.
import { STAGE } from "../../../src/gles/glslang.js";
import { FORMATS } from "../../../src/graphics_adapters/virtio_gpu/venus_device_info.js";
import { GXWriter, VX, VX_MAGIC } from "../../../src/graphics_adapters/renderer_protocol.js";
import { compileSpirv } from "../venus_p1/descriptor-mapping.mjs";

export async function varyingPrefixes({ device, readBytes, check }) {
    const vertex = `#version 450
layout(location=0) out vec4 values;
layout(location=1) out uvec3 ids;
layout(location=2) out ivec2 signedIds;
void main() {
    vec2 p = vec2((gl_VertexIndex << 1) & 2, gl_VertexIndex & 2);
    gl_Position = vec4(p * 2.-1., 0., 1.);
    values = vec4(0.2, 0.4, 0.8, 1.0); ids = uvec3(21, 53, 119); signedIds = ivec2(-85, 92);
}`;
    // DXVK places an explicit default Index 0 on ordinary color outputs.
    const fragment = `#version 450
layout(location=0) flat in vec2 values;
layout(location=1) flat in uvec2 ids;
layout(location=2) flat in int signedId;
layout(location=0, index=0) out vec4 color;
void main() {
    float first = min(values.x, 3.402823466e38);
    color = vec4(first, values.y, float(ids.y)/255., float(-signedId)/255.);
}`;
    const stages = await Promise.all([[STAGE.vertex, vertex], [STAGE.fragment, fragment]].map(
        async ([stage, source]) => (await compileSpirv([{ stage, source }], check))[0].words));
    const vx = new globalThis.V86VXExecutor.VXExecutor({ device, formats: FORMATS,
        nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href });
    const batch = new GXWriter(VX_MAGIC);
    const json = object => new TextEncoder().encode(JSON.stringify(object));
    try {
        stages.forEach((words, i) => batch.command(VX.SHADER_CREATE, [i + 1, words.byteLength],
            new Uint8Array(words.buffer, words.byteOffset, words.byteLength)));
        batch.command(VX.PIPELINE_CREATE, [3], json({ kind: "graphics",
            stages: [1, 16].map((stage, i) => ({ shader: i + 1, stage, entry: "main", constants: {} })),
            buffers: [], attributes: [], topology: 3, targets: [{ format: 37, write_mask: 15 }],
            samples: 1, sample_mask: 0xffffffff, depth: { test: false }, depth_format: 0,
            blend_constants: [0, 0, 0, 0], dynamic: [], set_count: 0, push_size: 0,
        }));
        batch.command(VX.TEXTURE_CREATE, [4, 37, 1, 2, 2, 1, 1, 1, 1, 0x13, 0]);
        batch.command(VX.VIEW_CREATE, [5, 4, 1, 37, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
        batch.command(VX.MEMORY_CREATE, [6, 16, 0]);
        batch.command(VX.BEGIN_PASS, [], json({ colors: [{ view: 5, load: 1, store: 0, clear: [0, 0, 0, 0] }],
            width: 2, height: 2 }));
        batch.command(VX.BIND_PIPELINE, [3]);
        batch.command(VX.DRAW, [3, 1, 0, 0]);
        batch.command(VX.END_PASS, []);
        batch.command(VX.COPY_BUFFER_IMAGE, [0, 6, 0, 0, 0, 0, 4, 1, 0, 0, 1, 0, 0, 0, 2, 2, 1]);
        batch.command(VX.END, []);
        await vx.submit(batch.finish(), { writeResponse() {} });
        const pipeline = vx.objects.get(3);
        check(pipeline.wideVaryings && pipeline.vertexLink.length && pipeline.gpu && vx.errors === 0 &&
            vx.stats.draws === 1 && !vx.warnings.length,
            "Linked pipeline: " + (pipeline.error || vx.warnings.join(" ")));
        const pixels = Array.from(await readBytes(device, vx.memory(6).buffer, 16));
        const expected = [51, 102, 53, 85];
        check(pixels.every((value, i) => value === expected[i % 4]), "Varying prefix readback: " + pixels);
        return { mode: "emulated", evidence: { widths: [[4, 2], [3, 2], [2, 1]], pixels } };
    } finally { vx.reset(); }
}
