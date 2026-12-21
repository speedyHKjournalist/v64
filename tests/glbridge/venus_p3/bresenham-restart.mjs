import "../../../src/browser/glbridge/vx/lines.js";
import { STAGE } from "../../../src/gles/glslang.js";
import { FORMATS } from "../../../src/graphics_adapters/virtio_gpu/venus_device_info.js";
import { GXWriter, VX, VX_MAGIC } from "../../../src/graphics_adapters/renderer_protocol.js";
import { compileSpirv } from "../venus_p1/descriptor-mapping.mjs";

async function restart({ device, check, readBytes }) {
    const modules = await compileSpirv([
        { stage: STAGE.vertex, source: `#version 450
void main() {
    const vec2 pixels[4] = vec2[](vec2(1.5,2.5), vec2(6.5,2.5), vec2(1.5,5.5), vec2(6.5,5.5));
    gl_Position = vec4(pixels[gl_VertexIndex] / 4.0 - 1.0, 0.5, 1.0);
}` },
        { stage: STAGE.fragment, source: `#version 450
layout(location=0) out vec4 color;
void main() { color = vec4(0, 1, 0, 1); }` },
    ], check);
    const vx = new globalThis.V86VXExecutor.VXExecutor({
        device, formats: FORMATS, nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href,
    });
    const json = value => new TextEncoder().encode(JSON.stringify(value));
    try {
        const stream = new GXWriter(VX_MAGIC);
        for(const [i, { words }] of modules.entries()) {
            stream.command(VX.SHADER_CREATE, [i + 1, words.byteLength],
                new Uint8Array(words.buffer, words.byteOffset, words.byteLength));
        }
        const descriptor = { kind: "graphics", bresenham_line: true,
            stages: [{ shader: 1, stage: 1, entry: "main", constants: {} }, { shader: 2, stage: 16, entry: "main", constants: {} }],
            topology: 2, restart: true, set_count: 0, push_size: 0, buffers: [], attributes: [], front: 0, cull: 0,
            samples: 1, sample_mask: 0xffffffff, targets: [{ format: 37, blend: false, write_mask: 15 }], dynamic: [],
            blend_constants: [0, 0, 0, 0], depth_format: 0,
            viewport: { x: 0, y: 0, width: 8, height: 8, minDepth: 0, maxDepth: 1 },
            scissor: { offset: { x: 0, y: 0 }, extent: { width: 8, height: 8 } },
        };
        stream.command(VX.PIPELINE_CREATE, [3], json(descriptor));
        stream.command(VX.TEXTURE_CREATE, [4, 37, 1, 8, 8, 1, 1, 1, 1, 17, 0]);
        stream.command(VX.VIEW_CREATE, [5, 4, 1, 37, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
        stream.command(VX.MEMORY_CREATE, [6, 3 * 256, 0]);
        const widths = [[Uint8Array, 1000265000], [Uint16Array, 0], [Uint32Array, 1]];
        for(const [i, [array, type]] of widths.entries()) {
            const cut = 2 ** (array.BYTES_PER_ELEMENT * 8) - 1;
            const indices = new array([cut, 0, 1, cut, 2, 3, cut, cut]);
            stream.command(VX.MEMORY_CREATE, [7 + i, indices.byteLength, 0]);
            stream.command(VX.MEMORY_WRITE, [7 + i, 0, 0, indices.byteLength], new Uint8Array(indices.buffer));
            stream.command(VX.BEGIN_PASS, [], json({ colors: [{ view: 5, load: 1, store: 0, clear: [0, 0, 0, 0] }],
                width: 8, height: 8 }));
            stream.command(VX.BIND_PIPELINE, [3]);
            stream.command(VX.SET_INDEX_BUFFER, [7 + i, 0, 0, indices.byteLength, 0, type]);
            stream.command(VX.DRAW_INDEXED, [indices.length, 1, 0, 0, 0]);
            stream.command(VX.END_PASS, []);
            stream.command(VX.COPY_BUFFER_IMAGE, [0, 6, i * 256, 0, 0, 0, 4, 1, 0, 0, 1, 0, 0, 0, 8, 8, 1]);
        }
        // Select both topologies after pipeline creation. Two independent
        // segments give the same coverage as the strip with a restart.
        const front = { fail: 0, pass: 2, depth_fail: 0, compare: 7, read_mask: 255, write_mask: 255, reference: 0x3c };
        stream.command(VX.PIPELINE_CREATE, [10], json({ ...descriptor, topology: 1, restart: false,
            dynamic: [1000267002, 1000377004, 1000267010, 1000267011], depth_format: 129,
            depth: { test: false, write: false, compare: 7, stencil: false, front, back: { ...front, reference: 0xff } } }));
        stream.command(VX.TEXTURE_CREATE, [11, 129, 1, 8, 8, 1, 1, 1, 1, 0x21, 0]);
        stream.command(VX.VIEW_CREATE, [12, 11, 1, 129, 6, 0, 1, 0, 1, 0, 0, 0, 0]);
        stream.command(VX.MEMORY_CREATE, [13, 128, 0]);
        const args = Uint32Array.of(4, 1, 0, 0, 8, 1, 0, 0, 0);
        stream.command(VX.MEMORY_CREATE, [14, args.byteLength, 0]);
        stream.command(VX.MEMORY_WRITE, [14, 0, 0, args.byteLength], new Uint8Array(args.buffer));
        for(const topology of [1, 2]) {
            stream.command(VX.BEGIN_PASS, [], json({ colors: [{ view: 5, load: 1, store: 0, clear: [0, 0, 0, 0] }],
                depth: { view: 12, load: 1, clear_depth: 1, store: 0, stencil_load: 1, clear_stencil: 0, stencil_store: 0 },
                width: 8, height: 8 }));
            stream.command(VX.BIND_PIPELINE, [10]);
            stream.command(VX.SET_DYNAMIC_STATE, [1000267002, topology]);
            stream.command(VX.SET_DYNAMIC_STATE, [1000377004, topology - 1]);
            stream.command(VX.SET_DYNAMIC_STATE, [1000267010, 1]);
            stream.command(VX.SET_DYNAMIC_STATE, [1000267011, 1, 0, 2, 0, 7]);
            stream.command(VX.SET_DYNAMIC_STATE, [1000267011, 2, 0, 0, 0, 0]);
            if(topology === 2) stream.command(VX.SET_INDEX_BUFFER, [7, 0, 0, 8, 0, 1000265000]);
            stream.command(VX.DRAW_INDIRECT, [14, topology === 1 ? 0 : 16, 0, 1, 0, topology - 1]);
            stream.command(VX.END_PASS, []);
            stream.command(VX.COPY_BUFFER_IMAGE, [0, 13, (topology - 1) * 64, 0, 0, 0, 11, 4, 0, 0, 1, 0, 0, 0, 8, 8, 1]);
        }
        await vx.submit(stream.finish(), { writeResponse() {} });
        check(vx.errors === 0 && vx.stats.bresenhamDraws === 5 && vx.stats.indexedCaptureDraws === 4 && vx.stats.bresenhamIndirectCommands === 2 &&
            !vx.warnings.length, vx.warnings.join("\n"));
        const bytes = await readBytes(device, vx.memory(6).buffer, 3 * 256);
        const expected = "1,2 2,2 3,2 4,2 5,2 1,5 2,5 3,5 4,5 5,5";
        const stencil = await readBytes(device, vx.memory(13).buffer, 128);
        for(let i = 0; i < stencil.length; i++) {
            const x = i % 8, y = (i >> 3) % 8;
            const value = (y === 2 || y === 5) && x >= 1 && x <= 5 ? 0x3c : 0;
            check(stencil[i] === value, `indirect line stencil byte ${i}: ${stencil[i]} != ${value}`);
        }
        const pixels = widths.map(([array], i) => {
            const covered = [];
            for(let p = 0; p < 64; p++) {
                if(bytes[i * 256 + p * 4 + 1]) covered.push(`${p % 8},${p >> 3}`);
            }
            check(covered.join(" ") === expected, `${array.BYTES_PER_ELEMENT * 8}-bit line strip coverage: ${covered}`);
            return covered.length;
        });
        return { mode: "emulated", evidence: { indexWidths: [8, 16, 32], pixels } };
    } finally {
        vx.reset();
    }
}

export const cases = { "p3.bresenham-restart": restart };
