import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { compile_glslang, create_glslang, STAGE } from "../../../src/gles/glslang.js";
import { lower_parallel_memory_model, lower_serial_stage_memory_model } from "../../../src/graphics_adapters/virtio_gpu/venus_serial_compute.js";
import { validator } from "./validate-wgsl.mjs";

test("device-scope image compare-exchange retains its descriptor index", async t => {
    const validate = await validator(t);
    const wasm = fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url));
    const glslang = await create_glslang(await compile_glslang(wasm));
    for(const stage of [STAGE.fragment, STAGE.vertex])
    for(const index of ["1", "int(selector.id & 1u)"])
    {
        const result = glslang.program_spirv([{ stage, source: `#version 450
#extension GL_KHR_memory_scope_semantics : require
#pragma use_vulkan_memory_model
layout(set=0,binding=0,r32ui) uniform uimage2D guards[2];
layout(set=0,binding=1,std430) buffer Results { uint old; } result;
layout(set=0,binding=2) uniform Selector { uint id; } selector;
void main() {
    int i = ${index};
    uint x = imageAtomicAdd(guards[i], ivec2(0), 1u, gl_ScopeDevice, gl_StorageSemanticsImage, gl_SemanticsAcquireRelease);
    result.old = imageAtomicCompSwap(guards[i], ivec2(0), x, 7u);
    ${stage === STAGE.vertex ? "gl_Position = vec4(0, 0, 0, 1);" : ""}
}` }]);
        assert.ok(result.ok, result.log);
        const bytes = new Uint8Array(result.modules[0].words.buffer);
        assert.equal(lower_parallel_memory_model(bytes, true, true), null);
        const lowered = lower_serial_stage_memory_model(bytes, stage === STAGE.vertex ? 1 : 16);
        assert.ok(lowered);
        const { wgsl } = validate(lowered, 4096, stage === STAGE.vertex);
        assert.match(wgsl, /textureLoad/);
        assert.match(wgsl, /textureStore/);
        assert.match(wgsl, /if param_\d+ \{\s+switch param_\d+/);
    }
});

test("bounded fragment loops include every switch edge in the termination proof", async t => {
    const validate = await validator(t);
    const input = fs.readFileSync(new URL("spirv/stage-memory-order-serial.frag.spv", import.meta.url));
    const words = new Uint32Array(Uint8Array.from(input).buffer);
    let counter, header, label, at;
    for(let i = 5; i < words.length; i += words[i] >>> 16)
    {
        const op = words[i] & 65535;
        if(op === 248) label = words[i + 1];
        if(op === 245) counter = words[i + 2];
        if(op === 246) header = label;
        if(op === 239) { at = i; break; } // OpAtomicUMax in the last loop
    }
    assert.ok(at && counter && header);
    function variant(backEdge)
    {
        const arm = words[3], merge = arm + 1;
        const result = [...words.slice(0, at),
            3 << 16 | 247, merge, 0,
            5 << 16 | 251, counter, merge, 3, backEdge ? header : arm,
            2 << 16 | 248, arm,
            ...words.slice(at, at + 7),
            2 << 16 | 249, merge, 2 << 16 | 248, merge,
            ...words.slice(at + 7)];
        result[3] += 2;
        return lower_serial_stage_memory_model(new Uint8Array(Uint32Array.from(result).buffer), 16);
    }
    assert.equal(variant(true), null);
    const lowered = variant(false);
    assert.ok(lowered);
    const { wgsl } = validate(lowered);
    assert.match(wgsl, /switch /);
    assert.match(wgsl, /atomicMax/);
});

