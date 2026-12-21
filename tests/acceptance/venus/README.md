# Vulkan 1.0–1.4 capability inventory

Run from the repository root with Python 3.9+ and Node.js. The first invocation
downloads SHA-256-verified inputs into `build/venus-inventory/inputs/`.
Subsequent invocations use that cache. Use `--inputs DIR` for an offline cache
containing the filenames in [sources.json](sources.json).

```sh
mkdir -p build/venus-inventory
python3 -B tests/acceptance/venus/inventory.py --fetch > build/venus-inventory/inventory.json
```

After running the Venus baseline, pass the same `GPU_OUT` directory to the
generator. The example uses the Linux runner's default output directory for
`GPU_LEVEL=venus`.

```sh
python3 -B tests/acceptance/venus/inventory.py \
  --baseline build/x64-linux/gpu-virtio_gpu-venus \
  > build/venus-inventory/inventory-with-baseline.json
```

The generator reads `baseline.json`, both full `*-vulkaninfo.txt` captures,
and both `*-vktest.txt` captures. The report preserves per-ICD device
identity, the requested API, the host exit status, input paths and hashes,
raw case results, and line numbers for linked queries and cases. It records
guest package and WebGPU adapter metadata when available. The guest's
feature struct members, limits, queue families, memory properties and format
groups join to inventory rows. The property lookup prefers the specific
structure, then checks equivalent members in Vulkan 1.1–1.4 aggregate
properties. The compression and depth choice rows retain the contributing
query lines and each group's outcome. Indirect image copy destination bits
are conditional on `VK_KHR_copy_memory_indirect`. An unreported query remains null. Use
separate reports for different WebGPU adapters or host runs.

## Reading the report

- `introduced` identifies the first core API declaration for an item.
  Feature requirements carry their own version and condition. Evaluate the
  obligations inherited from every version through the advertised version.
  A promoted command can have a core entry point and still require a feature
  to use it. Command aliases, wire opcode and matching handler or translator
  locations are listed with the command.
- Required limits carry the native spec table text, including its version
  markers and footnotes. The pinned LunarG profiles add machine-readable
  thresholds for each baseline. A capability can add a tighter bound to an
  inherited bound. Check conditions and comparison direction against the
  normative table.
- Format rows link the specification's cells. Conditional symbols and their
  footnotes control applicability, including selections among depth formats
  and compressed-format families. The format-bit report describes the query
  flags. The format table's image types, dimensions and usage rules still
  require behavior tests.
- `renderer` records current local declarations or code locations. `mesa`
  contains matching observations from the selected ICDs. `cases` maps the
  existing smoke tests to covered behavior. Unmapped tests and guest values
  remain visible in the runner record or as gaps. Row `evidence` is null
  until evidence is linked. A case result applies only to that case and run.
- For CTS or a separate targeted run, `--observations FILE` accepts a JSON
  object keyed by an existing row ID, with `mesa` and `evidence` fields.
  Store the raw log, run/device identifier, artifact hash, case ID and result
  with the evidence. This flag replaces both fields for the named rows.
  Keep full CTS logs and generated inventories in `build/`.

[sources.json](sources.json) pins the vendored 1.4.354 header and the
1.4.343 registry corresponding to the generated Mesa Venus protocol.
Its CTS tag provides the mustpass list and configuration rules. The
inventory indexes requirements and known test links. Release coverage
requires an applicable mustpass run and evidence for each mandatory row.

## P1 WebGPU feasibility probes

Run each configuration from the repository root. The runner checks the observed
adapter and compares every case ID and classification with the [P1
results](p1-feasibility.json), [device-scope follow-up](p1-device-scope.json), and [current review](p1-review.json). A missing case, unexpected GPU validation error,
readback mismatch or changed classification exits nonzero. The full report,
including inputs, outputs and blocker evidence, is in
`build/venus-p1/{metal,swiftshader}.json`. Pass a case ID to reproduce one
probe in isolation. The browser setup is the same as the VX transfer tests.

```sh
make glbridge
node tests/acceptance/venus/p1.mjs metal
node tests/acceptance/venus/p1.mjs swiftshader
node tests/acceptance/venus/p1.mjs metal shaders.vulkan-memory-model
```

`native` denotes the tested WebGPU operation. `emulated` denotes a
mapping or lowering that produced the expected bytes or pixels for the listed
fixtures. `blocked` records an identified limit or missing behavior. The
individual evidence describes which path ran (Venus wire, VX translation or
standalone WebGPU). The advertised guest API and release decision are in the
[implementation plan](../../../docs/plan/virtio-gpu-vulkan-1.4-plan.md).

