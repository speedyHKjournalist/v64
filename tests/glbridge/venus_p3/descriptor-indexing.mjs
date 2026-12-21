import "../../../src/browser/glbridge/d3d9-webgpu/d9wg_frame_replayer.js";
import "../../../src/browser/glbridge/vx/precise_occlusion.js";
import { STAGE } from "../../../src/gles/glslang.js";
import { FORMATS } from "../../../src/graphics_adapters/virtio_gpu/venus_device_info.js";
import { GXWriter, VX, VX_MAGIC } from "../../../src/graphics_adapters/renderer_protocol.js";
import { compileSpirv } from "../venus_p1/descriptor-mapping.mjs";

async function descriptorIndexing({ device, check, readBytes }) {
    const source = `#version 450
layout(local_size_x=1) in;
layout(set=0,binding=0) uniform texture2D images[2];
layout(set=0,binding=1) uniform sampler samplers[2];
layout(set=0,binding=2,std430) buffer Result { uint values[8]; } result;
layout(set=0,binding=3,std430) buffer Counter { uint count; uint tail[]; } counters[2];
layout(set=0,binding=127,std140) uniform Bias { uvec4 value; } biases[18];
layout(set=0,binding=5,r32ui) readonly uniform uimage2D sources[2];
layout(set=0,binding=6,r32ui) writeonly uniform uimage2D targets[2];
void main() {
    uint slot = gl_WorkGroupID.x;
    vec4 value = textureLod(sampler2D(images[slot >> 1], samplers[slot & 1]), vec2(1.25, 0.5), 0);
    result.values[slot] = uint(round(value.r * 255.0));
    atomicAdd(counters[slot >> 1].count, 1);
    result.values[slot + 4] = counters[slot >> 1].tail.length();
    ivec2 coordinate = ivec2(int(slot & 1), 0);
    uint texel = imageLoad(sources[slot >> 1], coordinate).r;
    imageStore(targets[slot >> 1], coordinate, uvec4(texel + biases[16 + (slot >> 1)].value.x));
}`;
    const [{ words }] = await compileSpirv([{ stage: STAGE.compute, source }], check);
    const vx = new globalThis.V86VXExecutor.VXExecutor({
        device, formats: FORMATS, nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href,
    });
    try {
        const stream = new GXWriter(VX_MAGIC);
        const data = [13, 37, 59, 83].flatMap(r => [r, 0, 0, 255]);
        stream.command(VX.MEMORY_CREATE, [1, data.length, 0]);
        stream.command(VX.MEMORY_WRITE, [1, 0, 0, data.length], Uint8Array.from(data));
        stream.command(VX.MEMORY_CREATE, [2, 32, 0]);
        stream.command(VX.MEMORY_CREATE, [11, 16, 0]);
        stream.command(VX.MEMORY_CREATE, [12, 24, 0]);
        const storageTexels = new Uint32Array([9, 27, 81, 243]);
        stream.command(VX.MEMORY_CREATE, [13, 16, 0]);
        stream.command(VX.MEMORY_WRITE, [13, 0, 0, 16], new Uint8Array(storageTexels.buffer));
        stream.command(VX.MEMORY_CREATE, [14, 16, 0]);
        for(let i = 0; i < 2; i++) {
            stream.command(VX.TEXTURE_CREATE, [3 + i, 37, 1, 2, 1, 1, 1, 1, 1, 6, 0]);
            stream.command(VX.COPY_BUFFER_IMAGE, [1, 1, i * 8, 0, 0, 0, 3 + i, 1, 0, 0, 1, 0, 0, 0, 2, 1, 1]);
            stream.command(VX.VIEW_CREATE, [5 + i, 3 + i, 1, 37, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
            stream.command(VX.SAMPLER_CREATE, [7 + i, 0, 0, 0, i ? 0 : 2, 2, 2, 0, 0, 0, 0, 0, 0]);
            stream.command(VX.TEXTURE_CREATE, [17 + i, 98, 1, 2, 1, 1, 1, 1, 1, 10, 0]);
            stream.command(VX.COPY_BUFFER_IMAGE, [1, 13, i * 8, 0, 0, 0, 17 + i, 1, 0, 0, 1, 0, 0, 0, 2, 1, 1]);
            stream.command(VX.VIEW_CREATE, [19 + i, 17 + i, 1, 98, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
            stream.command(VX.TEXTURE_CREATE, [21 + i, 98, 1, 2, 1, 1, 1, 1, 1, 9, 0]);
            stream.command(VX.VIEW_CREATE, [23 + i, 21 + i, 1, 98, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
        }
        const uniforms = [];
        for(let i = 0; i < 18; i++) {
            const id = 100 + i;
            stream.command(VX.MEMORY_CREATE, [id, 16, 0]);
            const bias = new Uint32Array([100 + i * 400, 0, 0, 0]);
            stream.command(VX.MEMORY_WRITE, [id, 0, 0, 16], new Uint8Array(bias.buffer));
            uniforms.push(127, i, 6, id, 0, 0, 0, 16);
        }
        stream.command(VX.SHADER_CREATE, [9, words.byteLength], new Uint8Array(words.buffer, words.byteOffset, words.byteLength));
        stream.command(VX.PIPELINE_CREATE, [10], new TextEncoder().encode(JSON.stringify({
            kind: "compute", stages: [{ shader: 9, stage: 32, entry: "main", constants: {} }], set_count: 1, push_size: 0,
        })));
        stream.command(VX.BIND_PIPELINE, [10]);
        stream.command(VX.SET_BIND_GROUP, [65536, 11 + uniforms.length / 8,
            0, 0, 2, 5, 0, 0, 0, 0,
            0, 1, 2, 6, 0, 0, 0, 0,
            1, 0, 0, 7, 7, 0, 0, 0,
            1, 1, 0, 8, 8, 0, 0, 0,
            2, 0, 7, 2, 0, 0, 0, 32,
            3, 0, 7, 11, 0, 0, 0, 16,
            3, 1, 7, 12, 0, 0, 0, 24,
            5, 0, 3, 19, 0, 0, 0, 0,
            5, 1, 3, 20, 0, 0, 0, 0,
            6, 0, 3, 23, 0, 0, 0, 0,
            6, 1, 3, 24, 0, 0, 0, 0,
            ...uniforms,
        ]);
        stream.command(VX.DISPATCH, [4, 1, 1]);
        for(let i = 0; i < 2; i++) {
            stream.command(VX.COPY_BUFFER_IMAGE, [0, 14, i * 8, 0, 0, 0, 21 + i, 1, 0, 0, 1, 0, 0, 0, 2, 1, 1]);
        }
        await vx.submit(stream.finish(), { writeResponse() {} });
        check(vx.errors === 0 && vx.stats.dispatches === 1 && !vx.warnings.length, vx.warnings.join("\n"));
        const bytes = await readBytes(device, vx.memory(2).buffer, 32);
        const values = new Uint32Array(bytes.buffer, bytes.byteOffset, 8);
        const observed = Array.from(values.slice(0, 4));
        check(observed.join() === "37,13,83,59", "Independent image and sampler selections: " + observed);
        const lengths = Array.from(values.slice(4));
        check(lengths.join() === "3,3,5,5", "Storage array lengths: " + lengths);
        const counts = await Promise.all([11, 12].map(async id => {
            const bytes = await readBytes(device, vx.memory(id).buffer, 4);
            return new DataView(bytes.buffer, bytes.byteOffset).getUint32(0, true);
        }));
        check(counts.join() === "2,2", "Storage array atomic counts: " + counts);
        const storageBytes = await readBytes(device, vx.memory(14).buffer, 16);
        const storage = Array.from(new Uint32Array(storageBytes.buffer, storageBytes.byteOffset, 4));
        check(storage.join() === "6509,6527,6981,7143", "Uniform and storage image selections: " + storage);
        return { mode: "emulated", evidence: { observed, lengths, counts, storage, uniformArray: { binding: 127, length: 18 } } };
    } finally {
        vx.reset();
    }
}

async function storagePressure({ device, check, readBytes }, mode = "read-only") {
    const texel = mode === "texel", alias = mode === "alias", runtime = mode === "runtime" || alias;
    const writable = runtime || mode === "writable";
    const limit = device.limits.maxStorageBuffersPerShaderStage, count = limit + 4;
    const binding = texel ? 127 : 0, passes = texel ? 3 : 2;
    const input = texel ? `layout(set=0,binding=${binding}) uniform usamplerBuffer inputs[${count}];` :
        `layout(set=0,binding=${binding},std430) ${writable ? "" : "readonly"} buffer Input {
            ${runtime ? "uint header;" : ""} uint words[${runtime ? "" : "4"}];
        } inputs[${count}];`;
    const accumulator = runtime ? "inputs[i].header" : "inputs[i].words[0]";
    const read = texel ? "int length = textureSize(inputs[i]); uint v = texelFetch(inputs[i], control.pass == 2u ? length : int(control.pass + 1u)).x + uint(length) * 1000u;" :
        writable ? `uint old = atomicAdd(${accumulator}, control.pass + 100u);
            uint v = old ${runtime ? "+ uint(inputs[i].words.length()) * 1000u + inputs[i].words[inputs[i].words.length()]" : ""};` :
            "uint v = inputs[i].words[control.pass + 1u];";
    const source = `#version 450
layout(local_size_x=1) in;
${input}
layout(set=0,binding=1,std430) writeonly buffer Output { uint words[${count * passes}]; } result;
layout(push_constant) uniform Control { uint pass; } control;
void main() {
    uint i = gl_WorkGroupID.x;
    ${alias ? `if (i == ${count - 1}u) return;` : ""}
    ${read}
    ${alias ? `if (i == 0u) v += 10u * atomicAdd(inputs[${count - 1}].header, 1u);` : ""}
    result.words[i + control.pass * ${count}u] = v;
}`;
    const [{ words }] = await compileSpirv([{ stage: STAGE.compute, source }], check);
    const vx = new globalThis.V86VXExecutor.VXExecutor({
        device, formats: FORMATS, nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href,
    });
    const descriptorWords = (i, pass) => alias ? (i === 0 || i === count - 1 ? 2 : 3 + (i & 1)) :
        runtime && i === 0 ? 1 + pass :
        texel || runtime ? 3 + (i & 1) + (runtime ? pass : 0) : 4;
    try {
        const stream = new GXWriter(VX_MAGIC);
        const size = count * passes * 4, stride = device.limits.minStorageBufferOffsetAlignment;
        stream.command(VX.MEMORY_CREATE, [1, count * stride, 0]);
        stream.command(VX.MEMORY_CREATE, [2, size, 0]);
        for(let i = 0; i < count; i++) {
            const data = Uint32Array.of(i, 7 + i * 13, 11 + i * 17, 23, 29);
            stream.command(VX.MEMORY_WRITE, [1, i * stride, 0, data.byteLength], new Uint8Array(data.buffer));
        }
        stream.command(VX.SHADER_CREATE, [3, words.byteLength], new Uint8Array(words.buffer, words.byteOffset, words.byteLength));
        stream.command(VX.PIPELINE_CREATE, [4], new TextEncoder().encode(JSON.stringify({
            kind: "compute", stages: [{ shader: 3, stage: 32, entry: "main", constants: {} }], set_count: 1, push_size: 4,
            texel_buffers: texel,
        })));
        stream.command(VX.BIND_PIPELINE, [4]);
        for(let pass = 0; pass < passes; pass++) {
            const descriptors = [];
            for(let i = 0; i < count; i++) {
                const range = descriptorWords(i, pass) * 4;
                const offset = alias && pass === 0 && i === count - 1 ? 0 : i * stride;
                descriptors.push(binding, i, texel ? 4 : 7, 1, texel ? 98 : 0, offset, 0, range);
            }
            stream.command(VX.SET_BIND_GROUP, [65536, count + 1, ...descriptors, 1, 0, 7, 2, 0, 0, 0, size]);
            stream.command(VX.SET_PUSH_CONSTANTS, [0, 4], new Uint8Array(Uint32Array.of(pass).buffer));
            stream.command(VX.DISPATCH, [count, 1, 1]);
        }
        await vx.submit(stream.finish(), { writeResponse() {} });
        check(vx.errors === 0 && vx.stats.dispatches === passes && !vx.warnings.length, vx.warnings.join("\n"));
        const actual = new Uint32Array((await readBytes(device, vx.memory(2).buffer, size)).buffer);
        const expected = Array.from({ length: count * passes }, (_, row) => {
            const i = row % count, pass = Math.floor(row / count);
            if(alias && i === count - 1) return 0;
            if(alias && i === 0) return pass === 0 ? 2000 : 1101 + (count - 1) * 10;
            if(writable) return i + pass * 100 + (runtime ? (descriptorWords(i, pass) - 1) * 1000 : 0);
            return (texel ? (3 + (i & 1)) * 1000 : 0) + (pass === 0 ? 7 + i * 13 : pass === 1 ? 11 + i * 17 : 0);
        });
        check(actual.join() === expected.join(), "storage descriptor bank readback: " + actual);
        if(writable) {
            const input = new Uint32Array((await readBytes(device, vx.memory(1).buffer, count * stride)).buffer);
            for(let i = 0; i < count; i++) {
                const row = input.subarray(i * stride / 4, i * stride / 4 + 5);
                const header = alias && i === 0 ? 202 : alias && i === count - 1 ? i + 1 : i + 201;
                check(row.join() === [header, 7 + i * 13, 11 + i * 17, 23, 29].join(), "descriptor writeback: " + row);
            }
        }
        const original = vx.objects.get(4), pipeline = original.nullVariants?.values().next().value || original;
        const mapping = vx.descriptorMappings.get(pipeline.groups);
        const banked = mapping.members.filter(member => member.kind === (writable ? "storage-rw" : "storage")).length;
        const hostStorage = [...pipeline.groups.values()].flatMap(slots => [...slots.values()])
            .filter(kind => kind === "storage" || kind === "storage-rw").length;
        check(banked > 0 && hostStorage <= limit, "invalid storage descriptor mapping " + banked + "/" + hostStorage);
        if(alias) check(original.nullVariants.size === 2, "changing only the alias relation must select another pipeline");
        return { hostStorageLimit: limit, storageDescriptors: count + 1, binding, banked, verifiedWords: actual.length,
            writtenDescriptors: writable ? count : 0, rangeVariants: original.nullVariants?.size || 0 };
    } finally {
        vx.reset();
    }
}

async function mixedAliases({ device, check, readBytes }, pressure, stage = "compute") {
    const uniform = stage === "uniform", texelWrite = stage === "texel-write", texel = stage === "texel" || texelWrite;
    const fragment = stage === "fragment" || uniform, image = stage === "image";
    const limit = device.limits.maxStorageBuffersPerShaderStage;
    const count = pressure ? limit + 4 : 4, stride = device.limits.minStorageBufferOffsetAlignment;
    const extras = Array.from({ length: count - 2 }, (_, i) => i + 2);
    const hasPush = uniform || !fragment && !image;
    const increment = hasPush ? "pc.increment" : "1.0";
    let bits = "layout(set=0,binding=0,std430) buffer Bits { uint bits[]; } b;";
    let lengthCheck = "&& b.bits.length() == 1";
    let update = "b.bits[0] += 0x00800000u;";
    if(uniform) {
        bits = "struct Header { uint bits; uint extra; };\nlayout(set=0,binding=0,std140) uniform Bits { Header header; } b;";
        lengthCheck = "";
        update = "Header view = b.header; a.overlap[0] = uintBitsToFloat(view.bits + view.extra + 0x00800000u);";
    } else if(texelWrite) {
        bits = "layout(set=0,binding=0,r32ui) uniform uimageBuffer b;";
        lengthCheck = "&& imageSize(b) == 1";
        update = "imageAtomicAdd(b, 0, 0x00800000u);";
    } else if(texel) {
        bits = "layout(set=0,binding=0) uniform usamplerBuffer b;";
        lengthCheck = "&& textureSize(b) == 1";
        update = "a.overlap[0] = uintBitsToFloat(texelFetch(b, 0).x + 0x00800000u);";
    }
    const shaders = [{ stage: fragment ? STAGE.fragment : STAGE.compute, source: `#version 450
${fragment ? "layout(location=0) out uint color;" : "layout(local_size_x=1) in;"}
${bits}
layout(set=0,binding=1,std430) buffer Floats { float prefix; layout(offset=${stride}) float overlap[]; } a;
${hasPush ? "layout(push_constant) uniform Push { float increment; } pc;" : ""}
${image ? `layout(set=0,binding=${count},r32ui) uniform writeonly uimage2D outputImage;` : ""}
${extras.map(i => `layout(set=0,binding=${i},std430) buffer Block${i} { uint data; } s${i};`).join("\n")}
void main() {
    a.prefix += ${increment};
    if (a.overlap.length() == 2 ${lengthCheck}) {
        a.overlap[0] += ${increment};
        ${update}
    }
    ${extras.map(i => `s${i}.data += ${i}u;`).join("\n")}
    ${fragment ? "color = uint(a.overlap[0]);" : ""}
    ${image ? "imageStore(outputImage, ivec2(0), uvec4(uint(a.overlap[0])));" : ""}
}` }];
    if(fragment) shaders.push({ stage: STAGE.vertex, source: `#version 450
void main() {
    vec2 positions[3] = vec2[](vec2(-1,-1),vec2(3,-1),vec2(-1,3));
    gl_Position = vec4(positions[gl_VertexIndex],0,1);
}` });
    const modules = await compileSpirv(shaders, check);
    const vx = new globalThis.V86VXExecutor.VXExecutor({
        device, formats: FORMATS, nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href,
    });
    try {
        const stream = new GXWriter(VX_MAGIC);
        const json = value => new TextEncoder().encode(JSON.stringify(value));
        stream.command(VX.MEMORY_CREATE, [1, count * stride, 0]);
        stream.command(VX.MEMORY_WRITE, [1, 0, 0, 4], new Uint8Array(Float32Array.of(1).buffer));
        stream.command(VX.MEMORY_WRITE, [1, stride, 0, 4], new Uint8Array(Float32Array.of(2).buffer));
        const bitsType = uniform ? 6 : texelWrite ? 5 : texel ? 4 : 7;
        const descriptors = [0, 0, bitsType, 1, texel ? 98 : 0, stride, 0, uniform ? 16 : 4,
            1, 0, 7, 1, 0, 0, 0, stride + 8];
        for(const i of extras) descriptors.push(i, 0, 7, 1, 0, i * stride, 0, 4);
        if(texelWrite) descriptors.push(count, 0, 7, 1, 0, 0, 0, count * stride);
        if(fragment || image) {
            stream.command(VX.TEXTURE_CREATE, [5, 98, 1, 1, 1, 1, 1, 1, 1, fragment ? 17 : 9, 0]);
            stream.command(VX.VIEW_CREATE, [6, 5, 1, 98, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
            stream.command(VX.MEMORY_CREATE, [7, 4, 0]);
            if(image) descriptors.push(count, 0, 3, 6, 0, 0, 0, 0);
        }
        modules.forEach(({ words }, i) => stream.command(VX.SHADER_CREATE, [2 + 2 * i, words.byteLength],
            new Uint8Array(words.buffer, words.byteOffset, words.byteLength)));
        const stages = [{ shader: 2, stage: fragment ? 16 : 32, entry: "main", constants: {} }];
        if(fragment) stages.push({ shader: 4, stage: 1, entry: "main", constants: {} });
        stream.command(VX.PIPELINE_CREATE, [3], json(fragment ? { kind: "graphics", stages, set_count: 1, push_size: hasPush ? 4 : 0,
            topology: 3, buffers: [], attributes: [], front: 0, cull: 0, samples: 1, sample_mask: 0xffffffff,
            targets: [{ format: 98, blend: false, write_mask: 15 }], dynamic: [], depth_format: 0,
            blend_constants: [0, 0, 0, 0], viewport: { x: 0, y: 0, width: 1, height: 1, minDepth: 0, maxDepth: 1 },
            scissor: { offset: { x: 0, y: 0 }, extent: { width: 1, height: 1 } },
        } : { kind: "compute", stages, set_count: 1, push_size: hasPush ? 4 : 0, texel_buffers: texel }));
        stream.command(VX.BIND_PIPELINE, [3]);
        stream.command(VX.SET_BIND_GROUP, [fragment ? 0 : 65536, descriptors.length / 8, ...descriptors]);
        if(hasPush) stream.command(VX.SET_PUSH_CONSTANTS, [0, 4], new Uint8Array(Float32Array.of(1).buffer));
        if(fragment) {
            stream.command(VX.BEGIN_PASS, [], json({ colors: [{ view: 6, load: 1, store: 0, clear: [0, 0, 0, 0] }], width: 1, height: 1 }));
            stream.command(VX.DRAW, [3, 1, 0, 0]);
            stream.command(VX.DRAW, [3, 1, 0, 0]);
            stream.command(VX.END_PASS, []);
        } else {
            stream.command(VX.DISPATCH, [1, 1, 1]);
            stream.command(VX.DISPATCH, [1, 1, 1]);
        }
        if(fragment || image) stream.command(VX.COPY_BUFFER_IMAGE, [0, 7, 0, 0, 0, 0, 5, 1, 0, 0, 1, 0, 0, 0, 1, 1, 1]);
        await vx.submit(stream.finish(), { writeResponse() {} });
        check(vx.errors === 0 && (fragment ? vx.stats.draws : vx.stats.dispatches) === 2 && !vx.warnings.length, vx.warnings.join("\n"));
        const bytes = await readBytes(device, vx.memory(1).buffer, count * stride);
        const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const observed = [data.getFloat32(0, true), data.getFloat32(stride, true)];
        const [pipeline] = vx.objects.get(3).nullVariants.values();
        const mapping = vx.descriptorMappings.get(pipeline.groups);
        check(observed.join() === "3,14", "typed overlapping storage: " + observed + " " + JSON.stringify(mapping?.members));
        for(const i of extras) check(data.getUint32(i * stride, true) === 2 * i, "direct or banked write " + i);
        check([...mapping.stages.values()][0].rawBank, "mixed typed alias did not share raw storage");
        if(texelWrite) check(mapping.members.some(member => member.logicalSize === stride + 8),
            "unused descriptor widened the writable union");
        const pixel = fragment || image ? new Uint32Array((await readBytes(device, vx.memory(7).buffer, 4)).buffer)[0] : undefined;
        if(fragment || image) check(pixel === 14, "mixed alias shader output: " + pixel);
        return { hostStorageLimit: limit, descriptors: count, observed, overlapBytes: uniform ? 8 : 4,
            runtimeLengths: uniform ? [2] : [2, 1], pushBytes: hasPush ? 4 : 0,
            unusedOverlappingViewIgnored: texelWrite || undefined, pixel };
    } finally {
        vx.reset();
    }
}

async function fragmentRuntimePressure({ device, check, readBytes }, { writable = false, alias = false, crossStage = false, query = "" } = {}) {
    const limit = device.limits.maxStorageBuffersInFragmentStage ?? device.limits.maxStorageBuffersPerShaderStage;
    const width = crossStage ? 1 : limit + 4, stride = device.limits.minStorageBufferOffsetAlignment;
    const sameBinding = crossStage === "same-binding";
    const multisampled = !!query, preciseOcclusion = query === "precise";
    const activeNative = query === "active-native";
    const format = multisampled ? 37 : 98, samples = multisampled ? 4 : 1;
    const targetWidth = width + Number(query === "native"), secondWidth = multisampled ? Math.floor(width / 2) : width;
    const push = "layout(push_constant) uniform Bias { uint addend; } pc;";
    const shaders = await compileSpirv([
        { stage: STAGE.vertex, source: `#version 450
${writable ? push + " layout(location=0) flat out uint bias;" +
    ` layout(set=0,binding=${sameBinding ? 127 : 126},std430) readonly buffer VertexRead { uint stamp; } vertexRead;` : ""}
void main() {
    const vec2 positions[3] = vec2[](vec2(-1,-1), vec2(3,-1), vec2(-1,3));
    gl_Position = vec4(positions[gl_VertexIndex], 0, 1);
    ${writable ? "bias = pc.addend + vertexRead.stamp;" : ""}
}` },
        { stage: STAGE.fragment, source: `#version 450
layout(set=0,binding=127,std430) ${writable ? "" : "readonly"} buffer Input { uint header; uvec2 words[]; } inputs[${width + Number(alias)}];
${writable ? push + " layout(location=0) flat in uint bias;" : ""}
layout(location=0) out ${multisampled ? "vec4" : "uint"} color;
void main() {
    ${multisampled ? "if (gl_SampleID != 0) discard;" : ""}
    uint index = uint(gl_FragCoord.x);
    uint header = ${writable ? "atomicAdd(inputs[index].header, 100u)" : "inputs[index].header"};
    ${alias ? `if (index == 0u) header += 10u * atomicAdd(inputs[${width}].header, 5u);` : ""}
    uint value = header + uint(inputs[index].words.length()) * 1000u ${writable ? "+ bias + pc.addend" : ""};
    color = ${multisampled ? "vec4(float(value & 63u) * 4, float(value >> 6u) * 4, 0, 255) / 255.0" : "value"};
}` },
    ], check);
    const vx = new globalThis.V86VXExecutor.VXExecutor({
        device, formats: FORMATS, experimentalPreciseOcclusion: preciseOcclusion,
        nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href,
    });
    try {
        const stream = new GXWriter(VX_MAGIC);
        const json = value => new TextEncoder().encode(JSON.stringify(value));
        const descriptors = [];
        stream.command(VX.MEMORY_CREATE, [1, (width + Number(writable)) * stride, 0]);
        stream.command(VX.MEMORY_CREATE, [2, targetWidth * 4, 0]);
        for(let i = 0; i < width; i++) {
            stream.command(VX.MEMORY_WRITE, [1, i * stride, 0, 4], new Uint8Array(Uint32Array.of(i + 11).buffer));
            descriptors.push(127, i, 7, 1, 0, i * stride, 0, 8 + (2 + (i & 1)) * 8);
        }
        if(writable && !sameBinding) {
            if(!crossStage) stream.command(VX.MEMORY_WRITE, [1, width * stride, 0, 4], new Uint8Array(Uint32Array.of(23).buffer));
            descriptors.push(126, 0, 7, 1, 0, crossStage ? 0 : width * stride, 0, 4);
        }
        if(alias) descriptors.push(127, width, 7, 1, 0, 0, 0, 24);
        shaders.forEach(({ words }, i) => stream.command(VX.SHADER_CREATE, [3 + i, words.byteLength],
            new Uint8Array(words.buffer, words.byteOffset, words.byteLength)));
        const pipelineDescription = { kind: "graphics",
            stages: [{ shader: 3, stage: 1, entry: "main", constants: {} }, { shader: 4, stage: 16, entry: "main", constants: {} }],
            topology: 3, set_count: 1, push_size: writable ? 4 : 0, buffers: [], attributes: [], front: 0, cull: 0,
            samples, sample_mask: 0xffffffff, targets: [{ format, blend: false, write_mask: 15 }],
            dynamic: multisampled ? [1] : [], depth_format: 0, blend_constants: [0, 0, 0, 0],
            viewport: { x: 0, y: 0, width, height: 1, minDepth: 0, maxDepth: 1 },
            scissor: { offset: { x: 0, y: 0 }, extent: { width, height: 1 } },
        };
        stream.command(VX.PIPELINE_CREATE, [5], json(pipelineDescription));
        stream.command(VX.TEXTURE_CREATE, [6, format, 1, targetWidth, 1, 1, 1, 1, samples, 17, 0]);
        stream.command(VX.VIEW_CREATE, [7, 6, 1, format, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
        if(multisampled) {
            stream.command(VX.TEXTURE_CREATE, [8, format, 1, targetWidth, 1, 1, 1, 1, 1, 19, 0]);
            stream.command(VX.VIEW_CREATE, [9, 8, 1, format, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
            stream.command(VX.CLEAR_IMAGE, [8, 1, 0, 1, 0, 1, 0x3f800000, 0, 0x3f800000, 0x3f800000]);
            const count = activeNative ? 2 : 1;
            stream.command(VX.QUERY_POOL_CREATE, [10, 0, count]);
            stream.command(VX.MEMORY_CREATE, [11, 8 * count, 0]);
        }
        if(query === "native") {
            const queryShaders = await compileSpirv([
                { stage: STAGE.vertex, source: `#version 450
void main() {
    const vec2 positions[3] = vec2[](vec2(-1,-1), vec2(3,-1), vec2(-1,3));
    gl_Position = vec4(positions[gl_VertexIndex], 0, 1);
}` },
                { stage: STAGE.fragment, source: `#version 450
layout(location=0) out vec4 color;
void main() { color = vec4(0); }` },
            ], check);
            queryShaders.forEach(({ words }, i) => stream.command(VX.SHADER_CREATE, [12 + i, words.byteLength],
                new Uint8Array(words.buffer, words.byteOffset, words.byteLength)));
            stream.command(VX.PIPELINE_CREATE, [14], json({ ...pipelineDescription, push_size: 0,
                stages: pipelineDescription.stages.map((stage, i) => ({ ...stage, shader: 12 + i })),
                targets: [{ format, blend: false, write_mask: 0 }],
            }));
        }
        stream.command(VX.BIND_PIPELINE, [5]);
        stream.command(VX.SET_BIND_GROUP, [0, descriptors.length / 8, ...descriptors]);
        if(writable) stream.command(VX.SET_PUSH_CONSTANTS, [0, 4], new Uint8Array(Uint32Array.of(7).buffer));
        stream.command(VX.BEGIN_PASS, [], json({ colors: [{ view: 7, load: 1, store: multisampled ? 1 : 0,
            resolve: multisampled ? 9 : 0, clear: [0, 0, 0, 0] }], width: targetWidth, height: 1,
            render_area: [0, 0, width, 1], split_attachments: multisampled, occlusion: multisampled ? 10 : 0,
            precise_occlusion: preciseOcclusion }));
        if(preciseOcclusion || activeNative) stream.command(VX.BEGIN_QUERY, [10, 0]);
        stream.command(VX.DRAW, [3, 1, 0, 0]);
        if(multisampled) stream.command(VX.SET_SCISSOR, [0, 0, secondWidth, 1]);
        if(writable) stream.command(VX.DRAW, [3, 1, 0, 0]);
        if(query === "native") {
            stream.command(VX.BIND_PIPELINE, [14]);
            stream.command(VX.BEGIN_QUERY, [10, 0]);
            stream.command(VX.DRAW, [3, 1, 0, 0]);
        }
        if(multisampled) stream.command(VX.END_QUERY, [10, 0, 11]);
        if(activeNative) {
            stream.command(VX.BEGIN_QUERY, [10, 1]);
            stream.command(VX.END_QUERY, [10, 1, 11]);
        }
        stream.command(VX.END_PASS, []);
        stream.command(VX.COPY_BUFFER_IMAGE, [0, 2, 0, 0, 0, 0, multisampled ? 8 : 6, 1, 0, 0, 1, 0, 0, 0, targetWidth, 1, 1]);
        await vx.submit(stream.finish(), { writeResponse() {} });
        check(vx.errors === 0 && vx.stats.draws === 1 + Number(writable) + Number(query === "native") && !vx.warnings.length,
            vx.warnings.join("\n"));
        const pixels = new Uint32Array((await readBytes(device, vx.memory(2).buffer, targetWidth * 4)).buffer);
        const expected = Array.from({ length: width }, (_, i) => i + 11 + (2 + (i & 1)) * 1000 +
            (writable ? 37 + (i < secondWidth ? 100 : 0) : 0) + (alias && i === 0 ? 2165 : 0) + (crossStage ? 88 : 0));
        let visibleSamples;
        if(multisampled) {
            for(let i = 0; i < width; i++) expected[i] = 0x40000000 + (expected[i] & 63) + (expected[i] >>> 6) * 256;
            if(query === "native") expected.push(0xffff00ff);
            const result = await readBytes(device, vx.memory(11).buffer, activeNative ? 16 : 8);
            const samplesReadback = new DataView(result.buffer, result.byteOffset, result.byteLength);
            visibleSamples = Number(samplesReadback.getBigUint64(0, true));
            check(preciseOcclusion ? visibleSamples === width + secondWidth : visibleSamples > 0,
                `${query} occlusion query after splitting the pass: ${visibleSamples}`);
            if(activeNative) check(samplesReadback.getBigUint64(8, true) === 0n, "empty query inherited samples from an earlier query");
        }
        check(pixels.join() === expected.join(), "fragment runtime descriptor lengths: " + pixels);
        if(writable) {
            const data = new Uint32Array((await readBytes(device, vx.memory(1).buffer, width * stride)).buffer);
            for(let i = 0; i < width; i++)
                check(data[i * stride / 4] === i + 111 + (i < secondWidth ? 100 : 0) + (alias && i === 0 ? 10 : 0), "fragment descriptor writeback at " + i);
        }
        if(crossStage) {
            const pipeline = vx.objects.get(5);
            check(pipeline.vertexReadBindings?.size, "vertex read did not use the ordered copy path");
            check(!sameBinding || vx.descriptorMappings.has(pipeline.groups), "shared binding did not get stage-specific host slots");
            return { pixel: pixels[0], overlappingBytes: 4, initialHeader: 11, finalHeader: 211, sameBinding };
        }
        const [pipeline] = vx.objects.get(5).nullVariants.values();
        const mapping = vx.descriptorMappings.get(pipeline.groups);
        const banked = mapping.members.filter(member => member.runtime).length;
        check(banked > 0, "fragment runtime descriptors did not use the bank");
        if(writable) check(mapping.vertexBank?.buffer !== mapping.buffer && mapping.vertexBank?.members.some(member => member.push),
            "the vertex and writable fragment bindings did not use distinct banks");
        return { hostStorageLimit: limit, storageDescriptors: width, banked, verifiedPixels: pixels.length,
            writtenDescriptors: writable ? width : 0, splitVertexBank: !!mapping.vertexBank,
            sharedBackingMemory: writable, ...(alias ? { aliasPixel: pixels[0] } : {}),
            ...(multisampled ? { samples, secondWidth, visibleSamples, query, preservedPixel: pixels[width] } : {}) };
    } finally {
        vx.reset();
    }
}

export const cases = { "p3.descriptor-indexing": async context => {
    const indexing = await descriptorIndexing(context);
    indexing.evidence.storagePressure = await storagePressure(context);
    indexing.evidence.texelPressure = await storagePressure(context, "texel");
    indexing.evidence.writablePressure = await storagePressure(context, "writable");
    indexing.evidence.runtimePressure = await storagePressure(context, "runtime");
    indexing.evidence.aliasedPressure = await storagePressure(context, "alias");
    indexing.evidence.mixedAliasPressure = await mixedAliases(context, true);
    indexing.evidence.mixedAlias = await mixedAliases(context, false);
    indexing.evidence.fragmentMixedAlias = await mixedAliases(context, false, "fragment");
    indexing.evidence.fragmentUniformAlias = await mixedAliases(context, false, "uniform");
    indexing.evidence.texelAlias = await mixedAliases(context, false, "texel");
    indexing.evidence.writableTexelAlias = await mixedAliases(context, false, "texel-write");
    indexing.evidence.imageMixedAlias = await mixedAliases(context, false, "image");
    indexing.evidence.fragmentRuntimePressure = await fragmentRuntimePressure(context);
    indexing.evidence.fragmentWritablePressure = await fragmentRuntimePressure(context, { writable: true });
    indexing.evidence.fragmentMultisamplePressure = await fragmentRuntimePressure(context, { writable: true, query: "native" });
    indexing.evidence.fragmentPreciseOcclusionPressure = await fragmentRuntimePressure(context, { writable: true, query: "precise" });
    indexing.evidence.fragmentActiveNativeOcclusionPressure = await fragmentRuntimePressure(context, { writable: true, query: "active-native" });
    indexing.evidence.fragmentWritableAlias = await fragmentRuntimePressure(context, { writable: true, alias: true });
    indexing.evidence.orderedCrossStageAlias = await fragmentRuntimePressure(context, { writable: true, crossStage: true });
    indexing.evidence.orderedCrossStageBinding = await fragmentRuntimePressure(context, { writable: true, crossStage: "same-binding" });
    return indexing;
} };