test("4x ordered replay preserves pixel and sample frequency through early depth", async t => {
    const validate = await validator(t);
    const glslang = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    for(const early of [false, true])
    for(const sample of [false, true, "forced"])
    {
        const compiled = glslang.program_spirv([{ stage: STAGE.fragment, source: `#version 450
${early ? "layout(early_fragment_tests) in;" : ""}
layout(location=0) out vec4 color;
layout(set=0,binding=0,std430) buffer Data { uint n; } data;
void main() { color = vec4(float(atomicAdd(data.n, 1u)) + ${sample === true ? "float(gl_SampleID)" : "gl_FragCoord.x"}); }` }]);
        assert.ok(compiled.ok, compiled.log);
        const result = validate(new Uint8Array(compiled.modules[0].words.buffer), 262144 | 524288 | 4194304 | (sample === "forced" ? 512 : 0) | (early ? 1048576 : 0));
        assert.equal(result.fragmentFrequency, sample ? 4 : 1);
        if(sample === "forced") assert.match(result.wgsl, /@builtin\(sample_mask\)/);
        if(early) assert.match(result.wgsl, /texture_multisampled_2d<u32>/);
        if(sample) assert.match(result.wgsl, /\* 4u \+ vx_sample/);
        if(early && !sample) assert.match(result.wgsl, /, 3\).x != 0u/);
    }
});

test("graphics loop with an invocation-specific limit needs no literal trip count", async t => {
    const validate = await validator(t);
    const words = new Uint32Array(Uint8Array.from(fs.readFileSync(new URL("spirv/stage-memory-order-serial.frag.spv", import.meta.url))).buffer);
    let limit, one, testAt, update;
    for(let i = 5; i < words.length; i += words[i] >>> 16)
    {
        const op = words[i] & 65535;
        if(op === 61 && !limit) limit = words[i + 2]; // flat primitive input
        if(op === 43 && words[i + 3] === 1 && !one) one = words[i + 2];
        if(op === 178) testAt = i;
        if(op === 128 && testAt && words[i + 3] === words[testAt + 3]) update = i;
    }
    assert.ok(testAt && update && one && limit);
    words[testAt + 4] = limit;
    words[update + 4] = one;
    const lower = () => lower_serial_stage_memory_model(new Uint8Array(words.buffer), 16);
    assert.equal(lower(), null, "inclusive upper bound could wrap");
    words[testAt] = 5 << 16 | 176; // OpULessThan
    const lowered = lower();
    assert.ok(lowered);
    assert.match(validate(lowered, 262144 | 524288).wgsl, /atomicMax/);
});

test("device image fences can use command boundaries only at the edges of the access sequence", async t => {
    const validate = await validator(t);
    const glsl = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    const access = "imageStore(dst, ivec2(0), imageLoad(src, ivec2(0)));";
    const fence = kind => `memoryBarrier(gl_ScopeDevice, gl_StorageSemanticsImage, gl_SemanticsAcquireRelease | gl_SemanticsMake${kind});`;
    for(const [body, boundary] of [
        [fence("Visible") + access, true],
        [access + fence("Available"), true],
        [access + fence("Available") + access, false],
        [access + fence("Visible") + access, false],
    ])
    {
        const result = glsl.program_spirv([{ stage: STAGE.compute, source: `#version 450
#extension GL_KHR_memory_scope_semantics : require
#pragma use_vulkan_memory_model
layout(local_size_x=1) in;
layout(binding=0, rgba8) readonly uniform image2D src;
layout(binding=1, rgba8) writeonly uniform image2D dst;
void main() { ${body} }` }]);
        assert.ok(result.ok, result.log);
        const bytes = new Uint8Array(result.modules[0].words.buffer);
        assert.equal(lower_parallel_memory_model(bytes, false, false), null);
        const lowered = lower_parallel_memory_model(bytes, true, false);
        if(boundary) assert.match(validate(lowered).wgsl, /textureStore/);
        else assert.equal(lowered, null);
    }
});

