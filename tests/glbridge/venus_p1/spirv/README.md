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
and address mappings. The separate guest address experiment obtains the
addresses through Mesa, lowers the physical pointer operations, and checks both
buffers after a full VM save and restore. The guest uses the Vulkan 1.1 / SPIR-V
1.3 version of the fixture. The review also tests the VX narrow-integer,
variable-pointer, scalar-layout and subgroup lowerings and a dynamically
indexed fixed sampled-image array with explicit LOD. [Guest and browser review](../../../acceptance/venus/p1-review.json).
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

## Phased Device-scope prototype

```sh
node tests/glbridge/gl_multipass_browser_runner.js 'venus_p1_browser_test.html?case=shaders.vulkan-device-scope-phased-prototype&adapter=metal'
GL_SWIFTSHADER=1 node tests/glbridge/gl_multipass_browser_runner.js 'venus_p1_browser_test.html?case=shaders.vulkan-device-scope-phased-prototype&adapter=swiftshader'
```

This hand-written WGSL probe models the message-passing and write-after-read
operations of the [four selected CTS cases](../../../x64/vulkan-cts/p1-memory-model.txt).
Two waves each dispatch the pre-release payload access, guard publication, guard
observation, and post-acquire continuation in separate ordered compute passes.
The MP run takes an additional initial pass for all pre-release partner reads.
Both the atomic exchange pair and the fence form's relaxed store/load pair depend
on WebGPU pass ordering. Each run has one compute submission and reads back only
after all the passes. Loads resolve partner payload and guard aliases through a
permuted routing table. Values saved in storage carry across the pass boundaries.
[WebGPU resource usages](https://www.w3.org/TR/webgpu/#resource-usages) ·
[WGSL memory semantics](https://www.w3.org/TR/WGSL/#memory-semantics)

Chrome 158 on Apple Metal 3 and SwiftShader dispatched eight workgroups of 32
invocations per pass. Readback verified different `workgroup_id`
values for matched payload and guard accesses across passes. Each of the four
ordered modes observed 192 guards set to 1, 64 guards still at 0, and zero forbidden
payload values. Each RMW mode also saw 64 release exchanges return the value 2
from an earlier acquire exchange. The MP variants repeated with nonzero initial
payloads to verify propagation of the high bit carried by the initial read.
Moving the pre-release payload access after the post-acquire pass gave 128
forbidden values per mode while the guard results stayed the same.

The probe selects a fixed, finite schedule for this compute shape. A runtime
lowering would need to retain Vulkan scope, availability, visibility and memory
access semantics before translation, find safe dispatch boundaries for the
shader's actual control flow and aliases, and preserve invocation state and
built-ins across those boundaries. This probe uses only storage buffers and
schedules workgroups across separate WebGPU dispatches. Single-dispatch
synchronization, shader translation, and guest CTS each need separate evidence.

### Venus serial compute regression

```sh
node tests/glbridge/gl_multipass_browser_runner.js 'venus_p1_browser_test.html?case=shaders.vulkan-device-scope-serial&adapter=metal'
GL_SWIFTSHADER=1 node tests/glbridge/gl_multipass_browser_runner.js 'venus_p1_browser_test.html?case=shaders.vulkan-device-scope-serial&adapter=swiftshader'
node tests/devices/virtio_gpu_venus.js
```

The browser test sends the binary fixture through the Venus compute pipeline
handlers and VX. It verifies specialization, virtual invocation builtins,
device-scope release and acquire fences, and the payload, guard and observed
values across virtual workgroups. The rejection controls exercise unsupported scope and control flow. The
follow-up probes cover statically bounded loops, a singleton workgroup control
barrier and ordered fragment publishes and observations in separate passes. The Venus ring test covers both the
Vulkan error reply and the fatal ring status for an asynchronous rejection.
