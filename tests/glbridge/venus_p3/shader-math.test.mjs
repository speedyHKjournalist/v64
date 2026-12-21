import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { compile_glslang, create_glslang, STAGE } from "../../../src/gles/glslang.js";
import { arithmeticShader } from "./float-arithmetic.mjs";
import { shaderWords } from "./variable-pointers.mjs";
import { validator } from "./validate-wgsl.mjs";

test("validate the complete float-controls browser shaders", async t => {
    const validate = await validator(t);
    const wasm = fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url));
    const glslang = await create_glslang(await compile_glslang(wasm));
    for(const width of [16, 32])
    {
        const { shader } = await arithmeticShader(width, assert.ok, stages => {
            const result = glslang.program_spirv(stages);
            assert.ok(result.ok, result.log);
            return result.modules;
        });
        const { wgsl } = validate(new Uint8Array(shader.buffer));
        if(width === 16) assert.match(wgsl, /enable f16;/);
        assert.match(wgsl, /log2\(/);
    }
});

test("copy and compare workgroup pointers selected by two lanes", async t => {
    const validate = await validator(t);
    for(const kind of ["branch", "loop", "workgroup", "workgroup-copy", "workgroup-slot"])
    {
        const { wgsl, lowering } = validate(new Uint8Array(shaderWords(kind).buffer));
        assert.equal(lowering, "compute");
        if(kind === "workgroup-slot")
        {
            assert.match(wgsl, /let (\w+) = vx_slot50;[\s\S]*vx_slot50 = [^;]+;[\s\S]*\1\.x ==/);
        }
        if(kind === "workgroup-copy")
        {
            assert.match(wgsl, /workgroupBarrier\(\)/);
            assert.match(wgsl, /== .* && .* ==/);
        }
    }
});

test("indexed capture checks the per-instance bound before fetching a word", async t => {
    const validate = await validator(t);
    const wasm = fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url));
    const glslang = await create_glslang(await compile_glslang(wasm));
    const result = glslang.program_spirv([{ stage: STAGE.vertex, source: `#version 450
        void main() { gl_Position = vec4(float(gl_VertexIndex), 0, 0, 1); }` }]);
    assert.ok(result.ok, result.log);
    const { wgsl } = validate(new Uint8Array(result.modules[0].words.buffer), 0, true);
    assert.match(wgsl, /vertex_count - vx_xfb_p.offsets.z[\s\S]*return;[\s\S]*vx_indices\[addr/);
});