test("one-lane subgroup barriers preserve native shared atomics and reject wider scopes", async t => {
    const { lower_single_lane_shared } = await import("../../../src/graphics_adapters/virtio_gpu/venus_serial_compute.js");
    const validate = await validator(t);
    const glslang = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    for(const scope of ["Subgroup", "Workgroup"])
    {
        const result = glslang.program_spirv([{ stage: STAGE.compute, source: `#version 450
#extension GL_KHR_memory_scope_semantics : require
#extension GL_KHR_shader_subgroup_basic : require
#pragma use_vulkan_memory_model
layout(local_size_x=8) in;
shared uint words[8];
void main() {
    uint index = gl_LocalInvocationIndex;
    words[index] = 0;
    controlBarrier(gl_ScopeSubgroup, gl_ScopeSubgroup, gl_StorageSemanticsShared, gl_SemanticsAcquireRelease);
    atomicExchange(words[index], 1u, gl_Scope${scope}, gl_StorageSemanticsShared, gl_SemanticsRelease);
}` }]);
        assert.ok(result.ok, result.log);
        const lowered = lower_single_lane_shared(new Uint8Array(result.modules[0].words.buffer));
        if(scope === "Workgroup") assert.equal(lowered, null);
        else
        {
            assert.ok(lowered);
            const { wgsl } = validate(lowered);
            assert.match(wgsl, /var<workgroup>/);
            assert.match(wgsl, /atomicExchange/);
        }
    }
});

test("shared atomic publication inserts workgroup barriers only in straight-line control flow", async t => {
    const { lower_uniform_shared } = await import("../../../src/graphics_adapters/virtio_gpu/venus_serial_compute.js");
    const validate = await validator(t);
    const glslang = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    for(const conditional of [false, true])
    {
        const result = glslang.program_spirv([{ stage: STAGE.compute, source: `#version 450
#extension GL_KHR_memory_scope_semantics : require
#pragma use_vulkan_memory_model
layout(local_size_x=8) in;
shared uint words[8];
void main() {
    uint index = gl_LocalInvocationIndex;
    words[index] = 0;
    barrier();
    ${conditional ? "if (index == 0u)" : ""}
    atomicExchange(words[index], 1u, gl_ScopeWorkgroup, gl_StorageSemanticsShared, gl_SemanticsRelease);
    atomicExchange(words[index ^ 1u], 2u, gl_ScopeWorkgroup, gl_StorageSemanticsShared, gl_SemanticsAcquire);
}` }]);
        assert.ok(result.ok, result.log);
        const lowered = lower_uniform_shared(new Uint8Array(result.modules[0].words.buffer));
        if(conditional) assert.equal(lowered, null);
        else
        {
            assert.ok(lowered);
            const { wgsl } = validate(lowered);
            assert.deepEqual(wgsl.match(/workgroupBarrier|atomicExchange/g),
                ["workgroupBarrier", "workgroupBarrier", "atomicExchange", "atomicExchange", "workgroupBarrier"]);
        }
    }
});

test("wide guard atomics preserve scope when publishing only workgroup memory", async t => {
    const { lower_uniform_shared } = await import("../../../src/graphics_adapters/virtio_gpu/venus_serial_compute.js");
    const validate = await validator(t);
    const glslang = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    for(const scope of ["Device", "QueueFamily"])
    for(const storage of ["Shared", "Buffer"])
    {
        const result = glslang.program_spirv([{ stage: STAGE.compute, source: `#version 450
#extension GL_KHR_memory_scope_semantics : require
#pragma use_vulkan_memory_model
layout(local_size_x=8) in;
layout(binding=0, std430) buffer Guards { uint guards[]; };
shared uint words[8];
void main() {
    uint index = gl_LocalInvocationIndex;
    words[index] = 0;
    barrier();
    atomicExchange(guards[index], 1u, gl_Scope${scope}, gl_StorageSemantics${storage}, gl_SemanticsRelease);
    atomicExchange(guards[index ^ 1u], 2u, gl_Scope${scope}, gl_StorageSemantics${storage}, gl_SemanticsAcquire);
}` }]);
        assert.ok(result.ok, result.log);
        const lowered = lower_uniform_shared(new Uint8Array(result.modules[0].words.buffer));
        if(storage === "Buffer")
        {
            assert.equal(lowered, null);
            continue;
        }
        assert.ok(lowered);
        const words = new Uint32Array(lowered.buffer, lowered.byteOffset, lowered.byteLength / 4);
        const constants = new Map();
        for(let i = 5; i < words.length; i += words[i] >>> 16)
        {
            const op = words[i] & 65535;
            if(op === 43) constants.set(words[i + 2], words[i + 3]);
            if(op === 229) assert.equal(constants.get(words[i + 4]), 1);
        }
        const { wgsl } = validate(lowered);
        assert.match(wgsl, /atomicExchange/);
        assert.equal(wgsl.match(/workgroupBarrier/g).length, 3);
    }
});

