import "../../../src/browser/glbridge/vx/vx_executor.js";

const width = 8;
const format = "rgba8uint";
const vertexWGSL = `
    @vertex fn fill(@builtin(vertex_index) vertex: u32) -> @builtin(position) vec4f {
        let positions = array(vec2f(-1, 1), vec2f(3, 1), vec2f(-1, -3));
        return vec4f(positions[vertex], 0, 1);
    }`;

async function phase({ check }, executor, vertex, name, opcode, expectedSemantics)
{
    const fixture = "vulkan-device-scope-fragment-" + name + ".spv";
    const response = await fetch(new URL("./spirv/" + fixture, import.meta.url));
    check(response.ok, fixture + " fetch status " + response.status);
    const spirv = new Uint8Array(await response.arrayBuffer());
    const words = new Uint32Array(spirv.buffer);
    check(words[0] === 0x07230203 && words[1] === 0x00010600, fixture + " SPIR-V 1.6");
    const constants = new Map(), capabilities = [], model = [], operations = [], stages = [];
    for(let i = 5; i < words.length;)
    {
        const n = words[i] >>> 16, op = words[i] & 0xFFFF;
        check(n && i + n <= words.length, fixture + " invalid instruction length");
        const a = words.subarray(i + 1, i + n);
        if(op === 14) model.push(...a); // OpMemoryModel
        else if(op === 15) stages.push(a[0]); // OpEntryPoint
        else if(op === 17) capabilities.push(a[0]); // OpCapability
        else if(op === 43 && a.length === 3) constants.set(a[1], a[2]); // OpConstant
        else if(op >= 224 && op <= 242)
        {
            const scope = op === 228 ? 1 : 3; // OpAtomicStore or OpAtomicLoad
            operations.push([op, constants.get(a[scope]), constants.get(a[scope + 1])]);
        }
        i += n;
    }
    check(stages.join() === "4" && model.join() === "0,3" && capabilities.join() === "1,5345,5346",
        fixture + " should declare a Vulkan-memory-model fragment shader with Device scope");
    check(operations.length === 1 && operations[0].join() === [opcode, 1, expectedSemantics].join(),
        fixture + " Device-scope atomic operands");
    const translated = await executor.translate({ spirv, translations: new Map() }, 1);
    check(!translated.error && translated.wgsl.includes(opcode === 228 ? "atomicStore" : "atomicLoad"),
        translated.error || fixture + " atomic was missing in WGSL");
    const entry = translated.entries.find(entry => entry.name === "main" && entry.stage === "fragment");
    check(entry, fixture + " did not translate to a fragment entry");
    const pipeline = await executor.device.createRenderPipelineAsync({
        layout: "auto", vertex: { module: vertex, entryPoint: "fill" },
        fragment: { module: translated.module, entryPoint: entry.name, targets: [{ format }] },
        primitive: { topology: "triangle-list" },
    });
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", spirv));
    return { name, pipeline, bindings: entry.bindings.map(([group, binding]) => {
        check(group === 0 && binding % 2 === 0, fixture + " unexpected binding");
        return binding;
    }), evidence: { fixture, memoryModel: model, capabilities, stages, scope: 1, semantics: expectedSemantics,
        sha256: Array.from(digest, word => word.toString(16).padStart(2, "0")).join("") } };
}

