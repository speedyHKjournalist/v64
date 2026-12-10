import "../../../src/browser/glbridge/vx/polygon.js";
import { STAGE } from "../../../src/gles/glslang.js";
import { FORMATS } from "../../../src/graphics_adapters/virtio_gpu/venus_device_info.js";
import { GXWriter, VX, VX_MAGIC } from "../../../src/graphics_adapters/renderer_protocol.js";
import { compileSpirv } from "../venus_p1/descriptor-mapping.mjs";

export async function nonSolid({ device, readBytes, check }) {
    const vertex = ({ uniform = false, indexed = false } = {}) => `#version 450
${uniform ? "layout(set=0,binding=0,std140) uniform FlatColor { uvec4 value; } flatColor;" : ""}
${indexed ? "layout(location=0) in vec2 position;" : ""}
layout(location=0) out float green;
layout(location=1) flat out uint red;
void main() {
    vec2 p[] = vec2[](vec2(-2.,0.), vec2(.5,-.8), vec2(.5,.8));
    gl_Position = ${indexed ? "vec4(position, gl_InstanceIndex == 7 ? 0. : 2., 1.)" : "vec4(p[gl_VertexIndex], 0., 1.)"};
    green = gl_VertexIndex == 0 ? 0. : 1.;
    red = gl_VertexIndex == 0 ? ${uniform ? "flatColor.value.x" : "200u"} : 1u;
}`;
    const fragment = `#version 450
layout(location=0) in float green;
layout(location=1) flat in uint red;
layout(location=0) out vec4 color;
void main() { color = vec4(float(red) / 255., green, 80. / 255., 1.); }`;
    const modules = await Promise.all([
        [1, STAGE.vertex, vertex({ uniform: true })], [2, STAGE.fragment, fragment],
        [13, STAGE.vertex, vertex()], [15, STAGE.vertex, vertex({ indexed: true })],
    ].map(async ([id, stage, source]) => [id, (await compileSpirv([{ stage, source }], check))[0].words]));
    const width = 16, height = 16, size = width * height * 4;
    const vx = new globalThis.V86VXExecutor.VXExecutor({ device, formats: FORMATS,
        nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href });
    try {
        const batch = new GXWriter(VX_MAGIC);
        const json = value => new TextEncoder().encode(JSON.stringify(value));
        for (const [id, words] of modules) batch.command(VX.SHADER_CREATE, [id, words.byteLength],
            new Uint8Array(words.buffer, words.byteOffset, words.byteLength));
        const texture = 6, view = 7;
        const color = 11, positions = 16, index16 = 17, index32 = 18;
        const colorData = new Uint32Array([200, 0, 0, 0]);
        const positionData = new Float32Array([9, 9, -2, 0, 0.5, -0.8, 0.5, 0.8]);
        const index16Data = new Uint16Array([909, 134, 77, 21, 22, 23, 62, 0]);
        const index32Data = new Uint32Array([100000, 100001, 131103, 131104, 131105]);
        for (const [id, data] of [[color, colorData], [positions, positionData], [index16, index16Data], [index32, index32Data]]) {
            batch.command(VX.MEMORY_CREATE, [id, data.byteLength, 0]);
            batch.command(VX.MEMORY_WRITE, [id, 0, 0, data.byteLength], new Uint8Array(data.buffer));
        }
        batch.command(VX.TEXTURE_CREATE, [texture, 37, 1, width, height, 1, 1, 1, 1, 0x13, 0]);
        batch.command(VX.VIEW_CREATE, [view, texture, 1, 37, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
        const draws = [
            { pipeline: 3, readback: 8, polygon: 1, cull: 0, nullDescriptors: true },
            { pipeline: 4, readback: 9, polygon: 2, cull: 0 },
            { pipeline: 5, readback: 10, polygon: 1, cull: 2 },
            { pipeline: 12, readback: 14, polygon: 2, cull: 0, robust: true, nullDescriptors: true },
            { pipeline: 19, readback: 20, polygon: 1, cull: 0, index: { id: index16, type: 0, offset: 2, size: 12, first: 2, base: -21 } },
            { pipeline: 21, readback: 22, polygon: 2, cull: 0, index: { id: index32, type: 1, offset: 4, size: 16, first: 1, base: -131103 } },
        ];
        for (const { pipeline, readback, polygon, cull, robust, index, nullDescriptors } of draws) {
            const uniform = !robust && !index;
            batch.command(VX.PIPELINE_CREATE, [pipeline], json({ kind: "graphics", experimental_non_solid: true,
                stages: [{ shader: index ? 15 : robust ? 13 : 1, stage: 1, entry: "main", constants: {} },
                    { shader: 2, stage: 16, entry: "main", constants: {} }],
                buffers: index ? [{ binding: 0, stride: 8, rate: 0 }] : [],
                attributes: index ? [{ binding: 0, location: 0, format: 103, offset: 0 }] : [],
                topology: 3, polygon, cull, front: 0, targets: [{ format: 37, write_mask: 15 }],
                samples: 1, sample_mask: 0xffffffff, depth: { test: false }, depth_format: 0,
                viewport: { x: 2.25, y: 2, width: 12, height: 12, minDepth: 0, maxDepth: 1 },
                blend_constants: [0, 0, 0, 0], dynamic: [], set_count: uniform ? 1 : 0, push_size: 0,
                robust_fixed_buffers: robust, robust_images: robust, null_descriptors: nullDescriptors,
            }));
            batch.command(VX.MEMORY_CREATE, [readback, size, 0]);
            batch.command(VX.BEGIN_PASS, [], json({ colors: [{ view, load: 1, store: 0, clear: [0, 0, 0, 0] }], width, height }));
            batch.command(VX.BIND_PIPELINE, [pipeline]);
            if (uniform) batch.command(VX.SET_BIND_GROUP, [0, 1, 0, 0, 6, color, 0, 0, 0, colorData.byteLength]);
            if (index) {
                batch.command(VX.SET_VERTEX_BUFFER, [0, positions, 8, 0, positionData.byteLength - 8, 0]);
                batch.command(VX.SET_INDEX_BUFFER, [index.id, index.offset, 0, index.size, 0, index.type]);
                batch.command(VX.DRAW_INDEXED, [3, 1, index.first, index.base, 7]);
            } else batch.command(VX.DRAW, [3, 1, 0, 0]);
            batch.command(VX.END_PASS, []);
            batch.command(VX.COPY_BUFFER_IMAGE, [0, readback, 0, 0, 0, 0, texture, 1, 0, 0, 1, 0, 0, 0, width, height, 1]);
        }
        batch.command(VX.END, []);
        await vx.submit(batch.finish(), { writeResponse() {} });
        check(draws.every(({ pipeline, nullDescriptors }) => {
            const compiled = vx.objects.get(pipeline);
            return nullDescriptors ? compiled?.nullVariants?.get("")?.gpu : compiled?.gpu;
        }) && !vx.errors && !vx.warnings.length &&
            vx.stats.nonSolidDraws === draws.length && vx.stats.indexedCaptureDraws === 2, "Non-solid draw: " + vx.warnings.join(" "));
        const coverage = [], clippedEdge = [], drawPixels = [];
        for (const [i, { readback }] of draws.entries()) {
            const pixels = await readBytes(device, vx.memory(readback).buffer, size);
            const written = [];
            for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
                const offset = (y * width + x) * 4;
                if (pixels[offset + 3] === 0) continue;
                check(pixels[offset] === 200 && pixels[offset + 2] === 80 && pixels[offset + 3] === 255,
                    `Incorrect flat output in draw ${i} at ${x},${y}: ${pixels.subarray(offset, offset + 4)}`);
                if (i === 0 && y === 8 && x < 4) clippedEdge.push([x, pixels[offset + 1]]);
                written.push([x, y, pixels[offset + 1]]);
            }
            if (i === 0) check(pixels[(8 * width + 7) * 4 + 3] === 0, "Wireframe filled its interior");
            coverage.push(written.length);
            drawPixels.push(written);
        }
        const [wire, points, , robustPoints, indexedWire, indexedPoints] = drawPixels;
        check(clippedEdge.some(([, green]) => green === 102), "Missing clipped boundary or interpolation: " + JSON.stringify({ coverage, wire, points }));
        check(coverage[0] > 12 && coverage[1] === 4 && coverage[2] === 0,
            "Unexpected line, point and culled coverage: " + JSON.stringify({ coverage, points }));
        check(points.filter(([, , green]) => green === 102).length === 2 && points.filter(([, , green]) => green === 255).length === 2,
            "Expected two clipped and two original points: " + JSON.stringify(points));
        check(JSON.stringify(robustPoints) === JSON.stringify(points), "Robustness changed point coverage " + JSON.stringify(robustPoints));
        check(JSON.stringify(indexedWire) === JSON.stringify(wire) && JSON.stringify(indexedPoints) === JSON.stringify(points),
            "Indexed capture changed coverage or varyings " + JSON.stringify({ indexedWire, indexedPoints }));

        const invalid = new GXWriter(VX_MAGIC);
        invalid.command(VX.BEGIN_PASS, [], json({ colors: [{ view, load: 1, store: 0, clear: [0, 0, 0, 0] }], width, height }));
        invalid.command(VX.BIND_PIPELINE, [3]);
        invalid.command(VX.SET_BIND_GROUP, [0, 1, 0, 0, 6, 0, 0, 0, 0, colorData.byteLength]);
        invalid.command(VX.DRAW, [3, 1, 0, 0]);
        invalid.command(VX.END_PASS, []);
        await vx.submit(invalid.finish(), { writeResponse() {} });
        check(vx.errors === 1 && vx.stats.nonSolidDraws === draws.length &&
            vx.warnings.some(warning => warning.includes("null pre-raster descriptors")), "Expected null capture rejection");
        return { mode: "emulated", evidence: { coverage, clippedEdge, points, flatUniformRed: 200,
            indexed: draws.filter(({ index }) => index).map(({ index }) => index), nullCaptureRejected: true } };
    } finally { vx.reset(); }
}