test("physical guards use atomic loads and stores through the address bank", async t => {
    const { lower_uniform_shared } = await import("../../../src/graphics_adapters/virtio_gpu/venus_serial_compute.js");
    const { lower_address_module } = await import("../../../src/graphics_adapters/virtio_gpu/venus_address.js");
    const validate = await validator(t);
    const glslang = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    const result = glslang.program_spirv([{ stage: STAGE.compute, source: `#version 450
#extension GL_KHR_memory_scope_semantics : require
#extension GL_EXT_buffer_reference : require
#pragma use_vulkan_memory_model
layout(local_size_x=8) in;
layout(buffer_reference, std430) buffer Guards { uint flags[]; };
layout(binding=0) uniform Params { Guards guards; };
shared uint words[8];
void main() {
    uint index = gl_LocalInvocationIndex;
    words[index] = 0;
    barrier();
    atomicStore(guards.flags[index], 1u, gl_ScopeDevice, gl_StorageSemanticsShared, gl_SemanticsRelease);
    words[index] = atomicLoad(guards.flags[index ^ 1u], gl_ScopeDevice, gl_StorageSemanticsShared, gl_SemanticsAcquire);
}` }]);
    assert.ok(result.ok, result.log);
    const lowered = lower_uniform_shared(new Uint8Array(result.modules[0].words.buffer));
    assert.ok(lowered);
    const { wgsl } = validate(lower_address_module(lowered, 1));
    assert.match(wgsl, /atomicLoad/);
    assert.match(wgsl, /atomicStore/);
    assert.equal(wgsl.match(/workgroupBarrier/g).length, 3);
});

test("device fences can use local barriers only with exclusively shared guards", async t => {
    const { lower_uniform_shared } = await import("../../../src/graphics_adapters/virtio_gpu/venus_serial_compute.js");
    const validate = await validator(t);
    const glslang = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    for(const external of [false, true])
    {
        const result = glslang.program_spirv([{ stage: STAGE.compute, source: `#version 450
#extension GL_KHR_memory_scope_semantics : require
#pragma use_vulkan_memory_model
layout(local_size_x=8) in;
layout(binding=0, std430) buffer Data { uint payload[]; };
shared uint guards[8];
void main() {
    uint index = gl_LocalInvocationIndex;
    guards[index] = 0;
    barrier();
    payload[index] = 5u;
    memoryBarrier(gl_ScopeDevice, gl_StorageSemanticsBuffer | gl_StorageSemanticsShared, gl_SemanticsRelease);
    atomicStore(guards[index], 1u, gl_ScopeDevice, 0, 0);
    uint seen = atomicLoad(guards[index ^ 1u], gl_ScopeDevice, gl_StorageSemanticsBuffer, gl_SemanticsAcquire);
    ${external ? "atomicExchange(payload[index + 8u], seen, gl_ScopeDevice, gl_StorageSemanticsShared, gl_SemanticsRelease);" : ""}
}` }]);
        assert.ok(result.ok, result.log);
        const lowered = lower_uniform_shared(new Uint8Array(result.modules[0].words.buffer));
        if(external)
        {
            assert.equal(lowered, null);
            const replay = lower_uniform_shared(new Uint8Array(result.modules[0].words.buffer), true);
            assert.ok(replay);
            const { wgsl } = validate(replay, 65536 | 131072);
            assert.match(wgsl, /@workgroup_size\(8, 1, 1\)/);
            assert.match(wgsl, /let grid = vx_serial_groups;/);
            assert.match(wgsl, /vx_serial_invoke\([^;]*\);\s+storageBarrier\(\);\s+workgroupBarrier\(\);/);
        }
        else
        {
            assert.ok(lowered);
            const { wgsl } = validate(lowered);
            assert.equal(wgsl.match(/storageBarrier/g).length, 2);
            assert.equal(wgsl.match(/workgroupBarrier/g).length, 2);
        }
    }
});

