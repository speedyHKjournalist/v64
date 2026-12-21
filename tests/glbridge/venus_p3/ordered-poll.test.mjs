import { header, poll } from "./ordered-poll-shader.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import executor from "../../../src/browser/glbridge/vx/vx_executor.js";
import { compile_glslang, create_glslang, STAGE } from "../../../src/gles/glslang.js";
import { prepare_serial_compute, lower_serial_stage_memory_model } from "../../../src/graphics_adapters/virtio_gpu/venus_serial_compute.js";
import { validator } from "./validate-wgsl.mjs";

const read = file => fs.readFileSync(new URL("../../../" + file, import.meta.url));
const glslang = await create_glslang(await compile_glslang(read("bios/glslang.wasm")));
function compile(stage, body)
{
    const result = glslang.program_spirv([{ stage, source: header + body }]);
    assert.ok(result.ok, result.log);
    const words = result.modules[0].words;
    return new Uint8Array(words.buffer, words.byteOffset, words.byteLength);
}
const serial = source => prepare_serial_compute(compile(STAGE.compute, source), "main", {}, 1);

test("consumer before producer yields without replaying completed invocations", async t => {
    const validate = await validator(t);
    const plan = serial(poll);
    assert.equal(plan.poll, true);
    assert.ok(plan.max_invocations >= 4 && plan.max_invocations <= 256);
    const { wgsl } = validate(new Uint8Array(Uint32Array.from(plan.code).buffer), 8388608 | 16);
    assert.match(wgsl, /vx_serial_waiting = 1u;\s+return;/);
    assert.match(wgsl, /done\[word\] \|= bit/);
    assert.match(wgsl, /left == remaining/);
    const published = serial(poll.replace("while(", "atomicAdd(data.count,1u); while("));
    const guarded = validate(new Uint8Array(Uint32Array.from(published.code).buffer), 8388624).wgsl;
    assert.match(guarded, /vx_serial_waiting = select\(0u, 2u, retry\)/);
    assert.match(guarded, /vx_serial_waiting[\s\S]*?== 0u[\s\S]*?atomicAdd/);
    assert.match(guarded, /retry && left == remaining/);
    assert.throws(() => serial(poll.replace("while(", "uint ticket = atomicAdd(data.count,1u); while(")
        .replace("inputData.a", "ticket")), /loop/);
    assert.throws(() => serial(poll.replace(") {}", ") { atomicAdd(data.count, 1u); }")), /loop/);
});

test("serial dispatch reports stalled polls and frees readback", async () => {
    const vx = Object.create(executor.VXExecutor.prototype);
    let destroyed = 0;
    vx.encoder = () => ({ copyBufferToBuffer() {} });
    vx.flushEncoder = () => {};
    for(const left of [0, 1, 0xffffffff])
    {
        vx.device = { createBuffer: () => ({ mapAsync() {}, destroy() { destroyed++; },
            getMappedRange: () => Uint32Array.of(left).buffer }) };
        if(left) await assert.rejects(vx.checkSerialProgress({}), left === 1 ? /no progress/ : /did not run/);
        else await vx.checkSerialProgress({});
    }
    assert.equal(destroyed, 3);
});

