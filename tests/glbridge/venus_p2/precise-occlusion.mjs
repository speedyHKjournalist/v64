import { STAGE } from "../../../src/gles/glslang.js";
import { FORMATS } from "../../../src/graphics_adapters/virtio_gpu/venus_device_info.js";
import { GXWriter, VX, VX_MAGIC } from "../../../src/graphics_adapters/renderer_protocol.js";
import { compileSpirv } from "../venus_p1/descriptor-mapping.mjs";

const vertex = `#version 450
layout(location=0) flat out uint drawKind;
void main() {
    vec2 p = vec2((gl_VertexIndex << 1) & 2, gl_VertexIndex & 2);
    // Vertex depth would pass for every fragment. Only the fragment shader
    // can reject this draw's samples by writing a different depth.
    gl_Position = vec4(p * 2.-1., 0., 1.);
    drawKind = uint(gl_InstanceIndex);
}`;

const fragment = `#version 450
layout(location=0) flat in uint drawKind;
layout(location=0) out vec4 color;
void main() {
    color = drawKind == 0u ? vec4(0,1,0,1) : vec4(0,0,1,1);
    gl_FragDepth = drawKind == 1u ? 0.75 : 0.25;
}`;

export async function preciseOcclusion({ device, readBytes, check }) {
    const width = 12, height = 8;
    const vx = new globalThis.V86VXExecutor.VXExecutor({ device, formats: FORMATS, experimentalPreciseOcclusion: true,
        nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href });
    const words = await Promise.all([[STAGE.vertex, vertex], [STAGE.fragment, fragment]].map(
        async ([stage, source]) => (await compileSpirv([{ stage, source }], check))[0].words));
    const json = object => new TextEncoder().encode(JSON.stringify(object));
    const evidence = {};
    const toWords = value => new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    const depthFormat = 126, colorFormat = 37;
    try {
        for (const sampleCount of [1, 4]) {
            let id = sampleCount * 100;
            const w = new GXWriter(VX_MAGIC);
            const shaders = words.map(code => {
                w.command(VX.SHADER_CREATE, [++id, code.byteLength], toWords(code));
                return id;
            });
            const pipeline = (sample_mask, write) => {
                w.command(VX.PIPELINE_CREATE, [++id], json({ kind: "graphics", set_count: 0, push_size: 0,
                    stages: [1, 16].map((stage, i) => ({ shader: shaders[i], stage, entry: "main", constants: {} })),
                    buffers: [], attributes: [], topology: 3, dynamic: [1],
                    targets: [{ format: colorFormat, write_mask: 15 }], blend_constants: [0, 0, 0, 0],
                    samples: sampleCount, sample_mask, depth: { test: true, write, compare: 1 }, depth_format: depthFormat,
                }));
                return id;
            };
            const normal = pipeline(0xffffffff, false);
            const masked = sampleCount === 4 ? pipeline(5, false) : normal;
            const depthWrite = pipeline(0xffffffff, true);
            const texture = (format, aspect, usage, samples) => {
                const image = ++id, view = ++id;
                w.command(VX.TEXTURE_CREATE, [image, format, 1, width, height, 1, 1, 1, samples, usage, 0]);
                w.command(VX.VIEW_CREATE, [view, image, 1, format, aspect, 0, 1, 0, 1, 0, 0, 0, 0]);
                return { image, view };
            };
            const memory = bytes => {
                w.command(VX.MEMORY_CREATE, [++id, bytes, 0]);
                return id;
            };
            const fragments = [0, sampleCount, 15 * sampleCount, 21 * sampleCount, 0, 6 * sampleCount, 0, 120 * sampleCount,
                ...(sampleCount === 4 ? [30] : [])];
            const pool = ++id;
            w.command(VX.QUERY_POOL_CREATE, [pool, 0, fragments.length]);
            const results = memory(fragments.length * 8);
            const nativeResults = memory(fragments.length * 8);
            const snapshots = memory(fragments.length * 16);
            const preciseColor = memory(width * height * 4), nativeColor = memory(width * height * 4);
            const begin = precise => {
                const color = texture(colorFormat, 1, 0x13, sampleCount);
                const resolve = sampleCount === 1 ? color : texture(colorFormat, 1, 0x13, 1);
                const depth = texture(depthFormat, 2, 0x20, sampleCount);
                w.command(VX.BEGIN_PASS, [], json({ width, height, occlusion: pool, precise_occlusion: precise,
                    colors: [{ view: color.view, load: 1, store: 0, clear: [0, 0, 0, 0], resolve: sampleCount === 1 ? 0 : resolve.view }],
                    depth: { view: depth.view, load: 1, store: 1, clear_depth: 0.5 },
                }));
                return resolve.image;
            };
            const draw = (x, y, w0, h, instance, pipeline = normal, instances = 1) => {
                w.command(VX.BIND_PIPELINE, [pipeline]);
                w.command(VX.SET_SCISSOR, [x, y, w0, h]);
                w.command(VX.DRAW, [3, instances, 0, instance]);
            };
            const testQueries = precise => {
                const image = begin(precise);
                const query = (index, commands) => {
                    w.command(VX.BEGIN_QUERY, [pool, index]);
                    commands();
                    w.command(VX.END_QUERY, [pool, index, precise ? results : nativeResults]);
                };
                draw(10, 6, 1, 1, 0, depthWrite);
                query(0, () => {});
                query(1, () => draw(2, 1, 1, 1, 0));
                query(2, () => draw(2, 1, 3, 5, 0));
                query(3, () => { draw(2, 1, 3, 5, 0); draw(2, 1, 2, 3, 0); });
                query(4, () => draw(2, 1, 3, 5, 1));
                query(5, () => { draw(2, 1, 3, 5, 1); draw(2, 1, 2, 3, 0); });
                query(6, () => draw(10, 6, 1, 1, 2));
                // Two large overlapping draws trigger a split and reduction
                // inside one logical query, independently of query boundaries.
                query(7, () => { draw(8, 4, 1, 1, 2, normal, 60); draw(8, 4, 1, 1, 2, normal, 60); });
                if (sampleCount === 4) query(8, () => draw(5, 1, 3, 5, 0, masked));
                draw(9, 7, 1, 1, 2);
                w.command(VX.END_PASS, []);
                const dst = precise ? preciseColor : nativeColor;
                w.command(VX.COPY_BUFFER_IMAGE, [0, dst, 0, 0, 0, 0, image, 1, 0, 0, 1, 0, 0, 0, width, height, 1]);
            };
            w.command(VX.BEGIN, []);
            testQueries(true);
            w.command(VX.COPY_QUERY_RESULTS, [results, 0, fragments.length, snapshots, 0, 0, 16, 5]);
            testQueries(false);
            // A new render pass can reuse a previous query index without
            // changing a prior copy of that index's result and availability.
            begin(true);
            w.command(VX.BEGIN_QUERY, [pool, 0]);
            draw(1, 1, 3, 4, 2);
            w.command(VX.END_QUERY, [pool, 0, results]);
            w.command(VX.END_PASS, []);
            w.command(VX.END, []);
            await vx.submit(w.finish(), { writeResponse() {} });
            check(vx.errors === 0 && !vx.warnings.length, "VX occlusion errors: " + vx.warnings.join(" "));
            const read = (object, size) => readBytes(device, vx.memory(object).buffer, size);
            const values = Array.from(new BigUint64Array((await read(snapshots, fragments.length * 16)).buffer), Number);
            check(fragments.every((count, i) => values[2 * i] === count && values[2 * i + 1] === 1),
                sampleCount + "x counts and availability: " + values);
            const native = Array.from(new BigUint64Array((await read(nativeResults, fragments.length * 8)).buffer), Number);
            check(fragments.every((count, i) => (native[i] === 0) === (count === 0)), sampleCount + "x WebGPU native query: " + native);
            const reused = Number(new BigUint64Array((await read(results, 8)).buffer)[0]);
            check(reused === 12 * sampleCount, "reused query did not overwrite the old result: " + reused);
            const expect = await read(nativeColor, width * height * 4);
            const actual = await read(preciseColor, width * height * 4);
            check(actual.every((byte, i) => byte === expect[i]), sampleCount + "x counter changed application color");
            const at = (x, y) => actual.subarray((y * width + x) * 4, (y * width + x) * 4 + 4).join();
            check(at(10, 6) === "0,255,0,255" && at(9, 7) === "0,0,255,255", "draws outside queries did not write");

            w.command(VX.BEGIN, []);
            begin(true);
            w.command(VX.BEGIN_QUERY, [pool, 0]);
            draw(1, 1, 3, 4, 2, normal, 100);
            w.command(VX.END_QUERY, [pool, 0, results]);
            w.command(VX.END_PASS, []);
            w.command(VX.END, []);
            await vx.submit(w.finish(), { writeResponse() {} });
            check(vx.errors === 0 && !vx.warnings.length, "VX segmented occlusion errors: " + vx.warnings.join(" "));
            const segmented = Number(new BigUint64Array((await read(results, 8)).buffer)[0]);
            check(segmented === 1200 * sampleCount, "segmented draw count: " + segmented);

            w.command(VX.BEGIN, []);
            begin(true);
            w.command(VX.BEGIN_QUERY, [pool, 0]);
            w.command(VX.BIND_PIPELINE, [normal]);
            w.command(VX.DRAW_INDIRECT, [results, 0, 0, 1, 16, 0]);
            w.command(VX.END_QUERY, [pool, 0, results]);
            w.command(VX.END_PASS, []);
            w.command(VX.END, []);
            const rejected = await vx.submit(w.finish(), { writeResponse() {} }).then(() => null, error => error);
            check(rejected?.message.includes("bounded direct draw"), "indirect draw must reject the experimental batch");
            check(Number(new BigUint64Array((await read(results, 8)).buffer)[0]) === segmented,
                "failed draw changed the previous query result");
            evidence[sampleCount] = { results: fragments, native, reused, segmented, identicalColor: true, indirectDrawRejected: true };
        }
        return { mode: "emulated", evidence };
    } finally { vx.reset(); }
}
