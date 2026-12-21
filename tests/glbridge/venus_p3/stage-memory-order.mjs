import { header, poll, fallthrough } from "./ordered-poll-shader.mjs";
import { STAGE } from "../../../src/gles/glslang.js";
import { GXWriter, VX, VX_MAGIC } from "../../../src/graphics_adapters/renderer_protocol.js";
import { FORMATS } from "../../../src/graphics_adapters/virtio_gpu/venus_device_info.js";
import { lower_bidirectional_stage_memory_model, lower_ordered_stage_memory_model, lower_parallel_memory_model,
    lower_serial_stage_memory_model, prepare_serial_compute } from "../../../src/graphics_adapters/virtio_gpu/venus_serial_compute.js";
import { compileSpirv } from "../venus_p1/descriptor-mapping.mjs";

const common = `#version 450
#extension GL_KHR_memory_scope_semantics : require
#pragma use_vulkan_memory_model
layout(set=0,binding=0,std430) buffer Shared { uint flag; uint payload; } sharedData;`;
function stageSources(indexed) {
    const release = indexed ? `
        if (expectedFlag == 1u) {
            memoryBarrier(gl_ScopeDevice, gl_StorageSemanticsBuffer, gl_SemanticsRelease | gl_SemanticsMakeAvailable);
            atomicExchange(sharedData.flag, expectedFlag, gl_ScopeDevice, gl_StorageSemanticsNone, gl_SemanticsRelaxed);
        } else {
            atomicExchange(sharedData.flag, expectedFlag, gl_ScopeDevice, gl_StorageSemanticsBuffer,
                gl_SemanticsRelease | gl_SemanticsMakeAvailable);
        }` : `
        atomicStore(sharedData.flag, expectedFlag, gl_ScopeDevice, gl_StorageSemanticsBuffer,
            gl_SemanticsRelease | gl_SemanticsMakeAvailable);`;
    const acquire = indexed ? `
    uint flag;
    if (expectedFlag == 1u) {
        flag = atomicAdd(sharedData.flag, 0u, gl_ScopeDevice, gl_StorageSemanticsNone, gl_SemanticsRelaxed);
        memoryBarrier(gl_ScopeDevice, gl_StorageSemanticsBuffer, gl_SemanticsAcquire | gl_SemanticsMakeVisible);
    } else {
        flag = atomicAdd(sharedData.flag, 0u, gl_ScopeDevice, gl_StorageSemanticsBuffer,
            gl_SemanticsAcquire | gl_SemanticsMakeVisible);
    }` : `
    uint flag = atomicLoad(sharedData.flag, gl_ScopeDevice, gl_StorageSemanticsBuffer,
        gl_SemanticsAcquire | gl_SemanticsMakeVisible);`;
    return [
        {stage: STAGE.vertex, source: `${common}
${indexed ? "layout(location=0) in vec2 position;" : ""}
layout(location=0) flat out uint expectedFlag;
void main() {
    const vec2 points[3] = vec2[](vec2(-1,-1), vec2(3,-1), vec2(-1,3));
    gl_Position = vec4(${indexed ? "position" : "points[gl_VertexIndex % 3]"}, 0, 1);
    expectedFlag = 1u + uint(gl_VertexIndex / 3);
    if (gl_VertexIndex % 3 == 0) {
        sharedData.payload = uint(gl_VertexIndex) + 37u;
        ${release}
    }
}`},
        {stage: STAGE.fragment, source: `${indexed ? common.replace("binding=0", "binding=1").replace("buffer Shared", "buffer FragmentView") : common}
layout(location=0) flat in uint expectedFlag;
layout(location=0) out vec4 color;
void main() {
    ${acquire}
    color = flag == expectedFlag ? vec4(float(sharedData.payload), float(flag), 0, 255) / 255.0 : vec4(0);
}`},
    ];
}

export const stageMemorySources = stageSources(false);
export const multisampleStageMemorySources = stageMemorySources.map(({stage, source}) => ({stage,
    source: source.replace("float(flag), 0, 255", "float(flag), float(2 * gl_SampleID), 255")}));
