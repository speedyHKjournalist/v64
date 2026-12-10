import { STAGE } from "../../../src/gles/glslang.js";
import { FORMATS, format_properties } from "../../../src/graphics_adapters/virtio_gpu/venus_device_info.js";
import { GXWriter, VX, VX_MAGIC } from "../../../src/graphics_adapters/renderer_protocol.js";
import { compileSpirv } from "../venus_p1/descriptor-mapping.mjs";

export async function scaledVertex({ device, check, readBytes }) {
    const vertex = `#version 450
layout(location=0) in vec4 u;
layout(location=1) in vec2 s;
layout(location=2) in vec4 z;
layout(location=0) flat out vec4 value;
void main() {
    const vec2 positions[] = vec2[](vec2(-1., -1.), vec2(3., -1.), vec2(-1., 3.));
    gl_Position = vec4(positions[gl_VertexIndex], .5, 1.);
    value = vec4(u.y, s.x, z.w, float(all(equal(u, vec4(1.,128.,254.,255.))) &&
        all(equal(s, vec2(-32768.,32767.))) && all(equal(z, vec4(-400.,-1.,1.,400.)))));
}`;
    const fragment = `#version 450
layout(location=0) flat in vec4 value;
layout(location=0) out vec4 color;
void main() { color = value; }`;
    const modules = await Promise.all([[STAGE.vertex, vertex], [STAGE.fragment, fragment]].map(async ([stage, source]) =>
        (await compileSpirv([{ stage, source }], check))[0].words));
    const vx = new globalThis.V86VXExecutor.VXExecutor({ device, formats: FORMATS,
        nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href });
    const batch = new GXWriter(VX_MAGIC);
    const json = value => new TextEncoder().encode(JSON.stringify(value));
    const width = 8, height = 8, bytes = width * height * 16;
    const pipeline = 3, vertices = 4, index = 5, image = 6, view = 7, output = 8;
    const formats = [39, 80, 94];
    for(const format of formats) {
        const features = format_properties(format);
        check(features.bufferFeatures === 0x40 && features.optimalTilingFeatures === 0, `Scaled format ${format} features`);
    }
    for(const [i, code] of modules.entries())
        batch.command(VX.SHADER_CREATE, [i + 1, code.byteLength], new Uint8Array(code.buffer, code.byteOffset, code.byteLength));
    const data = new Uint8Array(64);
    for(let i = 0; i < 3; i++) data.set([1, 128, 254, 255], 5 + i * 5);
    const words = new DataView(data.buffer);
    words.setInt16(40, -32768, true);
    words.setInt16(42, 32767, true);
    [-400, -1, 1, 400].forEach((value, i) => words.setInt16(53 + 2 * i, value, true));
    const indices = new Uint8Array(Uint16Array.of(99, 7, 8, 9).buffer);
    for(const [id, values] of [[vertices, data], [index, indices]]) {
        batch.command(VX.MEMORY_CREATE, [id, values.byteLength, 0]);
        batch.command(VX.MEMORY_WRITE, [id, 0, 0, values.byteLength], values);
    }
    batch.command(VX.MEMORY_CREATE, [output, bytes, 0]);
    batch.command(VX.TEXTURE_CREATE, [image, 109, 1, width, height, 1, 1, 1, 1, 0x11, 0]);
    batch.command(VX.VIEW_CREATE, [view, image, 1, 109, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
    batch.command(VX.PIPELINE_CREATE, [pipeline], json({ kind: "graphics",
        stages: [{ shader: 1, stage: 1, entry: "main", constants: {} }, { shader: 2, stage: 16, entry: "main", constants: {} }],
        buffers: [{ binding: 0, stride: 5, rate: 0 }, { binding: 1, stride: 4, rate: 1 }, { binding: 2, stride: 0, rate: 0 }],
        attributes: formats.map((format, binding) => ({ format, binding, location: binding, offset: 0 })),
        topology: 3, cull: 0, front: 0, samples: 1, sample_mask: 0xffffffff, targets: [{ format: 109, write_mask: 15 }],
        blend_constants: [0, 0, 0, 0], depth_format: 0, set_count: 0, push_size: 0, dynamic: [],
    }));
    batch.command(VX.BEGIN_PASS, [], json({ colors: [{ view, load: 1, store: 0, clear: [0, 0, 0, 0] }], width, height }));
    batch.command(VX.BIND_PIPELINE, [pipeline]);
    for(const [binding, [start, size]] of [[5, 14], [32, 12], [53, 8]].entries())
        batch.command(VX.SET_VERTEX_BUFFER, [binding, vertices, start, 0, size, 0]);
    batch.command(VX.SET_INDEX_BUFFER, [index, 0, 0, indices.byteLength, 0, 0]);
    batch.command(VX.DRAW_INDEXED, [3, 1, 1, -7, 2]);
    batch.command(VX.END_PASS, []);
    batch.command(VX.COPY_BUFFER_IMAGE, [0, output, 0, 0, 0, 0, image, 1, 0, 0, 1, 0, 0, 0, width, height, 1]);
    try {
        await vx.submit(batch.finish(), { writeResponse() {} });
        check(vx.stats.packedDraws === 1 && !vx.errors && !vx.warnings.length, vx.warnings.join(" "));
        const read = await readBytes(device, vx.memory(output).buffer, bytes);
        const actual = new Float32Array(read.buffer, read.byteOffset, bytes / 4);
        const expected = [128, -32768, 400, 1];
        check(actual.every((value, i) => value === expected[i % 4]), `Scaled vertex colors: ${actual.slice(0, 8)}`);
        return { mode: "emulated", evidence: { formats, firstIndex: 1, baseVertex: -7, color: expected } };
    } finally { vx.reset(); }
}
