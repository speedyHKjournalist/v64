import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { compile_glslang, create_glslang, STAGE } from "../../../src/gles/glslang.js";
import { validator } from "./validate-wgsl.mjs";

async function translator(t)
{
    const validate = await validator(t);
    const glsl = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    return (stage, source, flags, capture) => {
        const result = glsl.program_spirv([{ stage, source: "#version 450\n" + source }]);
        assert.ok(result.ok, result.log);
        return validate(new Uint8Array(result.modules[0].words.buffer), flags, capture).wgsl;
    };
}

test("short SSBO ranges bound whole vectors and matrix columns in captured vertices", async t => {
    const translate = await translator(t);
    for(const member of ["vec4 data[128][4]", "mat4 data[128]"])
    {
        const wgsl = translate(STAGE.vertex, `
layout(std430, binding=0) buffer Block { ${member}; };
void main() {
    gl_Position = vec4(0, 0, 0, 1);
    data[gl_VertexIndex][2] = gl_Position;
}`, 8192, true);
        assert.match(wgsl, /array<vec4<f32>>/);
        assert.match(wgsl, /arrayLength/);
        assert.match(wgsl, /vx_xfb/);
    }
});

test("RG32 storage views preserve both 32-bit words in a read-write carrier", async t => {
    const translate = await translator(t);
    for(const [format, prefix] of [["rg32f", ""], ["rg32i", "i"], ["rg32ui", "u"]])
    {
        const wgsl = translate(STAGE.compute, `
layout(local_size_x=1) in;
layout(binding=0, ${format}) uniform ${prefix}image2D tex;
void main() {
    imageStore(tex, ivec2(1), imageLoad(tex, ivec2(0)).yxzw);
}`, 4096);
        assert.match(wgsl, /texture_storage_2d<rgba16uint,\s*read_write>/);
        assert.match(wgsl, /<< (?:bitcast<u32>\()?16u/);
        assert.match(wgsl, />> (?:bitcast<u32>\()?16u/);
    }
});

test("current-sample perspective interpolation uses the sample input", async t => {
    const translate = await translator(t);
    const wgsl = translate(STAGE.fragment, `
layout(location=0) in vec4 varyingColor;
layout(location=0) out vec4 color;
void main() { color = interpolateAtSample(varyingColor, gl_SampleID); }`, 1 << 22);
    assert.match(wgsl, /@interpolate\(perspective, sample\)/);
});

test("depth comparisons propagate through separate sampler parameters", async t => {
    const validate = await validator(t);
    const words = [0x07230203, 0x10300, 0, 36, 0];
    const op = (code, ...args) => words.push((args.length + 1) << 16 | code, ...args);
    op(17, 1);
    op(14, 0, 1);
    op(15, 4, 30, 0x6e69616d, 0, 14);
    op(16, 30, 7);
    for(const id of [12, 13])
    {
        op(71, id, 34, 0);
        op(71, id, 33, id - 12);
    }
    op(71, 14, 30, 0);
    op(19, 1);
    op(22, 2, 32);
    op(23, 3, 2, 2);
    op(25, 4, 2, 1, 1, 0, 0, 1, 0); // depth texture
    op(26, 5);
    op(27, 6, 4);
    op(32, 7, 0, 4);
    op(32, 8, 0, 5);
    op(32, 9, 3, 2);
    op(33, 10, 1);
    op(33, 11, 2, 5);
    op(59, 7, 12, 0);
    op(59, 8, 13, 0);
    op(59, 9, 14, 3);
    op(43, 2, 15, 0);
    op(44, 3, 16, 15, 15);
    // Only the innermost function consumes the sampler in a depth comparison.
    op(54, 2, 17, 0, 11);
    op(55, 5, 18);
    op(248, 19);
    op(61, 4, 20, 12);
    op(86, 6, 21, 20, 18);
    op(90, 2, 22, 21, 16, 15, 2, 15);
    op(254, 22);
    op(56);
    op(54, 2, 23, 0, 11);
    op(55, 5, 24);
    op(248, 25);
    op(57, 2, 26, 17, 24);
    op(254, 26);
    op(56);
    op(54, 1, 30, 0, 10);
    op(248, 31);
    op(61, 5, 32, 13);
    op(57, 2, 33, 23, 32);
    op(62, 14, 33);
    op(253);
    op(56);
    const { wgsl } = validate(new Uint8Array(Uint32Array.from(words).buffer));
    assert.match(wgsl, /sampler_comparison/);
    assert.match(wgsl, /textureSampleCompareLevel/);
});

test("interpolation qualifiers follow dynamically indexed components", async t => {
    const translate = await translator(t);
    for(const [qualifier, expression, expected] of [
        ["centroid", "interpolateAtSample(v[component], gl_SampleID)", /@interpolate\(perspective, sample\)/],
        ["sample", "interpolateAtCentroid(v[component])", /@interpolate\(perspective, centroid\)/],
        ["", "interpolateAtOffset(v[component], vec2(0.25))", /@builtin\(position\)/],
    ])
    {
        const wgsl = translate(STAGE.fragment, `
layout(location=0) ${qualifier} in vec2 v;
layout(push_constant) uniform Params { uint component; };
layout(location=0) out float color;
void main() { color = ${expression}; }`, 1 << 22);
        assert.match(wgsl, expected);
    }
});

test("nonuniform input array offsets differentiate each element before selection", async t => {
    const translate = await translator(t);
    const wgsl = translate(STAGE.fragment, `
layout(location=0) noperspective in vec2 values[4];
layout(location=0) out float color;
void main() {
    int i = int(gl_FragCoord.x) % 4;
    color = interpolateAtOffset(values[i].y, vec2(0.25));
}`);
    for(const derivative of ["dpdx(", "dpdy("])
        assert.equal(wgsl.split(derivative).length - 1, 4);
    assert.match(wgsl, /select\(/);
});

test("a shared loop flag published by barriers is read uniformly only at the loop header", async t => {
    const translate = await translator(t);
    const wgsl = translate(STAGE.compute, `
layout(local_size_x=4) in;
shared bool done;
layout(std430, binding=0) buffer Results { uint result[4]; };
void main() {
    if (gl_LocalInvocationIndex == 0) done = false;
    barrier();
    while (!done) {
        result[gl_LocalInvocationIndex] = done ? 1 : 2;
        barrier();
        if (gl_LocalInvocationIndex == 0) done = true;
        barrier();
    }
}`);
    assert.equal(wgsl.split("workgroupUniformLoad(").length - 1, 1);
    assert.match(wgsl, /loop \{\s+let \w+ = workgroupUniformLoad/);
});
