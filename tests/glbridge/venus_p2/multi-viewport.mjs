import { STAGE } from "../../../src/gles/glslang.js";
import { FORMATS } from "../../../src/graphics_adapters/virtio_gpu/venus_device_info.js";
import { GXWriter, VX, VX_MAGIC } from "../../../src/graphics_adapters/renderer_protocol.js";
import { compileSpirv } from "../venus_p1/descriptor-mapping.mjs";

export async function multiViewport({ device, readBytes, check }) {
    const shaders = [[STAGE.vertex, `#version 450
layout(location=0) flat out int seed;
void main() {
    seed = gl_VertexIndex;
}`], [STAGE.geometry, `#version 450
layout(points, invocations=2) in;
layout(triangle_strip, max_vertices=4) out;
layout(location=0) flat in int seed[];
layout(location=0) flat out vec2 tone;
void main() {
    for (int i = 0; i < 4; ++i) {
        gl_ViewportIndex = gl_InvocationID;
        gl_Position = vec4((i & 1) == 0 ? -1. : float(1 - seed[0]), float(i & 2) - 1., 0.25, 1.);
        tone = vec2(gl_InvocationID, seed[0]);
        EmitVertex();
    }
    EndPrimitive();
}`], [STAGE.fragment, `#version 450
layout(location=0) flat in vec2 tone;
layout(location=0) out vec4 color;
void main() { color = vec4(tone, gl_FragCoord.z, 1.); }`], [STAGE.vertex, `#version 450
void main() {
    gl_Position = vec4(float(gl_VertexIndex & 1) * 4. - 1., float(gl_VertexIndex & 2) * 2. - 1., 0., 1.);
}`], [STAGE.fragment, `#version 450
layout(location=0) out vec4 color;
void main() {
    if (any(greaterThan(gl_FragCoord.xy, vec2(1.)))) discard;
    color = vec4(0., 1., 1., 1.);
}`]];
    const words = await Promise.all(shaders.map(async ([stage, source]) => (await compileSpirv([{ stage, source }], check))[0].words));
    const vx = new globalThis.V86VXExecutor.VXExecutor({ device, formats: FORMATS,
        nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href });
    const batch = new GXWriter(VX_MAGIC);
    const json = value => new TextEncoder().encode(JSON.stringify(value));
    const stage = (shader, stage) => ({ shader, stage, entry: "main", constants: {} });
    const common = { kind: "graphics", buffers: [], attributes: [], targets: [{ format: 37, write_mask: 15 }],
        samples: 1, sample_mask: 0xffffffff, depth: { test: false }, depth_format: 0,
        blend_constants: [0, 0, 0, 0], dynamic: [], set_count: 0, push_size: 0 };
    const regions = [{ viewport: [1, 1, 6, 5, 0, 1], scissor: [3, 2, 4, 3] },
        { viewport: [8, 2, 6, 5, 0.5, 1], scissor: [8, 3, 4, 3] }];
    const desc = { ...common, topology: 0, stages: [stage(1, 1), stage(2, 8), stage(3, 16)],
        experimental_geometry: true, experimental_viewports: regions };
    try {
        for (const [i, spirv] of words.entries()) batch.command(VX.SHADER_CREATE, [i + 1, spirv.byteLength],
            new Uint8Array(spirv.buffer, spirv.byteOffset, spirv.byteLength));
        batch.command(VX.PIPELINE_CREATE, [6], json(desc));
        batch.command(VX.PIPELINE_CREATE, [7], json({ ...common, topology: 3, stages: [stage(4, 1), stage(5, 16)] }));
        const width = 14, height = 8;
        batch.command(VX.TEXTURE_CREATE, [8, 37, 1, width, height, 1, 1, 1, 1, 0x13, 0]);
        batch.command(VX.VIEW_CREATE, [9, 8, 1, 37, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
        batch.command(VX.MEMORY_CREATE, [10, width * height * 4, 0]);
        batch.command(VX.BEGIN_PASS, [], json({ colors: [{ view: 9, load: 1, store: 0, clear: [0, 0, 0, 0] }], width, height }));
        batch.command(VX.BIND_PIPELINE, [6]);
        batch.command(VX.DRAW, [2, 1, 0, 0]);
        // The last viewport/scissor should not leak into an ordinary following draw.
        batch.command(VX.BIND_PIPELINE, [7]);
        batch.command(VX.DRAW, [3, 1, 0, 0]);
        batch.command(VX.END_PASS, []);
        batch.command(VX.COPY_BUFFER_IMAGE, [0, 10, 0, 0, 0, 0, 8, 1, 0, 0, 1, 0, 0, 0, width, height, 1]);
        batch.command(VX.END, []);
        await vx.submit(batch.finish(), { writeResponse() {} });
        check(vx.objects.get(6)?.geometry?.layout.viewport_index && vx.objects.get(7)?.gpu &&
            !vx.errors && !vx.warnings.length && vx.stats.geometryDraws === 1 && vx.stats.draws === 2,
            "Multi-viewport draw: " + vx.warnings.join(" "));
        const pixels = await readBytes(device, vx.memory(10).buffer, width * height * 4);
        const coverage = [0, 0];
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
            const region = regions.findIndex(({ scissor: [sx, sy, sw, sh] }) => x >= sx && x < sx + sw && y >= sy && y < sy + sh);
            let expected = x === 0 && y === 0 ? [0, 255, 255, 255] : [0, 0, 0, 0];
            if (region >= 0) {
                coverage[region]++;
                const [vx, , vw] = regions[region].viewport;
                const overlay = x + 0.5 < vx + vw / 2;
                expected = [255 * region, overlay ? 255 : 0, region === 0 ? 64 : 159, 255];
            }
            const offset = (y * width + x) * 4, actual = pixels.subarray(offset, offset + 4);
            check(actual.every((value, i) => value === expected[i]),
                `Multi-viewport pixel ${x},${y} read ${actual} expected ${expected}`);
        }
        const overlap = await vx.createPipeline(11, { ...desc, experimental_viewports: [regions[0], regions[0]] });
        check(!overlap.gpu && overlap.error?.includes("must be disjoint"), "Overlapping viewport profile was accepted");
        const ungated = await vx.createPipeline(12, { ...desc, experimental_viewports: undefined });
        check(!ungated.gpu && ungated.error?.includes("ViewportIndex requires experimental viewport routing"),
            "Ungated geometry ViewportIndex: " + ungated.error);
        return { mode: "emulated", evidence: { pixels: width * height, coverage, orderedOverdraw: true,
            distinctDepthRanges: true, followingDraw: true, rejected: ["overlapping scissors", "missing opt-in"] } };
    } finally { vx.reset(); }
}