The four [device-scope CTS cases](../../x64/vulkan-cts/p1-memory-model.txt) are
selected from the [pinned mustpass shard](https://github.com/KhronosGroup/VK-GL-CTS/blob/0d18b347943e5e843529a05c95220e27fe30c538/external/vulkancts/mustpass/main/vk-default/memory-model.txt).
They exercise message passing and write-after-read with coherent atomic RMW
and noncoherent fence operations. On both original P1 guest runs, the Venus ICD
reported API 1.1.0 and omitted `VK_KHR_vulkan_memory_model` from its device
extensions. Its device cannot enable the features required by the
[upstream support check](https://github.com/KhronosGroup/VK-GL-CTS/blob/0d18b347943e5e843529a05c95220e27fe30c538/external/vulkancts/modules/vulkan/memory_model/vktMemoryModelMessagePassing.cpp#L188-L206).
The original P1 record marks these four cases unexecuted. The follow-up runs
them using the opt-in compute path described below. The equivalent command
inside the CTS binary/data directory is

```sh
VK_DRIVER_FILES=/usr/share/vulkan/icd.d/virtio_icd.x86_64.json \
  ./deqp-vk --deqp-caselist-file=/tmp/p1-memory-model.txt --deqp-log-filename=p1-memory-model.qpa
```

### Device-scope compute experiment

The browser probe uses ordered compute passes for message passing and
write-after-read, with a deliberate reordering as a negative control.
To exercise the guest SPIR-V, the CTS harness enables a separate serial
compute mode on both its Venus model and VX renderer. The guest must request
`VK_KHR_vulkan_memory_model` and enable the memory-model feature. The
experimental renderer executes virtual invocations sequentially within one
physical WebGPU invocation. Its storage barrier orders adjacent invocation
bodies. These four cases use bounded compute shaders and distinct
storage-buffer ranges. The P3 workgroup probe below extends that path to
native workgroup barriers and shared memory.

Build `deqp-vk` for Alpine x86_64 from the [pinned CTS release](sources.json)
with the upstream headless target. Package the executable and its Vulkan
data into a tar with paths `cts/deqp-vk`, `cts/vulkan/…` and
`cts/p1-memory-model.txt`. The last file must match the repository case list.
The test runner attaches this tar as the second disk, selects the guest Venus
ICD, and saves the guest exit status, QPA, binary digest and renderer counts.
Each experimental run must pass all four cases and execute 800 serial
dispatches. The default-device control requires four `NotSupported` results
for the missing memory-model feature and zero serial dispatches.

```sh
make build/v86-virtio-gpu.js glbridge
export WASM_PATH="$PWD/build/v86.wasm"
export GPU_SYSTEM_DISK="../retro-gaming-site/linux/alpine-virt-3.24-x86_64.img"
export GPU_VENUS_CTS_TAR="build/venus-p1/cts-1.4.7.1/cts.tar"
export GPU_ADAPTER=virtio_gpu GPU_LEVEL=venus GPU_SCENARIO=venus GPU_RENDERER=chrome
GPU_OUT=build/venus-p1/cts-metal node tests/x64/linux_gpu.mjs
GL_SWIFTSHADER=1 GPU_OUT=build/venus-p1/cts-swiftshader node tests/x64/linux_gpu.mjs
GPU_VENUS_CTS_DEFAULT=1 GPU_OUT=build/venus-p1/cts-default node tests/x64/linux_gpu.mjs
unset GPU_VENUS_CTS_TAR
```

## P1 feasibility review

The [review record](p1-review.json) covers Chrome WebGPU on Apple M1 Pro and
SwiftShader. It links the positive paths to the five expected diagnostics.
For the full-sized descriptor case, the adapter must supply at least nine
storage buffer bindings per fragment stage. The harness also exercises a device
requested with eight bindings and verifies its rejection of that combination.

From the repository root, use the P0 Alpine system disk in
`../retro-gaming-site/linux/alpine-virt-3.24-x86_64.img` and the pinned headless
CTS tar described above. Set `GPU_APK_REPO` to the prepared disk APK directory
if it is outside the Linux runner's default cache. `GPU_SYSTEM_DISK` and
`GPU_VENUS_CTS_TAR` can override the input paths.

```sh
make build/v86-virtio-gpu.js glbridge
node tests/acceptance/venus/p1.mjs metal
node tests/acceptance/venus/p1.mjs swiftshader
node tests/acceptance/venus/p1-guest.mjs metal
node tests/acceptance/venus/p1-guest.mjs swiftshader
```

The guest wrapper starts a fresh VM for each of six scenarios. Pass one or
more names after the backend to select `baseline`, `descriptors`, `address`,
`transfer`, `host-copy` or `cts`. Each boot records the actual adapter, Venus
work, exit status and scenario evidence under
`build/venus-p1/review/<backend>/<scenario>/`. The descriptor workload also
runs on lavapipe in the same guest. The address scenario restores the VM before
its last GPU submission. The transfer scenario checks independent queue-family
progress and memory visibility. The host-copy scenario reports the measured
padding difference. The selected P1 route uses the additional transfer family.

## P2 Vulkan capability and application gate

From the repository root, use the same Alpine image, WebGPU browser and pinned
CTS package as P1. The APK cache used by `vktest` must contain the x86_64 musl
and Vulkan loader packages. `GPU_APK_REPO` points to a prepared local cache.
The DXVK test also needs the runtime tar described below.

```sh
make build/v86-virtio-gpu.js glbridge
node tests/acceptance/venus/p2.mjs metal
node tests/acceptance/venus/p2.mjs swiftshader
node tests/acceptance/venus/p2.mjs metal cts-p2 cts-dynamic-state cts-multiview
node tests/acceptance/venus/p2.mjs metal bc-textures cts-depth-clamp cts-null-descriptor
node tests/acceptance/venus/p2.mjs metal cts-spirv-core12 cts-robust-images cts-geometry cts-precise-occlusion
```

Each scenario runs in a fresh VM. The gate checks explicit Vulkan 1.2 and
1.3 requests, individual extension and semantic tests, and Return to Proxycon
with the unmodified DXVK 2.4 x86 DLL. Each run saves `baseline.json`, its renderer
identity and raw guest results under `build/venus-p2/review/`. The CTS runner
checks the case list and binary digest, preserves the QPA, and allows skips
only for the specific case and prerequisite named by the upstream test.
Pipeline cache control preserves the CTS timing warnings as a separate
status. Device tests check compile-required results and early-return handles.

The `core-1.2`, `core-1.3`, and `proxycon-default` controls check the
default Venus device. The acceptance matrix uses the isolated candidate and
feature profiles. Recent runs and their raw artifact hashes are in the
[P2 progress record](p2-progress.json).

`core-1.2-candidate` exercises the experimental Vulkan 1.2 configuration with
the guest test binary. `cts-spirv-core12` combines the same real 1.2 device
creation check with upstream SPIR-V and subgroup cases in one Alpine boot.
`cts-spirv-core13` checks the same path at Vulkan 1.3, requests the mandatory
features in one core device creation call, and runs the original 1.6 cases.
`cts-core13-semantics` runs cross-feature graphics and compute cases on that
device profile. The Metal `proxycon` scenario composes the DXVK features and
requires WebGPU clip distances, depth-clip control, native BC formats, sliced
3D, unaligned compressed textures and texture component swizzle.
`proxycon-core13` exercises the core-only candidate as a control.

The `bc-textures` scenario checks BC1 RGBA, BC2 and BC3 in aligned 2D textures.
The guest uploads four blocks, draws their colors and compares readback with
lavapipe. The browser probe also checks partial mips, preserved transfer
padding and compressed snapshot bytes. SwiftShader uses a WebGPU decode pass
for sampled views in `bc-textures`. The Metal `cts-bc-native` scenario checks
the explicit `textureCompressionBC` profile against original CTS cases for
all 16 BC formats, unaligned mips and compressed-to-color blits.

`cts-large-points` checks the isolated 1–64 pixel point path on both WebGPU
backends. The original CTS cases cover clamping the point size, clipping the
point's center, scissoring the square and fragment `PointCoord`. The browser
test also verifies indexed point draws, a flipped viewport and polygon point
mode. The scope uses one viewport and standalone `PointCoord` inputs.

With the pinned CTS inputs, `GPU_VENUS_CTS_SUITE=geometry` selects a separate
geometry profile. The VX executor runs the vertex and geometry stages as GPU
compute and rasterizes their emitted records. The profile requires direct
list draws, one viewport and attachments that can be loaded after the compute
passes. Vulkan `geometryShader` is enabled only for this experiment.

`GPU_VENUS_CTS_SUITE=multi-viewport` enables the guest experiment for direct
geometry draws with one to sixteen static viewport and scissor pairs. Geometry
writes `ViewportIndex` and the renderer draws the emitted triangles into the
matching region. Each scissor must lie within its viewport and the scissors
must be disjoint. All 16 upstream static scissor cases pass on Metal and
SwiftShader, with 32 renderer readbacks per adapter. The default device
continues to report one viewport.

`GPU_VENUS_CTS_SUITE=cull-distances` selects the isolated `shaderCullDistance`
profile. It covers vertex output on direct triangle draws without primitive
restart. The browser probe compares preserved varyings and coverage with
and without culling, including triangles with mixed signs and zero distances.

`GPU_VENUS_CTS_SUITE=non-solid` selects the isolated `fillModeNonSolid`
profile for single-sample direct triangle draws with one-pixel lines or
points. Its GPU expansion clips triangles in homogeneous coordinates,
preserves varying interpolation and applies static face culling before
rendering the clipped boundary. The capture path accepts direct 16-bit and
32-bit indexed draws with primitive restart disabled. Use
`VKTEST_ONLY=non-solid-index` with the Vulkan guest runner to check index
buffer offsets, first index and signed base vertex against rendered pixels.

`GPU_VENUS_CTS_SUITE=bc-native` checks the full BC format set on a native
WebGPU adapter with 3D BC, unaligned compressed textures, and component
swizzles. It tests each format, unaligned mip levels, filtered blits, and
copies between size-compatible compressed and uncompressed images.

After inspecting a completed Venus run with the scene review tool, set
`GPU_VENUS_DXVK_REVIEW_DIR` to that run's directory to include its verified
result in the gate. The gate checks the backend and the digests of the
benchmark result and the inspected frames before accepting the review.

## P3 candidate result, 2026-12-20

The opt-in Vulkan 1.4.0 Alpine Venus candidate passed the pinned CTS 1.4.7.1
vk-default list on Chrome WebGPU Metal. The [record](p3-progress.json) includes
the runtime and configuration digests, individual QPA hashes and the final
merge. All 24,196 required cases passed. All 16 restores reached timeline 3.
The merge and independent ordered QPA audit agree on 387,249 passes and
2,827,875 NotSupported results after removing 345 repeated information cases.
Interrupted attempts were excluded and their fractions rerun in full.

For this candidate, apply the patches under `tools/` to Mesa 26.1.6 in order
with `patch -p1` in the Mesa source directory. Use `venus_host_copy_padding.patch`,
`venus_layout_allocators.patch`, `venus_pipeline_cache.patch`, then
`venus_candidate_version.patch`. The last patch sets the prospective tested
version to 1.4.7.1 for v86 WebGPU 1.4 and labels the private candidate ICD.
The original Mesa value 1.4.0.0 failed the pinned driver property test.
This result does not certify a product or change the 1.1.0 default.

Use the installed guest environment below with `GPU_VENUS_CORE14=1`,
`GPU_VENUS_ICD_LIBRARY` pointing to the patched Alpine driver and the pinned
`GPU_VENUS_CTS_TAR`. Run `node tests/x64/venus_parallel_cts.mjs 16 7` and
follow the QPA and inventory commands below. The recorded run resumed after
interruption with seven workers and retained seven complete fractions.

The [support review](p3-support-review.json) preserves all 1,864 distinct
reasons with counts and example IDs. The inventory join identifies 1,531,115
unlisted-extension cases, 200,832 missing format bits and 116,664 disabled
features. For 122 direct DRM cases the pinned vktImageMutableTests.cpp
checks VK_EXT_physical_device_drm against instance extensions even though
the guest lists it as a device extension. The 979,142 context-dependent
results include optional shader stages, usage and tiling combinations,
host-copy layouts, sample counts and physical limits. Examples of compound
checks include storageInputOutput16 alongside shaderFloat16, fragment input
attachment indexing alongside other descriptor indexing, and stippled
Bresenham alongside basic lines. These results remain NotSupported.
The inventory join alone cannot prove eligibility for every usage combination.
P4 covers release configurations and additional WSI coverage.

## P3 Vulkan 1.4 development coverage

To run the offline P3 regressions with the Naga CLI on PATH (or set
`NAGA` to its executable), run from the repository root:

```sh
node tools/build_glbridge.mjs
node --test tests/glbridge/venus_p3/*.test.mjs tests/x64/venus_baseline.test.mjs
node tests/devices/virtio_gpu_venus.js
(cd src/browser/glbridge/vx/naga && cargo test --offline --lib)
```

These checks exercise shader translation, WGSL validation, simulated draw
commands, Venus resource handling and baseline accounting. The index tests
include partial and empty ranges, odd byte counts, primitive restart and
per-instance capture. Pixel readback, float accuracy, full guest CTS and
snapshot replay still require the renderer.


The development suites exercise individual 1.4 capabilities through the
stock Venus ICD. The normal device reports Vulkan 1.1.0. The P2 opt-in
configuration can also run these suites with its Vulkan 1.3.0 device.

```sh
make build/v86-virtio-gpu.js glbridge
export GPU_ADAPTER=virtio_gpu GPU_LEVEL=venus GPU_SCENARIO=venus GPU_RENDERER=chrome
export GPU_SYSTEM_DISK=../retro-gaming-site/linux/alpine-virt-3.24-x86_64.img
export GPU_VENUS_CTS_TAR=build/venus-p1/cts-1.4.7.1/cts.tar
export WASM_PATH="$PWD/build/v86.wasm"
suite=maintenance6
GPU_VENUS_CTS_SUITE="$suite" GPU_OUT="build/venus-p3/$suite" node tests/x64/linux_gpu.mjs
(
    unset GPU_VENUS_CTS_TAR
    VKTEST_ONLY=large-array-layers GPU_OUT=build/venus-p3/array-layers node tests/x64/linux_gpu.mjs
)
```

Available CTS lists are `bresenham-lines`, `expect-assume`, `float-controls2`, `float-controls2-f16`,
`float-integral`, `float-integral-f16`, `float-math`, `float-math-f16`, `float-products`, `float-products-f16`,
`gather-offsets`, `global-priority`, `gpu-timestamps`,
`graphics-variable-pointers`, `index-uint8`,
`indirect-first-instance`, `large-points-wide`, `load-store-none`, `maintenance5`, `maintenance6`,
`map-memory2`, `native-storage-images`, `pipeline-robustness`, `push-descriptor`, `rendering-local-read`,
`sampler-lod-bias`, `subgroup-clustered`, `subgroup-rotate`, `texel-buffer`,
`variable-pointers`, `vertex-divisor` and `ycbcr`.
Each run saves the pinned case
list, QPA, device identity and result in its output directory. Set
`GL_SWIFTSHADER=1` for the fallback backend. The 2048-layer test requires a
WebGPU device with 2048 native array layers and compares transfers with
lavapipe. [Results and artifact hashes](p3-progress.json)

The push-descriptor list exercises all 76 monolithic cases, including the
maintenance5 and maintenance6 variants. The texel-buffer list checks view
size, typed read/write, packed formats and signed and unsigned R32 atomics.
The maintenance5 query list covers unknown enum and flag values. The index
list accepts the three upstream skips that
require `VK_EXT_primitive_topology_list_restart`. The local-read tests cover
the primary command buffer path, including output remapping and color
feedback. The device regression saves push commands after their layout
handles have been destroyed, restores a pending timeline wait, and compares
the replayed descriptors (including the texel format and range), stage
constants and timeline value.

Run `sampler-lod-bias`, `vertex-divisor`, `load-store-none` and
`pipeline-robustness` with `GPU_VENUS_CORE13=1` to reproduce the logged runs.
The LOD list covers the
reported limit of 14 in graphics and compute. The divisor list exercises
zero and nonzero divisors with `firstInstance` set to zero. Its eight
indirect cases require `VK_KHR_draw_indirect_count` and are reported as
`NotSupported`. The attachment list covers color, D16, S8 and D24S8 in
legacy and dynamic rendering, including integer MSAA resolve and preserving
pixels outside the render area. The robustness list checks integer border
sampling and short buffers containing packed 32-bit nested arrays. Its two
vertex-stage cases require `vertexPipelineStoresAndAtomics`.

Run `bresenham-lines`, `float-controls2` and `ycbcr` with
`GPU_VENUS_CORE13=1`. The line list covers unstippled line lists and strips
at one and four samples. The YCbCr list covers nearest conversion for the
required 8-bit two- and three-plane 4:2:0 formats and transfers between
linear and optimal images. The float list covers f32 sign operations,
copies, ordered comparisons, min, max, clamp, basic arithmetic, fused multiply-add,
square root, reciprocal square root and floating-point modulo. Cases that
require the optional explicit RTE execution mode remain `NotSupported`. The
`float-controls2-f16` suite enables an experimental guest profile on a
WebGPU device with `shader-f16` and includes f16/f32 conversions.
For an isolated `*-f16` list, set `GPU_VENUS_SOFTWARE_HALF=1` on a device
without `shader-f16`. The runner rejects native f16 for this diagnostic and
records the mode. The combined 1.4 profile still requires native f16.
The fallback carries numerical half values in f32 registers after the
integer arithmetic pass. The translator exports byte offsets and array
strides before widening. Offline fixtures cover mixed uniform and storage
blocks, scalar and vector arrays, column-major matrix arrays, a u32 atomic
header and a runtime tail. Single-component writes use a masked atomic
compare-exchange to preserve the neighboring halfword. The vertex capture
fixture reads a header and an indexed vec2. Additional WGSL validation
covers a runtime array of nested structures with fixed arrays, a padded
column-major f16mat2 and explicit packing and unpacking of two halfwords.
The padded layout selects word addressing even with native shader-f16.
Numeric results, including NaN payloads, still need GPU readback.
To exercise the arithmetic probe
without requesting native half even on Metal, run

```sh
node tests/glbridge/gl_multipass_browser_runner.js 'venus_p1_browser_test.html?case=p3.float-arithmetic&software_half=1'
```

The square-root cases run in compute, vertex and fragment stages.
The products lists check f32 dot products, with f16 added by
`float-products-f16`. The browser test also checks signed floating-point
remainder and matrix/vector products against rounded bit patterns.
`float-integral` and `float-integral-f16` each select 156 compute, vertex and
fragment cases for rounding, fractional parts, signs and scaling by powers of
two. The browser inputs include halfway values, subnormals and signed zero.
`float-math` and `float-math-f16` each select 66 cases for angle conversion,
step, smoothstep and mix. The new `float-geometry` and `float-geometry-f16`
lists each select 90 length, distance, normalize, cross and reflect cases.
`float-transcendentals` and `float-transcendentals-f16` each select 396
cases for 16 unary functions. All four lists use the pinned input-argument
tests for compute, vertex and fragment stages. They have not yet run on
the guest. The browser arithmetic probe compares exceptional results
and geometric operations at both precisions. Finite transcendental
approximations still need accuracy testing.

`GPU_VENUS_P3_COMBINED=1` runs with the implemented
P3 experiments together and retains the actual Vulkan 1.3 device version.
`large-points-wide` checks the experimental 256-pixel point size limit,
including clipping, clamping, and PointCoord.
The variable-pointer list covers storage buffer and shared workgroup pointers
in compute shaders, including selection, calls, conditional merge and
stride-based addressing. The browser probe also checks a loop that swaps two
carried pointers and two invocations that exchange data after a workgroup barrier.
`graphics-variable-pointers` covers read-only vertex and fragment shaders
and fragment writes, with pointer parameters, returns, phi nodes, larger
array and struct access chains, pointer variables and null values.
The browser also selects between two fragment SSBOs, checks
`OpArrayLength` against their bound ranges and copies the chosen header
with `OpCopyMemory`. It repeats the selection with 32-bit atomic add, load
and store and checks the old and updated header values.
`gpu-timestamps` with `GPU_VENUS_CORE13=1` requires WebGPU `timestamp-query`.
It checks timestamp stages in and outside render passes, CPU and GPU query
result paths, host resets, and a dedicated transfer queue using stock CTS.
The renderer records the exact count of GPU timestamp writes. The model
regression preserves both words of a 64-bit timestamp across snapshot restore.
`native-storage-images` requires WebGPU `texture-formats-tier2`. It checks 2D
loads and stores for R8 UNORM, UINT and SINT, and R16 UINT, SINT and SFLOAT.
R8 SNORM and the R16 and RGBA16 normalized formats use integer textures of
the same texel size. RG8 and RG16 UNORM, SNORM, UINT and SINT use R16_UINT
and R32_UINT textures with both components packed into one word. RG16 SFLOAT
uses R32_UINT with two IEEE binary16 components. A2B10G10R10 UNORM and UINT
use the same R32_UINT carrier with a two-bit alpha field. B10G11R11 UFLOAT
uses R32_UINT with round-to-nearest-even packing. The 90-case list tests
typed stores and load/store round trips. It includes 20 cases with 2D arrays
and 3D images across five carrier formats, plus 24 1D, 1D-array and size-query cases. The combined profile's snapshot
restores YCbCr planes, a pending timeline submission, and clear values for
single-channel SNORM, nine packed RG formats, both RGB10A2 formats and R11G11B10. Carrier images
support single-sampled storage and copies through 1D, 2D and 3D views.
`core14-storage-blits` checks typed blits in both directions for supported normalized, floating-point and integer carriers.
Set `GPU_VENUS_CORE14=1` on the installed Alpine/Chrome configuration with
the patched Venus ICD to negotiate Vulkan 1.4. The runner checks the actual
GPUDevice limits and features before enabling the candidate. The guest
verifies 13 shader feature bits and submits a buffer copy through driver 22.
`core14-info` runs the six upstream version checks. `core14-subgroups` covers
31 compute and graphics cases for singleton subgroups. Additional suites are
`buffer-array-indexing`, `image-array-indexing`, `scalar-layout`,
`narrow-integers` and `secondary-commands`.

Apply [the layout allocator patch](../../../tools/venus_layout_allocators.patch)
along with the host-copy patch when building Mesa 26.1.6 for the candidate.
`core14-layout-allocators` checks successful and failed allocations on both
layout types, with empty and single-entry layouts. The command encoding
uses the caller's allocator. Internal references remain device-scoped.
Use `core14-address-fragment-store` for a fragment shader that updates a
counter through a physical pointer and stores into the resulting range.

Run `core14-address-conversion` for 108 buffer reference tests on compute,
vertex and fragment shaders. The cases use uniform and storage blocks,
single and multiple allocations, and zero and nonzero buffer offsets.
`core14-address-depth` covers 12 cases with two and three levels of
references and up to 40 buffers. Use `VENUS_TRACE=2 VENUS_TRACE_SPIRV=1`
on a short diagnostic run to save the guest shader modules before lowering.
The ordinary renderer shader logs contain the translated modules.
For a targeted image mismatch, set `GPU_VENUS_CTS_LOG_IMAGES=1` to retain
the CTS result, reference and error mask in the QPA. Full runs keep image
logging disabled.

Use `core14-address-scalar` for 36 scalar layout cases. The renderer waits
for descriptor bindings before compiling the physical pointer variant, so
it can lower aliased blocks with scalar alignment to word accesses.
Run `core14-address` to exercise these four address lists in one guest.
Use `core14-address-misc` separately for a structure containing a buffer
reference and multiple access chains derived from a physical pointer.

Run `core14-dynamic-offset` for 14 pipeline and layout changes.
`core14-descriptor-copy` exercises 210 compute and graphics copies.
On the current candidate, 176 pass and 34 exceed descriptor limits.
The runner checks the variant and CTS limit message for each unsupported
case. The six storage buffer array copies within limits must pass.

Use `core14-descriptor-update` for 63 empty, random and samplerless updates.
`core14-descriptor-random` exercises four sets with constant indices in
compute, fragment and vertex shaders. The vertex cases write an image with
rasterization disabled. Some need more storage bindings than the host
offers after texel buffers are lowered.

Run `core14-descriptor-indexed` for 310 four-set cases with no arrays,
uniform indexing or dependent indexing. The 80 indexed input attachment
cases require shaderInputAttachmentArrayDynamicIndexing. The runner accepts
only the matching dynamic indexing diagnostic for those cases.

Use `core14-immutable-sampler` for copies of one or four combined image
samplers. Both binding orders are checked by comparing the rendered colors.

Use `core14-sparse-bindings` and `core14-sparse-updates` for 276 direct
bindings and 376 dynamic, push and template cases with large binding
numbers. `core14-storage-shapes` covers 80 storage image array accesses
across compute, vertex, fragment and shared graphics stages.

Run `core14-inline-random` for 48 mixed inline uniform, texel buffer
and storage image cases. These include a vertex module with a constant
whose ID coincides with a later OpTypeFloat width operand.

Run `core14-texel-pressure` to check dynamic and uniform indexing with
texel buffers. At the storage binding limit, a push constant array with
four-byte stride requires a storage bank instead of a uniform bank.

Run `core14-device-group` to check the single-device index and base
dispatch with both pipeline flag encodings. Direct VX dispatch accepts
three optional base coordinates after the original group counts.

Run `core14-mixed-flow` for vertex, fragment and compute loops with nested exits. Run `core14-matrix-index` for 288 static and dynamic matrix subscript combinations. Run `core14-glsl-functions` for per-sample fragment positions, integer division by zero and function calls. The three geometry and tessellation cases require unadvertised optional features.

Run `core14-shadow-1d` for 24 depth comparisons using 1D and 1D array samplers with constant, uniform and dynamically uniform indices.

Run `core14-query-lod` for 190 implicit level-of-detail queries. The draw specializes against bound image extents, mip ranges and sampler state.

Run `core14-query-ms` for 16 multisample texture size queries including array layers.

Run `core14-cube-shadow` for integer cube arrays and shadow sampling. Nearest depth comparisons use the selected mip for explicit gradients, bias and LOD. Eight implicit compute derivative cases require VK_KHR_compute_shader_derivatives.

Run `core14-grad-offset` for 71 explicit-gradient samples with texel offsets and mirror-clamp addressing.

Run `core14-lod-offset` for 138 explicit LOD offset cases with mirror-clamp and clamp-to-edge addressing.

Run `core14-implicit-offset` for 136 vertex and fragment texture offsets, including biased sampling.

Run `core14-projective` for 154 projective vertex and fragment samples with implicit gradients, explicit gradients and LOD.

Run `core14-projective-offset` for projected offsets, explicit gradients and explicit LOD with mirrored addressing. The 22 implicit-derivative compute cases require VK_KHR_compute_shader_derivatives.

Run `core14-logical-copy` for vertex storage writes with unused attributes and an output-free entry point. Both cases must pass without renderer diagnostics.

Run `core14-concurrent-3d` for 216 concurrent image copies. The ICD gathers pitched input rows into per-region uploads. Expect 120 passes, 36 unsupported linear RG32F cases and 60 maintenance9 exclusions.

Run `core14-image-scope` for image visibility across dispatch and draw boundaries. Require 177 passes, with 195 unsupported linear storage cases and 18 unsupported render target cases.

Run `core14-host-image-copy-formats` for 35 supported transfers, including a true 3D volume and two 2D array offsets. Only the two cases requesting multiple array layers of a 3D image may report insufficient layers.

Run `core14-extended-usage` for mutable image format queries with extended usage. Require 138 passes and check the 182 unsupported base format or view usage combinations.

Run `core14-extended-views` for mutable image views. Verify 75 passes and the exact unsupported feature, usage or uniform format class reason for the remaining 141.

Run `core14-format-reinterpret` for 113 storage image reinterpretations. Check normalized, floating-point, packed and signed/unsigned views across equal-sized formats.


Run `core14-precision-resume` to rerun the four precision cases affected by the interrupted guests. All four must pass.

Run `core14-repeat-offset` for 207 explicit LOD offset cases across repeat, mirrored repeat and clamp to border. Verify integer mip extents, linear border coverage and depth comparisons on all three stages.

Run `core14-linear-uint` for 240 dedicated linear RGBA8_UINT image mappings including partial flush, invalidate, remap and map2 paths.

Run `core14-memory-access` for a 501-byte storage binding, a dedicated linear image and four transfer-to-graphics storage barrier cases.

Run `core14-memory-message` for ten GLSL450 and Vulkan memory-model cases across three stages, including device-scope buffer and image guards and a QueueFamily dispatch with a physical buffer payload.

Run `core14-extend-operands` for signed and unsigned SPIR-V 1.4 storage image operands. Require 75 passes and the shaderInt64 diagnostic on six R64 cases.

Run `core14-ordered-resources` for 132 message-passing and write-after-read cases with buffers, storage images and physical addresses. The 44 compute cases must issue 17,600 ordered dispatches on the two available compute queues.

Run `core14-image-qualifiers` for 56 coherent, volatile and restrict tests covering texel buffers, 1D, 2D, 3D, cube and array images. Preserve stores and loads across the explicit memory and workgroup barriers.

Run `core14-offset-recheck` for the 117 implicit and projected texture offset cases previously failing under repeat and clamp-to-edge addressing.

Run `core14-barrier-graphics` for all 16 graphics all/all_device pipeline barriers with vertex strides of two and four bytes. Check for zero renderer errors as well as QPA results.

Run `core14-memory-reverse` for 78 write-after-read cases across compute, vertex and fragment stages. Check 10,400 logical ordered dispatches across both compute-capable queues.

Run `core14-shared-layout` for 70 shared memory layouts, padding preservation and three permuted-index tests. Each ordered 65,536-invocation grid spans two replay dispatches while retaining its original invocation IDs.

Run `core14-pipeline-views` for 120 2D RGBA8 image-view swizzle and subresource range cases in graphics and compute.

Run `core14-exact-sampling` for normalized and unnormalized coordinates in graphics and compute. Require 108 passes and the pinned linear filtering capability rejection for 36 R32 solid-color cases.

Run `core14-projective-border` for projected clamp-to-border offsets, gradients and explicit LOD. Only the 22 implicit-derivative compute shaders require VK_KHR_compute_shader_derivatives.

Run `core14-large-host` for 24 bidirectional color transfers up to 4096×4096 and six unsupported D32 host transfers. The 1.4 guest uses a 256 MiB host-visible BAR with a 240 MiB Vulkan heap. Mesa copies non-opaque regions in block-aligned bands of at most 8 MiB for supported image widths. The legacy Venus BAR remains 128 MiB.

Run `core14-robust-draw` for 82 vertex access cases, including six packed A2B10G10R10_UNORM cases. Check the specific missing optional extension for each of the 67 unsupported cases.

Run `core14-subgroup-shared` for one-lane subgroup message passing and write-after-read with atomic workgroup guards. Require 12 passes and check the two unsupported nonlocal image allocations on both queues.

Run `core14-ordered-shared` for workgroup release/acquire exchanges on shared guards. Check 12 passes and two nonlocal image allocation rejections.

Run `core14-shared-payload` for shared payloads protected by buffer, physical address and image atomics. Require 20 passes and four nonlocal image allocation rejections.

Run `core14-shared-fences` for 96 combinations of coherent and noncoherent payloads, workgroup and subgroup guards, explicit fences and atomic acquire/release.

Run `core14-control-scope` for 88 control barriers with combined or separate memory fences over shared, image, physical and storage buffer payloads.

Run `core14-device-shared` for 12 Device and QueueFamily atomic exchanges publishing workgroup memory via buffers, images and physical addresses.

Run `core14-shared-access` for 24 atomic load/store cases across all four scopes with a shared payload and a buffer, image or physical guard.

Run `core14-device-guard` for 24 Device and QueueFamily cases with atomic workgroup guards publishing buffer, physical or image data.

Run `core14-device-fences` for 36 Device and QueueFamily fence/atomic combinations with workgroup guards.

Run `core14-payload-fences` for 36 cases pairing external guards with Device or QueueFamily fences. Check 14,400 whole-workgroup replay dispatches across both compute-capable queues.

Run `core14-wide-shared` for 520 Device and QueueFamily publication cases across coherent and noncoherent data. Require 440 passes, verify both queues reject nonlocal images in 80 cases and check 48,000 replay dispatches.

Run `core14-lane-publication` for 180 one-lane subgroup publication and write-after-read cases with local buffer, physical and image resources, without serial dispatches.

Run `core14-group-publication` for 180 uniform workgroup publication and write-after-read cases with local buffer, physical and image resources, without serial dispatches.

Run `core14-offset-arrays` for 64 compute dynamic array cases with overlapping inputs, two bind commands and reversed command-buffer order.

Run `core14-integer-cube-grid` for 35 odd-sized integer cube and cube-array grids using combined samplers. Compute LOD from direction gradients projected onto the selected face.

Run `core14-cube-components` for 48 integer cube and cube-array component remaps in fragment and compute shaders.

Run `core14-separate-cube-grid` for 28 odd-sized integer cube and cube-array grids with separate texture and sampler descriptors.

Run `core14-gather-border` for 240 nearest-filter border and component remaps, including individual gather taps in fragment and compute shaders.

Run `core14-cache-control` for 18 compute and graphics cache-control tests. Build the guest with [the pipeline cache patch](../../../tools/venus_pipeline_cache.patch) in addition to the other Mesa 26.1.6 patches. The guest retains one immutable entry per cache and the renderer retains up to 64 independent pipelines. Check both early-return timing limits and exact object reuse.


Run `core14-address-alias` for 18 load-only and mixed device-address cases and 64 dynamic-offset array cases. Validate unused bank helpers before inferring read-only access.

Run `core14-packed-border` for 80 RGB565 fragment and compute cases with an implicit alpha of one before component mapping.

Run `core14-aspect-border` for depth and stencil border samples. Require 370 passes and check the exact maintenance5 reason for the 180 undefined combined-format mappings.

Run `core14-integer-limits` for 28 integer 1D mip selection and mirror-clamp cases across fragment and compute shaders.

Run `core14-input-passes` for 206 dynamic and legacy render pass cases. Exercise array views, single- and multisampled input attachments, and unused clear channels.

Run `core14-view-samplers` for 159 fragment and compute cases including cube and cube-array mip clamps, mixed address modes and positive minimum LOD.

Run `core14-swapchain-views` for 15 mutable headless swapchain draws with RGBA/BGRA views, readback and texture sampling.

Run `core14-unordered` for 32-bit unordered NaN comparisons and OpNoLine metadata. Require nine passes and check the unsupported geometry and tessellation stages.

Run `core14-saturating-dot` for 97 narrow signedness combinations of unsigned saturating dot products including packed operands.

Run `core14-physical-matrices` for 84 physical storage buffer array cases including whole matrices, column stores and scalar strides.

Run `core14-pass-attachments` for 78 partial render areas, attachment allocations, depth initializers, sample masks and resolves.

Run `core14-multisample-fetch` for 16 single-layer and layered multisample fetches. Require all 16 to pass, including the four R32_UINT cases.

Run `core14-scalar-ssbo` for 119 randomized SSBO layouts with narrow values, matrix strides and unsized arrays, including aliased descriptor banks.

Run `core14-occlusion-clear` for 16 conservative occlusion queries spanning color or depth clears, both result widths and wait modes.

Run `core14-diff-attachments` for twelve mixed-size color framebuffer cases including 4x MSAA and untouched regions outside the render area.

Run `core14-robust-ranges` for 106 buffer and image robustness cases across vertex capture, fragment and compute, including partial descriptor ranges and RG32 storage.

Run `core14-sample-coverage` for 4x MSAA point coverage, minimum sample shading and perspective interpolation at the current sample.

Run `core14-spirv-objects` for 61 SPIR-V assembly cases including separate variables sharing a combined descriptor, storage image formats, pointer aliases and unused entry points.

Run `core14-nested-ssbo` for 35 nested and random block layouts including a two-level physical matrix array.

Run `core14-spirv-narrow` for 97 SPIR-V narrow value cases including RTZ half conversion, exhaustive vector shuffles, signed operations on unsigned inputs and private pointer initializers.

Run `core14-dot-products` for all 1,392 compute integer dot tests, including signed, unsigned, mixed, packed, saturating and non-saturating variants.

Run `core14-pass-grid` for 1,198 render pass, dynamic rendering and resolve regressions in sequence, including RGB565 and RGBA8 clear mask reuse.

Run `core14-descriptor-grid` for 800 sampler, image, descriptor and short buffer range cases, including integer cube LOD bias and depth comparison through function parameters.

Run `core14-pass-ranges` for 743 render pass, multisample and robust access cases including variable-pointer vertex writes and four RGBA32F multisample outputs.

Run `core14-spirv-layouts` for 261 SPIR-V assembly, integer operation, image parameter, empty structure and scalar-layout buffer cases.

Run `core14-wide-clears` for all 72 four-sample R32, RG32, RGB32 and RGBA32 color image clears. Require 54 passes and verify the exact unsupported transfer reason for the 18 RGB32 cases.

Run `core14-host-storage-barrier` to isolate the four compute barriers between host writes and storage image access.

Run `core14-memory-pressure` to run all 202 memory allocation cases followed by the four host-write storage image barriers. Require 200 passes and check the exact heap-size diagnostic for the six 4,000-allocation cases.

Run `core14-mod-assign` for 56 vertex and fragment integer remainder-assignment cases.

Run `core14-prior-failures` for 727 earlier failures covering image operations, descriptors, drawing and FP16 precision. The suite uses the long precision-test timeout.

Run `core14-wide-attachments` for 72 multisampled R32, RG32 and RGBA32 attachment clears across layer counts, sizes and allocation modes.

Run `core14-multiview-points` for 16 multiview point-size cases with dynamic rendering and renderpass2, including the maximum supported view count.

Run `core14-cache-data` for cache round trips, merges, incomplete reads and malformed input. Require 261 passes and check that the remaining case requires the unadvertised maintenance8 extension.

Run `core14-mixed-planes` for 40 mixed-format four-sample render passes with depth/stencil resolves, partial clears and input attachments.

Run `core14-sample-inputs` for 40 four-sample interpolation cases and seven pipeline cache robustness checks, including dynamically selected vector components and short uniform ranges.

Run `core14-cube-bias` for 160 signed and unsigned cube and cube array sampler LOD bias cases in fragment and compute stages.

Run `core14-normalized-blend` for 300 RGB10A2, RGBA8 and sRGB blend states, including distinct constant color and alpha factors.

Run `core14-host-cubes` for 16 R8 and RGBA8 host image copies on linear and optimal cube-compatible 2D arrays, including remaining layers.

Run `core14-wide-resolve` for 270 required passes on four-sample 32-bit resolves and input attachments. The other 18 cases require multisampled dynamic local read.

Run `core14-sample-depth-grid` for 49 depth, stencil and signed integer multisample passes plus 17 checks for unsupported multisampled dynamic local read.

Run `core14-vertex-outputs` for 18 single-view and multiview vertex storage writes and out-of-allocation matrix and vector member copies.

Run `core14-spirv-access` for 114 SPIR-V memory operand, pointer comparison, unreachable block and half-precision quantization cases.

Run `core14-physical-arrays` for all 117 std430 two-level physical array cases including aligned 8-bit, 16-bit and half-float accesses.

Run `core14-stencil-absent` for static and dynamic stencil state without a stencil attachment. Require 16 passes and verify both unsupported D16_UNORM_S8_UINT results.

Run `core14-rg32-inputs` for 324 multisampled RG32 input attachment cases across both render pass APIs and memory allocation modes.

Run `core14-strip-volume` for 13 restart-enabled and disabled indexed strip and fan cases and multisample resolve into a volume slice.

Run `core14-device-views` for 22 device-index view selections with vertex writes and compatible render-pass resolves of 32-bit component formats.

Run `core14-special-floats` for 150 SPIR-V decompositions, signed zero and infinity rules, geometric operations and member debug names.

Run `core14-mixed-bitcount` for 12 physical buffer bit counts on 32-bit operands with mixed result widths and 24 maintenance9 feature checks.

Run `core14-physical-random` for 1,718 physical SSBO layout passes plus seven fixed layouts exceeding the stage storage buffer limit.

Run `core14-signed-branches` for 201 signed and unsigned integer operations, atomic extrema, duplicate branch targets, debug names and paired half results.

Run `core14-physical-fields` for 436 scalar and vector physical-storage bit field inserts, signed and unsigned extracts and bit reversals.

Run `core14-special-stages` for 410 vertex, fragment and half-precision compute float-controls cases including the sign of frexp on negative zero.

Run `core14-query-discard` for occlusion queries spanning render passes with discard, sample masks and alpha coverage. Six cases require Pass. The other 26 check exact feature-dependent skips.

Run `core14-wide-inputs` for signed and unsigned R32 and RGBA32 multisampled input attachments. Require all 432 render pass cases. The 144 dynamic rendering cases require the optional multisample local read feature.

Run `core14-frag-depth` to verify conservative depth writes, forced early tests and side effects in both render pass APIs.

Run `core14-physical-unsized` for two-level unsized structure arrays in physical storage buffers.

Run `core14-nested-insert` for nested OpCompositeInsert, including undefined initial values in compute, fragment and vertex shaders.

Run `core14-physical-multi` for 48 physical storage buffer cases with multiply nested structures, including scalar arrays of block instances.

Run `core14-empty-fs` for empty and absent fragment stages and masked samples. Five cases require Pass, with three optional cases gated on tessellation and cull distance.

Run `core14-mask-pattern` for four-sample mask input and output, fixed coverage, bit counts and sample IDs at two framebuffer sizes.

Run `core14-sparse-planes` for multi-pass draws with unused color slots before a wide integer target under both render pass and dynamic rendering.

Run `core14-indexed-interpolation` for nonuniform interpolant array indexing with centroid, sample and offset interpolation.

Run `core14-depth-view` for single-view depth-only prepasses and postpasses with and without ViewIndex.

Run `core14-storage-views` for 24 storage image reads and writes with matching and mismatched shader formats. Check renderer validation independently of CTS status.

Run `core14-line-continuity` for the line strip and its barrier-synchronized image traversal. Polygon line mode requires fillModeNonSolid.

Run `core14-single-coverage` for single-sample alpha coverage and sample masks set before or after fragment buffer writes.

Run `core14-color-write` for ordered vertex writes with dynamic topology and rasterizer discard. The two extension cases require VK_EXT_color_write_enable.

Run `core14-compute-branches` for conditional branches with identical targets in compute shaders.

Run `core14-pointer-stores` for compute variable pointer reads and writes with explicit memory operands. Require all 17 cases without mutableDescriptorType.

Run `core14-vertex-discard` for vertex-only buffer writes when dynamic rasterizer discard is off.

Run `core14-source-null` for split SPIR-V source records and null-initialized pointer variables.

Run `core14-phi-order` for OpPhi across loop and switch edges. All 20 cases without long vectors require Pass.

Run `core14-shift-right` for logical and arithmetic vector shifts by 8-, 16- and 32-bit amounts across compute, vertex and fragment stages.

Run `core14-vertex-sync` for vertex image writes followed by indirect compute reads with both synchronization APIs. 84 cases require Pass and seven require maintenance9.

Run `core14-clustered-half` for clustered f16 subgroup minima and maxima on compute and graphics stages.

Run `core14-sync-transfers` for 163 image and transfer synchronization cases.

Run `core14-sync-order` for nine timeline semaphore ordering and host transfer cases.

Run `core14-border-filter` for mixed and linear border filtering with implicit and explicit gradients in graphics and compute.

Run `core14-depth-secondary` for fixed-point D24 depth bias, slope, compare and secondary command buffer depth overrides.

Run `core14-spirv-ids` for long arithmetic chains and sparse SPIR-V IDs. Require six passes and six unsupported geometry and tessellation stages.

Run `core14-border-mips` for all 216 nearest and linear 2D border combinations including trilinear filtering with different minification and magnification filters.

Run `core14-border-array` for 216 2D array border combinations with implicit LOD and explicit gradients.

Run `core14-border-volume` for 72 3D filtering cases with border addressing on one or three axes.

Run `core14-volume-transfer-filter` for 24 additional 3D border cases from the full diagnostic run.

Run `core14-address-fragment` for 17 fragment address cases with aliased descriptors in guest sets zero and three.

Run `core14-address-fragment-grid` for all 288 fragment pointer load and uvec2 conversion variants with supported address sets, single or multiple allocations and nonzero offsets.

Run `core14-unused-coverage` for transparent and opaque alpha-to-coverage with the first attachment unused.

Run `core14-unused-functions` for eight graphics shaders with unused variables and unselected vertex entry points.

Run `core14-nested-unsized` for 117 nested scalar-layout runtime arrays including three-component matrix axes with 12-byte stride.

Run `core14-sampler-aniso` for mixed filtering with anisotropy and linear border samples in unnormalized texel coordinates.

Run `core14-feedback-fuzz` for 18 transform feedback cases with interface blocks, block instances and nested arrays without a raster position.

Run `core14-plane-ints` for 24 compatible YCbCr plane alias formats, including unfilterable R16_UNORM sampled via a float texture.

Run `core14-feedback-vertex` for all 1,084 vertex transform feedback fuzz cases. Require all 386 supported cases. Check the other 698 against shaderFloat64 or the device's output component and capture byte limits.

Run `core14-block-components` for 14 component-decorated interface block cases and three uint8 list topologies.

Run `core14-anisotropic-grid` for all 128 anisotropy cases including mipmapped, base-only and single-level images.

Run `core14-image-write-width` for 100 storage image writes from scalar and vector operands across normalized, float and integer formats.

Run `core14-attachment-order` for six passing attachment feedback cases with barriers and two unsupported 4-sample integer or stencil cases. Require the sample count check in the pinned CTS.

Run `core14-resolve-volume` for eight passing command and render-pass resolves to volume slices. Two mip-7 cases require a 4096-wide volume.

Run `core14-multiple-compute` to check both compute entries in a mixed-stage module after WGSL identifier disambiguation.

Run `core14-cross-interface` for per-member interpolation at a block location and actual storage image view formats in vertex and fragment shaders. Require five passes and check the three unsupported geometry and tessellation reasons.

Run `core14-scalar-sixteen` for the 100 random 16-bit scalar SSBO layouts including unused descriptor arrays of runtime-sized blocks.

Run `core14-broadcast-narrow` for 96 singleton compute subgroup broadcasts with 8-bit and 16-bit signed and unsigned operands, including required subgroup size one.

Run `core14-unnormal-grid` for all 120 unnormalized filtering cases. Check 63 passes and the precise limits for cubic filtering, unsupported packed formats and stencil compute rendering.

Run `core14-ordered-mrt` to verify vertex and descriptor bindings survive independent multisample color passes. Four attachments pass at both sample counts and eight exceed the feedback limit.

Run `core14-swapchain-alias` for exclusive and concurrent headless swapchain image creation via the KHR alias of the core bind-memory commands.

Run `core14-ubo-narrow-tail` for random narrow uniform blocks, two-byte signed scalars and six-byte half vectors across graphics and compute stages.

Run `core14-snorm-depth` for storage reads with depth and unknown SPIR-V image depth operands in both vertex and fragment stages.

Run `core14-short-products` for signed and unsigned extended products at 8 and 16 bits plus signed conversion and arithmetic shifts of negative specialization constants.

Run `core14-arithmetic-narrow` for all 672 signed and unsigned 8-bit and 16-bit singleton compute subgroup reductions and inclusive and exclusive scans.

Run `core14-feedback-basic` for 75 captures including separate components sharing a location, gaps between fields and 64 output components.

Run `core14-ubo-instances` for 19 uniform block cases, including unused descriptor arrays with a packed matrix stride and narrow scalar and half-vector ranges.

Run `core14-feedback-resume` for 109 transform feedback cases spanning resume counters, point sizes and primitive winding, including non-indexed strips and fans.

Run `core14-matrix-inverse` for all four GLSL inverse precision cases, including the WGSL helper functions emitted after the entry points.

Run `core14-fuzz-control` to exercise 35 GraphicsFuzz shaders covering loop exits, switch fallthrough, local pointer copies, dead accesses and runtime arithmetic. All 35 must pass.

Run `core14-mutable-draw` for 70 multisampled mutable view resolves and eight signed/unsigned sampled view copies. Require all 78 to pass.

Run `core14-mutable-views` for mutable color views and multisampled integer resolves. Require 74 passes and verify 88 sample-count exclusions and 15 VK_KHR_extended_flags exclusions.

Run `core14-graphicsfuzz` for the full 757-case GraphicsFuzz group. Require every case to pass, including nested switch exits, helper invocation termination and nonuniform loop conditions around workgroup barriers.

Run `core14-reinterpolation` for both centroid and current-sample interpolation on a varying also read with the corresponding interpolation qualifier.

Run `core14-assembly-layout` for five SPIR-V tests covering decoration groups, HLSL counter and semantic metadata, and unaligned storage-array indexing.

Run `core14-driver-properties` to validate all five guest driver fields. The private v86 1.4 candidate targets CTS 1.4.7.1. Keep this ICD unpublished until all fractions of the same build pass. The property test alone does not establish conformance.

Run `core14-ubo-final-layout` for 12 signed 16-bit scalar UBO reads across instance arrays and std430 blocks in vertex, fragment and combined stages.

Run `core14-projected-mip` for all 12 projected 2D fragment mipmap cases. The helper-lane workaround splits single-instance indexed triangle lists up to 4096 triangles when safe, with no change to verification tolerances.

Run `core14-ldexp-half` to verify signed 16-bit exponents for scalar, vec2 and vec4 half-precision ldexp.

Run `core14-deferred-swapchain` to verify deferred binding across headless swapchains. FIFO and mailbox must pass. Verify the exact present-mode rejection for the five other modes.

Run `core14-ubo-cross-stage` for four randomized 16-bit UBO layouts. A shared descriptor that needs read-only storage in one stage uses it in both stages.

Run `core14-ubo-shared-narrow` for all 100 randomized 16-bit scalar, vector, basic array and basic instance array graphics UBO layouts.

Run `core14-mapping-image` for implicit unmap with both map entry points and 32 RGBA16_UINT and RGBA32_UINT linear image clear/readback cases.

Run `core14-shadow-replacement` for D32_SFLOAT opaque white border replacement before the nearest depth comparison. The entire 32 × 32 framebuffer must be opaque black.

Run `core14-xfb-restart` for indexed transform feedback across strip and list draws. Check the captured positions and the 240-byte counter in all four dynamic and static restart and topology combinations.

Run `core14-plane-views` for direct image views of mutable two- and three-plane 4:2:0 images. All 24 compute and fragment cases must preserve compatible R8, RG8 and R16 texel bits.

Run `core14-unbound-clears2` for the 32 RenderPass2 counterparts of the unused attachment clears. Check for attachment state mismatches in the renderer log even if all CTS images pass.

Run `core14-helper-vote` for six GLSL helper tests and 30 singleton subgroup votes. The fragment entry block computes derivatives before reading helper status. Check pipeline creation as well as the CTS result.

Run `core14-mutable-array` for all 504 supported 2D array draw and resolve cases. Each subpass creates one layer view. Include both mutable color and mutable resolve variants.

Run `core14-sampler-param` for the Amber fragment test that passes a combined sampled image to a helper by value. The Rust regression also checks forwarding and two separate sampling blocks.

Run `core14-independent-sets` for all 20 monolithic vertex and fragment combinations in the randomized independent descriptor set group. Case 5 needs storage packing in the captured vertex stage for both IO buffer placements.

Run `core14-no-contraction` for nine SPIR-V NoContraction cases in compute, vertex and fragment shaders and two signed and unsigned 16-bit compute pointer indices. Verify that a precise product is rounded before the add.

Run `core14-ubo-nested16` for all 25 randomized nested 16-bit UBO layouts. Case 18 shares a standalone block type with a padded array element. Check that the binding covers the emitted WGSL size and the image is white.

Run `core14-unbound-clears` for 32 unused attachment clear combinations with and without a bound depth/stencil view. Run `core14-uniform-id` for five SPIR-V 1.4 uniformity annotations in partially active, subgroup and workgroup control flow.

Run `core14-helper-barriers` to check singleton subgroup barriers with helper invocations. Verify all nine framebuffer and graphics cases and zero renderer errors, including errors in pipelines whose CTS result passes.

Run `core14-stencil-cubes` for stencil aspect sampling through integer cube face arrays. Require the fragment paths for D24S8, D32S8 and S8. Check the exact CTS compute renderer limitation for the other three cases.

Use `core14-pointer-layout` for the 27 compute and graphics cases covering undefined values, pointer differences in workgroup and storage memory, and signed and unsigned structure indices. For an independent diagnostic run, set `GPU_VENUS_BUILD_DIR=build/venus-p3/diagnostic` for both `node tools/build_glbridge.mjs` and the candidate guest runner. This keeps the default renderer and translator available to later fractions of an ongoing run.

Run `core14-index-access` with `GPU_VENUS_YCBCR_SNAPSHOT=1` for both direct and indirect pipeline robustness draws and a pending timeline restore. The suite checks the exact feature or extension diagnostic for 51 optional cases. The browser transfer suite checks partial and fully out-of-range 8-, 16- and 32-bit bindings by pixel readback.

Run `core14-volatile-atomic` for seven volatile storage-buffer atomics, including compare-exchange and increment/decrement. Keep the queue-family atomic operations without introducing acquire or release semantics.

Run `core14-half-vector` for 16 four-component math cases and `core14-half-products` for 18 square and rectangular component-wise matrix products and outer products. Both use f32 storage for half results. Allow time for the guest CPU reference calculations, especially refraction.

Run `core14-precision-convert` for 37 scalar/vector conversions with explicit array strides and integer range boundaries. The other three cases each require 66,288 compute workgroups on one axis, exceeding the 65,535 limit.

Run `core14-half-math` and `core14-half-struct` for 16 scalar math and 16 scalar/vector struct-return precision cases across f16 and f32 storage. Chrome validates the shape-changing bitcasts used for the 32-bit storage path. The standalone Naga parser rejects the unpack helper’s vector accessor.

Run `core14-bitfield-extract` for 24 signed scalar and vector extraction cases, including zero widths. Run `core14-atan2` for eight scalar and vector precision cases plus two optional five-component cases requiring longVector.

Run `core14-early-fragment` for 12 depth and stencil cases covering atomic side effects, terminal discard and missing attachments. Single-sample triangle lists use a visibility mask per primitive before replaying early-tested atomic writes.

Run `core14-atomic-reference` for 48 storage, buffer reference and
workgroup cases. `core14-graphics-atomics` checks 64 vertex and fragment
operations using storage buffers and physical addresses.

Run `core14-component-io` for 68 vertex, interstage and fragment
component layouts, including array writes. `core14-extended-integer`
requires 72 passes and checks the reason for 24 geometry shader skips.

The 1.4 profile requires `rg11b10ufloat-renderable`. Run
`core14-output-location` for 30 output array and location tests,
`core14-packed-float-attachments` for 36 clears and 100 blend states
and `core14-dynamic-viewport` for viewport and scissor changes.

Run `core14-sample-regression` to exercise all 118 cases from
`large-points-wide`, `core14-float-msaa`, `core14-linear-interpolation`,
`core14-implicit-sample`, `core14-binding-stages` and `core14-compute-basic`
in one guest. The translation flags reserve bits 24 to 30 for the point
coordinate location plus one, including the reflection placeholder at 95.
Bit 31 selects the split RG32 target.

Run `core14-compute-basic` for 12 cases covering barriers, a zero-length
runtime array, half classification, NaN clamping and dispatch state.

Run `core14-binding-stages` for three shared graphics/compute bindings
with a viewport larger than the attachment. `core14-implicit-sample`
checks 39 sample shading triggers. `core14-linear-interpolation` checks
24 explicit offset and sample reads at 1x and 4x on linear inputs.

Run `core14-draw-interfaces` for explicit member interpolation and extreme
depth bias. `core14-viewport-extent` checks 72 large and offscreen viewports.
`core14-triangle-fan` includes 48 direct, indexed and indirect fan draws.
`core14-instanced-fan` checks indexed indirect draws with and without
maintenance5. Both must pass. The dynamic vertex input variants require
the exact CTS reason for the missing optional feature.
The indirect path reads batches in submission order and requires a render
pass that can be split without active precise queries or transform feedback.

Run `core14-float-msaa` to check the 2D optimal format queries and
four-sample clears of RG32Float and RGBA32Float. The browser transfer
test checks both formats with a sample mask and a value above 65504.

Run `core14-packed-uint-clears` for 54 RGB10A2Uint clears on images,
framebuffers and cube layers. The reference includes a blue value of 716 to expose clamping
to eight bits, including in four-sample passes.

Use `core14-format-clears` with `LINUX_GPU_TIMEOUT=2400000` for 130
clear operations on 1D, 2D and 3D textures, including dedicated allocations.
The guest timeout is 1,800 seconds. The browser transfer test also checks
the raw signed normalized bytes in adjacent layers after a partial clear.

Run `core14-layered-clears` for 40 attachment clears, including layered
framebuffers and four-sample R32Float resolves. The 20 cases in
`core14-fragment-signedness` exercise fragment output and target types
on supported attachments. Use `core14-mutable-views` to verify packed
1D and 2D B10G11R11 images sampled as RG16Float. The complete mustpass retains
the combinations that require unsupported attachments or sample counts.

Run `core14-color-msaa-copy` for 86 four-sample resolve cases, including
copies of individual layers, opposite corners and multiple regions before
resolve. The guest timeout is 600 seconds for this suite.
Use `core14-depth-stencil-msaa-copy` for 72 four-sample copies across
the core, copy_commands2 and dedicated allocation groups. It checks whole
and partial regions, individual depth and stencil aspects and array layers.
The `core14-d24-image-copy` and `core14-shared-exponent-copy` suites
check bit-exact transfers of 24-bit depth and RGB9E5. Run
`core14-transfer-queue-image-copy` to repeat those 104 tests on the
transfer queue. The VX transfer browser test checks that two distinct
encodings of red survive a copy, sample identically and clear correctly.

For the complete headless mustpass run set `GPU_VENUS_CTS_SUITE=full` and
`GPU_VENUS_CTS_TAR` to the pinned CTS binary package. Put its original
`source.tar.gz` beside it or pass `GPU_VENUS_CTS_SOURCE_TAR`. The runner
verifies the archive and executable digests, mounts the 196 upstream case
lists read-only and starts deqp-vk with the original master list. It streams
the QPA to `vk-default.qpa.gz` via a second serial port. The full run continues
past case failures. Set `GPU_VENUS_CTS_FAIL_FAST=1` for first-failure diagnosis.
Successful completion requires a closed QPA, the matching 3,215,124 case IDs,
and a Pass for the candidate's required feature, shader, format and synchronization cases. The runner
groups NotSupported results by CTS source location in
`vk-default-not-supported.json`. Review these against the advertised features
using the individual reasons preserved in the QPA. A successful full run restores a snapshot in the same boot and checks the guest device identity, timeline, image bytes and configuration digest.

To use the upstream parallel fractions, set the same guest, renderer and CTS environment, choose a fresh `GPU_OUT`, and run
`node tests/x64/venus_parallel_cts.mjs 2`. The workers run the original master and its 23 mandatory information cases.
For a longer run, use `node tests/x64/venus_parallel_cts.mjs 16 3` to schedule 16 official fractions with at most three guests at once.
The second argument controls concurrency independently of the fraction count. For example, use `16 5` for five simultaneous guests if memory and GPU throughput allow.
Shared-media workers exclusively create their fraction's `baseline.json` to prevent duplicate assignments from destroying results. A collision reports `EEXIST`. Wait for all original and additional workers before resuming.
After the supervisor and its workers have exited, set `GPU_VENUS_CTS_RESUME=1` and repeat the same command with the same output directory, runtime, device and configuration.
Workers mount a single read-only ISO per launch. Creating additional hard links to a mounted image changes its ctime and invalidates disk snapshots. With `GPU_VENUS_CTS_TAR` set, `node --test tests/x64/venus_baseline.test.mjs` checks that starting the next worker preserves the first mount’s identity.
The supervisor keeps completed, passing fractions with a hashed `vk-default-required.txt` candidate list. Missing or modified lists cause the supervisor to archive and rerun the affected fractions. The merge checks both the list digest and the exact IDs of required passes. It archives each unfinished or failed attempt in a separate directory and runs that fraction from the beginning.
Use a fresh output directory after any runtime or configuration change.
The combined report in `full.json` checks the exact case IDs including repeated information cases, the required candidate passes,
guest disk and runtime hashes, renderer configuration, and a successful snapshot in each fraction.
After a successful merge, run `python3 tests/acceptance/venus/audit_qpa.py "$GPU_OUT"`.
It independently checks the compressed QPA case order, session boundaries,
reported counts and repeated cases. Review `qpa-audit.json` for the count and
first case of every distinct NotSupported explanation, including extensions
reported at the same source line. The audit does not decide feature eligibility.

For a guest capture from the same configuration, generate `inventory.json`
in the baseline directory using the inventory command above. Then run
`python3 -B tests/acceptance/venus/review_support.py "$GPU_OUT" "$BASELINE_DIR"`.
The tool checks the baseline and vulkaninfo hashes, matches the configuration,
and joins explicit extension, feature and format reasons to guest observations
in `support-review.json`. A reported extension or format bit can still have
usage restrictions. Review the flagged entries and contextual reasons against
the test's exact prerequisites. These categories never change case statuses.

`gather-offsets` uses a dedicated compute family to test runtime offsets
and four constant offsets on 2D and array color and depth views.
`subgroup-clustered` checks reductions with the reported one-invocation subgroup.

The browser descriptor test dispatches with independent image and sampler
indices, dynamically selects uniform and storage buffers, checks storage
buffer lengths and atomic counts, and reads back two storage images. Its
18-element uniform buffer array at binding 127 exercises compact mapping
and packing when the array exceeds the stage's native UBO limit.
The same browser test packs fixed and runtime SSBO arrays and an R32_UINT
uniform texel array at binding 127 on an eight-binding device. Two dispatches
check atomic writeback, rebinding with different runtime lengths, empty
tails and out-of-range reads. The graphics probe checks the lengths of 12
fragment descriptors against integer pixels, then checks atomic writeback
between two draws and the final descriptor contents. Shared push constants
are copied to separate vertex and fragment banks. The vertex shader also
reads a disjoint range of the same memory the fragment shader writes. The
compute case rebinds two identical storage views to separate ranges while
keeping their lengths. Mixed integer and float views share a partially
overlapping range and retain distinct runtime array lengths with either
four or twelve SSBO bindings.
The fragment probe checks identical writable aliases and partial overlaps
between differently typed views. The compute probe combines those views
with a storage image. The fragment probe also reads an overlapping UBO
structure after a write to its SSBO alias and uses push constants from the
same WebGPU bank. The compute probe checks both uniform texel reads and
storage texel atomics against an overlapping SSBO, with each view retaining
its bound length. Two draws check vertex reads before overlapping fragment
writes, including a Vulkan descriptor named by both stages.
The ordered copy path is limited to vertex shaders with ordinary loads
and a render pass that can be suspended.

`VKTEST_ONLY=stage-memory-order` opts a Vulkan 1.3 guest into the prototype
for device-scope vertex release and fragment acquire on shared SSBO data.
The renderer finishes vertex execution in a compute pass before rasterizing
the captured triangle vertices. The guest checks both the fragment pixels
and SSBO payload for two draws. `VKTEST_ONLY=stage-memory-order-indexed` also
checks 16- and 32-bit indices, a negative base vertex, a vertex buffer and
overlapping SSBO views with distinct descriptor ranges. It covers release
and acquire as atomic semantics and as memory barriers around relaxed
read-modify-write operations. The browser repeats the indexed test with an
8-bit index buffer. The indexed guest fixture uses a triangle list and
a render pass that can be suspended. Offline tests also exercise line
strips, triangle strips and fans, with shared vertex records and segment
boundaries at restart markers. Vertex capture and fragment replay relocate
wide descriptor array slots independently. The shader test checks binding
127 element 17 in both stages. These tests do not verify GPU ordering or
depth/stencil output.
`VKTEST_ONLY=stage-memory-order-reverse` submits both triangles in one Vulkan
draw. The first triangle's fragment releases an SSBO payload. Venus
rasterizes it before capturing the second triangle's vertex shader, which
acquires the payload. lavapipe may read the initial flag because Vulkan
does not require that execution order. The reverse path uses a bounded
primitive-by-primitive schedule and preserves first-vertex provoking.
All three cases can opt in with `GPU_VENUS_P3_COMBINED=1`.
`VKTEST_ONLY=ordered-cas` uses one bounded serial compute dispatch to check
device-scope strong compare-exchange. The producer succeeds with acquire-release
semantics. Three consumers use acquire semantics on comparison failure and
each reads the payload after observing the producer's flag. The SSBO has a
nested structure and a vector array with an eight-byte stride. The fixture
also checks a signed atomic minimum and an eight-byte `OpCopyMemory` with
device-scoped availability and visibility. The guest uses Vulkan 1.3.
`VKTEST_ONLY=workgroup-memory-order` runs four virtual workgroups with four
lanes each in one physical WebGPU workgroup. It exercises a device-scope
release fence in the entry block, verifies shared memory and SSBO reads after a
device-scope control barrier, and checks relaxed atomic observations of earlier
virtual workgroups. Release stores and acquire loads after a branch join
exchange 16 payloads between lanes. `VKTEST_ONLY=divergent-memory-order` uses a
2×2 dispatch of 2×2 workgroups and exchanges both shared and storage payloads.
It runs each lane to completion in workgroup order. Divergent ordered accesses
combined with converged workgroup barriers use `VKTEST_ONLY=mixed-memory-order`.
The renderer splits the shader body at workgroup rendezvous points and
restores per-lane state, including live SSA values. The mixed fixture has
two unconditional barriers and one inside a workgroup-uniform branch taken
by half the workgroups. Sixteen lanes overwrite the original input after
loading it. The test checks every output word, including the first lane's
read of the last lane's write. The offline device-scope tests check indexed R32UI compare-exchange
in vertex capture and fragment shaders. A conditional store takes the
evaluated index as an argument. Bounded loops can switch on a known
32-bit value when all edges pass the termination check. An additional
back edge must fail translation.

The offline replay test also covers
a workgroup-uniform 32-bit switch with five barriers and a live selector.
The Metal probe uses three workgroups to exercise a nonempty fallthrough,
direct entry into its suffix and the default exit. It checks four atomic
increments and both neighbor sums, yielding `[0, 4, 65, 4660]`. A lane-varying
selector must fail translation. Loops containing barriers and early exits
in split switch arms remain outside this path.

To regenerate this SSA regression, compile `device-mixed-memory.comp` with
`glslang -V --target-env vulkan1.2`, then use `spirv-opt --ssa-rewrite
--eliminate-local-single-block --redundancy-elimination
--eliminate-dead-code-aggressive --strip-debug` on the intermediate binary.
Validate the checked-in SPIR-V with `spirv-val --target-env vulkan1.2`.

`VKTEST_ONLY=image-memory-alias` binds two identical optimal images at the
same memory offset and a third at a separate offset. It checks transfer
visibility, a copy between disjoint regions of the shared mip and readback
after the first handle is destroyed. The snapshot case also reads an alias
after restoring its pending transfer. The device test additionally
saves and restores a batched binding of three color handles with differing
transfer, sampling and attachment usage. Its mock renderer checks that one
shared texture and one independent storage texture are read back, and that
a new handle bound after restore joins the original group. A separate ring
test compares reordered view-format and queue-family lists and checks that
different view sets and storage mirror modes stay isolated. Descriptor
mapping tests cover an independent vertex read spanning two fragment writes
as well as disjoint index, vertex and descriptor ranges in one allocation.
`VKTEST_ONLY=bc-textures` uploads BC1, BC2 and BC3 blocks through one optimal
image and samples them through its alias. The YCbCr snapshot restores an
optimal alias using concurrent queue-family sharing and copies storage-format
clears through separate handles. The host-copy scenario uses host upload, GPU
readback and a host copy between disjoint rectangles of one aliased mip.
The snapshot also binds both optimal YCbCr planes at nonzero offsets in separate
allocations. It writes and reads through compatible R8 and RG8 aliases and the
multi-planar image, including after one of the single-plane handles is destroyed.

`VKTEST_ONLY=stage-memory-order-indirect` uploads the indirect parameters with
`vkCmdUpdateBuffer`. It checks indexed vertex-to-fragment communication with a
negative vertex offset and fragment-to-vertex communication between two
primitives of one indirect draw. The renderer reads the arguments in GPU
submission order before replaying the bounded ordered draw.
`stage-memory-order-bidirectional` uses independent word offsets in the same
SSBO to publish data in both directions. `stage-memory-order-serial` exercises
an overlapping flag in both stages, device-scoped acquire-release ticket
allocation and compare-exchange. It checks the publication in both directions for point, line and triangle
lists, with 4, 8 and 10 unique tickets respectively. This fallback
executes up to 64 vertex invocations in order per compute pass. The
single-pixel fallback reuses the captured vertex records and allows 4096 pixel passes
with persistent attachments.

With the 1.4 configuration, `core14-stage-memory` and `core14-stage-image`
each check eight upstream message-passing and write-after-read cases on the
vertex and fragment stages. One list uses SSBO payloads, the other uses
device-local storage image payloads. Both use an SSBO guard. The guest performs
200 draws per case. `core14-stage-image-atomics` adds 16 upstream cases with
device-local atomic image guards. For R32I/R32UI, recording runs only one
shader invocation at a time between barriers and retains the old texel for
a read-modify-write. Attachmentless draws record the
actual covered samples and their interpolated inputs, then replay each
invocation once with fresh private state. `stage-memory-order-coverage` checks
234 covered fragments from two overlapping instances, flat and linear inputs,
facing, and untouched scissor margins. `stage-memory-order-coverage-shared`
counts 12 vertex invocations for the list and eight for the strip. A supported
single-color output returns through a second raster pass with its original
blend factors and write mask. `stage-memory-order-coverage-large` checks 1,014
vertex and fragment tickets in one draw across 130 instances. The triangle regression adds both overlapping
outputs to a nonzero clear color and preserves the masked green channel.

The offline replay tests cover 4x pixel-rate and sample-rate shading with
early tests enabled and disabled. The browser case `p3.stage-memory-order`
also checks the vertex release and fragment acquire through an MSAA resolve.
Its blue channel must average the four per-sample values to three. Captured
vertex and replayed fragment stages pack excess uniform bindings separately
and copy the current ranges before executing. A graphics loop with a fixed
SSA limit loaded before entry can use a strict unit-step comparison. Graphics replay cannot resume a spin wait across stages.

Serial compute can yield from pre-test and post-test atomic polls and
failed lock acquisitions when the prefix can be repeated safely. Each sweep
skips completed invocations. A stalled sweep fails the submission. The
instruction budget caps a direct dispatch at 256 virtual invocations or
fewer. A single poll can guard independent stores and unused-result
atomics in its immediate preheader. The probe checks that the consumer's
increment executes exactly once across retries, yielding `[1, 41, 37, 4660]`.
Workgroup state and dependencies on the skipped atomic result remain unsupported. The browser test also exercises a waiting consumer and
three producers over three overlapping storage views. Readback must be
`[1, 40, 37, 4660]`, including the untouched read-only tail.

Ordered compute, vertex capture and fragment replay share overlapping
word-aligned views in a temporary storage buffer per stage. Bounds remain
descriptor-relative. Pointer comparisons and differences use the packed
byte address. Only writable intervals are copied back. The Node tests
validate emitted WGSL and simulate copies and status readback. They do
not establish GPU scheduling or memory visibility.

On the 1.4 candidate, transfer-only optimal aliases of R8_UNORM, RGBA8_UNORM
and R32_UINT use a private packed mip/layer layout in the allocation. A
compatible sampled or attachment alias switches the group to texture backing.
The transfer tests use a mock command receiver and do not verify GPU execution.

The `ycbcr` list includes upstream optimal two- and three-plane disjoint
sampling, exact-format plane views and independently bound R8/RG8 plane
aliases, on the graphics and compute-only queues. Use the same
`GPU_VENUS_P3_COMBINED=1` and `GPU_VENUS_ICD_LIBRARY` for the CTS list,
host-copy, version preflight and snapshot. `GPU_VENUS_YCBCR_SNAPSHOT=1`
honors `VKTEST_API`, checks the restored Venus identity, and verifies the
pending transfer and both planes after the timeline resumes. With the combined
profile, selecting `VKTEST_ONLY`, `GPU_VENUS_CTS_TAR`,
`GPU_VENUS_HOST_IMAGE_COPY=1` and `GPU_VENUS_YCBCR_SNAPSHOT=1` together runs
the selected guest cases, host copies, pinned CTS list and snapshot in one
boot. The host-copy test requests the selected API and uses the promoted
command names when requesting Vulkan 1.4. A CTS run with `VKTEST_API=1.4`
first creates a guest device for that API and submits a checked buffer copy.
It starts the CTS executable only after the physical-device and feature checks
and the copy succeed. Each of the four memory-model CTS cases submits 50
dispatches four times per queue. The runner checks the count against the
guest's reported graphics/compute and compute-only queue families.

Apply [the host-copy patch](../../../tools/venus_host_copy_padding.patch) to
Mesa 26.1.6 before building the Alpine Venus ICD. Pass the built
`libvulkan_virtio.so` as `GPU_VENUS_ICD_LIBRARY` to load it from temporary
guest media. With `GPU_VENUS_HOST_IMAGE_COPY=1`, the runner checks all 88
padding bytes and the texels using the regular host-copy entry points. The
patched ICD requests a tightly packed reply and writes the addressed rows to
the caller's pitched buffer. It calculates texel sizes from the selected image
plane and preserves the renderer's 64-bit host-transfer feature bit when Mesa
filters YCbCr format properties. `VKTEST_ONLY=host-image-copy-formats` checks
odd row pitches, BC block edges, a 3D subvolume, NV12 planes and a transfer
larger than the renderer's readback region. Run the upstream host-copy cases
with `GPU_VENUS_CTS_SUITE=core14-host-image-copy-formats`.
`VKTEST_ONLY=mutable-image-alias` binds two cube-compatible mutable images
at the same offset. It checks an sRGB view of one mip and array layer,
with raw readback through the other handle and checks on adjacent subresources.
`VKTEST_ONLY=multisample-image-alias` uses an explicit view format list on
two-layer 4× multisampled images. It resolves both layers through the second
handle and checks that a third image at a separate offset keeps its contents.

`VKTEST_ONLY=linear-memory-alias` shares one allocation among a buffer,
a linear RGBA8 image and a linear R8 image with a different row pitch.
It checks buffer writes through the image, image clears through the other
format, unaligned partial copies and padding. `VKTEST_ONLY=linear-uint-alias`
runs the same check with RGBA8_UINT and an integer clear on the 1.4 profile.
`VKTEST_ONLY=linear-subresource-alias`
extends the check to overlapping mip and array-layer layouts, pitched buffer
uploads across layers, and copies within the allocation. Linear transfer
commands use the allocation's bytes directly. The snapshot verifies a
pending read of mip 1 and array layer 1 from a preserved buffer allocation.
It also verifies both planes of a linear YCbCr image bound at a nonzero
buffer offset, writes chroma through the buffer, checks luma row padding,
and copies the luma plane into a separate single-plane linear image.

`GPU_VENUS_DESCRIPTOR_PRESSURE=2 GPU_VENUS_CORE13=1` checks the aggregate
layout limits against Venus and lavapipe, then runs the seven-set pressure
test. Descriptors with zero stage visibility exercise the aggregate counts.
The shader accesses 15 UBOs of 32 KiB and eight writable runtime SSBOs. The
UBOs and push constants exceed the host uniform bank limit, so the renderer
packs one runtime SSBO into a storage bank. The guest compares all 32 storage
words after both dispatches. The `p3.descriptor-indexing` browser test also
packs writable bindings during a 4× MSAA pass. It checks writeback between
draws, partial color resolve, and native and precise occlusion queries that
stay open across physical pass boundaries. `VKTEST_ONLY=suspended-resolve`
checks the Venus dynamic-rendering suspend and resume path with a partial
resolve region. Identical typed compute views can share one
bank range. The raw compute path also supports partial word-aligned overlaps
and checks each view against its own range.
The narrow-vector browser test checks packed signed 8-bit and 16-bit additions,
multiplications, negation, bitwise operations, shifts and signed modulo. Its
fragment case checks wraparound, signed and unsigned shifts, and writes from
two fragments to adjacent fields in the same SSBO word. Readback verifies a
runtime byte array, preservation of the untouched bytes, and bitcasts between
four byte lanes, two halfwords and a 32-bit word. It also loads a whole
structure from a std140 array and checks the 8-bit and 16-bit scalar offsets
in both that UBO and a push constant block. Compute checks scalar-layout
push arrays directly and in a bank. Independently bound one- and three-byte
SSBO views exercise bounds without descriptor pressure. Two compute workgroups
also copy whole structures with a six-byte stride and verify adjacent fields
and padding. A separate copy in the same browser test checks a scalar-layout
structure with 8- and 16-bit fields and an array of row-major matrices in
push constants. The SSBO stores them in column-major order and preserves
the padding bytes. Two additional copies use dynamic column and element
indices and check both row-major and column-major destinations. The
vertex-to-fragment interface passes a signed 16-bit vector.

```sh
node tests/glbridge/gl_multipass_browser_runner.js 'venus_p1_browser_test.html?case=p3.descriptor-indexing&adapter=metal'
node tests/glbridge/gl_multipass_browser_runner.js 'venus_p1_browser_test.html?case=p3.bresenham-restart&adapter=metal'
node tests/glbridge/gl_multipass_browser_runner.js 'venus_p1_browser_test.html?case=p3.float-arithmetic&adapter=metal'
node tests/glbridge/gl_multipass_browser_runner.js 'venus_p1_browser_test.html?case=p3.narrow-vectors&adapter=metal'
node tests/glbridge/gl_multipass_browser_runner.js 'venus_p1_browser_test.html?case=p3.variable-pointers&adapter=metal'
node tests/glbridge/gl_multipass_browser_runner.js 'venus_p1_browser_test.html?case=p3.gpu-timestamps&adapter=metal'
(
    unset GPU_VENUS_CTS_TAR
    GPU_VENUS_YCBCR_SNAPSHOT=1 GPU_OUT=build/venus-p3/ycbcr-snapshot node tests/x64/linux_gpu.mjs
)
```

The browser line test checks identical pixel coverage with the restart index
at the start, middle and end of 8-, 16- and 32-bit indexed strips. The floating
point test compares 2,640 results per precision with CPU bit patterns and runs
f16 when the adapter supports it. The narrow vector test checks packed 8- and
16-bit wraparound and sign extension. The storage pointer test checks a negative
offset encoded as unsigned, branch writes and the merged pointer. For a browser test on SwiftShader, set
`GL_SWIFTSHADER=1` and use `adapter=swiftshader`. The VM snapshot test saves a Vulkan 1.3 guest
with a pending transfer, then checks its result, timeline and rejection
under a different capability profile. With the combined profile on a
tier-2 device, the same restore also checks R8 and R16 SNORM clear bytes.

## 3DMark06 DXVK GT1

The installed Alpine image supplies Wine 11 WoW64, DXVK 2.4 x32 and Weston.
3DMark06 1.2.0 needs the x86 OpenAL runtime and Microsoft D3DX9 shader
compiler from the XP test disk. Wine's builtin D3DX9 fails on the shader
function modifiers used by Return to Proxycon. The guest checks the runtime
and benchmark executable digests. Both disk images use in-memory writes, and
the FAT partition is mounted read-only. The commands need `7zz`, `bsdtar`,
`i686-w64-mingw32-gcc`, Python 3 and the Chrome renderer.

```sh
runtime=$(mktemp -d)
7zz x -o"$runtime" ../retro-gaming-site/windowsxp/windowsxp_multidisk_C_4G.img \
    WINDOWS/system32/OpenAL32.dll WINDOWS/system32/wrap_oal.dll WINDOWS/system32/d3dx9_28.dll
bsdtar --format ustar --no-xattrs --no-mac-metadata -cf "$runtime/runtime.tar" \
    -C "$runtime/WINDOWS/system32" OpenAL32.dll wrap_oal.dll d3dx9_28.dll
GPU_ADAPTER=virtio_gpu GPU_LEVEL=venus GPU_SCENARIO=venus GPU_RENDERER=chrome \
    GPU_SYSTEM_DISK=../retro-gaming-site/linux/alpine-virt-3.24-x86_64.img \
    GPU_VENUS_DXVK_CANDIDATE=1 \
    GPU_VENUS_DXVK_DISK=../retro-gaming-site/game/3dmark06.img \
    GPU_VENUS_DXVK_RUNTIME_TAR="$runtime/runtime.tar" GPU_OUT=build/venus-p2/dxvk \
    node tests/x64/linux_gpu.mjs
```

The runner selects Return to Proxycon and saves the result through the
original Advanced Edition UI at 1280×1024, with no antialiasing and Optimal
filtering. It records the Wine loader trace, Weston log, DXVK device log,
Chrome WebGPU device information and guest scanouts. It checks the original
`.3dr` for successful Return to Proxycon completion and positive FPS. A
successful Venus run is recorded as `needs-scene-review` until the captured
images have been checked against the actual scene. Desktop and error dialog
captures use `dxvk-startup.png` and `failure.png`.

After inspecting at least two scene frames, record the images and the visible
scene details in `scene-review.json`. The review command verifies each image
against the capture, the benchmark result digest and the Venus run manifest.

```sh
node tests/acceptance/venus/dxvk_scene_review.mjs build/venus-p2/dxvk \
    'Describe the visible Return to Proxycon geometry, textures and lighting' \
    dxvk-frame-04.png dxvk-frame-08.png
node tests/acceptance/venus/dxvk_scene_review.mjs --verify build/venus-p2/dxvk
```

For a software Vulkan control with the same guest, Wine, DLLs and benchmark
settings, replace `GPU_VENUS_DXVK_CANDIDATE=1` with
`GPU_VENUS_DXVK_ICD=lavapipe` and choose a separate `GPU_OUT`.
The public key activates Advanced Edition. The bundled
`Help/html/3dmarkusage.htm` documents `-gt1` as a Professional Edition switch.
[UL legacy key](https://benchmarks.ul.com/legacy-benchmarks)

## P4 Linux release checks

The release combination uses the runtime from commit `bc4b0ca70` and the
Mesa patches described under P3. The Linux section of the pinned
`external/vulkancts/README.md` requires vk-default with image and shader
source logging disabled. It specifies no additional base seeds. The default
in `framework/common/tcuCommandLine.cpp` is 0. The guest selects only the
Venus manifest via `VK_DRIVER_FILES` and clears `MESA_VK_VERSION_OVERRIDE`.
The loader reports no implicit layers. The per-fraction command in /tmp/cts
uses I from 0 to 15.

```sh
LD_LIBRARY_PATH=/tmp/cts/lib ./deqp-vk \
  --deqp-caselist-file=/mnt/cts-lists/vk-default.txt \
  --deqp-log-images=disable --deqp-log-shader-sources=disable \
  --deqp-fraction="$I,16" \
  --deqp-fraction-mandatory-caselist-file=/mnt/cts-lists/vk-fraction-mandatory-tests.txt \
  --deqp-log-flush=disable --deqp-log-filename=/dev/ttyS1
```

The [P4 record](p4-progress.json) reuses the completed P3 run. The QPA audit
now also groups WSI by platform. The verifier checks all 16 original QPA
digests, renderer identities, ICD and configuration, every distinct rejection
reason and count, and all required passes. See [the disposition of optional
cases](p3-support-review.json). Headless exclusions include unsupported
present modes, scaling and transforms. The guest exposes no Wayland, Xlib
or XCB surface extensions. The two passes each under direct and direct_drm
do not establish physical display support. This is an internal result.
No Khronos submission has been made.

Run from the repository root with a clean environment. For a new master use
a fresh directory and run the commented command. To reproduce the recorded
review point MASTER to the original local campaign. The verifier intentionally
pins original QPA file hashes for the reviewed run. New captures require a
fresh evidence review.

```sh
export GPU_ADAPTER=virtio_gpu GPU_LEVEL=venus GPU_SCENARIO=venus GPU_RENDERER=chrome
export GPU_SYSTEM_DISK=../retro-gaming-site/linux/alpine-virt-3.24-x86_64.img
export GPU_APK_REPO=build/venus-p3/recheck-cache
ICD=build/venus-p3/mesa-host-copy/alpine-patched/src/virtio/vulkan/libvulkan_virtio.so
MASTER=build/venus-p3/master-dec19-unified
R=build/venus-p4
mkdir -p "$R"
# GPU_VENUS_CTS_TAR=build/venus-p1/cts-1.4.7.1/cts.tar GPU_VENUS_ICD_LIBRARY="$ICD" GPU_VENUS_CORE14=1 GPU_OUT="$MASTER" node tests/x64/venus_parallel_cts.mjs 16 7
python3 -B tests/acceptance/venus/audit_qpa.py "$MASTER"
export GPU_VENUS_WSI_SNAPSHOT=1
GPU_OUT="$R/legacy" node tests/x64/linux_gpu.mjs
export GPU_VENUS_ICD_LIBRARY="$ICD"
GPU_OUT="$R/candidate" GPU_VENUS_CORE14=1 LINUX_GPU_MEMORY=2048 node tests/x64/linux_gpu.mjs
GPU_OUT="$R/auto" LINUX_GPU_MEMORY=2048 node tests/x64/linux_gpu.mjs
GPU_OUT="$R/fallback" LINUX_GPU_MEMORY=1024 node tests/x64/linux_gpu.mjs
node tests/devices/virtio_gpu_gfxstream_render.js >"$R/render.log" 2>&1
node tests/glbridge/gl_multipass_browser_runner.js vx_transfer_browser_test.html >"$R/transfer.log" 2>&1
for f in tests/devices/virtio_gpu{,_venus,_gfxstream,_gfxstream_vk,_hostmem,_present}.js tests/devices/{gfxstream,venus}_protocol.js
do node "$f" || exit 1
done >"$R/devices.log" 2>&1
node tests/acceptance/venus/p4.mjs "$MASTER" "$R"
```

Each guest captures its ICD, feature and limit queries, runs graphics and
compute against both Venus and lavapipe, and checks Venus on hardware WebGPU.
The WSI probe saves the VM with a live acquired swapchain image, restores it,
clears and presents, then replaces the swapchain at a second extent. Setting
`GPU_VENUS_CORE14=0` keeps automatic promotion disabled.
