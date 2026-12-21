import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import executor from "../../../src/browser/glbridge/vx/vx_executor.js";
import { compile_glslang, create_glslang, STAGE } from "../../../src/gles/glslang.js";
import { arithmeticShader } from "./float-arithmetic.mjs";

test("software half keeps packed storage for ordinary and FloatControls2 shaders", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "venus-half-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "half.wgsl");
    const wasm = fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url));
    const glslang = await create_glslang(await compile_glslang(wasm));
    const naga = fs.readFileSync(new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url));
    const vx = Object.assign(Object.create(executor.VXExecutor.prototype), {
        naga: (await WebAssembly.instantiate(naga)).instance.exports,
        device: { features: new Set(), createShaderModule({ code }) {
            fs.writeFileSync(file, code);
            execFileSync(process.env.NAGA || "naga", [file]);
        } },
    });
    let ordinary;
    const { shader } = await arithmeticShader(16, assert.ok, stages => {
        const result = glslang.program_spirv(stages);
        assert.ok(result.ok, result.log);
        ordinary = result.modules[0].words;
        return result.modules;
    });
    for(const words of [ordinary, shader])
    {
        const source = { spirv: new Uint8Array(words.buffer, words.byteOffset, words.byteLength), translations: new Map() };
        const result = vx.translateNow(source, 1, 0);
        assert.ok(result.wgsl, result.error);
        assert.doesNotMatch(result.wgsl, /\bf16\b/);
        assert.match(result.wgsl, /atomicCompareExchangeWeak/);
        assert.match(result.wgsl, /vx_soft_half_unpack\(args\[\(base \+ 0u\) >> 1u\]\)/);
        assert.match(result.wgsl, /vx_half_\d+_pack/);
    }
    for(const type of ["float16_t", "f16vec2", "f16vec3", "f16vec4", "f16mat2", "f16mat3", "f16mat4"])
    {
        const compiled = glslang.program_spirv([{ stage: STAGE.compute, source: `#version 450
#extension GL_EXT_shader_explicit_arithmetic_types_float16 : require
#extension GL_EXT_shader_16bit_storage : require
layout(local_size_x=1) in;
layout(set=0,binding=0,std430) readonly buffer A { ${type} x[3]; } a;
layout(set=0,binding=1,std430) buffer B { ${type} y[3]; } b;
void main() {
    uint i = gl_WorkGroupID.x;
    b.y[i] = ${type.includes("mat") ? "a.x[i]" : "a.x[i] + b.y[i]"};
    ${type.includes("mat") ? "b.y[i][1] = a.x[i][0];" : ""}
}` }]);
        assert.ok(compiled.ok, compiled.log);
        const words = compiled.modules[0].words;
        const result = vx.translateNow({ spirv: new Uint8Array(words.buffer), translations: new Map() }, 1, 0);
        assert.ok(result.wgsl, result.error);
        assert.match(result.wgsl, /i >= 3u/);
        assert.equal(result.softwareHalf, true);
        if(type === "f16mat3") assert.match(result.wgsl, /base \+ 10u/);
        if(type === "f16vec4") assert.match(result.wgsl, /vx_soft_half_pack\(v.zw\)/);
    }
    const mixed = glslang.program_spirv([{ stage: STAGE.compute, source: `#version 450
#extension GL_EXT_shader_explicit_arithmetic_types_float16 : require
#extension GL_EXT_shader_16bit_storage : require
layout(local_size_x=1) in;
layout(set=0,binding=0,std140) uniform Config { uint n; float16_t gain; float16_t bias; } config;
layout(set=0,binding=1,std430) buffer Data {
    uint header; float16_t lo; float16_t hi; vec2 scale; f16vec3 v; float16_t tail; float16_t values[];
} data;
void main() {
    uint i = gl_WorkGroupID.x;
    atomicAdd(data.header, config.n + uint(data.values.length()));
    data.hi = data.lo + config.bias;
    data.v = data.v * config.gain;
    data.v.y = data.lo;
    data.v[i % 3u] = data.hi;
    data.values[i] = float16_t(data.scale.x) + data.tail;
}` }]);
    assert.ok(mixed.ok, mixed.log);
    const output = vx.translateNow({ spirv: new Uint8Array(mixed.modules[0].words.buffer), translations: new Map() }, 1, 0);
    assert.ok(output.wgsl, output.error);
    assert.deepEqual(output.halfLayouts.find(([g, b]) => g === 0 && b === 2)[3],
        [[0, 0], [4, 0], [6, 0], [8, 0], [16, 0], [22, 0], [24, 2]]);
    assert.match(output.wgsl, /var<uniform> config: array<vec4<u32>, 1>/);
    assert.match(output.wgsl, /atomicAdd\(.*data\[0u\]/);
    assert.match(output.wgsl, /let base = 12u \+ i \* 1u/);
    assert.match(output.wgsl, /store_0_2\(\(base \+ 2u\), v.z\)/);
    assert.equal(output.wgsl.match(/_part\(u32\(/g)?.length, 2);
    assert.doesNotMatch(output.wgsl, /data\.|config\.|\bf16\b/);
    const nested = glslang.program_spirv([{ stage: STAGE.compute, source: `#version 450
#extension GL_EXT_shader_explicit_arithmetic_types_float16 : require
#extension GL_EXT_shader_16bit_storage : require
layout(local_size_x=1) in;
struct Inner { f16mat2 m; f16vec2 values[2]; };
struct Outer { uint header; Inner data; };
layout(set=0,binding=0,std140) buffer Blocks { Outer items[]; } blocks;
void main() {
    uint i = gl_WorkGroupID.x;
    if (i >= uint(blocks.items.length())) return;
    blocks.items[i].data.m[1] = blocks.items[i].data.values[i & 1u];
    blocks.items[i].data.values[1].x = blocks.items[i].data.m[0].y;
}` }]);
    assert.ok(nested.ok, nested.log);
    const padded = vx.translateNow({ spirv: new Uint8Array(nested.modules[0].words.buffer), translations: new Map() }, 1, 0);
    assert.ok(padded.wgsl, padded.error);
    assert.match(padded.wgsl, /col \* 8u/);
    assert.match(padded.wgsl, /i \* 40u \+ i1 \* 8u/);
    assert.doesNotMatch(padded.wgsl, /blocks\.|\bf16\b/);
    const last = glslang.program_spirv([{ stage: STAGE.compute, source: `#version 450
#extension GL_EXT_shader_explicit_arithmetic_types_float16 : require
#extension GL_EXT_shader_16bit_storage : require
layout(local_size_x=1) in;
layout(set=0,binding=0,std140) uniform Config { f16mat2 m; } config;
layout(set=0,binding=1,std430) buffer Output { f16vec2 v; } data;
void main() { data.v = config.m[1]; }` }]);
    assert.ok(last.ok, last.log);
    for(const native of [false, true])
    {
        if(native) vx.device.features.add("shader-f16");
        const actual = vx.translateNow({ spirv: new Uint8Array(last.modules[0].words.buffer), translations: new Map() }, 1, 0);
        vx.device.features.delete("shader-f16");
        assert.ok(actual.wgsl, actual.error);
        assert.equal(actual.softwareHalf, true);
        assert.match(actual.wgsl, /var<uniform> config: array<vec4<u32>, 2>/);
        assert.match(actual.wgsl, /base \+ 8u/);
        assert.equal(actual.entries[0].bindings.find(b => b[2] === "uniform")[3], 32);
    }
    const bits = glslang.program_spirv([{ stage: STAGE.compute, source: `#version 450
#extension GL_EXT_shader_explicit_arithmetic_types_float16 : require
#extension GL_EXT_shader_16bit_storage : require
layout(local_size_x=1) in;
layout(set=0,binding=0,std430) buffer Bits { uint packedBits; f16vec2 halves; } data;
void main() {
    uint raw = packFloat2x16(data.halves);
    data.halves = unpackFloat2x16(data.packedBits);
    data.packedBits = raw;
}` }]);
    assert.ok(bits.ok, bits.log);
    const raw = vx.translateNow({ spirv: new Uint8Array(bits.modules[0].words.buffer), translations: new Map() }, 1, 0);
    assert.ok(raw.wgsl, raw.error);
    assert.match(raw.wgsl, /vx_soft_half_decode/);
    assert.match(raw.wgsl, /vx_soft_half_encode/);
    assert.doesNotMatch(raw.wgsl, /\bf16\b/);
    const vertex = glslang.program_spirv([{ stage: STAGE.vertex, source: `#version 450
#extension GL_EXT_shader_explicit_arithmetic_types_float16 : require
#extension GL_EXT_shader_16bit_storage : require
layout(set=0,binding=0,std430) readonly buffer Positions { uint first; f16vec2 xy[]; } positions;
void main() {
    gl_Position = vec4(positions.xy[positions.first + gl_VertexIndex], 0.0, 1.0);
}` }]);
    assert.ok(vertex.ok, vertex.log);
    const capture = vx.translateXfb({ spirv: new Uint8Array(vertex.modules[0].words.buffer) },
        1, [], [0xa0000003, 0, 0], false);
    assert.ok(capture.wgsl, capture.error);
    assert.doesNotMatch(capture.wgsl, /\bf16\b/);
    assert.match(capture.wgsl, /vx_serial_indexed/);
    vx.device.createShaderModule({ code: capture.wgsl });
});

// Two records with padding. Select the source indirectly and copy the
// entire record, including a vector straddling a storage word boundary.
function indirectHalf(fragment) {
    const words = [0x07230203, 0x00010500, 0, 40, 0];
    const op = (code, ...args) => words.push((args.length + 1) << 16 | code, ...args);
    for(const cap of [1, 9, 4433, 4441]) op(17, cap);
    op(14, 0, 1);
    op(15, fragment ? 4 : 5, 19, 0x6e69616d, 0, 18);
    if(fragment) op(16, 19, 7);
    else op(16, 19, 17, 1, 1, 1);
    op(72, 10, 0, 35, 0);
    op(72, 10, 1, 35, 4);
    op(71, 14, 6, 16);
    op(72, 15, 0, 35, 0);
    op(71, 15, 2);
    op(71, 18, 34, 0);
    op(71, 18, 33, 0);
    op(19, 1);
    op(21, 2, 32, 0);
    op(20, 3);
    op(33, 4, 1);
    op(43, 2, 5, 0);
    op(43, 2, 6, 1);
    op(43, 2, 7, 2);
    op(22, 8, 16);
    op(23, 9, 8, 2);
    op(30, 10, 8, 9);
    op(41, 3, 11);
    op(28, 14, 10, 7);
    op(30, 15, 14);
    op(32, 16, 12, 15);
    op(32, 17, 12, 10);
    op(59, 16, 18, 12);
    op(54, 1, 19, 0, 4);
    op(248, 20);
    op(65, 17, 21, 18, 5, 5);
    op(65, 17, 22, 18, 5, 6);
    op(169, 17, 23, 11, 21, 22);
    op(63, 22, 23, 2, 4, 2, 4);
    op(253);
    op(56);
    return new Uint8Array(Uint32Array.from(words).buffer);
}

test("indirect half record copy keeps padding and packed lanes without shader-f16", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "venus-indirect-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const naga = fs.readFileSync(new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url));
    const vx = new executor.VXExecutor({ device: { features: new Set(), createShaderModule({code}) {
        const file = path.join(dir, "indirect.wgsl");
        fs.writeFileSync(file, code);
        execFileSync(process.env.NAGA || "naga", [file]);
    } } });
    vx.naga = (await WebAssembly.instantiate(naga)).instance.exports;
    for(const fragment of [false, true])
    {
        const result = vx.translateNow({spirv: indirectHalf(fragment), translations: new Map()}, 1, 0);
        assert.ok(result.wgsl, result.error);
        assert.doesNotMatch(result.wgsl, /\bf16\b/);
        assert.match(result.wgsl, /atomicAnd/);
        assert.match(result.wgsl, /atomicOr/);
    }
});
