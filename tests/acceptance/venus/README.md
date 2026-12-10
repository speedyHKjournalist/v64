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
groups join to inventory rows. An unreported query remains null. Use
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
bodies. The probe covers bounded, acyclic compute shaders using distinct
storage-buffer ranges; other shader stages, workgroup memory and spinning
consumers are outside this mode.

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
