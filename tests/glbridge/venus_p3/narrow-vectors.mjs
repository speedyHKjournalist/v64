import { STAGE } from "../../../src/gles/glslang.js";
import { GXWriter, VX, VX_MAGIC } from "../../../src/graphics_adapters/renderer_protocol.js";
import { FORMATS } from "../../../src/graphics_adapters/virtio_gpu/venus_device_info.js";
import { compileSpirv } from "../venus_p1/descriptor-mapping.mjs";

async function vectors({ device, check, readBytes }) {
    const vx = new globalThis.V86VXExecutor.VXExecutor({
        device, nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href,
    });
    const result = {};
    for(const width of [8, 16]) {
        const type = `i${width}vec4`;
        const source = `#version 450
#extension GL_EXT_shader_explicit_arithmetic_types_int${width} : require
#extension GL_EXT_shader_${width}bit_storage : require
#extension GL_EXT_scalar_block_layout : require
layout(local_size_x=1) in;
layout(push_constant,scalar) uniform Adjust { layout(offset=8) int${width}_t adjust[3]; } pc;
layout(set=0,binding=0,std430) readonly buffer Input { ${type} a; ${type} b; } inputValues;
layout(set=0,binding=1,std430) writeonly buffer Output {
    ${type} narrow;
    ivec4 wide;
    ivec4 bits;
    ivec4 modulo;
} outputValues;
void main() {
    outputValues.narrow = inputValues.a + inputValues.b + ${type}(pc.adjust[2]);
    outputValues.wide = ivec4(inputValues.a * inputValues.b);
    outputValues.bits = ivec4((~inputValues.a >> 1) ^ (-inputValues.b << 2));
    outputValues.modulo = ivec4(inputValues.a % inputValues.b);
}`;
        const [{ words }] = await compileSpirv([{ stage: STAGE.compute, source }], check);
        const shader = await vx.translate({ spirv: new Uint8Array(words.buffer, words.byteOffset, words.byteLength), translations: new Map() }, 1);
        check(shader.lowering === "compute", shader.error || "narrow vector did not use the packed compute path");
        const signed = width === 8 ? Int8Array : Int16Array;
        const limit = 2 ** (width - 1);
        const input = signed.of(limit - 1, -limit, 13, -11, 2, -1, -24, -29);
        const data = device.createBuffer({ size: input.byteLength, mappedAtCreation: true, usage: GPUBufferUsage.STORAGE });
        const output = device.createBuffer({ size: 64, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        const constants = device.createBuffer({ size: 16, mappedAtCreation: true, usage: GPUBufferUsage.STORAGE });
        try {
            new signed(data.getMappedRange()).set(input);
            data.unmap();
            new signed(constants.getMappedRange())[8 / signed.BYTES_PER_ELEMENT + 2] = -3;
            constants.unmap();
            const pipeline = await device.createComputePipelineAsync({
                layout: "auto", compute: { module: shader.module, entryPoint: "main" },
            });
            const group = device.createBindGroup({
                layout: pipeline.getBindGroupLayout(0),
                entries: [{ binding: 0, resource: { buffer: data } }, { binding: 2, resource: { buffer: output } }],
            });
            const encoder = device.createCommandEncoder();
            const pass = encoder.beginComputePass();
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, group);
            pass.setBindGroup(1, device.createBindGroup({ layout: pipeline.getBindGroupLayout(1),
                entries: [{ binding: 998, resource: { buffer: constants } }] }));
            pass.dispatchWorkgroups(1);
            pass.end();
            device.queue.submit([encoder.finish()]);
            const bytes = await readBytes(device, output, 64);
            const sums = Array.from(new signed(bytes.buffer, bytes.byteOffset, 4));
            const products = Array.from(new Int32Array(bytes.buffer, bytes.byteOffset + 16, 4));
            const bits = Array.from(new Int32Array(bytes.buffer, bytes.byteOffset + 32, 4));
            const modulo = Array.from(new Int32Array(bytes.buffer, bytes.byteOffset + 48, 4));
            const expected = [0, 1, 2, 3];
            check(sums.join() === signed.from(expected.map(i => input[i] + input[i + 4] - 3)).join(),
                `i${width} addition: ${sums}`);
            check(products.join() === signed.from(expected.map(i => input[i] * input[i + 4])).join(),
                `i${width} multiplication and sign extension: ${products}`);
            check(bits.join() === signed.from(expected.map(i => (~input[i] >> 1) ^ (-input[i + 4] << 2))).join(),
                `i${width} bit operations: ${bits}`);
            check(modulo.join() === expected.map(i => {
                const b = input[i + 4], remainder = input[i] % b;
                return remainder && (remainder < 0) !== (b < 0) ? remainder + b : remainder;
            }).join(), `i${width} signed modulo: ${modulo}`);
            result[width] = { sums, products, bits, modulo, pushByteOffset: 8 + 2 * signed.BYTES_PER_ELEMENT };
        } finally {
            data.destroy();
            output.destroy();
            constants.destroy();
        }
    }
    return { mode: "emulated", evidence: result };
}

async function bankedStorage({ device, check, readBytes }, pressure = true) {
    const limit = device.limits.maxStorageBuffersPerShaderStage;
    const count = pressure ? limit + 4 : 4, stride = device.limits.minStorageBufferOffsetAlignment;
    const bindings = Array.from({ length: count }, (_, i) => i);
    const blocks = bindings.map(i =>
        `layout(set=0,binding=${i},std430) buffer Packed${i} {
            int8_t slim; int8_t pad; int16_t wide;
            ${pressure && i === 0 ? `layout(offset=${stride}) int8_t aliasSlim;` : ""}
        } s${i};`);
    const operations = bindings.map(i => `
        s${i}.slim = s${i}.slim + pc.change[2];
        s${i}.wide = s${i}.wide - pc.scale[1];`);
    const [{ words }] = await compileSpirv([{ stage: STAGE.compute, source: `#version 450
#extension GL_EXT_shader_explicit_arithmetic_types_int8 : require
#extension GL_EXT_shader_explicit_arithmetic_types_int16 : require
#extension GL_EXT_shader_8bit_storage : require
#extension GL_EXT_shader_16bit_storage : require
#extension GL_EXT_scalar_block_layout : require
layout(local_size_x=1) in;
layout(push_constant,scalar) uniform Adjust {
    int8_t change[3];
    layout(offset=4) int16_t scale[3];
    layout(offset=12) int8_t aliasChange;
} pc;
${blocks.join("\n")}
void main() {
    ${pressure ? "s0.aliasSlim = s0.aliasSlim + pc.aliasChange;" : ""}
${operations.join("\n")}
}` }], check);
    const vx = new globalThis.V86VXExecutor.VXExecutor({
        device, formats: FORMATS, nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href,
    });
    try {
        const stream = new GXWriter(VX_MAGIC);
        const descriptors = [];
        stream.command(VX.MEMORY_CREATE, [1, count * stride, 0]);
        for(const i of bindings) {
            const input = new DataView(new ArrayBuffer(4));
            input.setInt8(0, 120 - i);
            input.setInt8(1, 46 + i);
            input.setInt16(2, -32500 - i, true);
            stream.command(VX.MEMORY_WRITE, [1, i * stride, 0, 4], new Uint8Array(input.buffer));
            const range = pressure && i === 0 ? stride + 4 : i === 2 ? 1 : i === 3 ? 3 : 4;
            descriptors.push(i, 0, 7, 1, 0, i * stride, 0, range);
        }
        stream.command(VX.SHADER_CREATE, [2, words.byteLength], new Uint8Array(words.buffer, words.byteOffset, words.byteLength));
        stream.command(VX.PIPELINE_CREATE, [3], new TextEncoder().encode(JSON.stringify({
            kind: "compute", stages: [{ shader: 2, stage: 32, entry: "main", constants: {} }], set_count: 1, push_size: 16,
        })));
        stream.command(VX.BIND_PIPELINE, [3]);
        stream.command(VX.SET_BIND_GROUP, [65536, count, ...descriptors]);
        const push = new DataView(new ArrayBuffer(16));
        push.setInt8(2, 21);
        push.setInt16(6, 500, true);
        push.setInt8(12, 3);
        stream.command(VX.SET_PUSH_CONSTANTS, [0, 16], new Uint8Array(push.buffer));
        stream.command(VX.DISPATCH, [1, 1, 1]);
        stream.command(VX.DISPATCH, [1, 1, 1]);
        await vx.submit(stream.finish(), { writeResponse() {} });
        check(vx.errors === 0 && vx.stats.dispatches === 2 && !vx.warnings.length, vx.warnings.join("\n"));
        const bytes = await readBytes(device, vx.memory(1).buffer, count * stride);
        const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        for(const i of bindings) {
            const offset = i * stride;
            const wide = Int16Array.of((i === 2 || i === 3 ? -32500 : -33500) - i)[0];
            const slim = Int8Array.of(162 - i + (pressure && i === 1 ? 6 : 0))[0];
            check(data.getInt8(offset) === slim && data.getInt8(offset + 1) === 46 + i &&
                data.getInt16(offset + 2, true) === wide, "banked byte and half-word readback at " + i);
        }
        const [pipeline] = vx.objects.get(3).nullVariants.values();
        const members = vx.descriptorMappings.get(pipeline.groups).members;
        if(pressure) check(members.some(member => member.size === stride + 4), "overlapping narrow storage did not share a bank range");
        check([1, 3].every(range => members.some(member => member.boundSize === range)), "short storage views were not banked");
        check(members.some(member => member.push && member.size === 16), "the bank truncated narrow push constants");
        return { hostStorageLimit: limit, descriptors: count, banked: members.length, verifiedBytes: count * 4,
            overlapBytes: pressure ? 4 : 0, shortRanges: [1, 3], pushByteOffsets: pressure ? [2, 6, 12] : [2, 6] };
    } finally {
        vx.reset();
    }
}

async function graphicsArithmetic({ device, check, readBytes }, storage = false) {
    const shaders = [{ stage: STAGE.fragment, source: `#version 450
#extension GL_EXT_shader_explicit_arithmetic_types_int8 : require
#extension GL_EXT_shader_explicit_arithmetic_types_int16 : require
${storage ? `#extension GL_EXT_shader_8bit_storage : require
#extension GL_EXT_shader_16bit_storage : require
layout(set=0,binding=0,std430) buffer Packed { i8vec2 pair; int16_t halfWord; int8_t tail[]; } data;
struct BiasEntry { i16vec2 bias; int16_t sign; };
layout(set=0,binding=1,std140) uniform NarrowUniform {
    int8_t correction;
    layout(offset=2) int16_t factor;
    layout(offset=16) BiasEntry entries[2];
} inputValues;
layout(push_constant, std430) uniform NarrowPush { int16_t increment; layout(offset=2) int8_t correction; } pushValues;
layout(location=0) flat in i16vec2 fromVertex;` : ""}
layout(location=0) out ivec4 color;
void main() {
    int x = int(gl_FragCoord.x);
    i8vec2 sum = i8vec2(120 + x, x - 6) + i8vec2(21, -9);
    int16_t product = int16_t(500 + x) * ${storage ? "(fromVertex.y + inputValues.factor + pushValues.increment)" : "int16_t(100)"};
    int bits = pack32(i8vec4(sum, int8_t(21), int8_t(1)));
    i16vec2 halves = unpack16(bits);
    i8vec4 bytes = unpack8(pack32(halves));
    int expectedBits = 0x01150000 | ((241 + x) << 8) | (141 + x);
    int guard = bits == expectedBits && int(halves.y) == 277 && int(bytes.z) == 21 && int(bytes.w) == 1 ? 0 : 10000;
    ${storage ? `if (fromVertex.x != int16_t(-32761)) guard += 20000;
    BiasEntry entry = inputValues.entries[x];
    guard += int(inputValues.correction) + int(entry.bias.y) + int(entry.sign) + int(pushValues.correction);` : ""}
    uint8_t low = min(uint8_t(bytes.x) >> uint8_t(2), uint8_t(34 + 2*x));
    color = ivec4(int(bytes.x) + guard, int(product), int(~(bytes.y >> int8_t(2))), int(low));
    ${storage ? `data.pair[x] += sum.x;
    if (x == 0) data.halfWord += product;
    data.tail[x] += int8_t(data.tail.length());` : ""}
}` }];
    if(storage) shaders.push({ stage: STAGE.vertex, source: `#version 450
#extension GL_EXT_shader_16bit_storage : require
#extension GL_EXT_shader_explicit_arithmetic_types_int16 : require
layout(location=0) flat out i16vec2 toFragment;
void main() {
    const vec2 positions[3] = vec2[](vec2(-1,-1), vec2(3,-1), vec2(-1,3));
    gl_Position = vec4(positions[gl_VertexIndex], 0, 1);
    toFragment = i16vec2(-32761, 100);
}` });
    const modules = await compileSpirv(shaders, check);
    const vx = new globalThis.V86VXExecutor.VXExecutor({
        device, nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href,
    });
    const image = device.createTexture({ size: [2, 1], format: "rgba32sint",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    const output = device.createBuffer({ size: 32, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
    const packed = storage ? device.createBuffer({ size: 8,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST }) : null;
    const uniforms = storage ? device.createBuffer({ size: 48,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }) : null;
    const push = storage ? device.createBuffer({ size: 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }) : null;
    try {
        await vx.loadNaga();
        const translated = modules.map(({ words }) => {
            const spirv = new Uint8Array(words.buffer, words.byteOffset, words.byteLength);
            const shader = vx.translateNow({ spirv, translations: new Map() }, 1, 0);
            check(!shader.error, shader.error);
            return shader.module;
        });
        const vertex = storage ? translated[1] : device.createShaderModule({ code: `
            @vertex fn main(@builtin(vertex_index) id: u32) -> @builtin(position) vec4f {
                let positions = array(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
                return vec4f(positions[id], 0, 1);
            }` });
        const pipeline = await device.createRenderPipelineAsync({ layout: "auto",
            vertex: { module: vertex, entryPoint: "main" },
            fragment: { module: translated[0], entryPoint: "main", targets: [{ format: "rgba32sint" }] },
        });
        const group = storage ? device.createBindGroup({ layout: pipeline.getBindGroupLayout(0),
            entries: [{ binding: 0, resource: { buffer: packed } }, { binding: 2, resource: { buffer: uniforms } }] }) : null;
        const pushGroup = storage ? device.createBindGroup({ layout: pipeline.getBindGroupLayout(1),
            entries: [{ binding: 998, resource: { buffer: push } }] }) : null;
        if(packed) device.queue.writeBuffer(packed, 0, Uint8Array.of(1, 2, 40, 0, 5, 6, 7, 8));
        if(uniforms) {
            const bytes = new DataView(new ArrayBuffer(48));
            bytes.setInt8(0, -14);
            bytes.setInt16(2, -3, true);
            bytes.setInt16(18, 20, true);
            bytes.setInt16(20, 3, true);
            bytes.setInt16(34, 22, true);
            bytes.setInt16(36, -3, true);
            device.queue.writeBuffer(uniforms, 0, bytes);
            device.queue.writeBuffer(push, 0, Uint8Array.of(1, 0, 249, 0));
        }
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginRenderPass({ colorAttachments: [{ view: image.createView(), loadOp: "clear", storeOp: "store" }] });
        pass.setPipeline(pipeline);
        if(group) pass.setBindGroup(0, group);
        if(pushGroup) pass.setBindGroup(1, pushGroup);
        pass.draw(3);
        pass.end();
        encoder.copyTextureToBuffer({ texture: image }, { buffer: output }, [2, 1]);
        device.queue.submit([encoder.finish()]);
        const result = Array.from(new Int32Array((await readBytes(device, output, 32)).buffer));
        const expected = [0, 1].flatMap(x => [Int8Array.of(141 + x)[0] + (storage ? 2 - 4 * x : 0),
            Int16Array.of((500 + x) * (storage ? 98 : 100))[0],
            (14 - x) >> 2, Math.min((141 + x) >>> 2, 34 + 2 * x)]);
        check(result.join() === expected.join(), `fragment narrow integer arithmetic: ${result}`);
        const evidence = { width: 2, results: result };
        if(packed) {
            const bytes = await readBytes(device, packed, 8);
            const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            evidence.storage = [data.getInt8(0), data.getInt8(1), data.getInt16(2, true), ...bytes.subarray(4)];
            check(evidence.storage.join() === "-114,-112,-16496,9,10,7,8", `fragment packed integers: ${evidence.storage}`);
            evidence.linked16BitVarying = true;
            evidence.uniformLayout = { scalarOffsets: [0, 2], structArrayOffset: 16, arrayStride: 16 };
            evidence.pushOffsets = [0, 2];
        }
        return evidence;
    } finally {
        image.destroy();
        output.destroy();
        packed?.destroy();
        uniforms?.destroy();
        push?.destroy();
        vx.reset();
    }
}

async function computeComposite({device, check, readBytes}, matrices = false, indexed = "") {
    const rowMajorOutput = indexed === "row-major";
    const layout = (i, c, r, rowMajor) => 8 + i * 24 + (rowMajor ? r * 8 + c * 4 : c * 12 + r * 4);
    const [{ words }] = await compileSpirv([{ stage: STAGE.compute, source: `#version 450
#extension GL_EXT_shader_explicit_arithmetic_types_int8 : require
#extension GL_EXT_shader_explicit_arithmetic_types_int16 : require
#extension GL_EXT_shader_8bit_storage : require
#extension GL_EXT_shader_16bit_storage : require
#extension GL_EXT_scalar_block_layout : require
layout(local_size_x=1) in;
${matrices ? `struct Item { int8_t key; int16_t score; mat2x3 basis[2]; };
layout(push_constant, scalar, ${rowMajorOutput ? "column_major" : "row_major"}) uniform Input { layout(offset=4) Item item; } pc;
layout(set=0, binding=0, scalar, ${rowMajorOutput ? "row_major" : "column_major"}) buffer Output { layout(offset=4) Item item; } outputValues;
void main() {
    ${indexed ? `uint i = gl_GlobalInvocationID.x;
    if (i == 0u) outputValues.item.key = pc.item.key;
    else outputValues.item.score = pc.item.score;
    outputValues.item.basis[i][1] = pc.item.basis[i][0] + vec3(32);
    outputValues.item.basis[i][0][2u - i] = pc.item.basis[1u - i][i][i];` : "outputValues.item = pc.item;"}
}` : `struct Item { int8_t key; int16_t score; i8vec2 pair; };
layout(push_constant, scalar) uniform Input { layout(offset=4) Item items[2]; } pc;
layout(set=0, binding=0, scalar) buffer Output { layout(offset=4) Item items[2]; } outputValues;
void main() {
    uint i = gl_GlobalInvocationID.x;
    outputValues.items[i] = pc.items[1u - i];
}`}` }], check);
    const vx = new globalThis.V86VXExecutor.VXExecutor({
        device, formats: FORMATS, nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href,
    });
    try {
        const stream = new GXWriter(VX_MAGIC);
        const size = matrices ? 56 : 16, workgroups = matrices && !indexed ? 1 : 2;
        const initial = new Uint8Array(size).fill(0xb6), expected = initial.slice();
        const input = new Uint8Array(size);
        input.set([3, 255, 23, 0, 15, 200, 251, 255, 0x18, 0xfc, 240, 29], 4);
        if(matrices) {
            for(const byte of [4, 6, 7]) expected[byte] = input[byte];
            const from = new DataView(input.buffer), to = new DataView(expected.buffer);
            for(let i = 0; i < 2; i++) for(let c = 0; c < 2; c++) for(let r = 0; r < 3; r++) {
                const value = 101 + i * 6 + c * 3 + r;
                from.setFloat32(layout(i, c, r, !rowMajorOutput), value, true);
                if(!indexed) to.setFloat32(layout(i, c, r, rowMajorOutput), value, true);
            }
            if(indexed) for(let i = 0; i < 2; i++) {
                for(let r = 0; r < 3; r++) to.setFloat32(layout(i, 1, r, rowMajorOutput), 133 + i * 6 + r, true);
                to.setFloat32(layout(i, 0, 2 - i, rowMajorOutput), 101 + (1 - i) * 6 + i * 4, true);
            }
        } else {
            for(const lane of [0, 2, 3, 4, 5]) {
                expected[4 + lane] = input[10 + lane];
                expected[10 + lane] = input[4 + lane];
            }
        }
        stream.command(VX.MEMORY_CREATE, [1, size, 0]);
        stream.command(VX.MEMORY_WRITE, [1, 0, 0, size], initial);
        stream.command(VX.SHADER_CREATE, [2, words.byteLength], new Uint8Array(words.buffer, words.byteOffset, words.byteLength));
        stream.command(VX.PIPELINE_CREATE, [3], new TextEncoder().encode(JSON.stringify({
            kind: "compute", stages: [{ shader: 2, stage: 32, entry: "main", constants: {} }], set_count: 1, push_size: size,
        })));
        stream.command(VX.BIND_PIPELINE, [3]);
        stream.command(VX.SET_BIND_GROUP, [65536, 1, 0, 0, 7, 1, 0, 0, 0, size]);
        stream.command(VX.SET_PUSH_CONSTANTS, [0, size], input);
        stream.command(VX.DISPATCH, [workgroups, 1, 1]);
        await vx.submit(stream.finish(), { writeResponse() {} });
        check(vx.errors === 0 && vx.stats.dispatches === 1, vx.objects.get(3)?.error || vx.warnings.join("\n"));
        const observed = Array.from(await readBytes(device, vx.memory(1).buffer, size));
        check(observed.join() === expected.join(), "packed compute structure copy: " + observed);
        return { stride: matrices ? 24 : 6, workgroups, observed };
    } finally {
        vx.reset();
    }
}

export const cases = { "p3.narrow-vectors": async context => {
    const result = await vectors(context);
    result.evidence.bankedStorage = await bankedStorage(context);
    result.evidence.shortStorage = await bankedStorage(context, false);
    result.evidence.computeComposite = await computeComposite(context);
    result.evidence.computeCompositeMatrices = await computeComposite(context, true);
    result.evidence.computeIndexedMatrices = await computeComposite(context, true, "column-major");
    result.evidence.computeIndexedRowMajorMatrices = await computeComposite(context, true, "row-major");
    result.evidence.graphicsArithmetic = await graphicsArithmetic(context);
    result.evidence.graphicsStorage = await graphicsArithmetic(context, true);
    return result;
} };
