const workgroups = 8;
const lanes = 32;
const count = workgroups * lanes;
const sentinel = 0xcdcdcdcd;
const stateWords = 8;
const stamp = i => 0x12345600 + i;
const peer = i => i ^ (count - 1);
const before = "before_release";
const release = "release_guard";
const acquire = "acquire_guard";
const after = "after_acquire";

function makeRoutes()
{
    const routes = new Uint32Array(count * 2 * 4);
    for(let i = 0; i < count; i++)
    {
        const payload = ((i * 13 + 27) % count) * 2 + ((i >>> 3) & 1);
        const guard = ((i * 49 + 5) % count) * 2 + ((i >>> 1) & 1);
        const incoming = count + (i * 61 + 35) % count;
        const wave = ((i >>> 2) ^ ((i >>> 7) & (i >>> 5))) & 1;
        routes.set([payload, guard, incoming, wave], i * 4);
    }
    for(let i = 0; i < count; i++)
    {
        const incoming = routes[i * 4 + 2];
        routes.set(routes.subarray(peer(i) * 4, peer(i) * 4 + 2), incoming * 4);
    }
    return routes;
}

async function pipelines(device, module, layout, war, rmw)
{
    const create = (entryPoint, constants) => device.createComputePipelineAsync({
        layout, compute: { module, entryPoint, constants },
    });
    const createWave = async wave => {
        const stages = [[before, { wave, war }], [release, { wave, rmw }],
            [acquire, { wave, rmw }], [after, { wave, war }]];
        const entries = await Promise.all(stages.map(async ([entry, constants]) =>
            [entry, await create(entry, constants)]));
        return Object.fromEntries(entries);
    };
    return {
        snapshot: war ? null : await create("snapshot", {}),
        waves: await Promise.all([0, 1].map(createWave)),
    };
}

async function exercise(context, storage, bindings, compute, routes, { war, rmw, reordered, seeded })
{
    const { device, check, readBytes } = context;
    const payload = new Uint32Array(count * 2).fill(sentinel);
    const guard = new Uint32Array(count * 2).fill(sentinel);
    const initial = i => seeded && (i & 4) ? 0x80008600 + i : 0;
    for(let i = 0; i < count; i++)
    {
        payload[routes[i * 4]] = initial(i);
        guard[routes[i * 4 + 1]] = 0;
    }
    const buffers = [payload, guard, routes, new Uint32Array(count * stateWords).fill(sentinel)]
        .map(data => storage(device, data));
    try
    {
        const bindGroup = device.createBindGroup({ layout: bindings,
            entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })),
        });
        const encoder = device.createCommandEncoder();
        const record = pipeline => {
            const pass = encoder.beginComputePass();
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, bindGroup);
            pass.dispatchWorkgroups(workgroups);
            pass.end();
        };
        if(compute.snapshot) record(compute.snapshot);
        const order = reordered ? [release, acquire, after, before] : [before, release, acquire, after];
        for(const wave of compute.waves)
        {
            for(const phase of order) record(wave[phase]);
        }
        device.queue.submit([encoder.finish()]);
        const [payloadOut, guardOut, state] = await Promise.all([0, 1, 3].map(async index =>
            new Uint32Array((await readBytes(device, buffers[index], buffers[index].size)).buffer)));

        let guardOne = 0, guardZero = 0, releaseOldTwo = 0, violations = 0, crossWorkgroup = 0;
        const publishedValue = i => stamp(i) + (initial(peer(i)) >>> 31);
        for(let i = 0; i < count; i++)
        {
            const j = peer(i);
            const wave = routes[i * 4 + 3], peerWave = routes[j * 4 + 3];
            const gotGuard = +(peerWave <= wave);
            const expectViolation = reordered && peerWave === wave;
            const expectedBefore = war ? (expectViolation ? stamp(j) : 0) : initial(j);
            const expectedAfter = !war && gotGuard && !expectViolation ? publishedValue(j) : initial(j);
            const expectedRelease = rmw ? (peerWave < wave ? 2 : 0) : sentinel;
            const offset = i * stateWords;
            const logicalGroup = Math.floor(i / lanes);
            const want = [expectedBefore, gotGuard, expectedRelease, war ? sentinel : expectedAfter,
                logicalGroup ^ 1, logicalGroup ^ 2, logicalGroup ^ 4, logicalGroup ^ 3];
            for(let k = 0; k < stateWords; k++)
            {
                check(state[offset + k] === want[k],
                    `invocation ${i}, state word ${k}: got ${state[offset + k]}, expected ${want[k]}`);
            }
            const peerOffset = j * stateWords;
            check(state[offset + 6] !== state[peerOffset + 5] && state[offset + 7] !== state[peerOffset + 4],
                "guard or payload dependency used the same physical workgroup ID");
            crossWorkgroup++;
            if(state[offset + 1]) guardOne++;
            else guardZero++;
            if(state[offset + 2] === 2) releaseOldTwo++;
            const violates = war ? state[offset] !== 0 : state[offset + 1] && state[offset + 3] !== publishedValue(j);
            check(Boolean(violates) === expectViolation, "memory-model outcome at invocation " + i);
            if(violates) violations++;
            payload[routes[i * 4]] = war ? (gotGuard ? stamp(i) : 0) : publishedValue(i);
            guard[routes[i * 4 + 1]] = rmw && peerWave >= wave ? 2 : 1;
        }
        check(payloadOut.every((value, i) => value === payload[i]), "final non-atomic payload and adjacent words");
        check(guardOut.every((value, i) => value === guard[i]), "final atomic guards and adjacent words");
        check(guardOne > 0 && guardZero > 0 && (!rmw || releaseOldTwo > 0), "guard outcomes lack schedule coverage");
        check(reordered ? violations > 0 : violations === 0, "memory-model outcome lacks ordering coverage");
        return { guardOne, guardZero, releaseOldTwo, violations, crossWorkgroup };
    }
    finally { buffers.forEach(buffer => buffer.destroy()); }
}

export async function runDeviceScopePrototype(context, storage)
{
    const { device, check } = context;
    const response = await fetch(new URL("./device-scope.wgsl", import.meta.url));
    check(response.ok, "device-scope WGSL: HTTP " + response.status);
    const module = device.createShaderModule({ code: await response.text() });
    const bindings = device.createBindGroupLayout({
        entries: ["storage", "storage", "read-only-storage", "storage"].map((type, binding) =>
            ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type } })),
    });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [bindings] });
    const routes = makeRoutes();
    const results = {};
    for(const war of [false, true])
    {
        for(const rmw of [true, false])
        {
            const compute = await pipelines(device, module, layout, war, rmw);
            const run = (reordered, seeded = false) =>
                exercise(context, storage, bindings, compute, routes, { war, rmw, reordered, seeded });
            results[(war ? "WAR" : "MP") + (rmw ? "-atomic-rmw" : "-fence-store-load")] = {
                ordered: await run(false),
                ...(war ? {} : { orderedSeededPayload: await run(false, true) }),
                reorderedReleaseControl: await run(true),
            };
        }
    }
    return { mode: "emulated", evidence: {
        path: "hand-written WGSL, ordered compute passes in one WebGPU submission per run",
        workgroupsPerPass: workgroups, invocationsPerWorkgroup: lanes,
        passesPerRun: { MP: 9, WAR: 8 }, nonAtomicPayload: true, results,
    } };
}
