import "../../../src/browser/glbridge/vx/points.js";
import "../../../src/browser/glbridge/vx/polygon.js";
import { STAGE } from "../../../src/gles/glslang.js";
import { FORMATS } from "../../../src/graphics_adapters/virtio_gpu/venus_device_info.js";
import { GXWriter, VX, VX_MAGIC } from "../../../src/graphics_adapters/renderer_protocol.js";
import { compileSpirv } from "../venus_p1/descriptor-mapping.mjs";

export async function largePoints({ device, check, readBytes }) {
    const vertex = `#version 450
layout(location=0) out vec2 original;
layout(location=2) out float other;
void main() {
    gl_Position = vec4(gl_VertexIndex == 0 ? 0. : 1.05, 0., .5, 1.);
    gl_PointSize = 100.;
    original = vec2(80. / 255.);
    other = 20. / 255.;
}`;
    const polygon = vertex.replace(
        "gl_Position = vec4(gl_VertexIndex == 0 ? 0. : 1.05, 0., .5, 1.);",
        "vec2 p[] = vec2[](vec2(-.5,-.5), vec2(.5,-.5), vec2(.5,.5)); gl_Position = vec4(p[gl_VertexIndex], .5, 1.);"
    ).replace("gl_PointSize = 100.", "gl_PointSize = 10.");
    const fragment = `#version 450
layout(location=0) in vec2 original;
layout(location=2) in float other;
layout(location=0) out vec4 color;
void main() { color = vec4(gl_PointCoord, original.x + other, 1.); }`;
    const textured = fragment.replace("void main()", "layout(set=0,binding=0) uniform sampler2D sprite;\nvoid main()")
        .replace("original.x + other", "original.x + other + texture(sprite, gl_PointCoord).b");
    const modules = await Promise.all([[STAGE.vertex, vertex], [STAGE.fragment, fragment], [STAGE.vertex, polygon],
        [STAGE.fragment, textured]].map(
        async ([stage, source]) => (await compileSpirv([{ stage, source }], check))[0].words));
    const width = 128, height = 128, size = width * height * 4;
    const vx = new globalThis.V86VXExecutor.VXExecutor({ device, formats: FORMATS,
        nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href });
    const batch = new GXWriter(VX_MAGIC);
    const json = value => new TextEncoder().encode(JSON.stringify(value));
    const color = 13, view = 14, sprite = 15, spriteView = 16, sampler = 17, index = 18;
    for(const [i, code] of modules.entries())
        batch.command(VX.SHADER_CREATE, [i + 1, code.byteLength], new Uint8Array(code.buffer, code.byteOffset, code.byteLength));
    batch.command(VX.TEXTURE_CREATE, [color, 37, 1, width, height, 1, 1, 1, 1, 0x13, 0]);
    batch.command(VX.VIEW_CREATE, [view, color, 1, 37, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
    batch.command(VX.TEXTURE_CREATE, [sprite, 37, 1, 1, 1, 1, 1, 1, 1, 0x14, 0]);
    batch.command(VX.VIEW_CREATE, [spriteView, sprite, 1, 37, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
    batch.command(VX.SAMPLER_CREATE, [sampler, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    batch.command(VX.BEGIN_PASS, [], json({ colors: [{ view: spriteView, load: 1, store: 0,
        clear: [...new Uint32Array(Float32Array.of(0, 0, 16 / 255, 1).buffer)] }], width: 1, height: 1 }));
    batch.command(VX.END_PASS, []);
    const indices = Uint16Array.of(99, 7, 8, 99);
    batch.command(VX.MEMORY_CREATE, [index, indices.byteLength, 0]);
    batch.command(VX.MEMORY_WRITE, [index, 0, 0, indices.byteLength], new Uint8Array(indices.buffer));
    for(const [i, { shader, polygonMode, flipped, triangle }] of [
        { shader: 1, polygonMode: 0 }, { shader: 1, polygonMode: 0, flipped: true }, { shader: 3, polygonMode: 2 },
        { shader: 3, polygonMode: 0, triangle: true },
    ].entries()) {
        const pipeline = 5 + i, readback = 9 + i;
        batch.command(VX.PIPELINE_CREATE, [pipeline], json({ kind: "graphics",
            stages: [{ shader, stage: 1, entry: "main", constants: {} }, { shader: flipped ? 4 : 2, stage: 16, entry: "main", constants: {} }],
            experimental_large_points: !triangle, experimental_non_solid: !!polygonMode,
            topology: polygonMode || triangle ? 3 : 0, polygon: polygonMode,
            cull: polygonMode || triangle ? 0 : 3, front: 1, buffers: [], attributes: [],
            viewport: { x: 16, y: flipped ? 88 : 24, width: 80, height: flipped ? -64 : 64, minDepth: 0, maxDepth: 1 },
            ...(flipped ? { scissor: { offset: { x: 30, y: 32 }, extent: { width: 45, height: 38 } } } : {}),
            targets: [{ format: 37, write_mask: 15 }], depth_format: 0, samples: 1, sample_mask: 0xffffffff,
            dynamic: [], set_count: flipped ? 1 : 0, push_size: 0, blend_constants: [0, 0, 0, 0],
        }));
        batch.command(VX.MEMORY_CREATE, [readback, size, 0]);
        batch.command(VX.BEGIN_PASS, [], json({ colors: [{ view, load: 1, store: 0, clear: [0, 0, 0, 0] }], width, height }));
        batch.command(VX.BIND_PIPELINE, [pipeline]);
        if(flipped) {
            batch.command(VX.SET_BIND_GROUP, [0, 1, 0, 0, 1, spriteView, sampler, 0, 0, 0]);
            batch.command(VX.SET_INDEX_BUFFER, [index, 0, 0, indices.byteLength, 0, 0]);
            batch.command(VX.DRAW_INDEXED, [2, 1, 1, -7, 1]);
        } else batch.command(VX.DRAW, [polygonMode || triangle ? 3 : 2, 1, 0, 0]);
        batch.command(VX.END_PASS, []);
        batch.command(VX.COPY_BUFFER_IMAGE, [0, readback, 0, 0, 0, 0, color, 1, 0, 0, 1, 0, 0, 0, width, height, 1]);
    }
    try {
        await vx.submit(batch.finish(), { writeResponse() {} });
        check(vx.stats.largePointDraws === 3 && vx.stats.indexedCaptureDraws === 1 && !vx.errors && !vx.warnings.length,
            "Point expansion: " + vx.warnings.join(" "));
        const coverage = [], ends = [];
        const bounds = [[[24,24,88,88]], [[30,32,75,70]], [[31,35,41,45],[71,35,81,45],[71,67,81,77]]];
        for(const [draw, rectangles] of bounds.entries()) {
            const pixels = await readBytes(device, vx.memory(9 + draw).buffer, size);
            let seen = 0;
            for(let y = 0; y < height; y++) for(let x = 0; x < width; x++) {
                const rect = rectangles.find(([left, top, right, bottom]) => x >= left && x < right && y >= top && y < bottom);
                const pixel = pixels.subarray((y * width + x) * 4, (y * width + x + 1) * 4);
                if(!rect) {
                    check(pixel.every(value => value === 0), `Unexpected coverage at ${draw}:${x},${y}: ${pixel}`);
                    continue;
                }
                const point = bounds[draw === 1 ? 0 : draw][rectangles.indexOf(rect)];
                const dx = (x + .5 - point[0]) / (point[2] - point[0]);
                const dy = (y + .5 - point[1]) / (point[3] - point[1]);
                check(Math.abs(pixel[0] - dx * 255) <= 1 && Math.abs(pixel[1] - dy * 255) <= 1 &&
                    pixel[2] === (draw === 1 ? 116 : 100) && pixel[3] === 255,
                    `PointCoord or original varying at ${draw}:${x},${y}: ${pixel}`);
                seen++;
                if(x === rect[0] && y === rect[1]) ends.push([...pixel]);
            }
            coverage.push(seen);
        }
        const trianglePixels = await readBytes(device, vx.memory(12).buffer, size);
        const triangleOffset = (44 * width + 60) * 4;
        const triangle = [...trianglePixels.subarray(triangleOffset, triangleOffset + 4)];
        check(triangle.join(",") === "0,0,100,255", "Triangle PointCoord and original varyings: " + triangle);
        return { mode: "emulated", evidence: { coverage, ends, triangle, requestedSize: 100, clampedSize: 64 } };
    } finally { vx.reset(); }
}
