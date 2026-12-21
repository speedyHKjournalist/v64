import "../../../src/browser/glbridge/vx/vx_executor.js";

export function shaderWords(kind) {
    const slot = kind === "workgroup-slot";
    const shared = kind === "workgroup" || kind === "workgroup-copy" || slot;
    const words = [0x07230203, 0x00010600, 0, 60, 0];
    const op = (opcode, ...args) => words.push((args.length + 1) << 16 | opcode, ...args);
    op(17, 1);               // Shader
    op(17, shared ? 4442 : 4441);
    op(14, 0, 1);            // Logical GLSL450
    op(15, 5, 19, 0x6e69616d, 0, 18, ...(shared ? [46, 47, 48] : []), ...(slot ? [50] : []));
    op(16, 19, 17, shared ? 2 : 1, 1, 1); // LocalSize
    op(71, 14, 6, 4);        // array stride
    op(71, 17, 6, 4);        // pointer stride
    op(71, 15, 2);           // Block
    op(72, 15, 0, 35, 0);    // member byte offset
    op(71, 18, 34, 0);       // descriptor set
    op(71, 18, 33, 0);       // binding
    if(shared) op(71, 46, 11, 29); // LocalInvocationIndex
    op(19, 1);
    op(21, 2, 32, 0);
    op(20, 3);
    op(33, 4, 1);
    for(const [i, value] of [0, 1, 2, 3, 4, 17, 88, 99, 0xffffffff].entries())
        op(43, 2, 5 + i, value);
    op(28, 14, 2, 9);        // u32[4]
    op(30, 15, 14);
    op(32, 16, 12, 15);      // storage block pointer
    op(32, 17, 12, 2);       // storage u32 pointer
    op(59, 16, 18, 12);
    if(shared) {
        op(32, 41, 1, 2);
        op(32, 42, 4, 14);
        op(32, 43, 4, 2);
        op(43, 2, 44, 0x108); // AcquireRelease | WorkgroupMemory
        op(59, 41, 46, 1);
        op(59, 42, 47, 4);
        op(59, 42, 48, 4);
        if(slot) {
            op(32, 49, 6, 43); // Private pointer to a Workgroup pointer
            op(59, 49, 50, 6);
            op(46, 43, 51);
        }
        op(54, 1, 19, 0, 4);
        op(248, 20);
        op(61, 2, 21, 46);
        op(170, 3, 22, 21, 5); // lane 0?
        op(65, 43, 23, 47, 21);
        op(65, 43, 24, 48, 21);
        op(169, 43, 25, 22, 23, 24);
        op(128, 2, 26, 10, 21); // 17 + lane
        op(62, 25, 26);
        op(224, 7, 7, 44);      // synchronize the two workgroup invocations
        op(198, 2, 27, 21, 6);  // peer = lane ^ 1
        op(65, 43, 28, 47, 27);
        op(65, 43, 29, 48, 27);
        op(169, 43, 30, 22, 29, 28);
        op(65, 17, 32, 18, 5, 21);
        if(slot) {
            op(62, 50, 30);
            op(61, 43, 52, 50);
            op(62, 50, 51);
            op(61, 43, 53, 50);
            op(402, 3, 54, 52, 53);
            op(169, 2, 55, 54, 10, 11);
            op(62, 32, 55);
        } else if(kind === "workgroup-copy") {
            op(63, 32, 30, 2, 4, 2, 4); // CopyMemory, both operands aligned
            op(401, 3, 33, 30, 29); // selected the second array?
            op(402, 3, 34, 30, 25); // distinct from our own slot?
            op(169, 2, 35, 33, 10, 11);
            op(169, 2, 36, 34, 35, 13);
            op(128, 2, 37, 21, 7);
            op(65, 17, 38, 18, 5, 37);
            op(62, 38, 36);
        } else {
            op(61, 2, 31, 30);
            op(62, 32, 31);
        }
        op(253);
        op(56);
        return Uint32Array.from(words);
    }
    op(54, 1, 19, 0, 4);     // main
    op(248, 20);
    op(65, 17, 21, 18, 5, 5);
    op(61, 2, 22, 21);
    if(kind === "loop") {
        op(65, 17, 23, 18, 5, 6);
        op(65, 17, 24, 18, 5, 7);
        op(249, 25);
        op(248, 25);
        op(245, 17, 26, 23, 20, 27, 36); // swap both pointer phis on the backedge
        op(245, 17, 27, 24, 20, 26, 36);
        op(245, 2, 28, 5, 20, 37, 36);
        op(246, 38, 36, 0);              // merge, continue
        op(249, 29);
        op(248, 29);
        op(176, 3, 30, 28, 22);          // i < data[0]
        op(250, 30, 31, 38);
        op(248, 31);
        op(61, 2, 32, 26);
        op(128, 2, 33, 32, 6);
        op(62, 26, 33);
        op(61, 2, 34, 27);
        op(128, 2, 35, 34, 7);
        op(62, 27, 35);
        op(249, 36);
        op(248, 36);
        op(128, 2, 37, 28, 6);
        op(249, 25);
        op(248, 38);
        op(245, 17, 39, 27, 29);         // the exit still sees the last carried pointer
        op(62, 39, 11);
        op(253);
        op(56);
        return Uint32Array.from(words);
    }
    op(170, 3, 23, 22, 10);  // data[0] == 17
    op(65, 17, 24, 18, 5, 7);
    op(65, 17, 25, 18, 5, 8);
    op(247, 29, 0);
    op(250, 23, 27, 28);
    op(248, 27);
    op(67, 17, 30, 24, 13);  // &data[2] - 1, even with an unsigned type
    op(62, 25, 12);
    op(249, 29);
    op(248, 28);
    op(67, 17, 31, 24, 6);   // &data[2] + 1
    op(62, 24, 11);
    op(249, 29);
    op(248, 29);
    op(245, 17, 32, 30, 27, 31, 28);
    op(61, 2, 33, 32);
    op(128, 2, 34, 33, 6);
    op(62, 32, 34);
    op(253);
    op(56);
    return Uint32Array.from(words);
}