test("whole workgroup replay orders storage images between virtual workgroups", async t => {
    const { lower_uniform_shared } = await import("../../../src/graphics_adapters/virtio_gpu/venus_serial_compute.js");
    const validate = await validator(t);
    const glslang = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    const result = glslang.program_spirv([{ stage: STAGE.compute, source: `#version 450
#extension GL_KHR_memory_scope_semantics : require
#pragma use_vulkan_memory_model
layout(local_size_x=4,local_size_y=2) in;
layout(binding=0,r32ui) uniform uimage2D pixels;
layout(binding=1,std430) buffer Flags { uint flags[]; };
shared uint words[8];
void main() {
    uint index = gl_LocalInvocationIndex;
    words[index] = gl_WorkGroupID.x;
    barrier();
    imageStore(pixels, ivec2(gl_GlobalInvocationID.xy), uvec4(words[index ^ 1u]));
    memoryBarrier(gl_ScopeQueueFamily, gl_StorageSemanticsBuffer | gl_StorageSemanticsImage | gl_StorageSemanticsShared, gl_SemanticsRelease);
    atomicStore(flags[gl_GlobalInvocationID.x], 1u, gl_ScopeQueueFamily, 0, 0);
}` }]);
    assert.ok(result.ok, result.log);
    const bytes = new Uint8Array(result.modules[0].words.buffer);
    assert.equal(lower_uniform_shared(bytes), null);
    const replay = lower_uniform_shared(bytes, true);
    assert.ok(replay);
    const { wgsl } = validate(replay, 65536 | 131072);
    assert.match(wgsl, /@workgroup_size\(4, 2, 1\)/);
    assert.match(wgsl, /textureStore/);
    assert.match(wgsl, /vx_serial_invoke\([^;]*\);\s+storageBarrier\(\);\s+textureBarrier\(\);\s+workgroupBarrier\(\);/);
});

test("storage-only publication uses the atomic scope without an initial control barrier", async t => {
    const { lower_single_lane_shared, lower_uniform_shared } = await import("../../../src/graphics_adapters/virtio_gpu/venus_serial_compute.js");
    const validate = await validator(t);
    const glslang = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    for(const scope of ["Subgroup", "Workgroup", "Device"])
    {
        const result = glslang.program_spirv([{ stage: STAGE.compute, source: `#version 450
#extension GL_KHR_memory_scope_semantics : require
#pragma use_vulkan_memory_model
layout(local_size_x=8) in;
layout(binding=0, std430) buffer Data { uint payload[]; };
layout(binding=1, std430) buffer Flags { uint flags[]; };
void main() {
    uint i = gl_GlobalInvocationID.x;
    payload[i] = i;
    atomicStore(flags[i], 1u, gl_Scope${scope}, gl_StorageSemanticsBuffer, gl_SemanticsRelease);
    uint seen = atomicLoad(flags[i ^ 1u], gl_Scope${scope}, 0, 0);
    memoryBarrier(gl_Scope${scope}, gl_StorageSemanticsBuffer, gl_SemanticsAcquire);
    payload[i + 8u] = seen + payload[i ^ 1u];
}` }]);
        assert.ok(result.ok, result.log);
        const bytes = new Uint8Array(result.modules[0].words.buffer);
        const lane = lower_single_lane_shared(bytes), group = lower_uniform_shared(bytes);
        assert.equal(!!lane, scope === "Subgroup");
        assert.equal(!!group, scope === "Workgroup");
        if(!lane && !group) continue;
        const { wgsl } = validate(lane || group);
        assert.equal(wgsl.match(/storageBarrier/g)?.length ?? 0, group ? 2 : 0);
        assert.match(wgsl, /atomicStore/);
        assert.match(wgsl, /atomicLoad/);
    }
});

