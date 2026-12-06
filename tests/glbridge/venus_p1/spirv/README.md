# P1 SPIR-V shaders

Run from the repository root.

```sh
sh tests/glbridge/venus_p1/spirv/build.sh
node tools/build_glbridge.mjs
node tests/glbridge/gl_multipass_browser_runner.js 'venus_p1_browser_test.html?case=shaders&adapter=metal'
GL_SWIFTSHADER=1 node tests/glbridge/gl_multipass_browser_runner.js 'venus_p1_browser_test.html?case=shaders&adapter=swiftshader'
```

The checked-in binaries were assembled and validated with SPIRV-Tools
v2022.4 from Android NDK r26. The script targets Vulkan 1.3, which assembles
SPIR-V 1.6. It enables scalar block layout only when validating the scalar
fixture. The two arithmetic variants and the relaxed memory-model fixture
are derived by the script. Pass a full case ID, such as
`?case=shaders.vulkan-memory-model`, to run a single probe. [SPIRV-Tools](https://github.com/KhronosGroup/SPIRV-Tools)

| Probe | GPU check |
| --- | --- |
| SPIR-V 1.6 control | VX/Naga translates a storage-buffer load, add and store. Readback verifies the updated word. |
| 8/16-bit storage and arithmetic | Two invocations update narrow fields, including wraparound. The readback covers all surrounding bytes. Storage-only variants use 32-bit arithmetic. Arithmetic variants use `Int8` or `Int16` and narrow `OpIAdd`. The packed WebGPU prototypes use compare-exchange to preserve adjacent values. |
| Scalar block layout | Byte offsets include a three-component vector at byte 4 and an array of two-component vectors at byte 20. A runtime index selects one pair. The complete readback covers rewritten components and their neighbors. |
| Variable pointers | A shader selects pointers into two separate blocks, passes the selected pointer to a function, and writes through it. The WebGPU prototype selects between bound buffers and word indices. |
| Subgroup rotate and clustered reduce | Three workgroups with 130 invocations each record lane, subgroup size and first active invocation. The oracle checks every clustered sum and each rotation whose source lane is active. Inputs and rotation deltas vary with the workgroup. |
| Buffer device address | The SPIR-V fixture adds an offset with carry and dereferences the resulting physical storage pointer. The address-table prototype performs three distinct compute submissions across two target buffers. The third submission uses new buffers, swapped binding slots and the saved GPU-written addresses. |
| Vulkan device-scope memory model | Pairs of workgroups race on atomic tickets and publication. A consumer does one acquire load and can read the payload only after observing the flag. Atomic payload accesses keep the relaxed control well-defined. The probe compares the full WGSL of the ordered and relaxed binaries and dispatches the ordered translation. |

The browser runner verifies SPIR-V version, declared capabilities and the
model before calling the production VX translation entry point. It
records the exact translator or host validation diagnostic for each
blocked case. The `*-prototype` cases send hand-written WGSL directly
to the browser with explicit bindings. They exercise candidate lowerings
at WebGPU level. The buffer address prototype serializes WebGPU bytes
and address mappings, while Venus snapshot integration is a guest
milestone. The generated Venus protocol has a
`vkGetBufferDeviceAddress` codec, and the device model currently reports
Vulkan 1.1. Guest feature negotiation, executable address commands and
CTS require separate end-to-end evidence.
[Venus protocol](../../../../src/graphics_adapters/virtio_gpu/venus_protocol.js) ·
[Venus device model](../../../../src/graphics_adapters/virtio_gpu/venus_vk.js) ·
[Guest API version](../../../../src/graphics_adapters/virtio_gpu/venus_device_info.js)

For the memory-model probe, the publishing flag specifies
`Release | UniformMemory | MakeAvailable` and the observing flag specifies
`Acquire | UniformMemory | MakeVisible`. Both operate at `Device` scope.
The WGSL emitted for the two fixtures is identical. WGSL storage atomics
use relaxed semantics, and the available control barriers synchronize
within one workgroup. The readback measures observed schedules while the
identical translation establishes the loss of the ordering guarantee.
[Vulkan memory model](https://docs.vulkan.org/spec/latest/appendices/memorymodel.html) ·
[WGSL memory model](https://www.w3.org/TR/WGSL/#memory-model)
