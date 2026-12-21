import { STAGE } from "../../../src/gles/glslang.js";
import { FORMATS } from "../../../src/graphics_adapters/virtio_gpu/venus_device_info.js";
import { GXWriter, VX, VX_MAGIC } from "../../../src/graphics_adapters/renderer_protocol.js";
import { compileSpirv } from "../venus_p1/descriptor-mapping.mjs";

export async function arithmeticShader(width, check, compile = compileSpirv) {
    const functions = ["sin", "cos", "tan", "asin", "acos", "atan", "sinh", "cosh",
        "tanh", "asinh", "acosh", "atanh", "exp", "log", "exp2", "log2"];
    const resultsPerCase = 38 + functions.length;
    const type = width === 16 ? "float16_t" : "float";
    const pair = width === 16 ? "f16vec2" : "vec2";
    const triple = width === 16 ? "f16vec3" : "vec3";
    const matrix = width === 16 ? "f16mat2" : "mat2";
    const extensions = width === 16 ? `#extension GL_EXT_shader_explicit_arithmetic_types_float16 : require
#extension GL_EXT_shader_16bit_storage : require` : "";
    const source = `#version 450
${extensions}
layout(local_size_x=1) in;
layout(set=0,binding=0,std430) readonly buffer Input { ${pair} pair[]; } args;
layout(set=0,binding=1,std430) writeonly buffer Output { ${type} values[]; } result;
void main() {
    uint row = gl_WorkGroupID.x;
    ${pair} inputValues = args.pair[row];
    ${type} a = inputValues.x, b = inputValues.y;
    uint start = row * ${resultsPerCase}u;
    result.values[start] = a + b;
    result.values[start + 1] = a - b;
    result.values[start + 2] = a * b;
    result.values[start + 3] = a / b;
    result.values[start + 4] = -a;
    result.values[start + 5] = abs(a);
    result.values[start + 6] = a < b ? ${type}(1.0) : ${type}(0.0);
    result.values[start + 7] = min(a, b);
    result.values[start + 8] = fma(a, b, ${type}(-1.0));
    result.values[start + 9] = fma(a, b, -a);
    result.values[start + 10] = sqrt(a);
    result.values[start + 11] = inversesqrt(a);
    result.values[start + 12] = mod(a, b);
    result.values[start + 13] = mod(b, a);
    ${matrix} m = ${matrix}(${pair}(a, b), ${pair}(b, a));
    result.values[start + 14] = dot(${pair}(a,b), ${pair}(b,a));
    result.values[start + 15] = (m * ${pair}(a,b)).x;
    result.values[start + 16] = (${pair}(a,b) * m).y;
    result.values[start + 17] = (m * a)[1].x;
    result.values[start + 18] = outerProduct(${pair}(a,b), ${pair}(b,a))[0].x;
    result.values[start + 19] = (m * m)[0].x;
    result.values[start + 20] = trunc(a);
    result.values[start + 21] = floor(a);
    result.values[start + 22] = ceil(a);
    result.values[start + 23] = round(a);
    result.values[start + 24] = roundEven(a);
    result.values[start + 25] = fract(a);
    const int exponents[7] = int[](-150, -25, -3, 0, 1, 12, 16);
    result.values[start + 26] = ldexp(${pair}(a, b), ivec2(exponents[row % 7u], 0)).x;
    result.values[start + 27] = sign(a);
    result.values[start + 28] = radians(a);
    result.values[start + 29] = degrees(a);
    result.values[start + 30] = step(b, a);
    result.values[start + 31] = smoothstep(${type}(-1.0), ${type}(1.0), a);
    result.values[start + 32] = mix(a, b, ${type}(0.25));
    result.values[start + 33] = cross(${triple}(a,b,a), ${triple}(b,a,b)).z;
    result.values[start + 34] = length(${pair}(a,b));
    result.values[start + 35] = distance(${pair}(a,b), ${pair}(b,a));
    result.values[start + 36] = normalize(${pair}(a,b)).x;
    result.values[start + 37] = reflect(${pair}(a,b), ${pair}(b,a)).x;
    ${functions.map((name, i) => `result.values[start + ${38+i}] = ${name}(inputValues).x;`).join("\n    ")}
}`;
    const [{ words }] = await compile([{ stage: STAGE.compute, source }], check);
    let modulos = 0;
    for(let i = 5; i < words.length; i += words[i] >>> 16) {
        // GLSL has no FRem builtin. Keep the second mod's arguments and
        // exercise the separate SPIR-V instruction with the same shader.
        if((words[i] & 0xffff) === 141 && ++modulos === 2) words[i] = (words[i] & 0xffff0000) | 140;
    }
    check(modulos === 2, "the probe needs distinct floating-point modulus and remainder operations");
    const shader = new Uint32Array(words.length + 2);
    shader.set(words.subarray(0, 5));
    // OpCapability FloatControls2. An ordinary GLSL shader has no way to
    // request this SPIR-V capability from the bundled glslang frontend.
    shader.set([2 << 16 | 17, 6029], 5);
    shader.set(words.subarray(5), 7);
    return { shader, functions, resultsPerCase };
}