test("serial, vertex and fragment replay share transitive aliases and preserve read-only tails", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "venus-poll-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const device = { features: new Set(), limits: { maxBindGroups: 4, maxBufferSize: 65536, maxStorageBufferBindingSize: 65536 },
        createShaderModule({ code }) {
            const file = path.join(dir, "ordered.wgsl");
            fs.writeFileSync(file, code);
            execFileSync(process.env.NAGA || "naga", [file]);
            return { code };
        }, createComputePipeline: d => d, createComputePipelineAsync: async d => d };
    const vx = new executor.VXExecutor({ device, experimentalSerialCompute: true });
    vx.naga = (await WebAssembly.instantiate(read("build/glbridge/vx_naga.wasm"))).instance.exports;
    for(const [point, vertex] of [[1, false], [0, false], [0, true]])
    {
        const spirv = point ? new Uint8Array(Uint32Array.from(serial(poll).code).buffer) :
            lower_serial_stage_memory_model(compile(vertex ? STAGE.vertex : STAGE.fragment, `void main() {
                ${vertex ? "gl_Position = vec4(1.0);" : ""}
                atomicAdd(data.count,inputData.a,gl_ScopeDevice,gl_StorageSemanticsBuffer,gl_SemanticsAcquireRelease);
                atomicAdd(mirror.count, 1u);
            }`), vertex ? 1 : 16);
        assert.ok(spirv);
        const stage = point ? await vx.createPipeline(null, { kind: "compute", set_count: 1,
            stages: [{ stage: 32, entry: "main", constants: {} }], experimental_serial_compute: serial(poll) }) :
            { push: 1, groups: new Map([[0, new Map([[0, "storage-rw"], [2, "storage-rw"], [4, "storage"]])]]),
            replaySource: { shader: { spirv, translations: new Map() }, flags: 262144,
                entryPoint: "vx_replay" } };
        if(vertex)
        {
            stage.replaySource = { entryPoint: "vx_serial_vertex", capture: slots =>
                vx.translateXfb({ spirv }, 1, [], [0xa0000003, 0, 0], false, slots) };
        }
        const memory = Buffer.alloc(64, 7);
        vx.memory = () => ({ buffer: memory, size: 64 });
        vx.boundDescriptor = (_, __, ___, slot) => ({ type: 7, rid: 1, offset: 8 + 2 * slot, size: 8 });
        vx.scratch = n => Buffer.alloc(n);
        vx.encoder = () => ({ copyBufferToBuffer: (src, pos, dst, offset, n) => src.copy(dst, offset, pos, pos+n) });
        const bank = vx.orderedAliasBank(stage, point);
        assert.equal(bank.variant.groups.get(0).size, 1);
        const packed = bank.shadows.get(0);
        assert.equal(packed.length, 16);
        assert.ok(packed.every(x => x === 7));
        packed.fill(19);
        bank.publish();
        assert.ok(memory.subarray(8, 20).every(x => x === 19));
        assert.ok(memory.subarray(20).every(x => x === 7));

        // A cached pipeline must always fetch freshly bound bytes, even
        // when the three relative offsets stay exactly the same.
        vx.boundDescriptor = (_, __, ___, slot) => ({ type: 7, rid: 1, offset: 32 + 2 * slot, size: 8 });
        const rebound = vx.orderedAliasBank(stage, point);
        assert.equal(rebound.variant, bank.variant);
        assert.ok(rebound.shadows.get(0).every(x => x === 7));
        rebound.shadows.get(0).fill(55);
        rebound.publish();
        assert.ok(memory.subarray(32, 44).every(x => x === 55));
        assert.ok(memory.subarray(44).every(x => x === 7));

        vx.boundDescriptor = (_, actualPoint, group, slot) => {
            assert.equal(actualPoint, point);
            return { type: 7, rid: 1, offset: 8 * slot, size: 8 };
        };
        assert.equal(vx.orderedAliasBank(stage, point), null);
        assert.ok(vx.writableBuffers(stage, point).has(memory));
    }
});

test("a compare-exchange can yield on failed acquisition only", async t => {
    const validate = await validator(t);
    const lock = poll.replace(/atomicLoad\(.*?\)==0u/, `atomicCompSwap(data.flag, 0u, 1u, gl_ScopeDevice,
        gl_StorageSemanticsBuffer, gl_SemanticsAcquireRelease, gl_StorageSemanticsBuffer, gl_SemanticsAcquire)!=0u`);
    assert.throws(() => serial(lock.replace("!=0u", "==0u")), /loop/);
    const plan = serial(lock);
    assert.ok(plan.poll);
    const { wgsl } = validate(new Uint8Array(Uint32Array.from(plan.code).buffer), 8388624);
    assert.match(wgsl, /atomicCompareExchangeWeak/);
    assert.match(wgsl, /vx_serial_waiting = 1u/);
});

test("post-test polling accepts identity atomics but never repeats a mutation", async t => {
    const validate = await validator(t);
    const post = poll.replace("while(", "do {} while(").replace(") {}", ");");
    for(const op of ["atomicLoad(data.flag,", "atomicAnd(data.flag, 0xffffffffu,", "atomicMax(data.flag, 0u,"])
    {
        const plan = serial(post.replace("atomicLoad(data.flag,", op));
        assert.ok(plan.poll);
        const { wgsl } = validate(new Uint8Array(Uint32Array.from(plan.code).buffer), 8388624);
        assert.match(wgsl, /vx_serial_waiting = 1u/);
    }
    assert.throws(() => serial(post.replace("do {}", "do { atomicAdd(data.count, 1u); }")), /loop/);
    assert.throws(() => serial(post.replace("atomicLoad(data.flag,", "atomicAnd(data.flag, 3u,")), /loop/);
});
