import { STAGE } from "../../../src/gles/glslang.js";
import { FORMATS } from "../../../src/graphics_adapters/virtio_gpu/venus_device_info.js";
import { GXWriter, VX, VX_MAGIC } from "../../../src/graphics_adapters/renderer_protocol.js";
import { compileSpirv } from "../venus_p1/descriptor-mapping.mjs";

const vertex = `#version 450
void main() {
    vec2 p = vec2((gl_VertexIndex << 1) & 2, gl_VertexIndex & 2);
    gl_Position = vec4(p - 1., 0., 1.);
}`;

const fragment = `#version 450
#extension GL_EXT_demote_to_helper_invocation : require
layout(set=0,binding=0,std430) buffer Counters { uint before, after; } counters;
layout(location=0) out vec4 color;

void main() {
    bool initial = helperInvocationEXT();
    float initiallyHelper = initial ? 1.0 : 0.0;
    if (!initial) atomicAdd(counters.before, 1u);
    if (!initial && gl_FragCoord.x < 1.) demote;
    bool current = helperInvocationEXT();
    if (!current) atomicAdd(counters.after, 1u);
    // The pixel in column 1 sees a neighbor become a helper. Column 2
    // sees an initial helper in column 3 at the scissor edge.
    color = vec4(abs(dFdxFine(initiallyHelper)), abs(dFdxFine(current ? 1.0 : 0.0)), float(current), 1.0);
}`;

const overlapVertex = `#version 450
layout(location=0) flat out int primitive;
layout(location=1) flat out int instance;
void main() {
    int index = gl_VertexIndex - 3;
    primitive = index / 3;
    instance = gl_InstanceIndex;
    int i = index % 3;
    vec2 p = vec2((i << 1) & 2, i & 2);
    gl_Position = vec4(p.x * (primitive == 0 ? 1.0 : 0.475) - 1.0, p.y - 1.0, 0., 1.);
}`;

const overlapFragment = `#version 450
#extension GL_EXT_demote_to_helper_invocation : require
layout(location=0) flat in int primitive;
layout(location=1) flat in int instance;
layout(location=0) out vec4 color;
layout(set=0,binding=0,std430) buffer Counters { uint before, after, edges[16]; } counters;
void main() {
    bool initial = helperInvocationEXT();
    if (!initial) atomicAdd(counters.before, 1u);
    uint x = uint(gl_FragCoord.x);
    if (!initial && x == 0u) demote;
    bool current = helperInvocationEXT();
    float beforeEdge = abs(dFdxFine(initial ? 1.0 : 0.0));
    float afterEdge = abs(dFdxFine(current ? 1.0 : 0.0));
    if (!current) {
        atomicAdd(counters.after, 1u);
        counters.edges[primitive * 8 + int(x)] = uint(beforeEdge) + 2u * uint(afterEdge);
    }
    color = instance != 7 ? vec4(0,1,0,1) : primitive == 0 ? vec4(1,0,0,1) : vec4(0,0,1,1);
}`;

export async function helperQuery(context) {
    const { check } = context;
    const words = await Promise.all([[STAGE.vertex, vertex], [STAGE.fragment, fragment]].map(
        async ([stage, source]) => (await compileSpirv([{ stage, source }], check))[0].words));
    const fragmentCode = words[1];
    let queries = 0, demotes = 0;
    for (let i = 5; i < fragmentCode.length; i += fragmentCode[i] >>> 16) {
        const opcode = fragmentCode[i] & 0xffff;
        if (opcode === 5381) queries++;
        if (opcode === 5380) demotes++;
    }
    check(queries === 2 && demotes === 1, "Expected two guest helper queries and a genuine demote");
    const core = await fetch(new URL("./spirv/helper-query-vk13.spv", import.meta.url));
    check(core.ok, "Cannot read Vulkan 1.3 helper-query shader");
    const fragment13 = new Uint32Array(await core.arrayBuffer());
    check(fragment13[1] === 0x00010600, "The volatile HelperInvocation shader must use SPIR-V 1.6");
    const extension = await checkSingleTriangle(context, words, { compound: true });
    const volatile = await checkSingleTriangle(context, [words[0], fragment13]);
    const { overlap, indexed } = await checkOverlappingTriangles(context);
    const primitiveIdShader = (await compileSpirv([{ stage: STAGE.fragment,
        source: fragment.replace("float(current), 1.0", "float(gl_PrimitiveID), 1.0") }], check))[0].words;
    const primitiveId = await runShader(context, [words[0], primitiveIdShader], null, null, 0, {
        pipelineError: "bounded helper triangle splitting does not preserve PrimitiveId",
    });
    return { mode: "emulated", evidence: { extension, volatile, overlap, indexed, primitiveId } };
}

async function checkSingleTriangle(context, words, options) {
    const { counters, pixels, width } = await runShader(context, words, [3, 1, 0, 0], [3, 2], 8, options);
    context.check(counters.join() === "6,4", "Initial and post-demote atomics: " + counters);
    const expected = new Uint8Array(pixels.length);
    for (let y = 0; y < 2; y++) expected.set([0, 255, 0, 255, 255, 255, 0, 255], (y * width + 1) * 4);
    context.check(pixels.every((value, i) => value === expected[i]), "Helper derivatives at the scissor and demote edges: " + pixels);
    return { counters, activeRow: pixels.slice(0, width * 4) };
}