export const indexedStageMemorySources = stageSources(true);
export const reverseStageMemorySources = [
    { stage: STAGE.vertex, source: `${common}
layout(location=0) flat out uint first;
layout(location=1) flat out uint received;
void main() {
    const vec2 points[3] = vec2[](vec2(-0.99,-0.9), vec2(-0.01,-0.9), vec2(-0.5,0.9));
    first = uint(gl_VertexIndex < 3);
    gl_Position = vec4(points[gl_VertexIndex % 3] + vec2(first == 1u ? 0.0 : 1.0, 0.0), 0, 1);
    received = 11u;
    if (first == 0u) {
        uint flag = atomicLoad(sharedData.flag, gl_ScopeDevice, gl_StorageSemanticsBuffer,
            gl_SemanticsAcquire | gl_SemanticsMakeVisible);
        received = flag == 1u ? sharedData.payload : 0u;
    }
}` },
    { stage: STAGE.fragment, source: `${common}
layout(location=0) flat in uint first;
layout(location=1) flat in uint received;
layout(location=0) out vec4 color;
void main() {
    if (first == 1u) {
        sharedData.payload = 77u;
        atomicStore(sharedData.flag, 1u, gl_ScopeDevice, gl_StorageSemanticsBuffer,
            gl_SemanticsRelease | gl_SemanticsMakeAvailable);
    }
    color = vec4(float(received) / 255.0, 0, 0, 1);
}` },
];