function storage(device, words)
{
    const buffer = device.createBuffer({ size: 4 * words.length, mappedAtCreation: true,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    new Uint32Array(buffer.getMappedRange()).set(words);
    buffer.unmap();
    return buffer;
}

async function schedule({ device, readBytes }, phases, seeds)
{
    const buffers = [storage(device, new Uint32Array(width)), storage(device, new Uint32Array(width)), storage(device, seeds)];
    const outputs = phases.map(() => device.createTexture({ size: [width, 1], format,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC }));
    const colorCopies = device.createBuffer({ size: 256 * outputs.length, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    try
    {
        const encoder = device.createCommandEncoder();
        // The two roles run in different render passes in one submission.
        // The shared storage buffers cross usage scopes at the pass boundary.
        for(const [i, phase] of phases.entries())
        {
            const pass = encoder.beginRenderPass({ colorAttachments: [{ view: outputs[i].createView(),
                loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] }] });
            const bindings = device.createBindGroup({ layout: phase.pipeline.getBindGroupLayout(0),
                entries: phase.bindings.map(binding => ({ binding, resource: { buffer: buffers[binding / 2] } })) });
            pass.setPipeline(phase.pipeline);
            pass.setBindGroup(0, bindings);
            pass.draw(3);
            pass.end();
        }
        for(const [i, texture] of outputs.entries())
        {
            encoder.copyTextureToBuffer({ texture }, { buffer: colorCopies, offset: i * 256, bytesPerRow: 256 }, [width, 1]);
        }
        device.queue.submit([encoder.finish()]);
        const [color, payload, guards] = await Promise.all([
            readBytes(device, colorCopies, colorCopies.size),
            ...buffers.slice(0, 2).map(buffer => readBytes(device, buffer, buffer.size)),
        ]);
        const pixels = Object.fromEntries(phases.map(({ name }, i) => [
            name, Array.from({ length: width }, (_, x) => Array.from(color.subarray(i * 256 + x * 4, i * 256 + x * 4 + 4))),
        ]));
        return { pixels, payload: Array.from(new Uint32Array(payload.buffer)), guards: Array.from(new Uint32Array(guards.buffer)) };
    }
    finally
    {
        for(const buffer of [...buffers, colorCopies]) buffer.destroy();
        for(const output of outputs) output.destroy();
    }
}

export async function runPhasedFragment(context)
{
    const { check, device } = context;
    const nagaUrl = new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href;
    const executor = new globalThis.V86VXExecutor.VXExecutor({ device, nagaUrl });
    const vertex = device.createShaderModule({ code: vertexWGSL });
    try
    {
        const [publish, observe] = await Promise.all([
            phase(context, executor, vertex, "publish", 228, 0x2044),
            phase(context, executor, vertex, "observe", 227, 0x4042),
        ]);
        const peers = Array.from({ length: width }, (_, x) => (x * 5 + 3) % width);
        check(new Set(peers).size === width && peers.every((source, x) => source !== x),
            "All observing fragments should read a different publishing fragment's data");
        const equal = (got, expected, label) =>
            check(JSON.stringify(got) === JSON.stringify(expected), label + ": got " + JSON.stringify(got));
        const inputs = [
            { seeds: [17, 23, 131, 93, 47, 102, 211, 72], phases: [publish, observe], published: true },
            { seeds: [34, 121, 77, 8, 79, 129, 220, 63], phases: [publish, observe], published: true },
            { seeds: [61, 71, 87, 109, 41, 17, 19, 22], phases: [observe, publish], published: false },
        ];
        const reports = [];
        for(const { seeds, phases, published } of inputs)
        {
            const result = await schedule(context, phases, seeds);
            const expectedPayload = seeds.map(seed => seed + 11);
            equal(result.payload, expectedPayload, "final storage payload");
            equal(result.guards, seeds.map(() => 1), "final atomic guards");
            equal(result.pixels.publish, expectedPayload.map((value, x) => [value, x, 1, 255]), "publishing fragment colors");
            equal(result.pixels.observe,
                peers.map(source => [published ? expectedPayload[source] : 255, source, Number(published), 255]),
                published ? "acquiring fragment colors" : "consumer before publisher");
            reports.push({ order: phases.map(phase => phase.name), ...result });
        }
        return { mode: "emulated", evidence: { path: "VXExecutor.translate -> vx_naga.wasm -> two WebGPU render passes",
            publish: publish.evidence, observe: observe.evidence, peers, reports } };
    }
    finally { executor.reset(); }
}