async function checkOverlappingTriangles(context) {
    const words = await Promise.all([[STAGE.vertex, overlapVertex], [STAGE.fragment, overlapFragment]].map(
        async ([stage, source]) => (await compileSpirv([{ stage, source }], context.check))[0].words));
    const overlap = await runShader(context, words, [6, 1, 3, 7], [5, 1], 72);
    // Begin at index 2, add base vertex 3, and keep first instance 7.
    const indices = new Uint16Array([99, 99, 0, 1, 2, 3, 4, 5]);
    const indexed = await runShader(context, words, [6, 1, 2, 3, 7], [5, 1], 72, { indices });
    return { overlap: verifyOverlap(context, overlap), indexed: verifyOverlap(context, indexed) };
}

function verifyOverlap(context, { counters, pixels, width }) {
    const [before, after, ...edges] = counters;
    context.check(before === 8 && after === 6, "Overlapping triangle atomics: " + [before, after]);
    context.check(edges.join() === "0,2,0,0,3,0,0,0,0,2,3,0,0,0,0,0",
        "Overlapping triangle derivatives: " + edges);
    const expected = new Uint8Array(pixels.length);
    expected.set([0, 0, 255, 255, 0, 0, 255, 255, 255, 0, 0, 255, 255, 0, 0, 255], 4);
    context.check(pixels.every((value, i) => value === expected[i]), "Overlapping draw colors and original IDs: " + pixels);
    return { counters: [before, after], edges, activeRow: pixels.slice(0, width * 4) };
}

async function runShader({ device, readBytes, check }, words, draw, scissor, counterBytes, { pipelineError, indices, compound } = {}) {
    const vx = new globalThis.V86VXExecutor.VXExecutor({ device, formats: FORMATS, experimentalHelperQuery: true,
        nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href });
    const batch = new GXWriter(VX_MAGIC);
    const json = value => new TextEncoder().encode(JSON.stringify(value));
    try {
        words.forEach((code, i) => batch.command(VX.SHADER_CREATE, [i + 1, code.byteLength],
            new Uint8Array(code.buffer, code.byteOffset, code.byteLength)));
        batch.command(VX.PIPELINE_CREATE, [3], json({ kind: "graphics", experimental_helper_query: true,
            stages: [1, 16].map((stage, i) => ({ shader: i + 1, stage, entry: "main", constants: {} })),
            buffers: [], attributes: [], topology: 3, dynamic: [1], samples: 1, sample_mask: 0xffffffff,
            depth_format: 0, targets: [{ format: 37, write_mask: 15 }], blend_constants: [0, 0, 0, 0],
            set_count: 1, push_size: 0,
            ...(compound ? { experimental_cull_distances: true, null_descriptors: true,
                robust_images: true, robust_fixed_buffers: true } : {}),
        }));
        if (pipelineError) {
            batch.command(VX.END, []);
            await vx.submit(batch.finish(), { writeResponse() {} });
            const pipeline = vx.objects.get(3);
            check(!pipeline.gpu && pipeline.error?.startsWith(pipelineError),
                "Unexpected helper pipeline rejection: " + pipeline.error);
            return pipeline.error;
        }
        const width = 8, height = 4, length = width * height * 4;
        batch.command(VX.TEXTURE_CREATE, [4, 37, 1, width, height, 1, 1, 1, 1, 0x13, 0]);
        batch.command(VX.VIEW_CREATE, [5, 4, 1, 37, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
        batch.command(VX.MEMORY_CREATE, [6, counterBytes, 0]);
        batch.command(VX.MEMORY_CREATE, [7, length, 0]);
        if (indices) {
            batch.command(VX.MEMORY_CREATE, [8, indices.byteLength, 0]);
            batch.command(VX.MEMORY_WRITE, [8, 0, 0, indices.byteLength], new Uint8Array(indices.buffer));
        }
        batch.command(VX.BEGIN_PASS, [], json({ width, height, colors: [{ view: 5, load: 1, store: 0, clear: [0, 0, 0, 0] }] }));
        batch.command(VX.BIND_PIPELINE, [3]);
        batch.command(VX.SET_BIND_GROUP, [0, 1, 0, 0, 7, 6, 0, 0, 0, counterBytes]);
        batch.command(VX.SET_SCISSOR, [0, 0, ...scissor]);
        if (indices) batch.command(VX.SET_INDEX_BUFFER, [8, 0, 0, indices.byteLength, 0, 0]);
        batch.command(indices ? VX.DRAW_INDEXED : VX.DRAW, draw);
        batch.command(VX.END_PASS, []);
        batch.command(VX.COPY_BUFFER_IMAGE, [0, 7, 0, 0, 0, 0, 4, 1, 0, 0, 1, 0, 0, 0, width, height, 1]);
        batch.command(VX.END, []);
        await vx.submit(batch.finish(), { writeResponse() {} });
        const base = vx.objects.get(3);
        const pipeline = compound ? base.nullVariants?.get("") || base : base;
        if (!pipeline.gpu) {
            const lowered = [...vx.objects.get(2).translations.values()].find(t => t.wgsl?.includes("vx_bounded_helper"));
            const messages = (await lowered?.module.getCompilationInfo())?.messages;
            if (messages?.length) throw new Error(messages.map(message => message.lineNum + ": " + message.message).join("\n"));
        }
        check(pipeline.gpu && vx.errors === 0 && vx.stats.helperQueryDraws === draw[0] / 3 && !vx.warnings.length,
            "Bounded helper pipeline: " + (pipeline.error || vx.warnings.join(" ")));
        const counters = Array.from(new Uint32Array((await readBytes(device, vx.memory(6).buffer, counterBytes)).buffer));
        const pixels = Array.from(await readBytes(device, vx.memory(7).buffer, length));
        return { counters, pixels, width };
    } finally { vx.reset(); }
}