test("pointer differences after narrow signed pointer steps and a phi", async t => {
    const validate = await validator(t);
    for(const fragment of [false, true]) for(const width of [8, 16, 32])
    {
        const input = shaderWords("branch"), words = Array.from(input.slice(0, 5));
        const emit = (op, ...args) => words.push((args.length + 1) << 16 | op, ...args);
        if(width !== 32) emit(17, width === 8 ? 39 : 22);
        for(let i = 5; i < input.length; i += input[i] >>> 16)
        {
            const op = input[i] & 65535;
            const args = input.slice(i + 1, i + (input[i] >>> 16));
            if(fragment && op === 15) args[0] = 4;
            if(fragment && op === 16) { emit(16, 19, 7); continue; }
            if(op === 54)
            {
                emit(21, 41, 32, 1);
                if(width !== 32)
                {
                    emit(21, 42, width, 1);
                    emit(43, 42, 43, 0xffffffff);
                }
            }
            if(op === 67 && args[1] === 30 && width !== 32) args[3] = 43;
            if(op === 253)
            {
                emit(403, 41, 44, 32, 24); // OpPtrDiff, in u32 elements
                emit(124, 2, 45, 44);
                emit(62, 21, 45);
            }
            emit(op, ...args);
        }
        const result = validate(new Uint8Array(Uint32Array.from(words).buffer));
        assert.match(result.wgsl, /\/ 4u/);
        assert.match(result.wgsl, /select\(/);
    }
});

test("compare a pointer phi with a second overlapping descriptor in bank coordinates", async t => {
    const validate = await validator(t);
    for(const fragment of [false, true])
    {
        const input = shaderWords("branch"), words = Array.from(input.slice(0, 5));
        const emit = (op, ...args) => words.push((args.length + 1) << 16 | op, ...args);
        for(let i = 5; i < input.length; i += input[i] >>> 16)
        {
            const op = input[i] & 65535;
            const args = input.slice(i + 1, i + (input[i] >>> 16));
            if(op === 15) { emit(15, fragment ? 4 : 5, ...args.slice(1), 41); continue; }
            if(fragment && op === 16) { emit(16, 19, 7); continue; }
            if(op === 19) { emit(71, 41, 34, 0); emit(71, 41, 33, 1); }
            if(op === 54) emit(59, 16, 41, 12);
            if(op === 253)
            {
                emit(65, 17, 42, 41, 5, 5);
                emit(401, 3, 43, 32, 42);
                emit(169, 2, 44, 43, 10, 11);
                emit(62, 42, 44);
            }
            emit(op, ...args);
        }
        const { wgsl } = validate(new Uint8Array(Uint32Array.from(words).buffer), 0, false, [0, 0, 0, 16, 2, 0, 4, 16]);
        assert.match(wgsl, /select\(.*4u/);
        assert.match(wgsl, /== .* && .* ==/);
    }
});

test("conservative depth preserves fragment writes and alpha coverage preserves pixel frequency", async t => {
    const validate = await validator(t);
    const wasm = fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url));
    const glslang = await create_glslang(await compile_glslang(wasm));
    const translate = (declaration, body, flags = 0, wraps = null) => {
        const result = glslang.program_spirv([{ stage: STAGE.fragment, source: `#version 450
            layout(location=0) out vec4 color;
            ${declaration}
            void main() { color = vec4(0.5); ${body} }` }]);
        assert.ok(result.ok, result.log);
        return validate(new Uint8Array(result.modules[0].words.buffer), flags, false, null, wraps).wgsl;
    };
    for(const hint of ["depth_greater", "depth_less", "depth_unchanged"])
        assert.match(translate("layout(" + hint + ") out float gl_FragDepth;", "gl_FragDepth = gl_FragCoord.z;"), /@builtin\(frag_depth\)/);
    assert.doesNotMatch(translate("layout(early_fragment_tests) in;", "gl_FragDepth = 0.5;"), /@builtin\(frag_depth\)/);
    const input = translate("", "color.r = float(gl_SampleMaskIn[0]);", 0, [0x08000000, 10]);
    assert.match(input, /& 10u/);
    assert.doesNotMatch(input, /@builtin\(sample_index\)/);
    const mask = translate("", "gl_SampleMask[0] = 7;", 1024);
    assert.match(mask, /@builtin\(sample_mask\)/);
    assert.doesNotMatch(mask, /@builtin\(sample_index\)/);
});

test("fragment kill exits the loop even when WGSL keeps a helper invocation alive", async t => {
    const validate = await validator(t);
    const glsl = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    const result = glsl.program_spirv([{ stage: STAGE.fragment, source: `#version 450
layout(location=0) out vec4 color;
float check(float x) {
    while (x > 0.0) { discard; }
    return x;
}
void main() {
    color = vec4(check(gl_FragCoord.x));
}` }]);
    assert.ok(result.ok, result.log);
    const { wgsl } = validate(new Uint8Array(result.modules[0].words.buffer));
    assert.match(wgsl, /loop\s*\{[\s\S]*discard;\s*\}\s*return [^;]+;/);
});

test("precise products are rounded before addition without lowering unrelated products", async t => {
    const validate = await validator(t);
    const glsl = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    const result = glsl.program_spirv([{ stage: STAGE.fragment, source: `#version 450
layout(location=0) in vec4 x;
layout(location=0) out vec2 value;
void main() {
    precise float product = x.x * x.y;
    value = vec2(product - 1.0, x.z * x.w);
}` }]);
    assert.ok(result.ok, result.log);
    const { wgsl } = validate(new Uint8Array(result.modules[0].words.buffer));
    assert.match(wgsl, /bitcast<u32>\(/);
    assert.match(wgsl, /bitcast<f32>\(/);
    assert.match(wgsl, /value = vec2<f32>\([^;]* \* /);
});
