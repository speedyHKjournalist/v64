// Read back the framebuffer and storage effects of a fragment shader that
// demotes even lanes within each derivative quad.
import { STAGE } from "../../../src/gles/glslang.js";
import { FORMATS } from "../../../src/graphics_adapters/virtio_gpu/venus_device_info.js";
import { GXWriter, VX, VX_MAGIC } from "../../../src/graphics_adapters/renderer_protocol.js";
import { compileSpirv } from "../venus_p1/descriptor-mapping.mjs";

const vertex = `#version 450
void main() {
    vec2 p = vec2((gl_VertexIndex << 1) & 2, gl_VertexIndex & 2);
    gl_Position = vec4(p * 2.-1., 0., 1.);
}`;

const fragment = `#version 450
#extension GL_EXT_demote_to_helper_invocation : require
layout(set=0,binding=0,std430) buffer Effects { uint values[]; } effects;
layout(set=0,binding=1,std430) buffer Counters { uint before, after; } counters;
layout(location=0) out vec4 color;

void demoteEven(uint x) {
    if ((x & 1u) == 0u) demote;
}

void main() {
    uint x = uint(gl_FragCoord.x);
    uint pixel = uint(gl_FragCoord.y) * 4u + x;
    effects.values[pixel] = 11u;
    atomicAdd(counters.before, 1u);
    demoteEven(x);
    float value = (x & 1u) == 0u ? 0.25 : 0.75;
    float dx = dFdxFine(value);
    effects.values[8u + pixel] = 22u;
    atomicAdd(counters.after, 1u);
    color = vec4(dx, 0.25, 0.75, 1.0);
}`;

export async function demote({ device, readBytes, check }) {
    const stages = await Promise.all([[STAGE.vertex, vertex], [STAGE.fragment, fragment]].map(
        async ([stage, source]) => (await compileSpirv([{ stage, source }], check))[0].words));
    const fragmentWords = stages[1];
    const opcodes = new Set();
    for(let i = 5; i < fragmentWords.length; i += fragmentWords[i] >>> 16)
        opcodes.add(fragmentWords[i] & 0xffff);
    check(opcodes.has(5380) && !opcodes.has(252), "the test shader must demote without OpKill");
    const shaderBytes = words => new Uint8Array(words.buffer, words.byteOffset, words.byteLength);
    const vx = new globalThis.V86VXExecutor.VXExecutor({ device, formats: FORMATS,
        nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href });
    const batch = new GXWriter(VX_MAGIC);
    const json = object => new TextEncoder().encode(JSON.stringify(object));
    try {
        const query = `#version 450
#extension GL_EXT_demote_to_helper_invocation : require
layout(location=0) out vec4 color;
void main() { color = helperInvocationEXT() ? vec4(1.0) : vec4(0.0); }`;
        const [{ words }] = await compileSpirv([{ stage: STAGE.fragment, source: query }], check);
        const rejected = await vx.translate({ spirv: shaderBytes(words), translations: new Map() }, 1);
        check(rejected.error?.includes("helper invocation query is unsupported"), "helper query capability stays unsupported");

        stages.forEach((words, i) => batch.command(VX.SHADER_CREATE, [i + 1, words.byteLength], shaderBytes(words)));
        batch.command(VX.PIPELINE_CREATE, [3], json({ kind: "graphics",
            stages: [1, 16].map((stage, i) => ({ shader: i + 1, stage, entry: "main", constants: {} })),
            buffers: [], attributes: [], topology: 3, targets: [{ format: 37, write_mask: 15 }],
            samples: 1, sample_mask: 0xffffffff, depth: { test: false }, depth_format: 0,
            blend_constants: [0, 0, 0, 0], dynamic: [], set_count: 1, push_size: 0,
        }));
        batch.command(VX.TEXTURE_CREATE, [4, 37, 1, 4, 2, 1, 1, 1, 1, 0x13, 0]);
        batch.command(VX.VIEW_CREATE, [5, 4, 1, 37, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
        batch.command(VX.MEMORY_CREATE, [6, 32, 0]);
        batch.command(VX.MEMORY_CREATE, [7, 64, 0]);
        batch.command(VX.MEMORY_CREATE, [8, 8, 0]);
        batch.command(VX.BEGIN_PASS, [], json({ colors: [{ view: 5, load: 1, store: 0, clear: [0, 0, 0, 0] }],
            width: 4, height: 2 }));
        batch.command(VX.BIND_PIPELINE, [3]);
        batch.command(VX.SET_BIND_GROUP, [0, 2, 0, 0, 7, 7, 0, 0, 0, 64, 1, 0, 7, 8, 0, 0, 0, 8]);
        batch.command(VX.DRAW, [3, 1, 0, 0]);
        batch.command(VX.END_PASS, []);
        batch.command(VX.COPY_BUFFER_IMAGE, [0, 6, 0, 0, 0, 0, 4, 1, 0, 0, 1, 0, 0, 0, 4, 2, 1]);
        batch.command(VX.END, []);
        await vx.submit(batch.finish(), { writeResponse() {} });
        const pipeline = vx.objects.get(3);
        check(pipeline.gpu && vx.errors === 0 && vx.stats.draws === 1 && !vx.warnings.length,
            "demote pipeline: " + (pipeline.error || vx.warnings.join(" ")));
        const result = async (id, bytes) => new Uint32Array((await readBytes(device, vx.memory(id).buffer, bytes)).buffer);
        const effects = Array.from(await result(7, 64));
        const counters = Array.from(await result(8, 8));
        const pixels = Array.from(await readBytes(device, vx.memory(6).buffer, 32));
        check(effects.every((value, i) => value === (i < 8 ? 11 : i % 2 ? 22 : 0)), "demote stores: " + effects);
        check(counters.join() === "8,4", "demote atomics: " + counters);
        const expected = [0, 0, 0, 0, 128, 64, 191, 255];
        check(pixels.every((value, i) => i % 8 === 4 ? Math.abs(value - 128) <= 1 : value === expected[i % 8]),
            "demote color and derivative: " + pixels);
        return { mode: "emulated", evidence: { pixels, effects, counters, helperQueryRejected: true } };
    } finally { vx.reset(); }
}