test("physical bank store helpers stay valid in a load-only entry point", async t => {
    const { lower_address_module } = await import("../../../src/graphics_adapters/virtio_gpu/venus_address.js");
    const validate = await validator(t);
    const glslang = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    const result = glslang.program_spirv([{ stage: STAGE.compute, source: `#version 450
#extension GL_EXT_buffer_reference : require
layout(local_size_x=1) in;
layout(buffer_reference, std430) buffer Words { uint values[]; };
layout(binding=0) uniform Params { Words words; };
layout(binding=1, std430) buffer Output { uint value; };
void main() { value = words.values[2]; }` }]);
    assert.ok(result.ok, result.log);
    const bytes = new Uint8Array(result.modules[0].words.buffer);
    const { wgsl } = validate(lower_address_module(bytes, 1));
    assert.match(wgsl, /var<storage, read_write>/);
});

test("physical matrices preserve column and row strides for whole and column accesses", async t => {
    const { lower_address_module } = await import("../../../src/graphics_adapters/virtio_gpu/venus_address.js");
    const validate = await validator(t);
    const glslang = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    for(const layout of ["column_major", "row_major"])
    {
        const result = glslang.program_spirv([{ stage: STAGE.compute, source: `#version 450
#extension GL_EXT_buffer_reference : require
layout(local_size_x=1) in;
layout(buffer_reference, std430, ${layout}) buffer Matrices { mat2x3 values[]; };
layout(binding=0) uniform Params { Matrices matrices; };
void main() {
    mat2x3 m = matrices.values[0];
    matrices.values[1] = m;
    matrices.values[2][1] = matrices.values[1][0];
}` }]);
        assert.ok(result.ok, result.log);
        const { wgsl } = validate(lower_address_module(new Uint8Array(result.modules[0].words.buffer), 1));
        assert.match(wgsl, /mat2x3/);
    }
});

test("packed physical vectors preserve adjacent bytes and half words", async t => {
    const { lower_address_module } = await import("../../../src/graphics_adapters/virtio_gpu/venus_address.js");
    const validate = await validator(t);
    const glslang = await create_glslang(await compile_glslang(fs.readFileSync(new URL("../../../bios/glslang.wasm", import.meta.url))));
    for(const type of ["f16vec2", "i8vec3", "u16vec4", "int16_t", "uint16_t", "float16_t"])
    {
        const result = glslang.program_spirv([{ stage: STAGE.compute, source: `#version 450
#extension GL_EXT_buffer_reference : require
#extension GL_EXT_shader_explicit_arithmetic_types : require
layout(local_size_x=1) in;
layout(buffer_reference, std430) buffer Packed { ${type} values[]; };
layout(binding=0) uniform Params { Packed packedData; };
void main() {
    packedData.values[1] = packedData.values[0];
    ${type.endsWith("_t") ? "" : "packedData.values[2][1] = packedData.values[1][0];"}
}` }]);
        assert.ok(result.ok, result.log);
        const { wgsl } = validate(lower_address_module(new Uint8Array(result.modules[0].words.buffer), 1));
        assert.match(wgsl, /atomicAnd/);
        assert.match(wgsl, /atomicOr/);
    }
});