async function pointers({ device, check, readBytes }) {
    const vx = new globalThis.V86VXExecutor.VXExecutor({
        device, nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href,
    });
    const data = device.createBuffer({ size: 16,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    try {
        const results = [];
        for(const [kind, samples] of [
            ["branch", [[17, [17, 21, 30, 99]], [18, [18, 20, 88, 41]]]],
            ["loop", [[0, [0, 20, 88, 40]], [1, [1, 88, 32, 40]], [3, [3, 88, 35, 40]]]],
            ["workgroup", [[0, [18, 17, 30, 40]]]],
            ["workgroup-slot", [[0, [17, 17, 30, 40]]]],
            ["workgroup-copy", [[0, [18, 17, 17, 88]]]],
        ]) {
            const shader = await vx.translate({ spirv: new Uint8Array(shaderWords(kind).buffer), translations: new Map() }, 1);
            check(shader.lowering === "compute", shader.error || "storage pointer did not use the compute lowering");
            const pipeline = await device.createComputePipelineAsync({
                layout: "auto", compute: { module: shader.module, entryPoint: "main" },
            });
            const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
                { binding: 0, resource: { buffer: data } },
            ] });
            for(const [input, expected] of samples) {
                device.queue.writeBuffer(data, 0, Uint32Array.of(input, 20, 30, 40));
                const encoder = device.createCommandEncoder();
                const pass = encoder.beginComputePass();
                pass.setPipeline(pipeline);
                pass.setBindGroup(0, group);
                pass.dispatchWorkgroups(1);
                pass.end();
                device.queue.submit([encoder.finish()]);
                const bytes = await readBytes(device, data, 16);
                const actual = Array.from(new Uint32Array(bytes.buffer, bytes.byteOffset, 4));
                check(actual.join() === expected.join(), "Variable pointer " + kind + " with input " + input + ": " + actual);
                results.push(actual);
            }
        }
        return { mode: "emulated", evidence: { results } };
    } finally {
        data.destroy();
    }
}

