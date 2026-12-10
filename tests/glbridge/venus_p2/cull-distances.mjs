import { STAGE } from "../../../src/gles/glslang.js";
import { FORMATS } from "../../../src/graphics_adapters/virtio_gpu/venus_device_info.js";
import { GXWriter, VX, VX_MAGIC } from "../../../src/graphics_adapters/renderer_protocol.js";
import { compileSpirv } from "../venus_p1/descriptor-mapping.mjs";

export async function cullDistances({ device, readBytes, check }) {
    const width = 16, height = 4, size = width * height * 4;
    const vertex = cull => `#version 450
${cull ? "out gl_PerVertex { vec4 gl_Position; float gl_CullDistance[8]; };" : ""}
layout(location=0) out float red;
layout(location=2) flat out uint blue;
void main() {
    vec2 corners[] = vec2[](vec2(0.,0.), vec2(1.,0.), vec2(0.,1.), vec2(0.,1.), vec2(1.,0.), vec2(1.,1.));
    int tile = gl_VertexIndex / 6;
    int vertex = gl_VertexIndex % 6;
    vec2 p = corners[vertex];
    gl_Position = vec4(-1. + (float(tile) + p.x) * 0.5, -1. + p.y * 2., 0., 1.);
    red = float(5 + tile * 40) / 255.;
    blue = uint(tile + 100);
    ${cull ? `for (int i = 0; i < 8; ++i) gl_CullDistance[i] = 1.;
    if (tile == 0) gl_CullDistance[0] = -1.;
    if (tile == 1) {
        gl_CullDistance[0] = vertex % 3 == 0 ? 0. : -1.;
        gl_CullDistance[7] = vertex % 3 == 1 ? 1. : -1.;
    }
    if (tile == 2) gl_CullDistance[7] = -1.;` : ""}
}`;
    const fragment = `#version 450
layout(location=0) in float red;
layout(location=2) flat in uint blue;
layout(location=0) out vec4 color;
void main() { color = vec4(red, 80. / 255., float(blue) / 255., 1.); }`;
    const strip = `#version 450
out gl_PerVertex { vec4 gl_Position; float gl_CullDistance[1]; };
layout(location=0) out float red;
layout(location=2) flat out uint blue;
void main() {
    vec2 p = vec2(gl_VertexIndex & 1, gl_VertexIndex >> 1) * 2. - 1.;
    gl_Position = vec4(p, 0., 1.);
    gl_CullDistance[0] = gl_VertexIndex == 3 ? 1. : -1.;
    red = 45. / 255.;
    blue = 101u;
}`;
    const variants = [[STAGE.vertex, vertex(false)], [STAGE.vertex, vertex(true)], [STAGE.fragment, fragment], [STAGE.vertex, strip]];
    const modules = await Promise.all(variants.map(async ([stage, source]) => (await compileSpirv([{ stage, source }], check))[0].words));
    const vx = new globalThis.V86VXExecutor.VXExecutor({ device, formats: FORMATS,
        nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href });
    try {
        const batch = new GXWriter(VX_MAGIC);
        const json = value => new TextEncoder().encode(JSON.stringify(value));
        for (const [index, words] of modules.entries()) batch.command(VX.SHADER_CREATE, [index + 1, words.byteLength],
            new Uint8Array(words.buffer, words.byteOffset, words.byteLength));
        const texture = 8, view = 9;
        batch.command(VX.TEXTURE_CREATE, [texture, 37, 1, width, height, 1, 1, 1, 1, 0x13, 0]);
        batch.command(VX.VIEW_CREATE, [view, texture, 1, 37, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
        for (const [i, [shader, topology, vertices]] of [[1, 3, 24], [2, 3, 24], [4, 4, 4]].entries()) {
            const pipeline = 5 + i, readback = 10 + i;
            batch.command(VX.PIPELINE_CREATE, [pipeline], json({ kind: "graphics", experimental_cull_distances: i > 0,
                stages: [{ shader, stage: 1, entry: "main", constants: {} }, { shader: 3, stage: 16, entry: "main", constants: {} }],
                buffers: [], attributes: [], topology, targets: [{ format: 37, write_mask: 15 }],
                samples: 1, sample_mask: 0xffffffff, depth: { test: false }, depth_format: 0,
                blend_constants: [0, 0, 0, 0], dynamic: [], set_count: 0, push_size: 0,
            }));
            batch.command(VX.MEMORY_CREATE, [readback, size, 0]);
            batch.command(VX.BEGIN_PASS, [], json({ colors: [{ view, load: 1, store: 0, clear: [0, 0, 0, 0] }], width, height }));
            batch.command(VX.BIND_PIPELINE, [pipeline]);
            batch.command(VX.DRAW, [vertices, 1, 0, 0]);
            batch.command(VX.END_PASS, []);
            batch.command(VX.COPY_BUFFER_IMAGE, [0, readback, 0, 0, 0, 0, texture, 1, 0, 0, 1, 0, 0, 0, width, height, 1]);
        }
        batch.command(VX.END, []);
        await vx.submit(batch.finish(), { writeResponse() {} });
        check([5, 6, 7].every(id => vx.objects.get(id)?.gpu) && !vx.errors && !vx.warnings.length &&
            vx.stats.draws === 3 && vx.stats.cullDistanceDraws === 2, "Cull distance draw: " + vx.warnings.join(" "));
        const coverage = [];
        for (const i of [0, 1]) {
            const pixels = await readBytes(device, vx.memory(10 + i).buffer, size);
            const tileCoverage = [0, 0, 0, 0];
            for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
                const offset = (y * width + x) * 4, tile = x >> 2;
                const kept = i === 0 || (tile & 1) === 1;
                const expected = kept ? [5 + tile * 40, 80, 100 + tile, 255] : [0, 0, 0, 0];
                const actual = pixels.subarray(offset, offset + 4);
                check(actual.every((value, channel) => value === expected[channel]),
                    `Cull distance result in draw ${i} at ${x},${y}: ${actual} expected ${expected}`);
                if (actual[3] === 255) tileCoverage[tile]++;
            }
            coverage.push(tileCoverage);
        }
        let stripCoverage = 0;
        const stripPixels = await readBytes(device, vx.memory(12).buffer, size);
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
            const offset = (y * width + x) * 4;
            const kept = (x + 0.5) / width + (y + 0.5) / height > 1;
            const expected = kept ? [45, 80, 101, 255] : [0, 0, 0, 0];
            const actual = stripPixels.subarray(offset, offset + 4);
            check(actual.every((value, channel) => value === expected[channel]),
                `Strip cull result at ${x},${y}: ${actual} expected ${expected}`);
            if (actual[3] === 255) stripCoverage++;
        }
        return { mode: "emulated", evidence: { activePlanes: [0, 7], size: [width, height], coverage,
            stripCoverage, mixedDistancesAndZeroKeptWhole: true } };
    } finally { vx.reset(); }
}
