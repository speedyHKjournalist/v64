import { FORMATS } from "../../../src/graphics_adapters/virtio_gpu/venus_device_info.js";
import { GXWriter, VX, VX_MAGIC } from "../../../src/graphics_adapters/renderer_protocol.js";

// The three fixtures are built as Vulkan 1.3 modules with spirv-as and
// checked with spirv-val. They run through the renderer independently of
// which Vulkan API version the guest device currently exposes.
export async function spirv16({ device, readBytes, check }) {
    const shaders = await Promise.all(["compute", "vertex", "fragment"].map(async stage => {
        const response = await fetch(new URL("./spirv/spirv16-" + stage + ".spv", import.meta.url));
        check(response.ok, "Cannot read SPIR-V " + stage);
        const binary = await response.arrayBuffer();
        check(new DataView(binary).getUint32(4, true) === 0x00010600, stage + " must use SPIR-V 1.6");
        return new Uint8Array(binary);
    }));
    const vx = new globalThis.V86VXExecutor.VXExecutor({ device, formats: FORMATS,
        nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href });
    const batch = new GXWriter(VX_MAGIC);
    const json = value => new TextEncoder().encode(JSON.stringify(value));
    const stage = (shader, stage, constants = {}) => ({ shader, stage, constants, entry: "main" });
    const memory = (id, size) => batch.command(VX.MEMORY_CREATE, [id, size, 0]);
    const storage = (point, buffer, size) =>
        batch.command(VX.SET_BIND_GROUP, [point << 16, 1, 0, 0, 7, buffer, 0, 0, 0, size]);
    const bytes = (id, size) => readBytes(device, vx.memory(id).buffer, size);
    try {
        shaders.forEach((code, i) => batch.command(VX.SHADER_CREATE, [i + 1, code.length], code));
        for (const [pipeline, buffer, constants] of [[4, 6, {}], [5, 7, { 0: 5 }]]) {
            memory(buffer, 48);
            batch.command(VX.PIPELINE_CREATE, [pipeline], json({ kind: "compute", singleton_subgroups: true,
                stages: [stage(1, 32, constants)], set_count: 1, push_size: 0 }));
            batch.command(VX.BIND_PIPELINE, [pipeline]);
            storage(1, buffer, 48);
            batch.command(VX.DISPATCH, [2, 1, 1]);
        }

        const width = 4, height = 2;
        batch.command(VX.TEXTURE_CREATE, [8, 37, 1, width, height, 1, 1, 1, 1, 0x13, 0]);
        batch.command(VX.VIEW_CREATE, [9, 8, 1, 37, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
        batch.command(VX.PIPELINE_CREATE, [10], json({ kind: "graphics",
            stages: [stage(2, 1), stage(3, 16)], set_count: 1, push_size: 0,
            buffers: [], attributes: [], topology: 3, dynamic: [], targets: [{ format: 37, write_mask: 15 }],
            blend_constants: [0, 0, 0, 0], depth_format: 0, samples: 1, sample_mask: 0xffffffff }));
        memory(11, 8);
        memory(12, width * height * 4);
        batch.command(VX.BEGIN_PASS, [], json({ width, height, colors: [{ view: 9, load: 1, store: 0, clear: [0, 0, 0, 0] }] }));
        batch.command(VX.BIND_PIPELINE, [10]);
        storage(0, 11, 8);
        batch.command(VX.DRAW, [3, 1, 0, 0]);
        batch.command(VX.END_PASS, []);
        batch.command(VX.COPY_BUFFER_IMAGE, [0, 12, 0, 0, 0, 0, 8, 1, 0, 0, 1, 0, 0, 0, width, height, 1]);
        batch.command(VX.END, []);
        await vx.submit(batch.finish(), { writeResponse() {} });
        check(vx.stats.dispatches === 2 && vx.stats.draws === 1 && vx.errors === 0 && !vx.warnings.length,
            "SPIR-V 1.6 pipeline: " + vx.warnings.join(" "));
        const workgroups = [];
        for (const [buffer, invocations] of [[6, 4], [7, 10]]) {
            const values = Array.from(new Uint32Array((await bytes(buffer, 48)).buffer));
            check(values.every((value, i) => value === (i < invocations ? 21 + i : 0)),
                "LocalSizeId or GLSL.std.450 SAbs did not execute correctly: " + values);
            workgroups.push(values);
        }
        const counters = Array.from(new Uint32Array((await bytes(11, 8)).buffer));
        check(counters.join() === "8,4", "Terminated fragment invocation performed an unexpected atomic: " + counters);
        const color = Array.from(await bytes(12, width * height * 4));
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const pixel = color.slice((y * width + x) * 4, (y * width + x + 1) * 4);
                const expected = x < 2 ? [0, 0, 0, 0] :
                    [255, Math.round(255 * (x + 0.5) / width), Math.round(255 * (y + 0.5) / height), 255];
                check(pixel.every((v, i) => Math.abs(v - expected[i]) <= 1),
                    "SPIR-V 1.6 vertex/fragment output at " + x + "," + y + ": " + pixel);
            }
        }
        return { mode: "emulated", evidence: { version: "1.6", workgroups, counters, color } };
    } finally { vx.reset(); }
}
