import { GXWriter, VX, VX_MAGIC } from "../../../src/graphics_adapters/renderer_protocol.js";

export async function singletonBroadcast({ device, check, readBytes })
{
    const shader = await fetch(new URL("./spirv/singleton-broadcast.spv", import.meta.url));
    check(shader.ok, "Cannot load singleton SPIR-V shader");
    const bytes = new Uint8Array(await shader.arrayBuffer());
    check(new DataView(bytes.buffer).getUint32(4, true) === 0x00010500, "dynamic subgroup ID requires SPIR-V 1.5");
    const vx = new globalThis.V86VXExecutor.VXExecutor({ device,
        nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href });
    const batch = new GXWriter(VX_MAGIC);
    try
    {
        batch.command(VX.SHADER_CREATE, [1, bytes.length], bytes);
        const entries = [["main", 8], ["small", 3]];
        for (const [index, [entry, size]] of entries.entries())
        {
            const pipeline = 2 + index * 2, output = pipeline + 1, length = size * 16;
            batch.command(VX.PIPELINE_CREATE, [pipeline], new TextEncoder().encode(JSON.stringify({ kind: "compute",
                singleton_subgroups: true, stages: [{ stage: 32, shader: 1, entry, constants: {} }], set_count: 1, push_size: 0 })));
            batch.command(VX.MEMORY_CREATE, [output, length, 0]);
            batch.command(VX.BIND_PIPELINE, [pipeline]);
            batch.command(VX.SET_BIND_GROUP, [1 << 16, 1, 0, 0, 7, output, 0, 0, 0, length]);
            batch.command(VX.DISPATCH, [1, 1, 1]);
        }
        batch.command(VX.END, []);
        await vx.submit(batch.finish(), { writeResponse() {} });
        check(vx.errors === 0 && vx.stats.dispatches === entries.length && !vx.warnings.length, vx.warnings.join(" "));
        const observed = {};
        for (const [index, [entry, size]] of entries.entries())
        {
            const data = await readBytes(device, vx.memory(3 + index * 2).buffer, size * 16);
            observed[entry] = Array.from(new Uint32Array(data.buffer));
            const expected = Array.from({ length: size }, (_, i) => [i, size, 1, i + 17]).flat();
            check(observed[entry].join() === expected.join(), entry + " singleton group values: " + observed[entry]);
        }
        return { mode: "emulated", evidence: { size: 1, subgroups: Object.fromEntries(entries), observed } };
    } finally { vx.reset(); }
}
