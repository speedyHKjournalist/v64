import { STAGE } from "../../../src/gles/glslang.js";
import { FORMATS } from "../../../src/graphics_adapters/virtio_gpu/venus_device_info.js";
import { GXWriter, VX, VX_MAGIC } from "../../../src/graphics_adapters/renderer_protocol.js";
import { compileSpirv } from "../venus_p1/descriptor-mapping.mjs";

export async function geometry({ device, readBytes, check }) {
    const shaders = [[STAGE.vertex, `#version 450
layout(location=0) out float seed;
void main() {
    gl_Position = vec4(0.,0.,0.,1.);
    seed = float(gl_VertexIndex * 10 + gl_InstanceIndex);
}`], [STAGE.geometry, `#version 450
layout(points, invocations=2) in;
layout(triangle_strip, max_vertices=5) out;
layout(location=0) in float seed[];
layout(location=0) flat out vec4 tone;
void main() {
    float left = float(gl_InvocationID - 1);
    for (int i = 0; i < 4; ++i) {
        gl_Position = gl_in[0].gl_Position + vec4(left + float(i & 1), float(i & 2) - 1., 0., 0.);
        gl_PrimitiveID = gl_PrimitiveIDIn;
        tone = vec4(float(gl_InvocationID), (seed[0] + float(i * 32)) / 255., 1. - float(gl_InvocationID), 1.);
        EmitVertex();
    }
    EndPrimitive();
    gl_Position = vec4(0.,0.,0.,1.);
    gl_PrimitiveID = gl_PrimitiveIDIn;
    tone = vec4(1.,0.,0.,1.);
    EmitVertex();
    EndPrimitive();
}`], [STAGE.fragment, `#version 450
layout(location=0) flat in vec4 tone;
layout(location=0) out vec4 color;
void main() { color = tone; }`]];
    const words = await Promise.all(shaders.map(async ([stage, source]) => (await compileSpirv([{ stage, source }], check))[0].words));
    // Vulkan does not require debug names. The CTS strips them before use.
    const named = words[1];
    const stripped = Array.from(named.subarray(0, 5));
    for (let i = 5; i < named.length;) {
        const count = named[i] >>> 16, opcode = named[i] & 0xffff;
        check(count && i + count <= named.length, "Invalid geometry SPIR-V instruction");
        if (opcode !== 5 && opcode !== 6) stripped.push(...named.subarray(i, i + count));
        i += count;
    }
    check(stripped.length < named.length, "Expected a geometry shader with removable debug names");
    words[1] = Uint32Array.from(stripped);
    const vx = new globalThis.V86VXExecutor.VXExecutor({ device, formats: FORMATS,
        nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href });
    const batch = new GXWriter(VX_MAGIC);
    const json = value => new TextEncoder().encode(JSON.stringify(value));
    try {
        for (const [i, spirv] of words.entries()) batch.command(VX.SHADER_CREATE, [i + 1, spirv.byteLength],
            new Uint8Array(spirv.buffer, spirv.byteOffset, spirv.byteLength));
        batch.command(VX.PIPELINE_CREATE, [4], json({ kind: "graphics", experimental_geometry: true,
            stages: [1, 8, 16].map((stage, i) => ({ shader: i + 1, stage, entry: "main", constants: {} })),
            buffers: [], attributes: [], topology: 0, targets: [{ format: 37, write_mask: 15 }],
            samples: 1, sample_mask: 0xffffffff, depth: { test: false }, depth_format: 0,
            blend_constants: [0, 0, 0, 0], dynamic: [], set_count: 0, push_size: 0,
        }));
        const width = 8, height = 2;
        batch.command(VX.TEXTURE_CREATE, [5, 37, 1, width, height, 1, 1, 1, 1, 0x13, 0]);
        batch.command(VX.VIEW_CREATE, [6, 5, 1, 37, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
        batch.command(VX.MEMORY_CREATE, [7, width * height * 4, 0]);
        batch.command(VX.BEGIN_PASS, [], json({ colors: [{ view: 6, load: 1, store: 0, clear: [0, 0, 0, 0] }], width, height }));
        batch.command(VX.BIND_PIPELINE, [4]);
        batch.command(VX.DRAW, [1, 1, 2, 3]);
        batch.command(VX.END_PASS, []);
        batch.command(VX.COPY_BUFFER_IMAGE, [0, 7, 0, 0, 0, 0, 5, 1, 0, 0, 1, 0, 0, 0, width, height, 1]);
        batch.command(VX.END, []);
        await vx.submit(batch.finish(), { writeResponse() {} });
        check(vx.objects.get(4)?.gpu && !vx.errors && !vx.warnings.length && vx.stats.geometryDraws === 1 && vx.stats.draws === 1,
            "Geometry draw: " + vx.warnings.join(" "));
        check(vx.objects.get(4).geometry.layout.primitive_id === true, "Missing geometry PrimitiveID output");
        const pixels = await readBytes(device, vx.memory(7).buffer, width * height * 4);
        const varying = [];
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
            const i = (y * width + x) * 4;
            const right = x >= 4;
            const expected = (x % 4 + 0.5) / 4 + (y + 0.5) / 2 < 1 ? 23 : 55;
            check(pixels[i] === (right ? 255 : 0) && pixels[i + 1] === expected &&
                pixels[i + 2] === (right ? 0 : 255) && pixels[i + 3] === 255,
                `Geometry result at ${x},${y}: ${pixels.slice(i, i + 4)} expected green ${expected}`);
            varying.push(pixels[i + 1]);
        }
        return { mode: "emulated", evidence: { coverage: width * height, vertices: 1, invocations: 2,
            maximumEmittedVertices: 5, firstVertex: 2, firstInstance: 3, debugNamesRemoved: true, flatVarying: varying } };
    } finally { vx.reset(); }
}
