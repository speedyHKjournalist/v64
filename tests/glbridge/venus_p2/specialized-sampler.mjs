import { STAGE } from "../../../src/gles/glslang.js";
import { FORMATS } from "../../../src/graphics_adapters/virtio_gpu/venus_device_info.js";
import { GXWriter, VX, VX_MAGIC } from "../../../src/graphics_adapters/renderer_protocol.js";
import { compileSpirv } from "../venus_p1/descriptor-mapping.mjs";

export async function specializedSampler({ device, check, readBytes }) {
    const vertex = `#version 450
void main() {
    vec2 p = vec2((gl_VertexIndex << 1) & 2, gl_VertexIndex & 2);
    gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;
    const fragment = `#version 450
layout(set=0,binding=0) uniform sampler2D regular;
layout(set=0,binding=0) uniform sampler2DShadow shadow;
layout(std140,set=0,binding=1) uniform State { uint mode; } state;
layout(constant_id=0) const uint staticMode = 0;
layout(constant_id=12) const uint optimized = 0;
layout(location=0) out vec4 color;
void main() {
    if (bitfieldExtract(mix(state.mode, staticMode, optimized != 0), 2, 1) != 0u) color = vec4(texture(shadow, vec3(0.5)));
    else color = texture(regular, vec2(0.5));
}`;
    const shaders = await Promise.all([[STAGE.vertex, vertex], [STAGE.fragment, fragment]].map(
        async ([stage, source]) => (await compileSpirv([{ stage, source }], check))[0].words));
    const vx = new globalThis.V86VXExecutor.VXExecutor({ device, formats: FORMATS,
        nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href });
    const stream = new GXWriter(VX_MAGIC);
    const json = object => new TextEncoder().encode(JSON.stringify(object));
    const words = values => Array.from(new Uint32Array(Float32Array.from(values).buffer));
    try {
        shaders.forEach((shader, index) => stream.command(VX.SHADER_CREATE, [index + 1, shader.byteLength],
            new Uint8Array(shader.buffer, shader.byteOffset, shader.byteLength)));
        for(const [index, mode] of [0, 4].entries()) {
            stream.command(VX.PIPELINE_CREATE, [3 + index], json({ kind: "graphics", stages: [
                { shader: 1, stage: 1, entry: "main", constants: {} },
                { shader: 2, stage: 16, entry: "main", constants: { 0: mode, 12: 1 } },
            ], buffers: [], attributes: [], topology: 3, targets: [{ format: 37, write_mask: 15 }],
            samples: 1, sample_mask: 0xffffffff, depth: { test: false }, depth_format: 0,
            blend_constants: [0, 0, 0, 0], dynamic: [1], set_count: 1, push_size: 0 }));
        }
        stream.command(VX.TEXTURE_CREATE, [5, 37, 1, 1, 1, 1, 1, 1, 1, 0x15, 0]);
        stream.command(VX.VIEW_CREATE, [6, 5, 1, 37, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
        stream.command(VX.CLEAR_IMAGE, [5, 1, 0, 1, 0, 1, ...words([64 / 255, 128 / 255, 192 / 255, 1])]);
        stream.command(VX.TEXTURE_CREATE, [7, 126, 1, 1, 1, 1, 1, 1, 1, 0x24, 0]);
        stream.command(VX.VIEW_CREATE, [8, 7, 1, 126, 2, 0, 1, 0, 1, 0, 0, 0, 0]);
        stream.command(VX.CLEAR_IMAGE, [7, 2, 0, 1, 0, 1, ...words([0.75, 0, 0, 0])]);
        for(const compare of [0, 1]) stream.command(VX.SAMPLER_CREATE, [9 + compare, 0, 0, 0, 2, 2, 2, 0, 0, compare, 3, 0, 0]);
        stream.command(VX.TEXTURE_CREATE, [11, 37, 1, 2, 1, 1, 1, 1, 1, 0x11, 0]);
        stream.command(VX.VIEW_CREATE, [12, 11, 1, 37, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
        stream.command(VX.MEMORY_CREATE, [13, 8, 0]);
        stream.command(VX.BEGIN_PASS, [], json({ colors: [{ view: 12, load: 1, store: 0, clear: [0, 0, 0, 0] }], width: 2, height: 1 }));
        for(const index of [0, 1]) {
            stream.command(VX.BIND_PIPELINE, [3 + index]);
            stream.command(VX.SET_BIND_GROUP, [0, 1, 0, 0, 1, 6 + 2 * index, 9 + index, 0, 0, 0]);
            stream.command(VX.SET_SCISSOR, [index, 0, 1, 1]);
            stream.command(VX.DRAW, [3, 1, 0, 0]);
        }
        stream.command(VX.END_PASS, []);
        stream.command(VX.COPY_BUFFER_IMAGE, [0, 13, 0, 0, 0, 0, 11, 1, 0, 0, 1, 0, 0, 0, 2, 1, 1]);
        stream.command(VX.END, []);
        await vx.submit(stream.finish(), { writeResponse() {} });
        check(vx.errors === 0 && vx.stats.draws === 2 && !vx.warnings.length, vx.warnings.join(" "));
        const pixels = Array.from(await readBytes(device, vx.memory(13).buffer, 8));
        check(pixels.join() === "64,128,192,255,255,255,255,255", "Sampler aliases: " + pixels);
        return { mode: "emulated", evidence: { pixels } };
    } finally { vx.reset(); }
}