async function stageMemoryOrder({device, check, readBytes}, indexed = false, msaa = false) {
    const sources = indexed ? indexedStageMemorySources : stageMemorySources;
    const spirv = await compileSpirv(msaa ? multisampleStageMemorySources : sources, check);
    const shaders = spirv.map(({words}, i) => {
        const bytes = new Uint8Array(words.buffer, words.byteOffset, words.byteLength);
        const stage = i ? 16 : 1;
        check(!lower_parallel_memory_model(bytes, true, true), "ordinary translation accepted a device-scoped ordered atomic");
        check(!lower_ordered_stage_memory_model(bytes, i ? 1 : 16), "the opposite stage accepted an ordered atomic");
        const translated = msaa && i ? lower_serial_stage_memory_model(bytes, stage) : lower_ordered_stage_memory_model(bytes, stage);
        check(translated, "device scope could not be scheduled in stage order");
        return translated;
    });
    const vx = new globalThis.V86VXExecutor.VXExecutor({
        device, formats: FORMATS, nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href,
    });
    try {
        const stream = new GXWriter(VX_MAGIC), json = value => new TextEncoder().encode(JSON.stringify(value));
        const indices = [[Uint16Array, 0], [Uint32Array, 1], [Uint8Array, 1000265000]];
        const draws = indexed ? indices.length : 2;
        stream.command(VX.MEMORY_CREATE, [1, indexed ? 16 : 8, 0]);
        stream.command(VX.MEMORY_CREATE, [2, draws * 4, 0]);
        shaders.forEach((bytes, i) => stream.command(VX.SHADER_CREATE, [3 + i, bytes.length], bytes));
        stream.command(VX.PIPELINE_CREATE, [5], json({ kind: "graphics", experimental_stage_ordering: true,
            stages: [{shader: 3, stage: 1, entry: "main", constants: {}}, {shader: 4, stage: 16, entry: "main", constants: {}}],
            ...(msaa ? {experimental_fragment_color_replay: true, experimental_serial_graphics_stages: 16,
                sample_shading: true} : {}),
            topology: 3, buffers: indexed ? [{binding: 0, stride: 8, rate: 0}] : [],
            attributes: indexed ? [{binding: 0, location: 0, format: 103, offset: 0}] : [], set_count: 1, push_size: 0,
            front: 0, cull: 0, samples: msaa ? 4 : 1, sample_mask: 0xffffffff, depth_format: 0, dynamic: [],
            targets: [{format: 37, blend: false, write_mask: 15}], blend_constants: [0, 0, 0, 0],
            viewport: {x: 0, y: 0, width: 1, height: 1, minDepth: 0, maxDepth: 1},
            scissor: {offset: {x: 0, y: 0}, extent: {width: 1, height: 1}},
        }));
        stream.command(VX.TEXTURE_CREATE, [6, 37, 1, 1, 1, 1, 1, 1, 1, 17, 0]);
        stream.command(VX.VIEW_CREATE, [7, 6, 1, 37, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
        if(msaa) {
            stream.command(VX.TEXTURE_CREATE, [12, 37, 1, 1, 1, 1, 1, 1, 4, 16, 0]);
            stream.command(VX.VIEW_CREATE, [13, 12, 1, 37, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
        }
        stream.command(VX.BIND_PIPELINE, [5]);
        const binding = (slot, size) => [slot, 0, 7, 1, 0, 0, 0, size];
        stream.command(VX.SET_BIND_GROUP, indexed ? [0, 2, ...binding(0, 16), ...binding(1, 8)] : [0, 1, ...binding(0, 8)]);
        const upload = (id, array) => {
            stream.command(VX.MEMORY_CREATE, [id, array.byteLength, 0]);
            stream.command(VX.MEMORY_WRITE, [id, 0, 0, array.byteLength], new Uint8Array(array.buffer));
        };
        if(indexed) {
            const triangle = [-1,-1, 3,-1, -1,3];
            const vertices = new Float32Array([0, 0, ...triangle, ...triangle, ...triangle]);
            upload(8, vertices);
            stream.command(VX.SET_VERTEX_BUFFER, [0, 8, 8, 0, vertices.byteLength - 8, 0]);
        }
        for(let i = 0; i < draws; i++) {
            if(indexed) {
                const [IndexArray, type] = indices[i];
                const array = new IndexArray([99, 31 + i * 3, 32 + i * 3, 33 + i * 3]);
                upload(9 + i, array);
                stream.command(VX.SET_INDEX_BUFFER, [9 + i, 0, 0, array.byteLength, 0, type]);
            }
            stream.command(VX.BEGIN_PASS, [], json({colors: [{view: msaa ? 13 : 7, resolve: msaa ? 7 : 0, load: 1, store: 0, clear: [0, 0, 0, 0]}], split_attachments: msaa, width: 1, height: 1}));
            if(indexed) stream.command(VX.DRAW_INDEXED, [3, 1, 1, -31, 0]);
            else stream.command(VX.DRAW, [3, 1, 3 * i, 0]);
            stream.command(VX.END_PASS, []);
            stream.command(VX.COPY_BUFFER_IMAGE, [0, 2, 4 * i, 0, 0, 0, 6, 1, 0, 0, 1, 0, 0, 0, 1, 1, 1]);
        }
        await vx.submit(stream.finish(), {writeResponse() {}});
        check(vx.errors === 0 && vx.stats.stageOrderedDraws === draws &&
            (!indexed || vx.stats.indexedCaptureDraws === draws),
            (vx.objects.get(5)?.error || JSON.stringify(vx.stats)) + "\n" + vx.warnings.join("\n"));
        const pixels = Array.from(await readBytes(device, vx.memory(2).buffer, draws * 4));
        const storage = Array.from(new Uint32Array((await readBytes(device, vx.memory(1).buffer, 8)).buffer));
        const expected = Array.from({length: draws}, (_, i) => [37 + 3 * i, 1 + i, msaa ? 3 : 0, 255]).flat();
        check(pixels.join() === expected.join(), `fragment acquire read ${pixels}`);
        check(storage.join() === `${draws},${37 + 3 * (draws - 1)}`, `vertex release wrote ${storage}`);
        return {draws, pixels, storage, ...(indexed ? {indexWidths: [16,32,8], descriptorRanges: [16,8]} : {}),
            rejectedOrdinaryTranslation: true};
    } finally {
        vx.reset();
    }
}

async function reverseStageMemory({device, check, readBytes}) {
    const modules = await compileSpirv(reverseStageMemorySources, check);
    const vx = new globalThis.V86VXExecutor.VXExecutor({
        device, formats: FORMATS, nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href,
    });
    try {
        const stream = new GXWriter(VX_MAGIC), json = value => new TextEncoder().encode(JSON.stringify(value));
        stream.command(VX.MEMORY_CREATE, [1, 8, 0]);
        stream.command(VX.MEMORY_CREATE, [2, 8, 0]);
        for(const [i, {words}] of modules.entries()) {
            const bytes = new Uint8Array(words.buffer, words.byteOffset, words.byteLength);
            const stage = i ? 16 : 1;
            check(!lower_ordered_stage_memory_model(bytes, stage), "forward ordering accepted a reverse shader");
            const lowered = lower_ordered_stage_memory_model(bytes, stage, true);
            check(lowered, "reverse ordering rejected a stage");
            stream.command(VX.SHADER_CREATE, [3 + i, lowered.length], lowered);
        }
        stream.command(VX.PIPELINE_CREATE, [5], json({ kind: "graphics", experimental_stage_ordering: true,
            experimental_reverse_stage_ordering: true,
            stages: [{shader: 3, stage: 1, entry: "main", constants: {}}, {shader: 4, stage: 16, entry: "main", constants: {}}],
            topology: 3, buffers: [], attributes: [], set_count: 1, push_size: 0, front: 0, cull: 0, samples: 1,
            sample_mask: 0xffffffff, depth_format: 0, dynamic: [], targets: [{format: 37, blend: false, write_mask: 15}],
            blend_constants: [0, 0, 0, 0], viewport: {x: 0, y: 0, width: 2, height: 1, minDepth: 0, maxDepth: 1},
            scissor: {offset: {x: 0, y: 0}, extent: {width: 2, height: 1}},
        }));
        stream.command(VX.TEXTURE_CREATE, [6, 37, 1, 2, 1, 1, 1, 1, 1, 17, 0]);
        stream.command(VX.VIEW_CREATE, [7, 6, 1, 37, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
        stream.command(VX.BIND_PIPELINE, [5]);
        stream.command(VX.SET_BIND_GROUP, [0, 1, 0, 0, 7, 1, 0, 0, 0, 8]);
        stream.command(VX.BEGIN_PASS, [], json({colors: [{view: 7, load: 1, store: 0, clear: [0, 0, 0, 0]}], width: 2, height: 1}));
        stream.command(VX.DRAW, [6, 1, 0, 0]);
        stream.command(VX.END_PASS, []);
        stream.command(VX.COPY_BUFFER_IMAGE, [0, 2, 0, 0, 0, 0, 6, 1, 0, 0, 1, 0, 0, 0, 2, 1, 1]);
        await vx.submit(stream.finish(), {writeResponse() {}});
        check(vx.errors === 0 && vx.stats.reverseStagePrimitives === 2,
            vx.objects.get(5)?.error || vx.warnings.join("\n") || JSON.stringify(vx.stats));
        const pixels = Array.from(await readBytes(device, vx.memory(2).buffer, 8));
        const storage = Array.from(new Uint32Array((await readBytes(device, vx.memory(1).buffer, 8)).buffer));
        check(pixels.join() === "11,0,0,255,77,0,0,255", `second primitive did not acquire the first fragment: ${pixels}`);
        check(storage.join() === "1,77", `fragment did not release: ${storage}`);
        return {draws: 1, triangles: 2, pixels, storage};
    } finally {
        vx.reset();
    }
}

async function serialImageAtomics({device, check, readBytes}) {
    const modules = await compileSpirv([
        {stage: STAGE.vertex, source: `#version 450
void main() {
    const vec2 points[3] = vec2[](vec2(-1,-1), vec2(3,-1), vec2(-1,3));
    gl_Position = vec4(points[gl_VertexIndex], 0, 1);
}`},
        {stage: STAGE.fragment, source: `#version 450
#extension GL_KHR_memory_scope_semantics : require
#pragma use_vulkan_memory_model
layout(set=0,binding=0,r32i) uniform iimage2D guardImage;
layout(set=0,binding=1,std430) buffer Results { int old[8]; } result;
void main() {
    const ivec2 p = ivec2(0);
    result.old[0] = imageAtomicAdd(guardImage, p, -3, gl_ScopeDevice, gl_StorageSemanticsImage, gl_SemanticsAcquireRelease);
    result.old[1] = imageAtomicCompSwap(guardImage, p, 0, 99);
    result.old[2] = imageAtomicMin(guardImage, p, -7);
    result.old[3] = imageAtomicCompSwap(guardImage, p, -7, 11);
    result.old[4] = imageAtomicAdd(guardImage, ivec2(-1, 0), 99);
    result.old[5] = imageAtomicCompSwap(guardImage, ivec2(1, 0), 0, 99);
    result.old[6] = imageAtomicMax(guardImage, p, 15);
    result.old[7] = imageAtomicLoad(guardImage, p, gl_ScopeDevice, gl_StorageSemanticsImage, gl_SemanticsAcquire);
}`},
    ], check);
    const [vertex, fragment] = modules.map(({words}) => new Uint8Array(words.buffer, words.byteOffset, words.byteLength));
    check(!lower_parallel_memory_model(fragment, true, true) && !lower_ordered_stage_memory_model(fragment, 16) &&
        !lower_bidirectional_stage_memory_model(fragment, 16) && !lower_serial_stage_memory_model(fragment, 1),
        "a stage without serial fragment replay accepted image atomics");
    const lowered = lower_serial_stage_memory_model(fragment, 16);
    check(lowered, "serial fragment replay rejected image atomics");
    const vx = new globalThis.V86VXExecutor.VXExecutor({
        device, formats: FORMATS, nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href,
    });
    try {
        const stream = new GXWriter(VX_MAGIC), json = value => new TextEncoder().encode(JSON.stringify(value));
        stream.command(VX.SHADER_CREATE, [1, vertex.length], vertex);
        stream.command(VX.SHADER_CREATE, [2, lowered.length], lowered);
        stream.command(VX.MEMORY_CREATE, [3, 32, 0]);
        stream.command(VX.TEXTURE_CREATE, [4, 99, 1, 1, 1, 1, 1, 1, 1, 8, 0]);
        stream.command(VX.VIEW_CREATE, [5, 4, 1, 99, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
        stream.command(VX.PIPELINE_CREATE, [6], json({kind: "graphics", experimental_stage_ordering: true,
            experimental_fragment_replay: true, experimental_serial_graphics_stages: 16, robust_images: true,
            stages: [{shader: 1, stage: 1, entry: "main", constants: {}}, {shader: 2, stage: 16, entry: "main", constants: {}}],
            topology: 3, buffers: [], attributes: [], set_count: 1, push_size: 0, front: 0, cull: 0, samples: 1,
            sample_mask: 0xffffffff, depth_format: 0, dynamic: [], targets: [], blend_constants: [0, 0, 0, 0],
            viewport: {x: 0, y: 0, width: 1, height: 1, minDepth: 0, maxDepth: 1},
            scissor: {offset: {x: 0, y: 0}, extent: {width: 1, height: 1}},
        }));
        stream.command(VX.BIND_PIPELINE, [6]);
        stream.command(VX.SET_BIND_GROUP, [0, 2, 0, 0, 3, 5, 0, 0, 0, 0, 1, 0, 7, 3, 0, 0, 0, 32]);
        stream.command(VX.BEGIN_PASS, [], json({colors: [], width: 1, height: 1}));
        stream.command(VX.DRAW, [3, 1, 0, 0]);
        stream.command(VX.END_PASS, []);
        await vx.submit(stream.finish(), {writeResponse() {}});
        check(vx.errors === 0 && vx.stats.stageOrderedDraws === 1,
            vx.objects.get(6)?.error || vx.warnings.join("\n") || JSON.stringify(vx.stats));
        const values = Array.from(new Int32Array((await readBytes(device, vx.memory(3).buffer, 32)).buffer));
        check(values.join() === "0,-3,-3,-7,0,0,11,15", `serialized image atomics returned ${values}`);
        return {values};
    } finally {
        vx.reset();
    }
}

async function serialAliases({device, check, readBytes}, shader, groups, expected) {
    const [{words}] = await compileSpirv([{stage: STAGE.compute, source: header + shader}], check);
    const serial = prepare_serial_compute(new Uint8Array(words.buffer, words.byteOffset, words.byteLength), "main", {}, 1);
    check(shader === fallthrough ? serial.serialize_lanes : serial.poll, "expected ordered compute replay");
    const vx = new globalThis.V86VXExecutor.VXExecutor({
        device, experimentalSerialCompute: true, nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href,
    });
    try {
        const stream = new GXWriter(VX_MAGIC);
        const initial = Uint32Array.of(0, 0, 37, 0x1234);
        stream.command(VX.MEMORY_CREATE, [1, 16, 0]);
        stream.command(VX.MEMORY_WRITE, [1, 0, 0, 16], new Uint8Array(initial.buffer));
        stream.command(VX.PIPELINE_CREATE, [2], new TextEncoder().encode(JSON.stringify({
            kind: "compute", experimental_serial_compute: serial, set_count: 1, push_size: 0,
            stages: [{shader: 3, stage: 32, entry: "main", constants: {}}],
        })));
        stream.command(VX.BIND_PIPELINE, [2]);
        stream.command(VX.SET_BIND_GROUP, [1 << 16, 3, ...[0, 1, 2].flatMap(i => [i, 0, 7, 1, 0, i * 4, 0, 8])]);
        stream.command(VX.DISPATCH, [groups, 1, 1]);
        await vx.submit(stream.finish(), {writeResponse() {}});
        check(vx.errors === 0 && vx.stats.serialDispatches === 1, vx.warnings.join("\n") || JSON.stringify(vx.stats));
        const values = Array.from(new Uint32Array((await readBytes(device, vx.memory(1).buffer, 16)).buffer));
        check(values.join() === expected.join(), `serial alias dispatch returned ${values}`);
        return {values};
    } finally {
        vx.reset();
    }
}

export const cases = {"p3.stage-memory-order": async context => ({mode: "emulated", evidence: {
    polling: await serialAliases(context, poll, 1, [1, 40, 37, 4660]),
    publication: await serialAliases(context, poll.replace("while(", "atomicAdd(data.count,1u); while("),
        1, [1, 41, 37, 4660]),
    // Group 0 adds 4 tickets and 5+6+7+4, group 1 adds 1+2+3+0, group 2 skips both.
    fallthrough: await serialAliases(context, fallthrough, 3, [0, 4, 37 + 22 + 6, 4660]),
    direct: await stageMemoryOrder(context),
    msaa: await stageMemoryOrder(context, false, true),
    indexed: await stageMemoryOrder(context, true),
    reverse: await reverseStageMemory(context),
    imageAtomics: await serialImageAtomics(context),
}})};