function fragmentPointerShader(atomic) {
    const words = [0x07230203, 0x00010600, 0, 37, 0];
    const op = (opcode, ...args) => words.push((args.length + 1) << 16 | opcode, ...args);
    op(17, 1);                      // Shader
    op(17, 4441);                   // VariablePointersStorageBuffer
    op(14, 0, 1);                   // Logical GLSL450
    op(15, 4, 20, 0x6e69616d, 0, 16, 17, 18);
    op(16, 20, 7);                  // OriginUpperLeft
    op(71, 8, 6, 8);                // ArrayStride
    op(71, 9, 2);                   // Block
    op(72, 9, 0, 35, 0);            // header
    op(72, 9, 1, 35, 16);           // padded runtime tail
    for(const [binding, variable] of [16, 17].entries()) {
        op(71, variable, 34, 0);
        op(71, variable, 33, binding);
        if(!atomic) op(71, variable, 24); // NonWritable
    }
    op(71, 18, 30, 0);              // Location
    op(19, 1);                      // void
    op(21, 2, 32, 0);               // u32
    op(20, 3);                      // bool
    op(33, 4, 1);
    op(43, 2, 5, 0);
    op(43, 2, 6, 16);
    if(atomic) {
        op(43, 2, 14, 1);           // Device scope
        op(43, 2, 15, 3);           // atomic increment delta
        op(43, 2, 32, 256);
        if(atomic === "compare-exchange") {
            op(43, 2, 19, 7);       // desired header
            op(43, 2, 37, 10);      // expected header
            words[3] = 38;
        }
    }
    op(23, 7, 2, 2);                // vec2<u32>
    op(29, 8, 7);                   // array<vec2<u32>>
    op(30, 9, 2, 8);
    op(32, 10, 12, 9);              // block pointer
    op(32, 11, 12, 2);              // header pointer
    op(32, 12, 3, 2);               // output pointer
    op(32, 13, 7, 2);               // local u32 pointer
    op(59, 10, 16, 12);
    op(59, 10, 17, 12);
    op(59, 12, 18, 3);
    op(54, 1, 20, 0, 4);
    op(248, 21);
    op(59, 13, 28, 7);
    op(65, 11, 22, 16, 5);          // a.header
    op(61, 2, 23, 22);
    op(170, 3, 24, 23, 5);
    op(169, 10, 25, 24, 16, 17);    // select either block
    op(68, 2, 26, 25, 1);           // OpArrayLength
    op(65, 11, 27, 25, 5);
    if(atomic === "compare-exchange") {
        op(230, 2, 33, 27, 14, 5, 5, 19, 37);
    } else if(atomic) {
        op(234, 2, 33, 27, 14, 5, 15); // OpAtomicIAdd, relaxed, selected header
        op(227, 2, 34, 27, 14, 5);     // OpAtomicLoad
        op(228, 27, 14, 5, 34);        // OpAtomicStore
    }
    op(63, 28, 27);                 // OpCopyMemory from the selected block
    op(61, 2, 29, 28);
    op(132, 2, 31, 29, 6);
    op(128, 2, 30, 26, 31);
    if(atomic) {
        op(132, 2, 35, 33, 32);
        op(128, 2, 36, 30, 35);
        op(62, 18, 36);
    } else {
        op(62, 18, 30);
    }
    op(253);
    op(56);
    return Uint32Array.from(words);
}

async function fragmentPointers({ device, check, readBytes }, atomic = false) {
    const vx = new globalThis.V86VXExecutor.VXExecutor({
        device, nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href,
    });
    const a = device.createBuffer({ size: 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    const b = device.createBuffer({ size: 48, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    const output = device.createBuffer({ size: 8, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
    const image = device.createTexture({ size: [1, 1], format: "r32uint",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    try {
        await vx.loadNaga();
        const translated = vx.translateNow({ spirv: new Uint8Array(fragmentPointerShader(atomic).buffer), translations: new Map() }, 1, 0);
        check(!translated.error, translated.error);
        const vertex = device.createShaderModule({ code: `
            @vertex fn main(@builtin(vertex_index) id: u32) -> @builtin(position) vec4f {
                let positions = array(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
                return vec4f(positions[id], 0, 1);
            }` });
        const pipeline = await device.createRenderPipelineAsync({ layout: "auto",
            vertex: { module: vertex, entryPoint: "main" },
            fragment: { module: translated.module, entryPoint: "main", targets: [{ format: "r32uint" }] },
        });
        const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
            { binding: 0, resource: { buffer: a } }, { binding: 2, resource: { buffer: b } },
        ] });
        device.queue.writeBuffer(b, 0, new Uint32Array([10]));
        for(const value of [0, 1]) {
            device.queue.writeBuffer(a, 0, new Uint32Array([value]));
            const encoder = device.createCommandEncoder();
            const pass = encoder.beginRenderPass({ colorAttachments: [{ view: image.createView(), loadOp: "clear", storeOp: "store" }] });
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, group);
            pass.draw(3);
            pass.end();
            encoder.copyTextureToBuffer({ texture: image }, { buffer: output, offset: 4 * value }, [1, 1]);
            device.queue.submit([encoder.finish()]);
        }
        const result = new Uint32Array((await readBytes(device, output, 8)).buffer);
        const expected = atomic === "compare-exchange" ? "2,2676" : atomic ? "50,2772" : "2,164";
        check(result.join() === expected, "variable pointer array lengths and copied headers: " + result);
        return { lengths: Array.from(result, word => word & 15),
            copiedHeaders: Array.from(result, word => word >>> 4 & 15), memberOffset: 16, stride: 8,
            ...(atomic ? { priorHeaders: Array.from(result, word => word >>> 8) } : {}) };
    } finally {
        a.destroy();
        b.destroy();
        output.destroy();
        image.destroy();
        vx.reset();
    }
}

export const cases = { "p3.variable-pointers": async context => {
    const result = await pointers(context);
    result.evidence.fragmentArrayLength = await fragmentPointers(context);
    result.evidence.fragmentAtomics = await fragmentPointers(context, true);
    result.evidence.fragmentCompareExchange = await fragmentPointers(context, "compare-exchange");
    return result;
} };