async function verify({ device, check, readBytes }, width) {
    const { shader, functions, resultsPerCase } = await arithmeticShader(width, check);
    const short = width === 16;
    const sign = short ? 0x8000 : 0x80000000;
    const infinity = short ? 0x7c00 : 0x7f800000;
    const max = infinity - 1;
    const one = short ? 0x3c00 : 0x3f800000;
    const three = short ? 0x4200 : 0x40400000;
    const normal = short ? 0x400 : 0x800000;
    const cases = [
        [max, max], [sign, sign], [infinity, infinity + sign], [infinity + 7, one],
        [normal, normal - 1 + sign], [1, three], [one, three], [sign, 0],
        [three, 0], [sign, infinity], [normal, three], [infinity, 0],
        [one + 1, one - 2], [max, short ? 0x4000 : 0x40000000],
        [sign + 1, one], [one >> 1, one],
        [short ? 0x3800 : 0x3f000000, one], [short ? 0xbe00 : 0xbfc00000, one],
        [short ? 0x4100 : 0x40200000, one], [short ? 0xc100 : 0xc0200000, one],
    ];
    // A reproducible bit-pattern stream covers all exponent differences
    // alongside the explicit overflow, subnormal and cancellation cases.
    let state = 0x923c6f79;
    const next = () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return short ? state >>> 16 : state;
    };
    for(let i = 0; i < 60; i++) cases.push([next(), next()]);
    cases.push([0, one], [infinity + sign, one]);
    const input = short ? Uint16Array.from(cases.flat()) : Uint32Array.from(cases.flat());
    const outputSize = cases.length * resultsPerCase * input.BYTES_PER_ELEMENT;
    const vx = new globalThis.V86VXExecutor.VXExecutor({
        device, formats: FORMATS, nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href,
    });
    try {
        const stream = new GXWriter(VX_MAGIC);
        stream.command(VX.MEMORY_CREATE, [1, input.byteLength, 0]);
        stream.command(VX.MEMORY_WRITE, [1, 0, 0, input.byteLength], new Uint8Array(input.buffer));
        stream.command(VX.MEMORY_CREATE, [2, outputSize, 0]);
        stream.command(VX.SHADER_CREATE, [3, shader.byteLength], new Uint8Array(shader.buffer));
        stream.command(VX.PIPELINE_CREATE, [4], new TextEncoder().encode(JSON.stringify({
            kind: "compute", stages: [{ shader: 3, stage: 32, entry: "main", constants: {} }], set_count: 1, push_size: 0,
        })));
        stream.command(VX.BIND_PIPELINE, [4]);
        stream.command(VX.SET_BIND_GROUP, [65536, 2, 0, 0, 7, 1, 0, 0, 0, input.byteLength, 1, 0, 7, 2, 0, 0, 0, outputSize]);
        stream.command(VX.DISPATCH, [cases.length, 1, 1]);
        await vx.submit(stream.finish(), { writeResponse() {} });
        check(vx.errors === 0 && vx.stats.dispatches === 1 && !vx.warnings.length, vx.warnings.join("\n"));
        const bytes = await readBytes(device, vx.memory(2).buffer, outputSize);
        const actual = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
        const source = new DataView(input.buffer);
        const expected = new DataView(new ArrayBuffer(4));
        const getFloat = short ? "getFloat16" : "getFloat32";
        const getUint = short ? "getUint16" : "getUint32";
        const setFloat = short ? "setFloat16" : "setFloat32";
        const stride = input.BYTES_PER_ELEMENT;
        const rounded = value => {
            expected[setFloat](0, value, true);
            return expected[getFloat](0, true);
        };
        const product = (a, b) => rounded(a * b);
        const toRadians = rounded(Math.PI / 180), toDegrees = rounded(180 / Math.PI);
        const roundEven = value => {
            const abs = Math.abs(value), down = Math.floor(abs), fraction = abs - down;
            const rounded = fraction > 0.5 || fraction === 0.5 && down % 2 === 1 ? down + 1 : down;
            return value < 0 || Object.is(value, -0) ? -rounded : rounded;
        };
        let checked = 0;
        for(let i = 0; i < cases.length; i++) {
            const a = source[getFloat](2 * i * stride, true);
            const b = source[getFloat]((2 * i + 1) * stride, true);
            const min = Number.isNaN(a) ? b : Number.isNaN(b) ? a : Math.min(a, b);
            const rem = a % b;
            const mod = rem === 0 ? (b < 0 ? -0 : 0) : (rem < 0) !== (b < 0) ? rem + b : rem;
            const cross = product(a, b), dot = cross + cross, squared = product(a, a) + product(b, b);
            const t = Math.min(1, Math.max(0, rounded(rounded(a + 1) / 2)));
            const smooth = product(product(t, t), rounded(3 - product(2, t)));
            const length = rounded(Math.sqrt(rounded(squared)));
            const delta = rounded(a - b);
            const twice = rounded(rounded(dot) * 2);
            const transcendentals = functions.map(name => name === "exp2" ? 2 ** a : Math[name](a));
            const values = [a + b, a - b, a * b, a / b, -a, Math.abs(a), Number(a < b), min,
                a * b - 1, a * b - a, Math.sqrt(a), 1 / Math.sqrt(a), mod, b % a,
                dot, squared, dot, cross, cross, squared,
                Math.trunc(a), Math.floor(a), Math.ceil(a), roundEven(a), roundEven(a), a - Math.floor(a),
                a * 2 ** [-150, -25, -3, 0, 1, 12, 16][i % 7], Number.isNaN(a) ? (input[2 * i] & sign ? -1 : 1) : Math.sign(a),
                product(a, toRadians), product(a, toDegrees), Number(!(a < b)), smooth,
                product(a, 0.75) + product(b, 0.25),
                product(a, a) - product(b, b), length, Math.sqrt(rounded(2 * product(delta, delta))),
                a / length, a - product(twice, b), ...transcendentals];
            for(const [j, value] of values.entries()) {
                // Check exact exceptional results separately from finite native approximations.
                if(j >= 38 && Number.isFinite(a) && a !== 0 && !Number.isNaN(value) &&
                    !(functions[j - 38] === "atanh" && Math.abs(a) === 1)) continue;
                checked++;
                const offset = (i * values.length + j) * stride;
                expected[setFloat](0, value, true);
                const want = expected[getUint](0, true);
                const got = actual[getUint](offset, true);
                check(Number.isNaN(value) ? Number.isNaN(actual[getFloat](offset, true)) : want === got,
                    `f${width} case ${i} operator ${j}: 0x${got.toString(16)} != 0x${want.toString(16)}`);
            }
        }
        return checked;
    } finally {
        vx.reset();
    }
}

async function arithmetic(context) {
    const f32 = await verify(context, 32);
    const f16 = await verify(context, 16);
    return { mode: "emulated", evidence: { f32, f16, nativeHalf: context.device.features.has("shader-f16") } };
}

export const cases = { "p3.float-arithmetic": arithmetic };
