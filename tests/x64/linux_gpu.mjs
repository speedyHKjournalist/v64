#!/usr/bin/env node
// x86_64 Linux (Alpine 3.24, the official virt ISO) on a display adapter:
// installs Mesa and the GPU test programs from build/x64-linux/gpu-repo.tar
// (tools/alpine_repo.mjs), loads the adapter's DRM driver and runs the
// steps of a scenario on the serial console, saving screenshots.
//
//     GPU_ADAPTER=bochs_vga node tests/x64/linux_gpu.mjs
//
// GPU_ARCH=aarch64 (tests/a64/linux_gpu.mjs; docs/plan/arm64-virt-android16-plan.md
// P7.2): the same scenarios on the arm64 virt machine with virtio_gpu (no
// VGA), from build/a64-linux/ (gpu-repo.tar from `tools/alpine_repo.mjs
// --arch aarch64`); the ISO, the repository and the test programs on
// virtio-blk disks, found by their serials; the GPU on the PCIe host
// (GPU_TRANSPORT=mmio: on virtio-mmio, without host visible memory); the
// page tier (GPU_NO_JIT=1: the interpreter)
//
// GPU_ADAPTER: bochs_vga (default), vmware_svga, virtio_gpu
// GPU_SCENARIO: the steps below: drm (default), gl, sm41, sm5, gltest, virgl, venus, resize, kms, input (the virt machine);
// custom: the steps in the JSON file GPU_STEPS
// GPU_LEVEL: pins the adapter's level (graphics_adapter_test), e.g. 2d or 2d-full;
// vgpu9 records the 3D batches into <out>/trace.bin (tests/x64/gpu_trace.mjs),
// or with GPU_RENDERER=chrome draws them on the GPU of a headless Chrome
// GPU_OUT: the output directory (default build/x64-linux/gpu-<adapter>[-<level>]/)
// x86_64 Venus: GPU_SYSTEM_DISK boots an installed Alpine image with both ICDs
// and vulkan-tools. GPU_APK_REPO selects unpacked APKs for cross-linking vktest.
// VKTEST_API selects 1.1–1.4, VKTEST_ONLY selects cases, and VKTEST_INJECT
// (fail or early-exit) exercises the host's failure checks with the Venus ICD.
// GPU_VENUS_DESCRIPTOR_PRESSURE=1 tests the seven-set pipeline through the real Venus ICD.
// GPU_VENUS_ADDRESS_SNAPSHOT=1 checks GPU device addresses across a full v86 restore.
// GPU_VENUS_HOST_IMAGE_COPY=1 runs the host image copy prototype and reference.
// GPU_VENUS_TRANSFER_QUEUE=1 runs the Vulkan 1.4 alternative transfer queue probe.
// GPU_VENUS_DXVK_DISK supplies the original FAT 3DMark06 game disk for the DXVK GT1 test.
// GPU_VENUS_DXVK_RUNTIME_TAR supplies OpenAL32.dll, wrap_oal.dll and d3dx9_28.dll.
// GPU_VENUS_DXVK_ICD=lavapipe repeats the application run with the software Vulkan control.
// SHOW_LOGS=1: echo the serial console; LINUX_GPU_TIMEOUT: ms (default 900000);
// GPU_SCREENSHOT_AFTER: ms from a step's command to its screenshot, for every step
// LINUX_GPU_MEMORY: MiB (default 1024; 1536 on arm64 and in live 3D scenarios below)

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { create_trace_renderer } from "./gpu_trace.mjs";
import { create_remote_renderer } from "./gpu_remote_renderer.mjs";
import { IMAGES, directory_of } from "../lib/alpine_image.mjs";
import { PictureSink, save_png } from "../lib/picture_sink.mjs";
import { drivers, read_cases, read_vulkaninfo, verify_vktest } from "./venus_baseline.mjs";
import { qualified, qualified_api, renderer_identity } from "./venus_release.mjs";
import { mustpass_media, receive_mustpass, runtime_fingerprint } from "./venus_full_cts.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const arch = process.env.GPU_ARCH || "x86_64";
assert.ok(arch === "x86_64" || arch === "aarch64", "GPU_ARCH is x86_64 or aarch64");
const arm = arch === "aarch64";
// (the pinned ISO and its unpacked files: tests/lib/alpine_image.mjs)
const directory = directory_of(arch);
const adapter = process.env.GPU_ADAPTER || (arm ? "virtio_gpu" : "bochs_vga");
assert.ok(!arm || adapter === "virtio_gpu", "the virt machine has virtio_gpu only");
const scenario = process.env.GPU_SCENARIO || "drm";
const venus_baseline = scenario === "venus" && !arm;
const system_disk = process.env.GPU_SYSTEM_DISK;
const descriptor_counts = process.env.GPU_VENUS_DESCRIPTOR_PRESSURE === "2";
const descriptor_pressure = process.env.GPU_VENUS_DESCRIPTOR_PRESSURE === "1" || descriptor_counts;
const address_snapshot = process.env.GPU_VENUS_ADDRESS_SNAPSHOT === "1";
const host_image_copy = process.env.GPU_VENUS_HOST_IMAGE_COPY === "1";
const venus_icd_library = process.env.GPU_VENUS_ICD_LIBRARY;
const transfer_queue = process.env.GPU_VENUS_TRANSFER_QUEUE === "1";
const native_array_layers = (process.env.VKTEST_ONLY || "").trim().split(/\s+/).includes("large-array-layers");
const device_scope_cts = process.env.GPU_VENUS_CTS_TAR;
const dxvk_disk = process.env.GPU_VENUS_DXVK_DISK;
const dxvk_runtime = process.env.GPU_VENUS_DXVK_RUNTIME_TAR;
const dxvk_icd = process.env.GPU_VENUS_DXVK_ICD || "venus";
const cts_suite = process.env.GPU_VENUS_CTS_SUITE;
// CTS treats an explicit A as ONE for combined depth/stencil formats.
const requires_swizzle_one = name => /\.border_swizzle\.d32_sfloat_s8_uint(?:_stencil)?\.[^.]*[a1][^.]*\./.test(name);
// The fixed random layouts count every block array element and the
// result counter against maxPerStageDescriptorStorageBuffers.
const physical_over_limit = new Set([
    "16bit.all_per_block_buffers.1", "16bit.all_shared_buffer.31", "16bit.all_shared_buffer.47",
    "16bit.scalar.77", "8bit.scalar.18", "relaxed.22", "relaxed.6",
].map(suffix => "dEQP-VK.ssbo.phys.layout.random." + suffix));
function texture_filter_limit(name)
{
    if(name.includes(".filtering.cube.formats."))
    {
        if(name.endsWith(".nearest.seamless_compute")) return stencil_compute_limit(name.split(".").at(-3));
        return;
    }
    const [, format, mode] = name.split(".").slice(-3);
    if(mode.startsWith("cubic")) return "VK_EXT_filter_cubic is not supported at vktTestCase.cpp:1395";
    if(["a4b4g4r4_unorm", "a4r4g4b4_unorm", "r4g4b4a4_unorm"].includes(format))
        return `Format not supported: VK_FORMAT_${format.toUpperCase()}_PACK16 at vktTextureTestUtil.cpp:845`;
    if(format === "r10x6g10x6b10x6a10x6_unorm")
        return "formatRgba10x6WithoutYCbCrSampler not supported at vktTextureFilteringTests.cpp:114";
    if(mode === "nearest_compute") return stencil_compute_limit(format);
}
function stencil_compute_limit(format)
{
    if(["d24_unorm_s8_uint_stencil", "d32_sfloat_s8_uint_stencil", "s8_uint"].includes(format))
        return `Format: VK_FORMAT_${format.replace(/_stencil$/, "").toUpperCase()} not supported with compute renderer at vktTextureTestUtil.cpp:841`;
}
const integer_attachment_msaa = name => /\.(stencil\.samples_4|format_integer\.attachments_1_samples_4)\.multi_draw_barriers$/.test(name);
const full_cts = cts_suite === "full";
const fraction = process.env.GPU_VENUS_CTS_FRACTION?.split(",").map(Number);
if(fraction) assert.ok(full_cts && fraction.length === 2 && fraction.every(Number.isInteger) &&
    fraction[1] >= 2 && fraction[1] <= 16 && fraction[0] >= 0 && fraction[0] < fraction[1], "invalid official CTS fraction");
const ycbcr_snapshot = full_cts || process.env.GPU_VENUS_YCBCR_SNAPSHOT === "1";
const native_storage_images = cts_suite === "native-storage-images";
const stage_ordering = /(?:^|\s)stage-memory-order(?:-(?:high|merged)-sets|-indexed|-reverse|-indirect|-bidirectional|-serial|-connected|-topology|-depth|-stencil|-queries|-image|-fences|-coverage(?:-shared|-large)?)?(?:\s|$)/.test(process.env.VKTEST_ONLY || "");
const ordered_cas_profile = (process.env.VKTEST_ONLY || "").trim().split(/\s+/).includes("ordered-cas");
const workgroup_memory_profile = (process.env.VKTEST_ONLY || "").trim().split(/\s+/).includes("workgroup-memory-order");
const divergent_memory_profile = (process.env.VKTEST_ONLY || "").trim().split(/\s+/).includes("divergent-memory-order");
const mixed_memory_profile = (process.env.VKTEST_ONLY || "").trim().split(/\s+/).includes("mixed-memory-order");
const serial_probe_count = Number(ordered_cas_profile) + Number(workgroup_memory_profile) + Number(divergent_memory_profile) + Number(mixed_memory_profile);
const float_suites = ["float-controls2", "float-products", "float-integral", "float-math", "float-transcendentals", "float-geometry"];
const cts_f16 = float_suites.some(name => cts_suite === name + "-f16");
let core14_candidate = process.env.GPU_VENUS_CORE14 === "1";
let p3_combined = core14_candidate || process.env.GPU_VENUS_P3_COMBINED === "1";
const software_half = process.env.GPU_VENUS_SOFTWARE_HALF === "1";
if(software_half) assert.ok(cts_f16 && !p3_combined && venus_baseline && process.env.GPU_RENDERER === "chrome",
    "software half diagnostics require an isolated f16 CTS suite on Chrome");
const dxvk_candidate = process.env.GPU_VENUS_DXVK_CANDIDATE === "1";
const core12_candidate = process.env.GPU_VENUS_CORE12 === "1" || cts_suite === "spirv-core12";
const core13_candidate = process.env.GPU_VENUS_CORE13 === "1" || dxvk_candidate || ycbcr_snapshot || p3_combined ||
    native_storage_images || stage_ordering || serial_probe_count > 0;
let candidate_api = core14_candidate ? "1.4" : core13_candidate ? "1.3" : core12_candidate ? "1.2" : "";
if(candidate_api)
{
    assert.ok(venus_baseline && system_disk && process.env.GPU_RENDERER === "chrome", "the Vulkan candidate needs the installed Venus guest");
    assert.ok(!process.env.MESA_VK_VERSION_OVERRIDE, "the Vulkan candidate must negotiate its own version");
}
const cts_suites = new Map([["p2", "p2-sync-copy.txt"], ["imageless", "p2-imageless.txt"], ["uniform-layout", "p2-uniform-layout.txt"], ["dynamic-state", "p2-dynamic-state.txt"],
    ["separate-depth-stencil", "p2-separate-depth-stencil.txt"], ["multiview", "p2-multiview.txt"], ["subgroups", "p2-subgroups.txt"],
    ["private-data", "p2-private-data.txt"], ["inline-uniform-block", "p2-inline-uniform-block.txt"],
    ["inline-uniform-block-expanded", "p2-inline-uniform-block-expanded.txt"]]);
const inline_expanded = cts_suite === "inline-uniform-block-expanded";
cts_suites.set("zero-workgroup", "p2-zero-workgroup.txt");
cts_suites.set("pipeline-cache-control", "p2-pipeline-cache-control.txt");
cts_suites.set("terminate-invocation", "p2-terminate-invocation.txt");
cts_suites.set("subgroup-size-control", "p2-subgroup-size-control.txt");
cts_suites.set("integer-dot", "p2-integer-dot.txt");
cts_suites.set("null-descriptor", "p2-null-descriptor.txt");
cts_suites.set("robust-images", "p2-robust-images.txt");
cts_suites.set("robust-buffers", "p2-robust-buffers.txt");
cts_suites.set("geometry", "p2-geometry.txt");
cts_suites.set("multi-viewport", "p2-multi-viewport.txt");
cts_suites.set("cull-distances", "p2-cull-distances.txt");
cts_suites.set("clip-distances", "p2-clip-distances.txt");
cts_suites.set("non-solid", "p2-non-solid.txt");
cts_suites.set("large-points", "p2-large-points.txt");
cts_suites.set("scaled-vertex", "p2-scaled-vertex.txt");
cts_suites.set("push-descriptor", "p3-push-descriptor.txt");
cts_suites.set("expect-assume", "p3-expect-assume.txt");
cts_suites.set("global-priority", "p3-global-priority.txt");
cts_suites.set("maintenance6", "p3-maintenance6.txt");
cts_suites.set("maintenance5", "p3-maintenance5.txt");
cts_suites.set("sampler-lod-bias", "p3-sampler-lod-bias.txt");
cts_suites.set("vertex-divisor", "p3-vertex-divisor.txt");
cts_suites.set("load-store-none", "p3-load-store-none.txt");
cts_suites.set("pipeline-robustness", "p3-pipeline-robustness.txt");
cts_suites.set("bresenham-lines", "p3-bresenham-lines.txt");
cts_suites.set("large-points-wide", "p3-large-points-wide.txt");
cts_suites.set("ycbcr", "p3-ycbcr.txt");
for(const name of float_suites)
{
    cts_suites.set(name, "p3-" + name + ".txt");
    cts_suites.set(name + "-f16", "p3-" + name + "-f16.txt");
}
cts_suites.set("core14-queue-feedback", "p3-queue-feedback.txt");
cts_suites.set("core14-buffer-view", "p3-buffer-view-resubmit.txt");
cts_suites.set("secondary-commands", "p3-secondary-commands.txt");
cts_suites.set("core14-stage-image-atomics", "p3-stage-image-atomics.txt");
cts_suites.set("core14-compute-image-atomics", "p3-compute-image-atomics.txt");
cts_suites.set("core14-stage-image", "p3-stage-image-memory.txt");
cts_suites.set("core14-stage-memory", "p3-stage-memory-model.txt");
cts_suites.set("core14-subgroups", "p3-core14-subgroups.txt");
cts_suites.set("core14-format-operations", "p3-format-operations.txt");
cts_suites.set("core14-storage-blits", "p3-storage-blits.txt");
cts_suites.set("core14-packed-4444", "p3-packed-4444.txt");
cts_suites.set("core14-formats", "p3-format-properties.txt");
cts_suites.set("core14-image-format-properties", "p3-image-format-properties.txt");
cts_suites.set("core14-host-image-copy-formats", "p3-host-image-copy-formats.txt");
cts_suites.set("core14-info", "p3-core14-info.txt");
cts_suites.set("core14-format-clears", "p3-format-clears.txt");
cts_suites.set("core14-layered-clears", "p3-layered-clears.txt");
cts_suites.set("core14-packed-uint-clears", "p3-packed-uint-clears.txt");
cts_suites.set("core14-float-msaa", "p3-float-msaa.txt");
cts_suites.set("core14-address", "p3-address.txt");
cts_suites.set("core14-address-conversion", "p3-address-conversion.txt");
cts_suites.set("core14-unbound-clears", "p3-unbound-clears.txt");
cts_suites.set("core14-ubo-nested16", "p3-ubo-nested16.txt");
cts_suites.set("core14-shadow-replacement", "p3-shadow-replacement.txt");
cts_suites.set("core14-xfb-restart", "p3-xfb-restart.txt");
cts_suites.set("core14-plane-views", "p3-plane-views.txt");
cts_suites.set("core14-unbound-clears2", "p3-unbound-clears2.txt");
cts_suites.set("core14-mutable-array", "p3-mutable-array.txt");
cts_suites.set("core14-independent-sets", "p3-independent-sets.txt");
cts_suites.set("core14-no-contraction", "p3-no-contraction.txt");
cts_suites.set("core14-uniform-id", "p3-uniform-id.txt");
cts_suites.set("core14-helper-vote", "p3-helper-vote.txt");
cts_suites.set("core14-helper-barriers", "p3-helper-barriers.txt");
cts_suites.set("core14-stencil-cubes", "p3-stencil-cubes.txt");
cts_suites.set("core14-sampler-param", "p3-sampler-param.txt");
cts_suites.set("core14-pointer-layout", "p3-pointer-layout.txt");
cts_suites.set("core14-index-access", "p3-index-access.txt");
cts_suites.set("core14-address-depth", "p3-address-depth.txt");
cts_suites.set("core14-volatile-atomic", "p3-volatile-atomic.txt");
cts_suites.set("core14-mapping-image", "p3-mapping-image.txt");
cts_suites.set("core14-ubo-shared-narrow", "p3-ubo-shared-narrow.txt");
cts_suites.set("core14-ubo-cross-stage", "p3-ubo-cross-stage.txt");
cts_suites.set("core14-deferred-swapchain", "p3-deferred-swapchain.txt");
cts_suites.set("core14-ldexp-half", "p3-ldexp-half.txt");
cts_suites.set("core14-ubo-final-layout", "p3-ubo-final-layout.txt");
cts_suites.set("core14-projected-mip", "p3-projected-mip.txt");
cts_suites.set("core14-assembly-layout", "p3-assembly-layout.txt");
cts_suites.set("core14-reinterpolation", "p3-reinterpolation.txt");
cts_suites.set("core14-mutable-draw", "p3-mutable-draw.txt");
cts_suites.set("core14-driver-properties", "p3-driver-properties.txt");
cts_suites.set("core14-fuzz-control", "p3-fuzz-control.txt");
cts_suites.set("core14-graphicsfuzz", "p3-graphicsfuzz.txt");
cts_suites.set("core14-matrix-inverse", "p3-matrix-inverse.txt");
cts_suites.set("core14-ubo-instances", "p3-ubo-instances.txt");
cts_suites.set("core14-feedback-resume", "p3-feedback-resume.txt");
cts_suites.set("core14-feedback-basic", "p3-feedback-basic.txt");
cts_suites.set("core14-arithmetic-narrow", "p3-arithmetic-narrow.txt");
cts_suites.set("core14-snorm-depth", "p3-snorm-depth.txt");
cts_suites.set("core14-short-products", "p3-short-products.txt");
cts_suites.set("core14-swapchain-alias", "p3-swapchain-alias.txt");
cts_suites.set("core14-ubo-narrow-tail", "p3-ubo-narrow-tail.txt");
cts_suites.set("core14-ordered-mrt", "p3-ordered-mrt.txt");
cts_suites.set("core14-unnormal-grid", "p3-unnormal-grid.txt");
cts_suites.set("core14-broadcast-narrow", "p3-broadcast-narrow.txt");
cts_suites.set("core14-scalar-sixteen", "p3-scalar-sixteen.txt");
cts_suites.set("core14-cross-interface", "p3-cross-interface.txt");
cts_suites.set("core14-multiple-compute", "p3-multiple-compute.txt");
cts_suites.set("core14-resolve-volume", "p3-resolve-volume.txt");
cts_suites.set("core14-attachment-order", "p3-attachment-order.txt");
cts_suites.set("core14-image-write-width", "p3-image-write-width.txt");
cts_suites.set("core14-block-components", "p3-block-components.txt");
cts_suites.set("core14-anisotropic-grid", "p3-anisotropic-grid.txt");
cts_suites.set("core14-feedback-vertex", "p3-feedback-vertex.txt");
cts_suites.set("core14-plane-ints", "p3-plane-ints.txt");
cts_suites.set("core14-sampler-aniso", "p3-sampler-aniso.txt");
cts_suites.set("core14-feedback-fuzz", "p3-feedback-fuzz.txt");
cts_suites.set("core14-nested-unsized", "p3-nested-unsized.txt");
cts_suites.set("core14-unused-functions", "p3-unused-functions.txt");
cts_suites.set("core14-unused-coverage", "p3-unused-coverage.txt");
cts_suites.set("core14-address-fragment-grid", "p3-address-fragment-grid.txt");
cts_suites.set("core14-volume-transfer-filter", "p3-volume-transfer-filter.txt");
cts_suites.set("core14-address-fragment", "p3-address-fragment.txt");
cts_suites.set("core14-border-volume", "p3-border-volume.txt");
cts_suites.set("core14-border-array", "p3-border-array.txt");
cts_suites.set("core14-spirv-ids", "p3-spirv-ids.txt");
cts_suites.set("core14-border-mips", "p3-border-mips.txt");
cts_suites.set("core14-depth-secondary", "p3-depth-secondary.txt");
cts_suites.set("core14-sync-order", "p3-sync-order.txt");
cts_suites.set("core14-border-filter", "p3-border-filter.txt");
cts_suites.set("core14-sync-transfers", "p3-sync-transfers.txt");
cts_suites.set("core14-vertex-sync", "p3-vertex-sync.txt");
cts_suites.set("core14-clustered-half", "p3-clustered-half.txt");
cts_suites.set("core14-shift-right", "p3-shift-right.txt");
cts_suites.set("core14-phi-order", "p3-phi-order.txt");
cts_suites.set("core14-source-null", "p3-source-null.txt");
cts_suites.set("core14-vertex-discard", "p3-vertex-discard.txt");
cts_suites.set("core14-pointer-stores", "p3-pointer-stores.txt");
cts_suites.set("core14-compute-branches", "p3-compute-branches.txt");
cts_suites.set("core14-single-coverage", "p3-single-coverage.txt");
cts_suites.set("core14-color-write", "p3-color-write.txt");
cts_suites.set("core14-line-continuity", "p3-line-continuity.txt");
cts_suites.set("core14-storage-views", "p3-storage-views.txt");
cts_suites.set("core14-depth-view", "p3-depth-view.txt");
cts_suites.set("core14-sparse-planes", "p3-sparse-planes.txt");
cts_suites.set("core14-indexed-interpolation", "p3-indexed-interpolation.txt");
cts_suites.set("core14-mask-pattern", "p3-mask-pattern.txt");
cts_suites.set("core14-empty-fs", "p3-empty-fs.txt");
cts_suites.set("core14-physical-multi", "p3-physical-multi.txt");
cts_suites.set("core14-physical-unsized", "p3-physical-unsized.txt");
cts_suites.set("core14-nested-insert", "p3-nested-insert.txt");
cts_suites.set("core14-frag-depth", "p3-frag-depth.txt");
cts_suites.set("core14-wide-inputs", "p3-wide-inputs.txt");
cts_suites.set("core14-query-discard", "p3-query-discard.txt");
cts_suites.set("core14-special-stages", "p3-special-stages.txt");
cts_suites.set("core14-physical-fields", "p3-physical-fields.txt");
cts_suites.set("core14-mixed-bitcount", "p3-mixed-bitcount.txt");
cts_suites.set("core14-signed-branches", "p3-signed-branches.txt");
cts_suites.set("core14-special-floats", "p3-special-floats.txt");
cts_suites.set("core14-device-views", "p3-device-views.txt");
cts_suites.set("core14-strip-volume", "p3-strip-volume.txt");
cts_suites.set("core14-rg32-inputs", "p3-rg32-inputs.txt");
cts_suites.set("core14-stencil-absent", "p3-stencil-absent.txt");
cts_suites.set("core14-physical-random", "p3-physical-random.txt");
cts_suites.set("core14-physical-arrays", "p3-physical-arrays.txt");
cts_suites.set("core14-spirv-access", "p3-spirv-access.txt");
cts_suites.set("core14-vertex-outputs", "p3-vertex-outputs.txt");
cts_suites.set("core14-sample-depth-grid", "p3-sample-depth-grid.txt");
cts_suites.set("core14-wide-resolve", "p3-wide-resolve.txt");
cts_suites.set("core14-host-cubes", "p3-host-cubes.txt");
cts_suites.set("core14-normalized-blend", "p3-normalized-blend.txt");
cts_suites.set("core14-cube-bias", "p3-cube-bias.txt");
cts_suites.set("core14-sample-inputs", "p3-sample-inputs.txt");
cts_suites.set("core14-mixed-planes", "p3-mixed-planes.txt");
cts_suites.set("core14-cache-data", "p3-cache-data.txt");
cts_suites.set("core14-multiview-points", "p3-multiview-points.txt");
cts_suites.set("core14-wide-attachments", "p3-wide-attachments.txt");
cts_suites.set("core14-mod-assign", "p3-mod-assign.txt");
cts_suites.set("core14-memory-pressure", "p3-memory-pressure.txt");
cts_suites.set("core14-host-storage-barrier", "p3-host-storage-barrier.txt");
cts_suites.set("core14-wide-clears", "p3-wide-clears.txt");
cts_suites.set("core14-spirv-layouts", "p3-spirv-layouts.txt");
cts_suites.set("core14-pass-ranges", "p3-pass-ranges.txt");
cts_suites.set("core14-prior-failures", "p3-prior-failures.txt");
cts_suites.set("core14-descriptor-grid", "p3-descriptor-grid.txt");
cts_suites.set("core14-dot-products", "p3-dot-products.txt");
cts_suites.set("core14-nested-ssbo", "p3-nested-ssbo.txt");
cts_suites.set("core14-spirv-narrow", "p3-spirv-narrow.txt");
cts_suites.set("core14-sample-coverage", "p3-sample-coverage.txt");
cts_suites.set("core14-pass-grid", "p3-pass-grid.txt");
cts_suites.set("core14-spirv-objects", "p3-spirv-objects.txt");
cts_suites.set("core14-occlusion-clear", "p3-occlusion-clear.txt");
cts_suites.set("core14-diff-attachments", "p3-diff-attachments.txt");
cts_suites.set("core14-scalar-ssbo", "p3-scalar-ssbo.txt");
cts_suites.set("core14-robust-ranges", "p3-robust-ranges.txt");
cts_suites.set("core14-saturating-dot", "p3-saturating-dot.txt");
cts_suites.set("core14-physical-matrices", "p3-physical-matrices.txt");
cts_suites.set("core14-swapchain-views", "p3-swapchain-views.txt");
cts_suites.set("core14-unordered", "p3-unordered.txt");
cts_suites.set("core14-pass-attachments", "p3-pass-attachments.txt");
cts_suites.set("core14-input-passes", "p3-input-passes.txt");
cts_suites.set("core14-view-samplers", "p3-view-samplers.txt");
cts_suites.set("core14-integer-limits", "p3-integer-limits.txt");
cts_suites.set("core14-packed-border", "p3-packed-border.txt");
cts_suites.set("core14-aspect-border", "p3-aspect-border.txt");
cts_suites.set("core14-address-alias", "p3-address-alias.txt");
cts_suites.set("core14-multisample-fetch", "p3-multisample-fetch.txt");
cts_suites.set("core14-separate-cube-grid", "p3-separate-cube-grid.txt");
cts_suites.set("core14-gather-border", "p3-gather-border.txt");
cts_suites.set("core14-cube-components", "p3-cube-components.txt");
cts_suites.set("core14-integer-cube-grid", "p3-integer-cube-grid.txt");
cts_suites.set("core14-cache-control", "p3-cache-control.txt");
cts_suites.set("core14-offset-arrays", "p3-offset-arrays.txt");
cts_suites.set("core14-group-publication", "p3-group-publication.txt");
cts_suites.set("core14-lane-publication", "p3-lane-publication.txt");
cts_suites.set("core14-wide-shared", "p3-wide-shared.txt");
cts_suites.set("core14-payload-fences", "p3-payload-fences.txt");
cts_suites.set("core14-device-fences", "p3-device-fences.txt");
cts_suites.set("core14-device-guard", "p3-device-guard.txt");
cts_suites.set("core14-shared-access", "p3-shared-access.txt");
cts_suites.set("core14-device-shared", "p3-device-shared.txt");
cts_suites.set("core14-control-scope", "p3-control-scope.txt");
cts_suites.set("core14-shared-fences", "p3-shared-fences.txt");
cts_suites.set("core14-shared-payload", "p3-shared-payload.txt");
cts_suites.set("core14-ordered-shared", "p3-ordered-shared.txt");
cts_suites.set("core14-subgroup-shared", "p3-subgroup-shared.txt");
cts_suites.set("core14-robust-draw", "p3-robust-draw.txt");
cts_suites.set("core14-large-host", "p3-large-host.txt");
cts_suites.set("core14-projective-border", "p3-projective-border.txt");
cts_suites.set("core14-exact-sampling", "p3-exact-sampling.txt");
cts_suites.set("core14-pipeline-views", "p3-pipeline-views.txt");
cts_suites.set("core14-shared-layout", "p3-shared-layout.txt");
cts_suites.set("core14-memory-reverse", "p3-memory-reverse.txt");
cts_suites.set("core14-offset-recheck", "p3-offset-recheck.txt");
cts_suites.set("core14-barrier-graphics", "p3-barrier-graphics.txt");
cts_suites.set("core14-image-qualifiers", "p3-image-qualifiers.txt");
cts_suites.set("core14-extend-operands", "p3-extend-operands.txt");
cts_suites.set("core14-ordered-resources", "p3-ordered-resources.txt");
cts_suites.set("core14-memory-message", "p3-memory-message.txt");
cts_suites.set("core14-linear-uint", "p3-linear-uint.txt");
cts_suites.set("core14-memory-access", "p3-memory-access.txt");
cts_suites.set("core14-repeat-offset", "p3-repeat-offset.txt");
cts_suites.set("core14-precision-resume", "p3-precision-resume.txt");
cts_suites.set("core14-mutable-views", "p3-mutable-views.txt");
cts_suites.set("core14-format-reinterpret", "p3-format-reinterpret.txt");
cts_suites.set("core14-extended-views", "p3-extended-views.txt");
cts_suites.set("core14-extended-usage", "p3-extended-usage.txt");
cts_suites.set("core14-image-scope", "p3-image-scope.txt");
cts_suites.set("core14-scope-packed", "p3-scope-packed.txt");
cts_suites.set("core14-concurrent-3d", "p3-concurrent-3d.txt");
cts_suites.set("core14-logical-copy", "p3-logical-copy.txt");
cts_suites.set("core14-projective-offset", "p3-projective-offset.txt");
cts_suites.set("core14-projective", "p3-projective.txt");
cts_suites.set("core14-implicit-offset", "p3-implicit-offset.txt");
cts_suites.set("core14-lod-offset", "p3-lod-offset.txt");
cts_suites.set("core14-grad-offset", "p3-grad-offset.txt");
cts_suites.set("core14-cube-shadow", "p3-cube-shadow.txt");
cts_suites.set("core14-query-ms", "p3-query-ms.txt");
cts_suites.set("core14-query-lod", "p3-query-lod.txt");
cts_suites.set("core14-shadow-1d", "p3-shadow-1d.txt");
cts_suites.set("core14-mixed-flow", "p3-mixed-flow.txt");
cts_suites.set("core14-matrix-index", "p3-matrix-index.txt");
cts_suites.set("core14-glsl-functions", "p3-glsl-functions.txt");
cts_suites.set("core14-half-products", "p3-half-products.txt");
cts_suites.set("core14-half-vector", "p3-half-vector.txt");
cts_suites.set("core14-precision-convert", "p3-precision-convert.txt");
cts_suites.set("core14-half-struct", "p3-half-struct.txt");
cts_suites.set("core14-half-math", "p3-half-math.txt");
cts_suites.set("core14-atan2", "p3-atan2.txt");
cts_suites.set("core14-bitfield-extract", "p3-bitfield-extract.txt");
cts_suites.set("core14-early-fragment", "p3-early-fragment.txt");
cts_suites.set("core14-graphics-atomics", "p3-graphics-atomics.txt");
cts_suites.set("core14-atomic-reference", "p3-atomic-reference.txt");
cts_suites.set("core14-component-io", "p3-component-io.txt");
cts_suites.set("core14-extended-integer", "p3-extended-integer.txt");
cts_suites.set("core14-dynamic-viewport", "p3-dynamic-viewport.txt");
cts_suites.set("core14-packed-float-attachments", "p3-packed-float-attachments.txt");
cts_suites.set("core14-output-location", "p3-output-location.txt");
cts_suites.set("core14-instanced-fan", "p3-instanced-fan.txt");
cts_suites.set("core14-sample-regression", "p3-sample-regression.txt");
cts_suites.set("core14-compute-basic", "p3-compute-basic.txt");
cts_suites.set("core14-linear-interpolation", "p3-linear-interpolation.txt");
cts_suites.set("core14-implicit-sample", "p3-implicit-sample.txt");
cts_suites.set("core14-binding-stages", "p3-binding-stages.txt");
cts_suites.set("core14-triangle-fan", "p3-triangle-fan.txt");
cts_suites.set("core14-viewport-extent", "p3-viewport-extent.txt");
cts_suites.set("core14-draw-interfaces", "p3-draw-interfaces.txt");
cts_suites.set("core14-device-group", "p3-device-group.txt");
cts_suites.set("core14-texel-pressure", "p3-texel-pressure.txt");
cts_suites.set("core14-inline-random", "p3-inline-random.txt");
cts_suites.set("core14-storage-shapes", "p3-storage-shapes.txt");
cts_suites.set("core14-sparse-updates", "p3-sparse-updates.txt");
cts_suites.set("core14-sparse-bindings", "p3-sparse-bindings.txt");
cts_suites.set("core14-immutable-sampler", "p3-immutable-sampler.txt");
cts_suites.set("core14-descriptor-indexed", "p3-descriptor-indexed.txt");
cts_suites.set("core14-descriptor-random", "p3-descriptor-random.txt");
cts_suites.set("core14-descriptor-update", "p3-descriptor-update.txt");
cts_suites.set("core14-descriptor-copy", "p3-descriptor-copy.txt");
cts_suites.set("core14-dynamic-offset", "p3-dynamic-offset.txt");
cts_suites.set("core14-address-misc", "p3-address-misc.txt");
cts_suites.set("core14-address-scalar", "p3-address-scalar.txt");
cts_suites.set("core14-layout-allocators", "p3-layout-allocators.txt");
cts_suites.set("core14-address-fragment-store", "p3-address-fragment-store.txt");
cts_suites.set("core14-fragment-signedness", "p3-fragment-signedness.txt");
cts_suites.set("core14-color-msaa-copy", "p3-color-msaa-copy.txt");
cts_suites.set("core14-transfer-queue-image-copy", "p3-transfer-queue-image-copy.txt");
cts_suites.set("core14-d24-image-copy", "p3-d24-image-copy.txt");
cts_suites.set("core14-shared-exponent-copy", "p3-shared-exponent-copy.txt");
cts_suites.set("core14-depth-stencil-msaa-copy", "p3-depth-stencil-msaa-copy.txt");
cts_suites.set("core14-core-limits", "p3-core-limits.txt");
cts_suites.set("core14-device-mandatory", "p3-device-mandatory.txt");
const optional_indexing_limits = "dEQP-VK.api.info.vulkan1p2_limits_validation.ext_descriptor_indexing";
cts_suites.set("core14-shaders", "p3-core14-shaders.txt");
cts_suites.set("narrow-integers", "p3-narrow-integers.txt");
cts_suites.set("scalar-layout", "p3-scalar-layout.txt");
cts_suites.set("image-array-indexing", "p3-image-array-indexing.txt");
cts_suites.set("buffer-array-indexing", "p3-buffer-array-indexing.txt");
cts_suites.set("native-storage-images", "p3-native-storage-images.txt");
cts_suites.set("variable-pointers", "p3-variable-pointers.txt");
cts_suites.set("graphics-variable-pointers", "p3-graphics-variable-pointers.txt");
cts_suites.set("gather-offsets", "p3-gather-offsets.txt");
cts_suites.set("gpu-timestamps", "p3-gpu-timestamps.txt");
cts_suites.set("subgroup-clustered", "p3-subgroup-clustered.txt");
cts_suites.set("index-uint8", "p3-index-uint8.txt");
cts_suites.set("rendering-local-read", "p3-rendering-local-read.txt");
cts_suites.set("map-memory2", "p3-map-memory2.txt");
cts_suites.set("subgroup-rotate", "p3-subgroup-rotate.txt");
cts_suites.set("texel-buffer", "p3-texel-buffer.txt");
cts_suites.set("indirect-first-instance", "p3-indirect-first-instance.txt");
cts_suites.set("bc-native", "p2-bc-native.txt");
cts_suites.set("precise-occlusion", "p2-precise-occlusion.txt");
cts_suites.set("helper-query", "p2-helper-query.txt");
cts_suites.set("mirror-clamp", "p2-mirror-clamp.txt");
cts_suites.set("depth-clamp", "p2-depth-clamp.txt");
cts_suites.set("sample-rate-shading", "p2-sample-rate-shading.txt");
cts_suites.set("maintenance4", "p2-maintenance4.txt");
cts_suites.set("maintenance4-image", "p2-maintenance4-image.txt");
cts_suites.set("maintenance4-spirv15", "p2-maintenance4-spirv15.txt");
cts_suites.set("spirv14", "p2-spirv14.txt");
cts_suites.set("spirv-core12", "p2-spirv-core12.txt");
cts_suites.set("non-semantic-info", "p2-non-semantic-info.txt");
cts_suites.set("spirv-core13", "p2-spirv-core13.txt");
cts_suites.set("core13-semantics", "p2-core13-semantics.txt");
cts_suites.set("memory-queue-family", "p2-memory-queue-family.txt");
cts_suites.set("address-access-chain", "p2-address-access-chain.txt");
const maintenance4_cts = ["maintenance4", "maintenance4-image", "maintenance4-spirv15"].includes(cts_suite);
const maintenance4_profile = core13_candidate || maintenance4_cts || (process.env.VKTEST_ONLY || "").trim().split(/\s+/).includes("local-size-id");
const bc_profile = (process.env.VKTEST_ONLY || "").trim().split(/\s+/).includes("bc-textures");
const sample_rate_profile = cts_suite === "sample-rate-shading" ||
    (process.env.VKTEST_ONLY || "").trim().split(/\s+/).includes("sample-rate-shading");
const non_solid_profile = cts_suite === "non-solid" ||
    (process.env.VKTEST_ONLY || "").trim().split(/\s+/).includes("non-solid-index");
const strong_cas_profile = (process.env.VKTEST_ONLY || "").trim().split(/\s+/).includes("strong-cas");
const p2_cts_list = cts_suites.get(cts_suite);
const p2_cts = !!p2_cts_list;
if(full_cts || cts_suite?.startsWith("core14-")) assert.ok(core14_candidate, "core 1.4 CTS requires the negotiated 1.4 profile");
if(full_cts) assert.ok(!process.env.GPU_VENUS_CTS_CASES && (!process.env.VKTEST_API || process.env.VKTEST_API === "1.4"), "full CTS needs the complete 1.4 profile");
if(cts_suite) assert.ok((p2_cts || full_cts) && device_scope_cts, "Venus CTS suite requires GPU_VENUS_CTS_TAR");
const cts_serial_compute = cts_suite === "memory-queue-family" ||
    !!device_scope_cts && !p2_cts && !full_cts && process.env.GPU_VENUS_CTS_DEFAULT !== "1";
// Run selected P3 witnesses in one boot with the very same GPUDevice,
// Mesa ICD and negotiated device model. Other experiment profiles stay isolated.
const p3_steps = p3_combined && !dxvk_disk && !address_snapshot && !descriptor_pressure && !transfer_queue ?
    [process.env.VKTEST_ONLY?.trim() && "venus-baseline", host_image_copy && "host-image-copy",
        device_scope_cts && "device-scope-cts", ycbcr_snapshot && "ycbcr-snapshot"].filter(Boolean) : [];
const experiments = [descriptor_pressure, address_snapshot, ycbcr_snapshot, host_image_copy, transfer_queue, device_scope_cts, dxvk_disk].filter(Boolean);
if(experiments.length)
{
    assert.ok(experiments.length === 1 || p3_steps.length > 1, "select one Venus experiment or a combined P3 run");
    assert.ok(system_disk && venus_baseline && process.env.GPU_RENDERER === "chrome",
        "Venus guest experiments require the installed x86_64 disk and the Venus Chrome renderer");
}
if(dxvk_disk)
{
    assert.ok(fs.statSync(dxvk_disk).isFile(), "3DMark06 FAT disk missing");
    assert.ok(dxvk_icd === "venus" || dxvk_icd === "lavapipe", "GPU_VENUS_DXVK_ICD is venus or lavapipe");
    assert.ok(dxvk_runtime, "GPU_VENUS_DXVK_RUNTIME_TAR is required for the 3DMark06 Windows runtime");
    const media = fs.statSync(dxvk_runtime);
    assert.ok(media.isFile() && media.size > 0 && media.size % 2048 === 0, "Windows runtime archive must be a sector-aligned tar file");
}
if(dxvk_candidate) assert.ok(dxvk_disk && dxvk_icd === "venus", "the DXVK candidate requires the benchmark on Venus");
if(device_scope_cts) assert.ok(fs.statSync(device_scope_cts).isFile(), "CTS tar disk missing");
assert.ok(!system_disk || venus_baseline, "GPU_SYSTEM_DISK is supported by the x86_64 Venus scenario");
if(venus_icd_library) assert.ok(system_disk && fs.statSync(venus_icd_library).isFile(), "select a Venus ICD for the installed guest");
const apk_repo = process.env.GPU_APK_REPO || directory + (system_disk ? "disk-repo" : "gpu-repo");
const out = process.env.GPU_OUT || path.join(directory, "gpu-" + adapter + (process.env.GPU_LEVEL ? "-" + process.env.GPU_LEVEL : ""));
fs.mkdirSync(out, { recursive: true });

const baseline = venus_baseline ? {
    status: "running", startedAt: new Date().toISOString(),
    api: process.env.VKTEST_API || candidate_api || "1.1", injection: process.env.VKTEST_INJECT || "",
    files: {}, drivers: {},
} : null;

function write_baseline()
{
    const file = path.join(out, "baseline.json"), temp = file + "." + process.pid;
    fs.writeFileSync(temp, JSON.stringify(baseline, null, 2) + "\n");
    fs.renameSync(temp, file);
}

if(baseline)
{
    // Parallel workers must not truncate another worker's live or completed
    // fraction. The supervisor archives incomplete attempts before resuming.
    if(fraction && process.env.GPU_VENUS_CTS_SHARED_MEDIA)
        fs.writeFileSync(path.join(out, "baseline.json"), JSON.stringify(baseline, null, 2) + "\n", { flag: "wx" });
    else write_baseline();
    process.once("uncaughtExceptionMonitor", error => { baseline.error = error.message; });
    process.once("exit", code => {
        baseline.hostExitCode = code;
        const successful_status = dxvk_disk ? "needs-scene-review" : "passed";
        baseline.status = code !== 0 ? "failed" : baseline.webgpu ? successful_status : "diagnostic";
        baseline.finishedAt = new Date().toISOString();
        write_baseline();
    });
    assert.match(baseline.api, /^1\.[1-4]$/);
    assert.match(baseline.injection, /^(?:fail|early-exit)?$/);
}

const iso = directory + IMAGES[arch + "-virt"].name;
const repo = directory + "gpu-repo.tar";
if(system_disk)
{
    assert.ok(fs.existsSync(system_disk), "GPU_SYSTEM_DISK does not exist: " + system_disk);
    assert.ok(adapter === "virtio_gpu" && process.env.GPU_LEVEL === "venus" && process.env.GPU_RENDERER === "chrome",
        "GPU_SYSTEM_DISK requires GPU_ADAPTER=virtio_gpu GPU_LEVEL=venus GPU_RENDERER=chrome");
}
else for(const file of [iso, directory + "boot/vmlinuz-virt", directory + "boot/initramfs-virt"])
{
    assert.ok(fs.existsSync(file), file + " is missing: run tests/x64/linux_boot.mjs once (X64_LINUX_PREPARE_ONLY=1)");
}
assert.ok(system_disk || fs.existsSync(repo), repo + " is missing: run tools/alpine_repo.mjs");

const DRIVER = { bochs_vga: "bochs", vmware_svga: "vmwgfx", virtio_gpu: "virtio_gpu" }[adapter];
// the levels with 3D (vmware_svga's vgpu9 and up)
const LEVEL_3D = ["vgpu9", "gb9", "dx10", "dx10.1", "dx11", "dx11-full", "virgl", "virgl43", "virgl43-blob", "virgl43-hostmem",
    "venus"].includes(process.env.GPU_LEVEL);
assert.ok(DRIVER, "GPU_ADAPTER is bochs_vga, vmware_svga or virtio_gpu");

const APK = "apk add --no-network --repository /mnt/repo/main --repository /mnt/repo/community";
// Alpine 3.23's Mesa (25.2), which has the virgl driver 3.24's (26.1)
// lacks: from a pinned (tagged) repository, so that nothing else comes from it
const APK_VIRGL = "printf '@v323 /mnt/repo/v3.23/main\\n@v323 /mnt/repo/v3.23/community\\n' >> /etc/apk/repositories; " + APK +
    " mesa@v323 mesa-dri-gallium@v323 mesa-gbm@v323 mesa-egl@v323 mesa-gl@v323 mesa-gles@v323 llvm21-libs@v323";
const SCENARIOS = {
    // KMS through the adapter's DRM driver: modes, a test pattern, kmscube
    drm: [
        ["mkdir -p /mnt/repo && tar -xf /dev/sda -C /mnt/repo && echo STEP_REPO_OK", /STEP_REPO_OK/],
        [APK + " kmscube libdrm-tests mesa-dri-gallium mesa-utils >/tmp/apk.log 2>&1; echo STEP_APK_RC=$?; tail -15 /tmp/apk.log", /STEP_APK_RC=0/],
        [`modprobe ${DRIVER} && sleep 2 && ls /dev/dri && echo STEP_DRM_OK`, /STEP_DRM_OK/],
        [`dmesg | grep -i -E '${DRIVER}|drm' | tail -40; echo STEP_DMESG_DONE`, /STEP_DMESG_DONE/],
        ["modetest -c 2>&1 | head -30; echo STEP_MODES_DONE", /STEP_MODES_DONE/],
        ["SCREENSHOT console", null],
        // (a screenshot 20 s into the command, while it draws)
        // (with 3D the 400 frames take seconds, not a minute)
        ["kmscube -c 400 2>&1 | grep -E 'Rendered|renderer'", /Rendered [1-9]\d* frames/,
            { screenshot: "kmscube", after: LEVEL_3D ? 2500 : 20000 }],
    ],
    // OpenGL beyond kmscube: the version Mesa reports on GBM, a textured
    // kmscube, and weston on DRM with its EGL and shm clients
    gl: [
        ["mkdir -p /mnt/repo && tar -xf /dev/sda -C /mnt/repo && echo STEP_REPO_OK", /STEP_REPO_OK/],
        [APK + " kmscube mesa-dri-gallium mesa-utils mesa-demos weston weston-backend-drm weston-shell-desktop " +
            "weston-clients seatd >/tmp/apk.log 2>&1; echo STEP_APK_RC=$?; grep -i error /tmp/apk.log | head -5; " +
            "command -v eglinfo kmscube weston weston-simple-egl seatd >/dev/null && echo STEP_APK_PROGRAMS", /STEP_APK_PROGRAMS/],
        [`modprobe ${DRIVER} && sleep 2 && ls /dev/dri && echo STEP_DRM_OK`, /STEP_DRM_OK/],
        ["eglinfo -B -p gbm 2>&1 | grep -E 'OpenGL|renderer|version' | head -12; echo STEP_EGLINFO_DONE",
            LEVEL_3D ? /OpenGL core profile version: (3\.[3-9]|4\.)/ : /STEP_EGLINFO_DONE/],
        ["kmscube -M rgba -c 200 2>&1 | grep -E 'Rendered|renderer'", /Rendered [1-9]\d* frames/,
            { screenshot: "kmscube-rgba", after: LEVEL_3D ? 2500 : 20000 }],
        ["seatd -g video >/tmp/seatd.log 2>&1 & sleep 1; export XDG_RUNTIME_DIR=/tmp/xdg; mkdir -p -m 700 $XDG_RUNTIME_DIR; " +
            "(weston --backend=drm --shell=desktop --idle-time=0 --continue-without-input >/tmp/weston.log 2>&1 &); sleep 15; export WAYLAND_DISPLAY=$(ls $XDG_RUNTIME_DIR | grep -m1 '^wayland-[0-9]*$'); echo $WAYLAND_DISPLAY; " +
            "[ -n \"$WAYLAND_DISPLAY\" ] || { tail -25 /tmp/weston.log /tmp/seatd.log; ps; dmesg | tail -15; }; echo STEP_WESTON_UP",
            /wayland-\d[\s\S]*STEP_WESTON_UP/],
        ["timeout 20 weston-simple-egl -f 2>&1 | tail -3; echo STEP_EGL_DONE", /STEP_EGL_DONE/,
            { screenshot: "weston-simple-egl", after: 12000 }],
        ["timeout 10 weston-simple-shm 2>&1 | tail -3; echo STEP_SHM_DONE", /STEP_SHM_DONE/,
            { screenshot: "weston-simple-shm", after: 6000 }],
        ["grep -i -E 'error|renderer|GL version|EGL' /tmp/weston.log | head -20; echo STEP_WESTON_LOG", /STEP_WESTON_LOG/],
        // the page's size changes (virtio_gpu tells the guest; the others ignore it)
        ["HOST set_display_size 1280 800", null],
        ["sleep 10; tail -6 /tmp/weston.log; echo STEP_WESTON_RESIZE", /STEP_WESTON_RESIZE/, { screenshot: "weston-host-resize", after: 9000 }],
    ],
    // shader model 4.1 (vmware_svga's dx10.1): vmwgfx makes SM4_1 contexts,
    // Mesa offers what that adds to GL 3.3 (Mesa's svga needs SM5 for GL 4),
    // and multisamples: kmscube with 4x MSAA
    sm41: [
        ["mkdir -p /mnt/repo && tar -xf /dev/sda -C /mnt/repo && echo STEP_REPO_OK", /STEP_REPO_OK/],
        [APK + " kmscube mesa-dri-gallium mesa-utils >/tmp/apk.log 2>&1; echo STEP_APK_RC=$?; tail -5 /tmp/apk.log", /STEP_APK_RC=0/],
        [`modprobe ${DRIVER} && sleep 2 && ls /dev/dri && echo STEP_DRM_OK`, /STEP_DRM_OK/],
        ["dmesg | grep -i -E 'shader model|dx2|capabilities' | tail -8; echo STEP_DMESG_DONE", /shader model: SM4_1[\s\S]*STEP_DMESG_DONE/],
        ["eglinfo -B -p gbm 2>&1 | grep -E 'OpenGL core profile (version|shading)' | head -4; echo STEP_EGLINFO_DONE",
            /OpenGL core profile version: 3\.3/],
        ["eglinfo -p gbm 2>&1 | grep -o -E 'GL_ARB_(texture_cube_map_array|texture_gather|draw_buffers_blend|sample_shading|texture_query_lod)' | sort -u; echo STEP_EXTENSIONS_DONE",
            /GL_ARB_draw_buffers_blend[\s\S]*GL_ARB_sample_shading[\s\S]*GL_ARB_texture_cube_map_array[\s\S]*GL_ARB_texture_gather[\s\S]*GL_ARB_texture_query_lod/],
        // (it starts slower than without MSAA)
        ["kmscube -s 4 -c 400 2>&1 | grep -E 'Rendered|renderer|samples|failed'", /Rendered [1-9]\d* frames/,
            { screenshot: "kmscube-msaa", after: 5000 }],
        ["kmscube -M rgba -c 200 2>&1 | grep -E 'Rendered|renderer'", /Rendered [1-9]\d* frames/,
            { screenshot: "kmscube-rgba", after: 2500 }],
    ],
    // shader model 5 (vmware_svga's dx11): vmwgfx makes SM5 contexts with
    // GL 4.3's extras, Mesa reports GL 4.3 with compute, tessellation,
    // SSBOs and images; kmscube with 8x MSAA
    sm5: [
        ["mkdir -p /mnt/repo && tar -xf /dev/sda -C /mnt/repo && echo STEP_REPO_OK", /STEP_REPO_OK/],
        [APK + " kmscube mesa-dri-gallium mesa-utils >/tmp/apk.log 2>&1; echo STEP_APK_RC=$?; tail -5 /tmp/apk.log", /STEP_APK_RC=0/],
        [`modprobe ${DRIVER} && sleep 2 && ls /dev/dri && echo STEP_DRM_OK`, /STEP_DRM_OK/],
        ["dmesg | grep -i -E 'shader model|dx3' | tail -8; echo STEP_DMESG_DONE", /shader model: SM_5_1X[\s\S]*STEP_DMESG_DONE/],
        ["eglinfo -B -p gbm 2>&1 | grep -E 'OpenGL core profile (version|shading)' | head -4; echo STEP_EGLINFO_DONE",
            /OpenGL core profile version: 4\.3/],
        ["eglinfo -p gbm 2>&1 | grep -o -E 'GL_ARB_(compute_shader|tessellation_shader|shader_storage_buffer_object|shader_image_load_store|gpu_shader5)' | sort -u; echo STEP_EXTENSIONS_DONE",
            /GL_ARB_compute_shader[\s\S]*GL_ARB_gpu_shader5[\s\S]*GL_ARB_shader_image_load_store[\s\S]*GL_ARB_shader_storage_buffer_object[\s\S]*GL_ARB_tessellation_shader/],
        ["kmscube -s 8 -c 400 2>&1 | grep -E 'Rendered|renderer|samples|failed'", /Rendered [1-9]\d* frames/,
            { screenshot: "kmscube-msaa8", after: 5000 }],
        ["kmscube -M rgba -c 200 2>&1 | grep -E 'Rendered|renderer'", /Rendered [1-9]\d* frames/,
            { screenshot: "kmscube-rgba", after: 2500 }],
    ],
    // tests/x64/gltest.c on the adapter's 3D driver (virgl, svga): each
    // test's picture compared with llvmpipe's
    gltest: [
        ["mkdir -p /mnt/repo && tar -xf /dev/sda -C /mnt/repo && echo STEP_REPO_OK", /STEP_REPO_OK/],
        [APK_VIRGL + " >/tmp/apk.log 2>&1; echo STEP_APK_RC=$?; grep -i -A3 error /tmp/apk.log | head", /STEP_APK_RC=0/],
        [`modprobe ${DRIVER} && sleep 2 && ls /dev/dri && echo STEP_DRM_OK`, /STEP_DRM_OK/],
        // (virtio_gpu: its features, and the host visible memory at level virgl43-hostmem)
        ["dmesg | grep -i -E 'features:|host memory window|shader model' | tail -4; echo STEP_DMESG_DONE", /STEP_DMESG_DONE/],
        ["tar -xf /dev/sdb -C /tmp && LIBGL_ALWAYS_SOFTWARE=1 /tmp/gltest ref 2>&1 | grep -E '^GLTEST (renderer|done|egl)|GL error|^shader|^link'; echo STEP_REF_DONE",
            /llvmpipe[\s\S]*STEP_REF_DONE/],
        ["/tmp/gltest cmp >/tmp/gltest.log 2>&1; grep -v '^GLIMG' /tmp/gltest.log; grep -q FAIL /tmp/gltest.log && grep '^GLIMG' /tmp/gltest.log; " +
            "dmesg | grep -i -A2 segfault | tail -4; echo STEP_GLTEST_DONE", /GLTEST done 0 failures[\s\S]*STEP_GLTEST_DONE/],
    ],
    // virtio_gpu's 3D (GPU_LEVEL=virgl): Mesa's virgl driver on the capsets,
    // what it reports, and kmscube
    // (Alpine 3.24's Mesa has no virgl driver: 3.23's, from v3.23/ of the repository)
    virgl: [
        ["mkdir -p /mnt/repo && tar -xf /dev/sda -C /mnt/repo && echo STEP_REPO_OK", /STEP_REPO_OK/],
        ["free -m | head -2; df -m / | tail -1; echo STEP_MEMORY_DONE", /STEP_MEMORY_DONE/],
        [APK_VIRGL + " kmscube mesa-utils mesa-demos weston weston-backend-drm weston-shell-desktop weston-clients seatd " +
            ">/tmp/apk.log 2>&1; echo STEP_APK_RC=$?; grep -i -A3 error /tmp/apk.log | head -20", /STEP_APK_RC=[02]/],
        [`modprobe ${DRIVER} && sleep 2 && ls /dev/dri && echo STEP_DRM_OK`, /STEP_DRM_OK/],
        ["dmesg | grep -i -E 'features:|capset|virgl' | tail -8; echo STEP_DMESG_DONE", /\+virgl[\s\S]*STEP_DMESG_DONE/],
        // which of GL 3.0's and GLES 3.0's prerequisites Mesa does not offer
        ["eglinfo -p gbm 2>&1 | sed -n '/compatibility profile extensions/,/OpenGL ES profile/p' | tr ',' '\\n' | sed 's/^ *//' | sort -u > /tmp/ext.txt; " +
            "for e in GL_ARB_color_buffer_float GL_ARB_depth_buffer_float GL_ARB_half_float_vertex GL_ARB_map_buffer_range " +
            "GL_ARB_shader_texture_lod GL_ARB_texture_float GL_ARB_texture_rg GL_ARB_texture_compression_rgtc GL_EXT_draw_buffers2 " +
            "GL_ARB_framebuffer_object GL_EXT_framebuffer_sRGB GL_EXT_packed_float GL_EXT_texture_array GL_EXT_texture_shared_exponent " +
            "GL_EXT_transform_feedback GL_NV_conditional_render GL_EXT_texture_sRGB GL_EXT_pixel_buffer_object GL_ARB_draw_instanced " +
            "GL_ARB_texture_buffer_object GL_ARB_uniform_buffer_object GL_ARB_texture_rectangle GL_NV_primitive_restart " +
            "GL_ARB_copy_buffer GL_EXT_texture_integer GL_ARB_texture_multisample GL_ARB_depth_clamp GL_ARB_ES3_compatibility " +
            "GL_ARB_draw_elements_base_vertex GL_EXT_provoking_vertex GL_EXT_vertex_array_bgra GL_EXT_texture_snorm " +
            "GL_ARB_seamless_cube_map GL_ARB_sync GL_ARB_fragment_coord_conventions GL_ARB_provoking_vertex " +
            "GL_ARB_blend_func_extended GL_ARB_explicit_attrib_location GL_ARB_occlusion_query2 GL_ARB_sampler_objects " +
            "GL_ARB_shader_bit_encoding GL_ARB_texture_rgb10_a2ui GL_ARB_texture_swizzle GL_ARB_timer_query " +
            "GL_ARB_instanced_arrays GL_ARB_vertex_type_2_10_10_10_rev; do grep -q \"^$e$\" /tmp/ext.txt || echo MISSING $e; done; " +
            "wc -l < /tmp/ext.txt; echo STEP_MISSING_DONE", /STEP_MISSING_DONE/],
        ["HOST stats", null],
        ["eglinfo -B -p gbm 2>&1 | grep -E 'OpenGL.*(renderer|version)' | head -12; echo STEP_EGLINFO_DONE", /virgl[\s\S]*STEP_EGLINFO_DONE/],
        // tests/x64/gltest.c: llvmpipe's pictures, then virgl's compared with them
        ["tar -xf /dev/sdb -C /tmp && LIBGL_ALWAYS_SOFTWARE=1 /tmp/gltest ref 2>&1 | grep -E '^GLTEST (renderer|done|egl)|GL error|^shader|^link'; echo STEP_REF_DONE",
            /llvmpipe[\s\S]*STEP_REF_DONE/],
        ["/tmp/gltest cmp >/tmp/gltest.log 2>&1; grep -v '^GLIMG' /tmp/gltest.log; grep -q FAIL /tmp/gltest.log && grep '^GLIMG' /tmp/gltest.log; echo STEP_GLTEST_DONE",
            /STEP_GLTEST_DONE/],
        ["kmscube -c 300 2>&1 | grep -E 'Rendered|renderer|failed|error' | head -5", /Rendered [1-9]\d* frames/,
            { screenshot: "kmscube", after: 4000 }],
        ["kmscube -M rgba -c 300 2>&1 | grep -E 'Rendered|failed|error' | head -5", /Rendered [1-9]\d* frames/,
            { screenshot: "kmscube-rgba", after: 4000 }],
        // a snapshot while kmscube draws (the 3D resources and the context
        // go into it and come back), then the tests again
        // (stdin a pipe nothing comes through: kmscube stops at the first input)
        ["sleep 1000 | kmscube -M rgba -c 100000 > /tmp/kmscube.log 2>&1 & sleep 6; echo STEP_BACKGROUND", /STEP_BACKGROUND/],
        ["HOST snapshot", null],
        ["sleep 3; echo STEP_AFTER_SNAPSHOT", /STEP_AFTER_SNAPSHOT/, { screenshot: "kmscube-after-snapshot", after: 2000 }],
        // (it went on drawing: SUBMIT_3D, 519, went on)
        ["HOST stats", null],
        ["pkill kmscube; sleep 1; grep -c Rendered /tmp/kmscube.log; tail -2 /tmp/kmscube.log; echo STEP_KILLED", /STEP_KILLED/],
        ["/tmp/gltest cmp 2>&1 | grep -E 'FAIL|done'; echo STEP_GLTEST_AGAIN", /GLTEST done 0 failures[\s\S]*STEP_GLTEST_AGAIN/],
        ["seatd -g video >/tmp/seatd.log 2>&1 & sleep 1; export XDG_RUNTIME_DIR=/tmp/xdg; mkdir -p -m 700 $XDG_RUNTIME_DIR; " +
            "(weston --backend=drm --shell=desktop --idle-time=0 --continue-without-input >/tmp/weston.log 2>&1 &); sleep 15; export WAYLAND_DISPLAY=$(ls $XDG_RUNTIME_DIR | grep -m1 '^wayland-[0-9]*$'); echo $WAYLAND_DISPLAY; " +
            "[ -n \"$WAYLAND_DISPLAY\" ] || { tail -25 /tmp/weston.log /tmp/seatd.log; ps; dmesg | tail -15; }; echo STEP_WESTON_UP",
            /wayland-\d[\s\S]*STEP_WESTON_UP/],
        ["timeout 20 weston-simple-egl -f 2>&1 | tail -3; echo STEP_EGL_DONE", /STEP_EGL_DONE/,
            { screenshot: "weston-simple-egl", after: 12000 }],
        ["timeout 15 es2gears_wayland 2>&1 | tail -3; echo STEP_GEARS_DONE", /STEP_GEARS_DONE/,
            { screenshot: "es2gears", after: 10000 }],
        ["grep -i -E 'error|renderer|GL version|EGL' /tmp/weston.log | head -20; echo STEP_WESTON_LOG", /STEP_WESTON_LOG/],
    ],
    // virtio_gpu's Vulkan (GPU_LEVEL=venus): Mesa's venus driver on the
    // device's Venus contexts (src/graphics_adapters/virtio_gpu/venus.js),
    // what vulkaninfo reports, next to lavapipe's
    venus: [
        ...(system_disk ? [] : [
            ["mkdir -p /mnt/repo && tar -xf /dev/sda -C /mnt/repo && echo STEP_REPO_OK", /STEP_REPO_OK/],
            [APK + " mesa-vulkan-virtio mesa-vulkan-swrast vulkan-loader vulkan-tools >/tmp/apk.log 2>&1; echo STEP_APK_RC=$?; " +
                "grep -i -A3 error /tmp/apk.log | head; ls /usr/share/vulkan/icd.d/", /STEP_APK_RC=0/],
        ]),
        [`modprobe ${DRIVER} && sleep 2 && ls /dev/dri && echo STEP_DRM_OK`, /STEP_DRM_OK/],
        ["dmesg | grep -i -E 'features:|capset|host memory window' | tail -6; echo STEP_DMESG_DONE", /\+context_init[\s\S]*STEP_DMESG_DONE/],
        // ARM lavapipe can crash in individual cases. Keep its process isolation.
        ...(arm ? [
            ["VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/lvp_icd.x86_64.json vulkaninfo --summary > /tmp/lvp.txt 2>&1; echo rc=$?; " +
                "grep -E 'apiVersion|deviceName|driverName' /tmp/lvp.txt || head -30 /tmp/lvp.txt; echo STEP_LAVAPIPE_DONE", /STEP_LAVAPIPE_DONE/],
            ["VN_DEBUG=init VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/virtio_icd.x86_64.json vulkaninfo --summary 2>&1 | tail -40; echo STEP_SUMMARY_DONE",
                /Venus[\s\S]*STEP_SUMMARY_DONE/],
            ["HOST stats", null],
            ["VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/virtio_icd.x86_64.json vulkaninfo > /tmp/vulkaninfo.txt 2>&1; echo STEP_VULKANINFO_RC=$?; " +
                "wc -l < /tmp/vulkaninfo.txt; grep -i -E 'error|abort|fail' /tmp/vulkaninfo.txt | head -10", /STEP_VULKANINFO_RC=0/],
            ["tar -xf /dev/sdb -C /tmp && for t in $(/tmp/vktest list); do VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/lvp_icd.x86_64.json " +
                "/tmp/vktest $t > /tmp/lvp-$t.log 2>&1; echo \"VKTEST-LVP $t rc=$? $(grep -E 'VKTEST '$t' (ok|FAIL)' /tmp/lvp-$t.log)\"; done; echo STEP_LVP_DONE",
                /STEP_LVP_DONE/],
            ["VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/virtio_icd.x86_64.json /tmp/vktest " + (process.env.VKTEST_ONLY || "") +
                " 2>&1 | grep -E 'VKTEST|rror|abort'; echo STEP_VKTEST_DONE",
                /VKTEST done 0 failures[\s\S]*STEP_VKTEST_DONE/],
        ] : dxvk_disk ? [["HOST set_display_size 1280 1024", null], ["HOST dxvk-gt1", null]] : [
            ["tar -xf /dev/sdb -C /tmp && " + (venus_icd_library ?
                "sed -i 's|\"library_path\"[[:space:]]*:[[:space:]]*\"[^\"]*\"|\"library_path\": \"/tmp/libvulkan_virtio.so\"|' /usr/share/vulkan/icd.d/virtio_icd.x86_64.json && " +
                "grep -Fq /tmp/libvulkan_virtio.so /usr/share/vulkan/icd.d/virtio_icd.x86_64.json && " : "") +
                "echo STEP_VKTEST_READY", /STEP_VKTEST_READY/],
            ...(process.env.GPU_VENUS_WSI_SNAPSHOT === "1" ? [["HOST wsi-snapshot", null]] : []),
            ...(p3_steps.length ? p3_steps.map(name => ["HOST " + name, null]) : [[device_scope_cts ? "HOST device-scope-cts" : address_snapshot ? "HOST address-snapshot" : ycbcr_snapshot ? "HOST ycbcr-snapshot" :
                host_image_copy ? "HOST host-image-copy" : descriptor_pressure ? "HOST descriptor-pressure" :
                    transfer_queue ? "HOST transfer-queue" : "HOST venus-baseline", null]]),
        ]),
        ["HOST stats", null],
    ],
    // Venus's WSI (GPU_LEVEL=venus): vkcube on weston, through the driver's
    // software WSI (no dma-buf: each frame copied into a host visible buffer,
    // then into weston's wl_shm buffer); weston draws with pixman (Alpine
    // 3.24's Mesa has no GL driver for virtio-gpu)
    vkcube: [
        ["mkdir -p /mnt/repo && tar -xf /dev/sda -C /mnt/repo && echo STEP_REPO_OK", /STEP_REPO_OK/],
        // (the repository lacks two install_if packages: seatd-openrc, gstreamer-ptp-helper)
        [APK + " mesa-vulkan-virtio mesa-vulkan-swrast vulkan-loader vulkan-tools weston weston-backend-drm weston-shell-desktop seatd >/tmp/apk.log 2>&1; " +
            "echo STEP_APK_RC=$?; grep -i error /tmp/apk.log | head -5; command -v weston vkcube seatd >/dev/null && echo STEP_APK_PROGRAMS", /STEP_APK_PROGRAMS/],
        [`modprobe ${DRIVER} && sleep 2 && ls /dev/dri && echo STEP_DRM_OK`, /STEP_DRM_OK/],
        ["VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/virtio_icd.x86_64.json vulkaninfo 2>/dev/null | grep -E '(VK_KHR_swapchain|VK_KHR_external_semaphore_fd|VK_KHR_external_fence_fd) ' | sort -u; " +
            "echo STEP_EXTENSIONS_DONE", /VK_KHR_swapchain[\s\S]*STEP_EXTENSIONS_DONE/],
        ["seatd -g video >/tmp/seatd.log 2>&1 & sleep 1; export XDG_RUNTIME_DIR=/tmp/xdg; mkdir -p -m 700 $XDG_RUNTIME_DIR; " +
            "(weston --backend=drm --renderer=pixman --shell=desktop --idle-time=0 --continue-without-input >/tmp/weston.log 2>&1 &); sleep 15; " +
            "export WAYLAND_DISPLAY=$(ls $XDG_RUNTIME_DIR | grep -m1 '^wayland-[0-9]*$'); echo $WAYLAND_DISPLAY; " +
            "[ -n \"$WAYLAND_DISPLAY\" ] || { tail -25 /tmp/weston.log /tmp/seatd.log; ps; dmesg | tail -15; }; echo STEP_WESTON_UP",
            /wayland-\d[\s\S]*STEP_WESTON_UP/],
        // what the Wayland surface offers (formats, present modes, extents)
        ["VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/virtio_icd.x86_64.json vulkaninfo 2>&1 | sed -n '/Presentable Surfaces/,/Device Properties and Extensions/p' | " +
            "grep -v -E '^\\s*$' | head -60; echo STEP_SURFACE_DONE", /STEP_SURFACE_DONE/],
        // (lavapipe's first: vkcube itself on this weston)
        ["VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/lvp_icd.x86_64.json timeout 60 vkcube --wsi wayland --c 20 > /tmp/vkcube-lvp.log 2>&1; " +
            "echo STEP_LVP_RC=$?; tail -5 /tmp/vkcube-lvp.log; dmesg | grep -i segfault | tail -3", /STEP_LVP_RC=/],
        // (frames per second: the frames over the seconds they took)
        ["S=$(date +%s); MESA_LOG_LEVEL=debug VN_DEBUG=result VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/virtio_icd.x86_64.json timeout 120 vkcube --wsi wayland --c " +
            (process.env.VKCUBE_FRAMES || 1000) + " > /tmp/vkcube.log 2>&1; echo STEP_VKCUBE_RC=$? seconds=$(($(date +%s) - S)); tail -15 /tmp/vkcube.log; " +
            "dmesg | grep -i segfault | tail -2", /STEP_VKCUBE_RC=0/,
            { screenshot: "vkcube", after: 12000 }],
        ["HOST stats", null],
        // a snapshot while vkcube draws: the Venus context, its objects
        // and the GPU's contents go into it and come back; vkcube goes on
        ["(VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/virtio_icd.x86_64.json vkcube --wsi wayland --c 1000000 > /tmp/vkcube-bg.log 2>&1 &); " +
            "sleep 8; echo STEP_BACKGROUND", /STEP_BACKGROUND/, { screenshot: "vkcube-before-snapshot", after: 7000 }],
        ["HOST snapshot", null],
        ["sleep 6; echo STEP_AFTER_SNAPSHOT", /STEP_AFTER_SNAPSHOT/, { screenshot: "vkcube-after-snapshot", after: 5000 }],
        ["HOST stats", null],
        ["pidof vkcube && echo STEP_VKCUBE_ALIVE; pkill vkcube; sleep 1; tail -5 /tmp/vkcube-bg.log; echo STEP_KILLED", /STEP_VKCUBE_ALIVE[\s\S]*STEP_KILLED/],
        ["grep -i -E 'error|warn' /tmp/weston.log | head -10; echo STEP_WESTON_LOG", /STEP_WESTON_LOG/],
    ],
    // what Android's graphics needs of the kernel's KMS (docs/plan/arm64-virt-android16-plan.md
    // P7.3; GPU_LEVEL=virgl43-hostmem, for the fences): the planes (a primary
    // and a cursor), an atomic mode set, the cursor, dma-buf PRIME from GBM
    // to weston (linux-dmabuf) and explicit synchronization with sync files
    // (EGL_ANDROID_native_fence_sync, weston's linux-explicit-synchronization)
    kms: [
        ["mkdir -p /mnt/repo && tar -xf /dev/sda -C /mnt/repo && echo STEP_REPO_OK", /STEP_REPO_OK/],
        [APK_VIRGL + " libdrm-tests mesa-utils weston weston-backend-drm weston-shell-desktop weston-clients seatd " +
            ">/tmp/apk.log 2>&1; echo STEP_APK_RC=$?; command -v modetest weston weston-simple-dmabuf-egl eglinfo >/dev/null && echo STEP_APK_PROGRAMS",
            /STEP_APK_PROGRAMS/],
        [`modprobe ${DRIVER} && sleep 2 && ls /dev/dri && echo STEP_DRM_OK`, /STEP_DRM_OK/],
        ["modetest -M virtio_gpu -p 2>&1 | grep -E -A2 '^[0-9]+\\s+[0-9]+\\s+[0-9]+' | head -12; " +
            "modetest -M virtio_gpu -p | awk '/^Planes:/ {p=1} p && /^[0-9]/ {n++} END {print \"STEP_PLANES \" n}'",
            /STEP_PLANES [2-9]/],
        // (the connector, the CRTC and the primary plane: an atomic commit of
        // the mode and the plane with modetest's test pattern)
        ["C=$(modetest -M virtio_gpu -c | awk '$3==\"connected\" {print $1; exit}'); " +
            "R=$(modetest -M virtio_gpu -p | awk '/^CRTCs:/ {c=1; next} c && /^[0-9]/ {print $1; exit}'); " +
            "P=$(modetest -M virtio_gpu -p | awk '/^Planes:/ {p=1; next} p && /^[0-9]/ {print $1; exit}'); echo $C $R $P; " +
            "sleep 10 | modetest -M virtio_gpu -a -s $C@$R:1024x768 -P $P@$R:1024x768 > /tmp/atomic.log 2>&1; head -6 /tmp/atomic.log; " +
            "echo ATOMIC_FAILURES $(grep -c -i -E 'fail|invalid' /tmp/atomic.log); echo STEP_ATOMIC", /ATOMIC_FAILURES 0\r?\nSTEP_ATOMIC/,
            { screenshot: "atomic-modeset", after: 6000 }],
        ["sleep 12 | modetest -M virtio_gpu -s $C:1024x768 -C 2>&1 | head -4; echo STEP_CURSOR", /STEP_CURSOR/,
            { screenshot: "cursor", after: 8000 }],
        ["HOST stats", null],
        ["eglinfo -p gbm 2>&1 | grep -o -E 'EGL_ANDROID_native_fence_sync|EGL_EXT_image_dma_buf_import|EGL_MESA_image_dma_buf_export' | sort -u; echo STEP_EGL_EXTENSIONS",
            /EGL_ANDROID_native_fence_sync[\s\S]*EGL_EXT_image_dma_buf_import[\s\S]*STEP_EGL_EXTENSIONS/],
        ["seatd -g video >/tmp/seatd.log 2>&1 & sleep 1; export XDG_RUNTIME_DIR=/tmp/xdg; mkdir -p -m 700 $XDG_RUNTIME_DIR; " +
            "(weston --backend=drm --shell=desktop --idle-time=0 --continue-without-input >/tmp/weston.log 2>&1 &); sleep 15; export WAYLAND_DISPLAY=$(ls $XDG_RUNTIME_DIR | grep -m1 '^wayland-[0-9]*$'); echo $WAYLAND_DISPLAY; " +
            "[ -n \"$WAYLAND_DISPLAY\" ] || { tail -25 /tmp/weston.log /tmp/seatd.log; ps; dmesg | tail -15; }; echo STEP_WESTON_UP",
            /wayland-\d[\s\S]*STEP_WESTON_UP/],
        ["weston-simple-dmabuf-egl --help 2>&1 | head -30; echo STEP_HELP", /STEP_HELP/],
        // (dma-buf from GBM through linux-dmabuf; then with explicit
        // synchronization: acquire and release fences as sync files)
        ["timeout 20 weston-simple-dmabuf-egl 2>&1 | tail -4; echo STEP_DMABUF rc=$?", /STEP_DMABUF/,
            { screenshot: "dmabuf", after: 15000 }],
        ["timeout 20 weston-simple-dmabuf-egl -e 1 2>&1 | tail -4; echo STEP_EXPLICIT", /STEP_EXPLICIT/,
            { screenshot: "dmabuf-explicit-sync", after: 15000 }],
        ["grep -i -E 'dmabuf|explicit|sync|error' /tmp/weston.log | head -12; echo STEP_WESTON_LOG", /explicit sync: yes[\s\S]*STEP_WESTON_LOG/],
        ["HOST stats", null],
    ],
    // input on the desktop (the virt machine's virtio-input, P7.4): weston
    // with its input devices (no --continue-without-input), text typed into
    // weston-terminal (which runs it), the pointer moved and clicked, and
    // two touches on the multi-touch screen read from its evdev node
    input: [
        ["mkdir -p /mnt/repo && tar -xf /dev/sda -C /mnt/repo && echo STEP_REPO_OK", /STEP_REPO_OK/],
        [APK + " mesa-dri-gallium weston weston-backend-drm weston-shell-desktop weston-terminal weston-clients seatd " +
            ">/tmp/apk.log 2>&1; echo STEP_APK_RC=$?; grep -i error /tmp/apk.log | head -5; " +
            "command -v weston weston-terminal seatd >/dev/null && echo STEP_APK_PROGRAMS", /STEP_APK_PROGRAMS/],
        [`modprobe ${DRIVER}; modprobe evdev; modprobe virtio_input; sleep 2; ls /dev/dri /dev/input; echo STEP_DRM_OK`, /event\d[\s\S]*STEP_DRM_OK/],
        // (the live system has eudev's libudev but no udevd: libinput takes
        // only devices whose udev properties say they are input devices, so
        // the database entries udevd's input_id would write are written here)
        ["mkdir -p /run/udev/data; for e in /sys/class/input/event*; do t=; case \"$(cat $e/device/name)\" in " +
            "*Keyboard) t='ID_INPUT_KEY=1 ID_INPUT_KEYBOARD=1';; *Tablet) t='ID_INPUT_MOUSE=1';; *MultiTouch) t='ID_INPUT_TOUCHSCREEN=1';; esac; " +
            "{ echo I:1; echo E:ID_INPUT=1; for p in $t; do echo E:$p; done; echo G:seat; echo Q:seat; echo V:1; } > /run/udev/data/c$(cat $e/dev); done; " +
            "grep -c ID_INPUT=1 /run/udev/data/c13:*; echo STEP_UDEV_DATA", /STEP_UDEV_DATA/],
        ["seatd -g video >/tmp/seatd.log 2>&1 & sleep 1; export XDG_RUNTIME_DIR=/tmp/xdg; mkdir -p -m 700 $XDG_RUNTIME_DIR; " +
            "(weston --backend=drm --shell=desktop --idle-time=0 >/tmp/weston.log 2>&1 &); sleep 20; export WAYLAND_DISPLAY=$(ls $XDG_RUNTIME_DIR | grep -m1 '^wayland-[0-9]*$'); echo $WAYLAND_DISPLAY; " +
            "[ -n \"$WAYLAND_DISPLAY\" ] || { tail -25 /tmp/weston.log /tmp/seatd.log; ps; dmesg | tail -15; }; echo STEP_WESTON_UP",
            /wayland-\d[\s\S]*STEP_WESTON_UP/],
        ["grep -i -E 'input device|keyboard|pointer|touch' /tmp/weston.log | head -12; echo STEP_INPUT_DEVICES",
            /Virtio Keyboard[\s\S]*Virtio Tablet[\s\S]*STEP_INPUT_DEVICES/],
        ["(weston-terminal --shell=/bin/sh >/tmp/terminal.log 2>&1 &); sleep 20; echo STEP_TERMINAL", /STEP_TERMINAL/],
        ["HOST pointer 0.5 0.5", null],
        ["HOST click", null],
        ["HOST type touch /tmp/typed\n", null],
        ["sleep 8; [ -e /tmp/typed ] && echo TYPED_FILE_EXISTS; grep -c SYN_DROPPED /tmp/weston.log; echo STEP_TYPED", /\nTYPED_FILE_EXISTS[\s\S]*STEP_TYPED/,
            { screenshot: "weston-typed", after: 6000 }],
        // (the multi-touch screen's events as the guest's evdev reads them,
        // for 15 s: two touches, tracking IDs 0 and 1, the first at x 0.25
        // (0x2000), BTN_TOUCH down; then both lifted, BTN_TOUCH up)
        ["for e in /sys/class/input/event*; do grep -q MultiTouch $e/device/name && M=/dev/input/${e##*/}; done; " +
            "(timeout 15 dd if=$M bs=24 2>/dev/null | hexdump -v -e '24/1 \"%02x\" \"\\n\"' | sed 's/^/GPU_EVT /' > /tmp/touch.txt &); sleep 2; echo STEP_TOUCH_READY",
            /STEP_TOUCH_READY/],
        ["HOST touch 0.25 0.25 0.75 0.5", null],
        ["HOST touch", null],
        ["sleep 16; cut -c 41- /tmp/touch.txt | tr '\\n' ' '; echo; echo STEP_TOUCHED",
            /0300390000000000 0300350000200000[\s\S]*0300390001000000[\s\S]*01004a0101000000[\s\S]*03003900ffffffff[\s\S]*01004a0100000000[\s\S]*STEP_TOUCHED/],
    ],
    // the page's size reaching the guest (virtio_gpu): a display event, the
    // new preferred mode, which a KMS client then sets
    resize: [
        ["mkdir -p /mnt/repo && tar -xf /dev/sda -C /mnt/repo && echo STEP_REPO_OK", /STEP_REPO_OK/],
        [APK + " kmscube libdrm-tests mesa-dri-gallium >/tmp/apk.log 2>&1; echo STEP_APK_RC=$?; tail -5 /tmp/apk.log", /STEP_APK_RC=0/],
        [`modprobe ${DRIVER} && sleep 2 && ls /dev/dri && echo STEP_DRM_OK`, /STEP_DRM_OK/],
        ["dmesg | grep -i -E 'virtio_gpu|virtio-pci|fb0|features:|scanouts' | tail -12; echo STEP_DMESG_DONE", /\+edid[\s\S]*STEP_DMESG_DONE/],
        ["cat /sys/class/drm/card*-Virtual-1/modes | head -3; echo STEP_MODES_DONE", /^1024x768\r?$/m],
        ["SCREENSHOT console", null],
        ["HOST set_display_size 1280 800", null],
        // (sysfs lists what fbdev's probe kept, which is no larger than its
        // frame buffer; a KMS client's probe sees every mode)
        ["sleep 3; modetest -M virtio_gpu -c | grep -m3 -E '#[0-9]+ '; echo STEP_MODES_DONE", /#0 1280x800 [\s\S]*preferred[\s\S]*STEP_MODES_DONE/],
        ["C=$(modetest -M virtio_gpu -c | awk '$3==\"connected\" {print $1; exit}'); sleep 10 | modetest -M virtio_gpu -s $C:1280x800 2>&1 | head -4",
            /setting mode 1280x800/, { screenshot: "modetest-1280x800", after: 7000 }],
        // a snapshot taken and restored with the mode set: the guest carries on
        ["HOST snapshot", null],
        ["SCREENSHOT restored", null],
        ["cat /sys/class/drm/card*-Virtual-1/status; echo STEP_RESTORED", /connected[\s\S]*STEP_RESTORED/],
        ["kmscube -c 100 2>&1 | grep -E 'Rendered|renderer'", /Rendered [1-9]\d* frames/,
            { screenshot: "kmscube", after: 20000 }],
        // (the commands the guest sent: blob ones at the levels with blobs)
        ["HOST stats", null],
    ],
};
// (GPU_SCENARIO=custom: the steps in the JSON file GPU_STEPS, [command, pattern source, options], for debugging)
if(scenario === "custom")
{
    SCENARIOS.custom = JSON.parse(fs.readFileSync(process.env.GPU_STEPS, "utf8")).map(([command, pattern, options]) =>
        [command, pattern === null ? null : new RegExp(pattern), ...(options ? [options] : [])]);
}
assert.ok(SCENARIOS[scenario], "unknown GPU_SCENARIO " + scenario);
// (the repository's and the test programs' disks: $REPO and $TESTS, set
// after the login; the Vulkan ICDs are the architecture's)
// (the arm64 guest's programs start about three times slower: its sleeps
// and timeouts are three times as long)
const steps = SCENARIOS[scenario].map(([command, ...rest]) => [command.replaceAll("/dev/sda", "$REPO").replaceAll("/dev/sdb", "$TESTS")
    .replaceAll(".x86_64.json", "." + arch + ".json")
    .replace(/\b(sleep|timeout) (\d+)([; ])/g, (match, verb, seconds, after) => arm ? `${verb} ${seconds * 3}${after}` : match), ...rest]);
const DISKS = arm ? "REPO=; TESTS=; for d in /sys/block/vd*; do case \"$(cat $d/serial 2>/dev/null)\" in " +
    "a64gpurepo) REPO=/dev/${d##*/};; a64gputests) TESTS=/dev/${d##*/};; esac; done; echo STEP_DISKS $REPO $TESTS" :
    "REPO=/dev/sda; TESTS=/dev/sdb; echo STEP_DISKS $REPO $TESTS";


const large_live_root = !system_disk && ["virgl", "venus", "vkcube"].includes(scenario);
// Ordinary installed guests without the qualified ICD keep the legacy profile.
// Explicit experiment flags and requests for older APIs always take precedence.
const auto14 = !!(venus_baseline && system_disk && venus_icd_library && process.env.GPU_RENDERER === "chrome" &&
    process.env.GPU_LEVEL === "venus" && !candidate_api && !process.env.VKTEST_API && !process.env.VKTEST_ONLY &&
    !process.env.MESA_VK_VERSION_OVERRIDE && !experiments.length &&
    !Object.keys(process.env).some(k => k.startsWith("GPU_VENUS_") &&
        !["GPU_VENUS_ICD_LIBRARY", "GPU_VENUS_WSI_SNAPSHOT"].includes(k)));
const memory_size = Number(process.env.LINUX_GPU_MEMORY || (dxvk_disk || full_cts || auto14 ? 2048 : arm || large_live_root ? 1536 : 1024)) * 1048576;
const release_build = !!+process.env.TEST_RELEASE_BUILD;
const full_runtime = full_cts || auto14 ? runtime_fingerprint(root, system_disk ? [system_disk] :
    [iso, repo, directory + "boot/vmlinuz-virt", directory + "boot/initramfs-virt"], process.env.WASM_PATH, release_build, memory_size) : null;
const { V86 } = await import(release_build ? "../../build/libv86.mjs" : "../../src/main.js");
if(core14_candidate || auto14)
{
    const directory = path.join(root, "src/graphics_adapters/virtio_gpu");
    const files = release_build ? [path.join(root, "build/v86-virtio-gpu.js")] :
        fs.readdirSync(directory).filter(file => file.endsWith(".js")).sort().map(file => path.join(directory, file));
    const fingerprint = () => {
        const hash = createHash("sha256");
        for(const file of files) hash.update(path.basename(file) + "\0").update(fs.readFileSync(file));
        return hash.digest("hex");
    };
    baseline.venusModelSha256 = fingerprint();
    await import(release_build ? "../../build/v86-virtio-gpu.js" : "../../src/graphics_adapters/virtio_gpu/plugin.js");
    assert.equal(fingerprint(), baseline.venusModelSha256, "Venus device model changed while being loaded");
}
const sink = new PictureSink();
// A 3D level needs a renderer: the real one in a headless Chrome
// (GPU_RENDERER=chrome, tests/x64/gpu_remote_renderer.mjs), or one that
// records the batches into a trace (tests/x64/gpu_trace.mjs) and renders nothing
// tests/x64/gltest.c for the scenarios that run it (/dev/sdb): built here
// with clang and rust-lld against musl's libc and Mesa's libEGL, taken from
// the repository's Alpine 3.23 packages
function build_gltest()
{
    const dir = directory + "gltest/", sysroot = dir + "sysroot/";
    const run = (program, args) => {
        const result = spawnSync(program, args, { encoding: "utf8" });
        assert.equal(result.status, 0, `${program}: ${result.stderr || result.error}`);
        return result.stdout.trim();
    };
    fs.mkdirSync(sysroot, { recursive: true });
    const packages = directory + "gpu-repo/v3.23/main/" + arch + "/";
    for(const name of fs.readdirSync(packages).filter(f => /^(musl|mesa-egl)-\d.*\.apk$/.test(f)))
    {
        spawnSync("bsdtar", ["-xf", packages + name, "-C", sysroot]);
    }
    const host = run("rustc", ["-vV"]).match(/host: (.+)/)[1];
    const lld = process.env.LD_LLD || `${run("rustc", ["--print", "sysroot"])}/lib/rustlib/${host}/bin/rust-lld`;
    run(process.env.CLANG || "clang", ["--target=" + arch + "-unknown-linux-musl", "-fPIC", "-O1", "-c", root + "tests/x64/gltest.c", "-o", dir + "gltest.o"]);
    run(lld, ["-flavor", "gnu", "-m", LINKER_EMULATION, "-pie", "--dynamic-linker", "/lib/ld-musl-" + arch + ".so.1", "--allow-shlib-undefined",
        "-o", dir + "gltest", dir + "gltest.o", sysroot + "lib/ld-musl-" + arch + ".so.1", sysroot + "usr/lib/libEGL.so.1"]);
    run("bsdtar", ["--format", "ustar", "--no-xattrs", "--no-mac-metadata", "--uid", "0", "--gid", "0", "-cf", dir + "gltest.tar", "-C", dir, "gltest"]);
    return dir + "gltest.tar";
}
function local_size_id_shader(words)
{
    // Preserve the fill shader's body and buffer interface. The Vulkan 1.1
    // guest can use SPIR-V 1.2 LocalSizeId through VK_KHR_maintenance4.
    const out = [...words.subarray(0, 5)];
    out[1] = 0x00010200;
    const [width, one, sum] = [0, 1, 2].map(i => out[3] + i);
    out[3] += 3;
    const emit = (opcode, ...operands) => out.push((operands.length + 1) << 16 | opcode, ...operands);
    let uint_type, decorated = false, replaced = false, constants = false;
    for(let i = 5; i < words.length;)
    {
        const size = words[i] >>> 16, opcode = words[i] & 0xFFFF;
        assert.ok(size > 0 && size <= words.length - i, "invalid fill SPIR-V");
        const inst = words.subarray(i, i + size);
        i += size;
        if(opcode === 16 && inst[2] === 17)
        {
            emit(331, inst[1], 38, sum, one, one); // OpExecutionModeId LocalSizeId
            replaced = true;
            continue;
        }
        if(!decorated && opcode >= 19 && opcode <= 39)
        {
            emit(71, width, 1, 0); // OpDecorate SpecId 0
            decorated = true;
        }
        if(opcode === 21 && inst[2] === 32 && inst[3] === 0) uint_type = inst[1];
        if(opcode === 54 && !constants)
        {
            assert.ok(uint_type, "fill SPIR-V needs its unsigned scalar type");
            emit(50, uint_type, width, 3); // OpSpecConstant
            emit(43, uint_type, one, 1); // OpConstant
            emit(52, uint_type, sum, 128, width, one); // OpSpecConstantOp IAdd
            constants = true;
        }
        out.push(...inst);
    }
    assert.ok(replaced && decorated && constants, "fill SPIR-V needs a compute workgroup size");
    return out;
}

// tests/x64/vktest.c, for the venus scenario (/dev/sdb), against the Vulkan
// loader with third_party/vulkan's headers.
function build_vktest()
{
    const dir = path.join(out, "vktest-build") + "/", sysroot = dir + "sysroot/";
    const run = (program, args) => {
        const result = spawnSync(program, args, { encoding: "utf8" });
        assert.equal(result.status, 0, `${program}: ${result.stderr || result.error}`);
        return result.stdout.trim();
    };
    fs.mkdirSync(sysroot, { recursive: true });
    const packages = ["main", "community"].flatMap(repo => {
        const dir = path.join(apk_repo, repo, arch);
        return fs.existsSync(dir) ? fs.readdirSync(dir).map(name => path.join(dir, name)) : [];
    });
    for(const name of ["musl", "vulkan-loader"])
    {
        const apk = packages.find(file => new RegExp("^" + name + "-" + "[0-9].*\\.apk$").test(path.basename(file)));
        assert.ok(apk, "missing " + name + " APK in " + apk_repo);
        run("bsdtar", ["-xf", apk, "-C", sysroot]);
    }
    const host = run("rustc", ["-vV"]).match(/host: (.+)/)[1];
    const lld = process.env.LD_LLD || `${run("rustc", ["--print", "sysroot"])}/lib/rustlib/${host}/bin/rust-lld`;
    // Compile the guest shader fixtures to SPIR-V C arrays.
    const binary_shaders = [
        ["address_comp", "tests/glbridge/venus_p1/spirv/buffer-device-address-vk11.spv"],
        ["address_copy_comp", "tests/glbridge/venus_p2/spirv/buffer-address-copy.spv"],
        ["address_struct_copy_comp", "tests/glbridge/venus_p2/spirv/buffer-address-struct-copy.spv"],
        ["address_ssbo_alias_comp", "tests/glbridge/venus_p2/spirv/buffer-address-ssbo-alias.spv"],
        ["address_copy_vulkan_comp", "tests/glbridge/venus_p2/spirv/buffer-address-vulkan-memory-model.spv"],
        ["vulkan_memory_model_frag", "tests/glbridge/venus_p2/spirv/vulkan-memory-model-fragment.spv"],
        ["vulkan_device_atomic_comp", "tests/glbridge/venus_p2/spirv/vulkan-memory-model-device-atomic.spv"],
        ["vulkan_strong_cas_comp", "tests/glbridge/venus_p2/spirv/vulkan-memory-model-strong-cas.spv"],
        ["device_ordered_cas_comp", "tests/glbridge/venus_p3/spirv/device-ordered-cas.comp.spv"],
        ["device_workgroup_memory_comp", "tests/glbridge/venus_p3/spirv/device-workgroup-memory.comp.spv"],
        ["device_divergent_memory_comp", "tests/glbridge/venus_p3/spirv/device-divergent-memory.comp.spv"],
        ["device_mixed_memory_comp", "tests/glbridge/venus_p3/spirv/device-mixed-memory.comp.spv"],
        ["vulkan_fragment_queue_atomics_frag", "tests/glbridge/venus_p2/spirv/vulkan-memory-model-fragment-atomics.spv"],
        ["vulkan_fragment_device_atomics_frag", "tests/glbridge/venus_p2/spirv/vulkan-memory-model-fragment-atomics-device.spv"],
        ["stage_memory_order_vert", "tests/glbridge/venus_p3/spirv/stage-memory-order.vert.spv"],
        ["stage_memory_order_frag", "tests/glbridge/venus_p3/spirv/stage-memory-order.frag.spv"],
        ["stage_memory_order_image_vert", "tests/glbridge/venus_p3/spirv/stage-memory-order-image.vert.spv"],
        ["stage_memory_order_image_frag", "tests/glbridge/venus_p3/spirv/stage-memory-order-image.frag.spv"],
        ["stage_memory_order_high_vert", "tests/glbridge/venus_p3/spirv/stage-memory-order-high.vert.spv"],
        ["stage_memory_order_high_frag", "tests/glbridge/venus_p3/spirv/stage-memory-order-high.frag.spv"],
        ["stage_memory_order_high_follow_frag", "tests/glbridge/venus_p3/spirv/stage-memory-order-high-follow.frag.spv"],
        ["stage_memory_order_merged_vert", "tests/glbridge/venus_p3/spirv/stage-memory-order-merged.vert.spv"],
        ["stage_memory_order_merged_frag", "tests/glbridge/venus_p3/spirv/stage-memory-order-merged.frag.spv"],
        ["storage_image_atomics_vert", "tests/glbridge/venus_p3/spirv/storage-image-atomics.vert.spv"],
        ["storage_image_atomics_frag", "tests/glbridge/venus_p3/spirv/storage-image-atomics.frag.spv"],
        ["compute_image_atomics_comp", "tests/glbridge/venus_p3/spirv/compute-image-atomics.comp.spv"],
        ["storage_sampling_write_comp", "tests/glbridge/venus_p3/spirv/storage-sampling-write.comp.spv"],
        ["storage_sampling_read_comp", "tests/glbridge/venus_p3/spirv/storage-sampling-read.comp.spv"],
        ["stage_memory_order_image_mrt_frag", "tests/glbridge/venus_p3/spirv/stage-memory-order-image-mrt.frag.spv"],
        ["stage_memory_order_indexed_vert", "tests/glbridge/venus_p3/spirv/stage-memory-order-indexed.vert.spv"],
        ["stage_memory_order_indexed_frag", "tests/glbridge/venus_p3/spirv/stage-memory-order-indexed.frag.spv"],
        ["fragment_coverage_stores_vert", "tests/glbridge/venus_p3/spirv/fragment-coverage-stores.vert.spv"],
        ["fragment_coverage_vert", "tests/glbridge/venus_p3/spirv/fragment-coverage.vert.spv"],
        ["fragment_coverage_fences_frag", "tests/glbridge/venus_p3/spirv/fragment-coverage-fences.frag.spv"],
        ["fragment_coverage_frag", "tests/glbridge/venus_p3/spirv/fragment-coverage.frag.spv"],
        ["stage_memory_order_serial_vert", "tests/glbridge/venus_p3/spirv/stage-memory-order-serial.vert.spv"],
        ["stage_memory_order_serial_frag", "tests/glbridge/venus_p3/spirv/stage-memory-order-serial.frag.spv"],
        ["stage_memory_order_connected_vert", "tests/glbridge/venus_p3/spirv/stage-memory-order-connected.vert.spv"],
        ["stage_memory_order_connected_frag", "tests/glbridge/venus_p3/spirv/stage-memory-order-connected.frag.spv"],
        ["stage_memory_order_depth_vert", "tests/glbridge/venus_p3/spirv/stage-memory-order-depth.vert.spv"],
        ["stage_memory_order_depth_frag", "tests/glbridge/venus_p3/spirv/stage-memory-order-depth.frag.spv"],
        ["stage_memory_order_depth_early_frag", "tests/glbridge/venus_p3/spirv/stage-memory-order-depth-early.frag.spv"],
        ["stage_memory_order_stencil_vert", "tests/glbridge/venus_p3/spirv/stage-memory-order-stencil.vert.spv"],
        ["stage_memory_order_stencil_frag", "tests/glbridge/venus_p3/spirv/stage-memory-order-stencil.frag.spv"],
        ["stage_memory_order_stencil_early_frag", "tests/glbridge/venus_p3/spirv/stage-memory-order-stencil-early.frag.spv"],
        ["stage_memory_order_bidirectional_vert", "tests/glbridge/venus_p3/spirv/stage-memory-order-bidirectional.vert.spv"],
        ["stage_memory_order_bidirectional_frag", "tests/glbridge/venus_p3/spirv/stage-memory-order-bidirectional.frag.spv"],
        ["stage_memory_order_reverse_vert", "tests/glbridge/venus_p3/spirv/stage-memory-order-reverse.vert.spv"],
        ["stage_memory_order_reverse_frag", "tests/glbridge/venus_p3/spirv/stage-memory-order-reverse.frag.spv"],
        ["sample_rate_mask_frag", "tests/glbridge/venus_p2/spirv/sample-rate-mask.spv"],
    ];
    const shaders = binary_shaders.map(([name, source]) => {
        const bytes = fs.readFileSync(path.join(root, source));
        const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
        return "static const uint32_t SPV_" + name + "[] = {" + [...words].join(",") + "};";
    });
    for(const name of fs.readdirSync(root + "tests/x64/vktest_shaders").sort())
    {
        const extension = name.split(".").pop();
        const stage = { vert: "vert", frag: "frag", comp: "compute" }[extension];
        const source = extension === "wgsl" ? ["--input-kind", "wgsl"] : ["--input-kind", "glsl", "--shader-stage", stage];
        const spv = dir + name + ".spv";
        run(process.env.NAGA || "naga", [...source, "--keep-coordinate-space",
            root + "tests/x64/vktest_shaders/" + name, spv]);
        const file = fs.readFileSync(spv);
        if(name === "fill.comp")
        {
            const words = new Uint32Array(file.buffer, file.byteOffset, file.byteLength / 4);
            shaders.push("static const uint32_t SPV_fill_local_size_id_comp[] = {" + local_size_id_shader(words).join(",") + "};");
        }
        const words = new Uint32Array(file.buffer.slice(file.byteOffset, file.byteOffset + file.length));
        shaders.push(`static const uint32_t SPV_${name.replace(".", "_")}[] = { ${Array.from(words, w => "0x" + w.toString(16)).join(", ")} };`);
    }
    // vkcube's (glslang's: combined image samplers), out of the guest's vulkan-tools
    const tools = packages.find(file => /^vulkan-tools-[0-9].*\.apk$/.test(path.basename(file)));
    assert.ok(tools, "missing vulkan-tools APK in " + apk_repo);
    run("bsdtar", ["-xf", tools, "-C", dir, "usr/bin/vkcube"]);
    const binary = fs.readFileSync(dir + "usr/bin/vkcube");
    for(let align = 0; align < 4; align++)
    {
        const w = new Uint32Array(binary.buffer.slice(binary.byteOffset + align, binary.byteOffset + align + (binary.length - align & ~3)));
        for(let i = 0; i < w.length; i++)
        {
            if(w[i] !== 0x07230203) continue;
            // the module: instructions while they parse, to its last OpFunctionEnd
            let at = i + 5, end = 0, model = -1;
            while(at < w.length)
            {
                const count = w[at] >>> 16, op = w[at] & 0xFFFF;
                if(!count || op > 400 && op < 4400) break;
                if(op === 15 && model < 0) model = w[at + 1];
                at += count;
                if(op === 56) end = at;
            }
            const stage = { 0: "vert", 4: "frag" }[model];
            if(!end || !stage) continue;
            shaders.push(`static const uint32_t SPV_cube_${stage}[] = { ${Array.from(w.subarray(i, end), x => "0x" + x.toString(16)).join(", ")} };`);
        }
    }
    fs.writeFileSync(dir + "vktest_shaders.h", "// generated by tests/x64/linux_gpu.mjs\n" + shaders.join("\n") + "\n");
    run(process.env.CLANG || "clang", ["--target=" + arch + "-unknown-linux-musl", "-fPIC", "-O1", "-I", dir, "-I", root + "tests/x64/include", "-I", root + "third_party/vulkan",
        "-c", root + "tests/x64/vktest.c", "-o", dir + "vktest.o"]);
    run(lld, ["-flavor", "gnu", "-m", LINKER_EMULATION, "-pie", "--dynamic-linker", "/lib/ld-musl-" + arch + ".so.1", "--allow-shlib-undefined",
        "-o", dir + "vktest", dir + "vktest.o", sysroot + "lib/ld-musl-" + arch + ".so.1", sysroot + "usr/lib/libvulkan.so.1"]);
    run("bsdtar", ["--format", "ustar", "--no-xattrs", "--no-mac-metadata", "--uid", "0", "--gid", "0", "-cf", dir + "vktest.tar", "-C", dir, "vktest"]);
    return dir + "vktest.tar";
}
const LINKER_EMULATION = arm ? "aarch64linux" : "elf_x86_64";
function core_cts_media()
{
    const vktest = build_vktest();
    const combined = path.join(out, "core" + candidate_api.replace(".", "") + "-cts.tar");
    fs.copyFileSync(device_scope_cts, combined, fs.constants.COPYFILE_FICLONE);
    const result = spawnSync("bsdtar", ["-rf", combined, "-C", path.dirname(vktest), "vktest"], { encoding: "utf8" });
    assert.equal(result.status, 0, "adding vktest to the local CTS disk: " + result.stderr);
    return combined;
}
const combined_core_cts = cts_suite === "spirv-core12" || cts_suite === "spirv-core13" && core13_candidate;
const check_cts_api = !!device_scope_cts && baseline?.api === "1.4";
let gltest = combined_core_cts || check_cts_api || device_scope_cts && p3_steps.length > 1 ? core_cts_media() :
    device_scope_cts || (steps.some(step => step[0].includes("$TESTS")) ? (scenario === "venus" ? build_vktest() : build_gltest()) : null);
if(venus_icd_library)
{
    const guest_icd = path.join(out, "libvulkan_virtio.so");
    fs.copyFileSync(venus_icd_library, guest_icd);
    baseline.venusIcdSha256 = createHash("sha256").update(fs.readFileSync(guest_icd)).digest("hex");
    const guest_media = path.join(out, "guest-media-with-venus.tar");
    fs.copyFileSync(gltest, guest_media, fs.constants.COPYFILE_FICLONE);
    const result = spawnSync("bsdtar", ["-rf", guest_media, "-C", out, "libvulkan_virtio.so"], { encoding: "utf8" });
    assert.equal(result.status, 0, "adding the Venus ICD to the guest media: " + result.stderr);
    gltest = guest_media;
}

const full_media = full_cts ? mustpass_media(process.env.GPU_VENUS_CTS_SOURCE_TAR ||
    path.join(path.dirname(device_scope_cts), "source.tar.gz"), out, process.env.GPU_VENUS_CTS_SHARED_MEDIA) : null;
const maintenance4_renderer_errors = [];
let lost_gpu;
const submission_history = [];
let submission_trace_count = 0;
const remote = LEVEL_3D && process.env.GPU_RENDERER === "chrome" ? await create_remote_renderer({
    webgpu_info: venus_baseline, pin_venus_build: core14_candidate || auto14, serial_compute: auto14 || cts_serial_compute || address_snapshot || core13_candidate || ordered_cas_profile,
    maintenance4: maintenance4_profile || auto14, depth_clamp: cts_suite === "depth-clamp" || dxvk_candidate,
    native_array_layers,
    float16: cts_f16 && !software_half, software_half,
    gpu_timestamps: cts_suite === "gpu-timestamps",
    indirect_first_instance: cts_suite === "indirect-first-instance",
    bc_textures: bc_profile || dxvk_candidate,
    bc_native: cts_suite === "bc-native" || dxvk_candidate,
    precise_occlusion: cts_suite === "precise-occlusion" || dxvk_candidate,
    helper_query: auto14 || cts_suite === "helper-query" || core13_candidate,
    clip_distances: cts_suite === "clip-distances" || dxvk_candidate,
    on_log: maintenance4_profile || auto14 ? line => {
        if(/^\[vx\] (?:WebGPU:|a pipeline failed:|VX op \d+ failed:)/.test(line)) maintenance4_renderer_errors.push(line);
        if(line.startsWith("[webgpu-host] GPUDevice lost"))
        {
            lost_gpu = line;
            maintenance4_renderer_errors.push(line);
        }
        console.log("renderer: " + line);
    } : undefined,
    shader_dir: device_scope_cts && !full_cts ? path.join(out, "shaders") : undefined,
}) : null;
if(auto14)
{
    const inputs = { runtime: await full_runtime, icd: baseline.venusIcdSha256,
        renderer: renderer_identity(remote.stats.rendererSha256, remote.webgpu) };
    baseline.automaticProfile = inputs;
    baseline.api = qualified_api(inputs);
    if(baseline.api === "1.4")
    {
        core14_candidate = p3_combined = true;
        candidate_api = baseline.api;
    }
    write_baseline();
}
if(maintenance4_profile) assert.ok(remote, "maintenance4 tests require the Chrome renderer buffer limit probe");
if(bc_profile) assert.ok(remote, "BC tests require the Chrome renderer feature probe");
const trace = LEVEL_3D && !remote ?
    create_trace_renderer(path.join(out, "trace.bin"), { adapter, level: process.env.GPU_LEVEL, scenario }) : null;
// VENUS_TRACE=1: the Venus commands the device runs, as decoded (venus.js's on_command)
const venus_trace = name => +process.env.VENUS_TRACE > 1 || !/^vk(Cmd|SetReply|Get(PhysicalDevice|Device|Image|Buffer)\w*(Properties|Requirements))/.test(name);
// The live guest needs room in its tmpfs root for the repository and Mesa's LLVM.
const array_buffer = file => { const b = fs.readFileSync(file); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); };
const test_options = process.env.GPU_LEVEL ? { graphics_adapter_test: { level: process.env.GPU_LEVEL, venus_core14: core14_candidate, renderer: remote ? remote.renderer : trace && trace.renderer } } : {};
// (the virt machine: the ISO, the repository and the test programs on
// virtio-blk, the GPU on the PCIe host or virtio-mmio; less than 2 GiB of
// RAM with the GPU's device memory)
const emulator = arm ? new V86({
    cpu_type: "arm64", graphics_adapter: "virtio_gpu", wasm_path: process.env.A64_WASM || root + "build/v86-arm64.wasm",
    kernel: { url: directory + "boot/vmlinuz-virt" }, initrd: { url: directory + "boot/initramfs-virt" },
    cmdline: "console=ttyAMA0 loglevel=4 nokaslr panic=-1 modules=loop,squashfs,sd-mod,usb-storage",
    virtio_disks: [{ buffer: array_buffer(iso), readonly: true }, { buffer: array_buffer(repo), id: "a64gpurepo", readonly: true },
        ...(gltest ? [{ buffer: array_buffer(gltest), id: "a64gputests", readonly: true }] : [])],
    virtio_transport: process.env.GPU_TRANSPORT || "pci", virtio_input: ["keyboard", "tablet", "multitouch"],
    memory_size, cpu_cores: Number(process.env.GPU_CORES || 1), autostart: false, log_level: 0, net_device: { type: "none" },
    screen_adapter: sink, ...(+process.env.GPU_NO_JIT ? {} : { jit_switches: { a64_page: 1 } }), ...test_options,
}) : new V86({
    graphics_adapter: adapter,
    wasm_path: process.env.WASM_PATH,
    bios: { url: root + "bios/seabios.bin" }, vga_bios: { url: root + "bios/vgabios.bin" },
    ...(system_disk ? { hda: { url: system_disk, async: true } } : {
        bzimage: { url: directory + "boot/vmlinuz-virt" }, initrd: { url: directory + "boot/initramfs-virt" },
        cdrom: { url: iso }, hda: { url: repo },
        cmdline: "console=ttyS0,115200 loglevel=4 nokaslr panic=-1 modules=loop,squashfs,sd-mod,usb-storage",
    }),
    ...(full_media ? { cdrom: { url: full_media.iso, async: true }, uart1: true } : {}),
    ...(gltest ? { hdb: { url: gltest } } : {}),
    ...(dxvk_disk ? { hdb: { url: dxvk_disk, async: true, disk_option: "read_only" }, cdrom: { url: dxvk_runtime } } : {}),
    // (the root file system is half the RAM: the virgl and vkcube scenarios' packages need more than 1 GiB's)
    memory_size, acpi: true, autostart: false,
    disable_jit: !!+process.env.LINUX_GPU_NO_JIT, experimental_smp_jit: !+process.env.LINUX_GPU_NO_JIT,
    log_level: 0, net_device: { type: "none" }, screen_adapter: sink,
    ...(process.env.VRAM_SIZE ? { vram_size: Number(process.env.VRAM_SIZE) } : {}),
    ...test_options,
});

let serial = "";
// the guest drivers' logs through the VMware backdoor (vmwgfx's host log)
emulator.add_listener("vmware-log", text => console.log("guest-log: " + String(text).trim()));
emulator.add_listener("serial0-output-byte", byte => {
    const c = String.fromCharCode(byte);
    serial += c;
    if(+process.env.SHOW_LOGS) process.stdout.write(c);
});

const root_prompt = /(?:^|\n)[^\n]*[a-z0-9.-]+:~# /i;
const started = performance.now();
const elapsed = () => ((performance.now() - started) / 1000).toFixed(0) + "s";
const deadline = started + Number(process.env.LINUX_GPU_TIMEOUT || (full_cts ? Infinity : ["core14-half-vector", "core14-half-products", "core14-prior-failures"].includes(cts_suite) ? 15300000 : arm || dxvk_disk ? 2700000 : 900000));

async function wait_for(pattern, from)
{
    while(performance.now() < deadline)
    {
        const tail = serial.slice(from);
        if(pattern.test(tail)) return tail;
        if(/Kernel panic/.test(serial)) throw new Error("Kernel panic");
        if(cts_suite && lost_gpu) throw new Error(lost_gpu);
        await delay(20);
    }
    throw new Error("timed out waiting for " + pattern);
}

async function capture_venus_output(name, command, filename = name + ".txt", failed_filename = filename)
{
    const file = "/tmp/venus-" + name;
    const from = serial.length;
    emulator.serial0_send(`(${command}) >${file} 2>&1; rc=$?; gzip -c ${file} >${file}.gz && { ` +
        `echo VENUS_OUTPUT ${name} $rc; base64 ${file}.gz; echo VENUS_OUTPUT_END ${name}; }\n`);
    const tail = await wait_for(root_prompt, from).catch(error => {
        throw new Error("waiting for guest output " + name + ": " + error.message, { cause: error });
    });
    const marker = new RegExp(`\\nVENUS_OUTPUT ${name} (\\d+)\\n([A-Za-z0-9+/=\\n]+)\\nVENUS_OUTPUT_END ${name}\\n`);
    const match = marker.exec(tail.replaceAll("\r", ""));
    assert.ok(match, "missing or incomplete guest output for " + name);
    const bytes = gunzipSync(Buffer.from(match[2], "base64"));
    const status = Number(match[1]);
    if(status !== 0) filename = failed_filename;
    fs.writeFileSync(path.join(out, filename), bytes);
    baseline.files[filename] = { guestExitCode: status, bytes: bytes.length };
    return { status, log: bytes.toString("utf8") };
}

async function send_guest_base64(file, data)
{
    // BusyBox limits the length of an interactive command line.
    const chunks = Buffer.from(data).toString("base64").match(/.{1,512}/g) || [""];
    for(const [i, chunk] of chunks.entries())
    {
        const from = serial.length;
        emulator.serial0_send(`printf '%s' '${chunk}' ${i ? ">>" : ">"}${file}\n`);
        await wait_for(root_prompt, from);
    }
}

async function save_and_restore()
{
    await emulator.stop();
    const state = await emulator.save_state();
    await emulator.restore_state(state);
    await emulator.run();
    return state.byteLength;
}

async function run_dxvk_gt1()
{
    const work = "/tmp/dxvk-gt1";
    const dxvk_log = work + "/logs/3DMark06_d3d9.log";
    const driver = drivers[dxvk_icd];
    const software = dxvk_icd === "lavapipe";
    const { cpu } = emulator.v86;
    const venus = cpu.devices.graphics_adapter.device["virtio_gpu"].venus;
    const trace = venus.on_command;
    const note_result = venus.note_result;
    const evidence = baseline.dxvkGt1 = { icd: dxvk_icd, frames: [], drawCommands: 0, deviceAttempts: [] };
    venus.on_command = (name, args) => {
        if(trace) trace(name, args);
        if(name.startsWith("vkCmdDraw")) evidence.drawCommands++;
    };
    venus.note_result = (name, args) => {
        note_result.call(venus, name, args);
        if(name === "vkCreateDevice")
            evidence.deviceAttempts.push({ result: args.ret, extensions: args.pCreateInfo?.ppEnabledExtensionNames || [] });
    };
    const helper = path.join(out, "dxvk-gt1-ui.exe");
    const compiled = spawnSync(process.env.D9WG_CC || "i686-w64-mingw32-gcc", ["-Wall", "-Wextra", "-Werror", "-Os", "-s",
        path.join(root, "tests/x64/dxvk_gt1_ui.c"), "-o", helper], { encoding: "utf8" });
    assert.equal(compiled.status, 0, compiled.stderr || compiled.error?.message);
    await send_guest_base64(work + "-run.b64", gzipSync(fs.readFileSync(new URL("dxvk_gt1.sh", import.meta.url))));
    await send_guest_base64(work + "-ui.b64", gzipSync(fs.readFileSync(helper)));
    const seconds = Math.max(1, Math.floor((deadline - performance.now() - 12000) / 1000));
    const launched = await capture_venus_output("dxvk-start", `mkdir -p ${work} && ` +
        `base64 -d ${work}-run.b64 | gzip -d >${work}/run.sh && base64 -d ${work}-ui.b64 | gzip -d >${work}/ui.exe && { ` +
        `(sh ${work}/run.sh ${driver.icd} ${seconds}; echo $? >${work}/rc) </dev/null >${work}/run.log 2>&1 & }`);
    assert.equal(launched.status, 0, launched.log);

    let last_phase = "";
    let last_draw_count = 0;
    let next_live_log = 0;
    let startup_digest;
    while(performance.now() < deadline - 12000)
    {
        const progress = await capture_venus_output("dxvk-progress", `cat ${work}/phase 2>/dev/null; ` +
            `if test -s ${work}/rc; then printf 'exit='; cat ${work}/rc; fi; ` +
            `grep -m1 'DXVK: No adapters found' ${dxvk_log} 2>/dev/null || true; ` +
            `for p in $(pidof 3DMark06.exe); do cat /proc/$p/stat /proc/$p/io 2>/dev/null; done`);
        evidence.phase = progress.log.split("\n")[0];
        if(evidence.phase !== last_phase)
        {
            console.log(`[${elapsed()}] DXVK GT1 ${evidence.phase}`);
            last_phase = evidence.phase;
        }
        if((evidence.phase === "select-gt1" || evidence.phase === "render-gt1") && performance.now() >= next_live_log)
        {
            next_live_log = performance.now() + 30000;
            const live = await capture_venus_output("dxvk-live", `cat ${dxvk_log}`, "dxvk-live.log", "dxvk-live-error.txt");
            const failure = /^(?:err|warn):\s+(DXVK: No adapters found[^\r\n]*|DxvkAdapter: Failed to create device)\r?$/m.exec(live.log);
            if(live.status === 0 && failure)
            {
                evidence.failure = failure[1];
                break;
            }
        }
        const exit = /^exit=(\d+)$/m.exec(progress.log);
        if(exit) evidence.guestExitCode = +exit[1];
        cpu.devices.display.request_frame(true);
        if(sink.width && sink.height)
        {
            // Exclude the desktop panel's clock when checking for a changed scene.
            const row_bytes = sink.width * 4;
            const central_pixels = sink.rgba.subarray((sink.height >> 2) * row_bytes, (sink.height - (sink.height >> 2)) * row_bytes);
            const digest = createHash("sha256").update(central_pixels).digest("hex");
            if(!evidence.drawCommands && !(software && evidence.phase === "render-gt1") && digest !== startup_digest)
            {
                save_png(sink, out, "dxvk-startup");
                startup_digest = digest;
            }
            const drawing = evidence.phase === "render-gt1" && (software || evidence.drawCommands > last_draw_count);
            if(drawing && digest !== startup_digest &&
                !evidence.frames.some(frame => frame.centralRgbaSha256 === digest))
            {
                // Keep the opening frames and rotate the rest so a long loading
                // animation cannot fill the capture slots before the scene starts.
                const previous = evidence.frames.length === 12 ? evidence.frames[4] : null;
                const name = previous ? path.basename(previous.file, ".png") :
                    "dxvk-frame-" + String(evidence.frames.length + 1).padStart(2, "0");
                const image = save_png(sink, out, name);
                const pngSha256 = createHash("sha256").update(fs.readFileSync(image)).digest("hex");
                if(previous) evidence.frames.splice(4, 1);
                evidence.frames.push({ file: name + ".png", width: sink.width, height: sink.height, centralRgbaSha256: digest, pngSha256,
                    drawCommands: evidence.drawCommands });
            }
            last_draw_count = evidence.drawCommands;
        }
        // DXVK returns no D3D9 adapter here, and the benchmark waits on a modal dialog.
        if(exit || progress.log.includes("DXVK: No adapters found")) break;
        await delay(5000);
    }
    venus.on_command = trace;
    venus.note_result = note_result;
    evidence.venusErrors = { count: venus.stats.errors, last: venus.stats.last_error };
    const run = await capture_venus_output("dxvk-gt1", `cat ${work}/run.log`, "dxvk-gt1.log");
    const log = await capture_venus_output("dxvk-d3d9", `cat ${dxvk_log}`, "dxvk-d3d9.log");
    await capture_venus_output("dxvk-weston", `cat ${work}/logs/weston.log`, "dxvk-weston.log");
    if(/^Devices:$/m.test(run.log)) evidence.physicalDevice = read_vulkaninfo(run.log, driver);
    const winedll = /^.*Loaded L"[^"\n]*\\d3d9\.dll".*: native$/mi.exec(run.log);
    if(winedll) evidence.nativeD3D9 = winedll[0].trim();
    const compiler = /^.*Loaded L"[^"\n]*\\d3dx9_28\.dll".*: native$/mi.exec(run.log);
    if(compiler) evidence.nativeD3DX = compiler[0].trim();
    const dxvk_output = /^info: +Game: 3DMark06\.exe\r?$/mi.test(log.log) ? log.log : run.log;
    assert.match(dxvk_output, /^info: +Game: 3DMark06\.exe\r?$/mi, "DXVK did not report the 3DMark06 process");
    assert.match(dxvk_output, /^info:\s+DXVK: v2\.4\b/m, "unexpected D3D9 implementation");
    const device = /^info: +Device properties:\r?\n(?:info:)? +Device *: *([^\r\n]+)\r?\n(?:info:)? +Driver *: *([^\r\n]+)$/m.exec(dxvk_output);
    if(device) evidence.device = { name: device[1], driver: device[2] };
    assert.ok(evidence.physicalDevice && evidence.device?.name === evidence.physicalDevice.deviceName &&
        evidence.device.driver.startsWith(evidence.physicalDevice.driverName + " "), `DXVK did not select ${dxvk_icd}; see dxvk-d3d9.log`);
    assert.ok(evidence.nativeD3D9, "Wine loader did not report a native d3d9.dll");
    assert.ok(evidence.nativeD3DX, "Wine loader did not report the native D3DX9 shader compiler");
    assert.notEqual(evidence.guestExitCode, undefined, `timed out in ${evidence.phase}; see dxvk-gt1.log`);
    assert.equal(evidence.guestExitCode, 0, "Wine or 3DMark06 failed; see dxvk-gt1.log");
    const result = await capture_venus_output("dxvk-result", `cat ${work}/game/proxycon.3dr`, "proxycon.3dr", "dxvk-result-error.txt");
    assert.equal(result.status, 0, "3DMark06 did not save a GT1 result");
    const report = path.join(out, "proxycon.json");
    const parsed = spawnSync("python3", [path.join(root, "tests/glbridge/d3d_3dmark_result.py"), path.join(out, "proxycon.3dr"), report], { encoding: "utf8" });
    assert.equal(parsed.status, 0, parsed.stderr || parsed.error?.message);
    const { settings, results } = JSON.parse(fs.readFileSync(report, "utf8"));
    const gt1 = results.find(row => /^GT1 - Return to Proxycon$/i.test(row.test));
    assert.equal(gt1?.status, "0", "3DMark06 did not complete Return to Proxycon");
    assert.equal(gt1.unit, "FPS");
    const fps = Number(gt1.value) * gt1.base ** gt1.exp;
    assert.ok(Number.isFinite(fps) && fps > 0, "3DMark06 did not produce a positive GT1 FPS");
    assert.equal(settings.Width, "1280");
    assert.equal(settings.Height, "1024");
    assert.equal(settings["Anti-Aliasing"], "None");
    assert.equal(settings["Texture Filtering"], "Optimal");
    const resultSha256 = createHash("sha256").update(fs.readFileSync(path.join(out, "proxycon.3dr"))).digest("hex");
    Object.assign(evidence, { fps, settings, resultSha256 });
    assert.ok(evidence.frames.length >= 2, "missing distinct guest scanouts during DXVK drawing");
    console.log(`3DMark06 Return to Proxycon ${fps} FPS`);
}

async function run_descriptor_pressure()
{
    const results = baseline.descriptorPressure = {};
    for(const [name, driver] of Object.entries(drivers))
    {
        const prefix = `export VK_DRIVER_FILES=/usr/share/vulkan/icd.d/${driver.icd}_icd.x86_64.json; `;
        const test = await capture_venus_output(name + "-descriptors",
            prefix + "/tmp/vktest " + (descriptor_counts ? "--descriptor-counts" : "--descriptor-pressure"));
        assert.equal(test.status, 0, test.log);
        assert.match(test.log, name === "venus" ? /VKTEST driver 22 venus/i : /VKTEST driver 13 llvmpipe/i);
        assert.match(test.log, /^VKTEST descriptor PASS sets=7 ubo=15 ssbo=8 push=256 dispatches=2 verifiedWords=32$/m);
        results[name] = { exitCode: test.status, submissions: 1, dispatches: 2, verifiedWords: 32 };
        if(descriptor_counts)
        {
            assert.match(test.log, /^VKTEST descriptor layout PASS perStageResources=200 ubo=90 ssbo=96 storageImages=144$/m);
            results[name].layout = { maxPerStageResources: 200, uniformBuffers: 90, storageBuffers: 96, storageImages: 144 };
        }
    }
}

function combined_configuration(model)
{
    const enabled = Object.keys(model).filter(field => field.startsWith("experimental_") && model[field] === true)
        .map(field => field.slice("experimental_".length)).sort();
    const profile = { requestedApi: baseline.api, enabled };
    if(core14_candidate)
    {
        profile.hostVisibleHeapBytes = model.host_visible_size;
        const { adapter, features, limits, version } = remote.webgpu;
        const assets = { renderer: remote.stats.rendererSha256, icd: baseline.venusIcdSha256, model: baseline.venusModelSha256 };
        const bytes = JSON.stringify([profile, assets, version, adapter, [...features].sort(), limits]);
        profile.configurationSha256 = createHash("sha256").update(bytes).digest("hex");
    }
    return profile;
}

async function run_wsi_snapshot()
{
    const before = await capture_venus_output("wsi-before",
        "export VK_DRIVER_FILES=/usr/share/vulkan/icd.d/virtio_icd.x86_64.json; " +
        "rm -f /tmp/venus-wsi-resume /tmp/wsi.rc /tmp/wsi.log; " +
        "(/tmp/vktest --api " + baseline.api + " --wsi-snapshot >/tmp/wsi.log 2>&1; echo $? >/tmp/wsi.rc) </dev/null >/dev/null 2>&1 & " +
        "while ! grep -q '^VKTEST WSI acquired' /tmp/wsi.log && ! test -e /tmp/wsi.rc; do sleep 1; done; cat /tmp/wsi.log");
    assert.equal(before.status, 0, before.log);
    assert.match(before.log, /^VKTEST WSI acquired$/m);
    const snapshotBytes = await save_and_restore();
    const after = await capture_venus_output("wsi-restored", "touch /tmp/venus-wsi-resume; " +
        "while ! test -e /tmp/wsi.rc; do sleep 1; done; cat /tmp/wsi.log; exit $(cat /tmp/wsi.rc)");
    assert.equal(after.status, 0, after.log);
    assert.match(after.log, /^VKTEST WSI presented 64x48\nVKTEST WSI presented 96x64$/m);
    baseline.wsiSnapshot = { snapshotBytes, platform: "headless", presented: ["64x48", "96x64"] };
    write_baseline();
}

async function run_ycbcr_snapshot(venus)
{
    const api = baseline.api;
    assert.ok(["1.3", "1.4"].includes(api), "the pending YCbCr snapshot needs Vulkan 1.3 or 1.4");
    const before = await capture_venus_output("ycbcr-before", "export VK_DRIVER_FILES=/usr/share/vulkan/icd.d/virtio_icd.x86_64.json; " +
        `(/tmp/vktest --api ${api} --ycbcr-snapshot >/tmp/ycbcr.log 2>&1; echo $? >/tmp/ycbcr.rc) </dev/null >/dev/null 2>&1 & ` +
        "while ! grep -q '^VKTEST ycbcr snapshot waiting' /tmp/ycbcr.log && ! test -e /tmp/ycbcr.rc; do sleep 1; done; cat /tmp/ycbcr.log");
    assert.equal(before.status, 0, before.log);
    assert.ok(before.log.split("\n").includes("VKTEST requested Vulkan " + api), before.log);
    const device = /^VKTEST device (.+), Vulkan (\d+)\.(\d+)\.(\d+)$/m.exec(before.log);
    const [major, minor] = api.split(".").map(Number);
    assert.ok(device && (+device[2] > major || +device[2] === major && +device[3] >= minor), before.log);
    assert.match(before.log, /VKTEST driver 22 venus/i);
    assert.match(before.log, /^VKTEST ycbcr snapshot waiting$/m);
    const model = venus.vk;
    if(core14_candidate) assert.deepEqual(combined_configuration(model), baseline.p3Combined, "snapshot input configuration");
    const profile = model.get_state();
    model.experimental_ycbcr = false;
    try { assert.throws(() => model.set_state(profile, []), /same experimental device profile/); }
    finally { model.experimental_ycbcr = true; }
    const snapshotBytes = await save_and_restore();
    const resumed = await capture_venus_output("ycbcr-restored", "touch /tmp/venus-ycbcr-resume; " +
        "while ! test -e /tmp/ycbcr.rc; do sleep 1; done; cat /tmp/ycbcr.log; exit $(cat /tmp/ycbcr.rc)");
    assert.equal(resumed.status, 0, resumed.log);
    assert.match(resumed.log, /^VKTEST ycbcr snapshot ok planes=2 bytes=12 timeline=3$/m);
    assert.match(resumed.log, /^VKTEST disjoint plane alias snapshot ok planes=2 bytes=12$/m);
    assert.match(resumed.log, /^VKTEST image alias snapshot ok views=2 bytes=16$/m);
    assert.ok(resumed.log.split("\n").includes("VKTEST restored driver 22 venus, device " + device[1] + ", Vulkan " + device.slice(2).join(".")), resumed.log);
    if(core14_candidate) assert.deepEqual(combined_configuration(venus.vk), baseline.p3Combined, "restored configuration");
    baseline.ycbcrSnapshot = { requestedApi: api, negotiatedApi: device.slice(2).join("."), snapshotBytes, preservedPlanes: 2, verifiedBytes: 12, timeline: 3,
        ...(core14_candidate && { configurationSha256: baseline.p3Combined.configurationSha256 }),
        incompatibleProfileRejected: true, imageAliasViews: 2, imageAliasBytes: 16,
        disjointAliasPlanes: 2, disjointAliasBytes: 12 };
    if(core14_candidate)
    {
        assert.match(resumed.log, /^VKTEST restored buffer bytes=4243456$/m, "device-local buffer spanning two readbacks after restore");
        baseline.ycbcrSnapshot.restoredBufferBytes = 4243456;
    }
    const optimalAlias = /^VKTEST optimal plane alias snapshot ok handles=2 families=([12]) bytes=12$/m.exec(resumed.log);
    const storageAlias = /^VKTEST storage-format alias snapshot ok formats=([0-9]+)$/m.exec(resumed.log);
    assert.ok(optimalAlias && storageAlias, resumed.log);
    if(model.experimental_transfer_queue) assert.equal(Number(optimalAlias[1]), 2);
    assert.equal(Number(storageAlias[1]), model.experimental_native_storage_images ? 15 : 1);
    Object.assign(baseline.ycbcrSnapshot, { optimalPlaneAliasBytes: 12, optimalPlaneAliasFamilies: Number(optimalAlias[1]),
        storageAliasFormats: Number(storageAlias[1]) });
    const planeCopyBytes = model.experimental_linear_transfer ? 8 : 0;
    assert.match(resumed.log, new RegExp("^VKTEST linear plane alias snapshot ok planes=2 bytes=12 copied=" + planeCopyBytes + "$", "m"));
    Object.assign(baseline.ycbcrSnapshot, { linearPlaneAliasPlanes: 2, linearPlaneAliasBytes: 12, linearPlaneCopyBytes: planeCopyBytes });
    if(model.experimental_linear_transfer)
    {
        assert.match(resumed.log, /^VKTEST linear buffer alias snapshot ok mip=1 layer=1 bytes=10$/m);
        baseline.ycbcrSnapshot.linearBufferAliasBytes = 10;
        baseline.ycbcrSnapshot.linearBufferAliasMip = 1;
        baseline.ycbcrSnapshot.linearBufferAliasLayer = 1;
    }
    if(model.experimental_native_storage_images)
    {
        assert.match(resumed.log, /^VKTEST snorm snapshot ok formats=2 bytes=8$/m);
        assert.match(resumed.log, /^VKTEST normalized RG snapshot ok formats=4 bytes=16$/m);
        assert.match(resumed.log, /^VKTEST integer RG snapshot ok formats=4 bytes=16$/m);
        assert.match(resumed.log, /^VKTEST float RG snapshot ok formats=1 bytes=4$/m);
        assert.match(resumed.log, /^VKTEST RGB10A2 snapshot ok formats=2 bytes=8$/m);
        assert.match(resumed.log, /^VKTEST R11G11B10 snapshot ok formats=1 bytes=4$/m);
        baseline.ycbcrSnapshot.snormFormats = 2;
        baseline.ycbcrSnapshot.snormBytes = 8;
        baseline.ycbcrSnapshot.normalizedRgFormats = 4;
        baseline.ycbcrSnapshot.normalizedRgBytes = 16;
        baseline.ycbcrSnapshot.integerRgFormats = 4;
        baseline.ycbcrSnapshot.integerRgBytes = 16;
        baseline.ycbcrSnapshot.floatRgFormats = 1;
        baseline.ycbcrSnapshot.floatRgBytes = 4;
        baseline.ycbcrSnapshot.rgb10a2Formats = 2;
        baseline.ycbcrSnapshot.rgb10a2Bytes = 8;
        baseline.ycbcrSnapshot.r11g11b10Bytes = 4;
    }
}

async function run_address_snapshot()
{
    const result = await capture_venus_output("address-before", "export VK_DRIVER_FILES=/usr/share/vulkan/icd.d/virtio_icd.x86_64.json; " +
        "(/tmp/vktest --address-snapshot >/tmp/address.log 2>&1; echo $? >/tmp/address.rc) </dev/null >/dev/null 2>&1 & " +
        "while ! grep -q '^VKTEST address pass 2 ok' /tmp/address.log && ! test -e /tmp/address.rc; do sleep 1; done; cat /tmp/address.log");
    assert.equal(result.status, 0);
    assert.match(result.log, /VKTEST driver 22 venus/i);
    assert.match(result.log, /^VKTEST address pass 2 ok$/m, JSON.stringify(emulator.v86.cpu.devices.graphics_adapter.device["virtio_gpu"].venus.stats));
    const snapshotBytes = await save_and_restore();
    const resumed = await capture_venus_output("address-restored", "touch /tmp/venus-address-resume; " +
        "while ! test -e /tmp/address.rc; do sleep 1; done; cat /tmp/address.log; exit $(cat /tmp/address.rc)");
    assert.equal(resumed.status, 0, resumed.log);
    assert.deepEqual([...resumed.log.matchAll(/^VKTEST address pass (\d+) ok$/gm)].map(m => +m[1]), [1, 2, 3]);
    baseline.addressSnapshot = { snapshotBytes, guestExitCode: resumed.status, verifiedSubmissions: 3, addressTargets: 2 };
    const copies = baseline.addressCopies = {};
    const aliases = baseline.addressSSBOAlias = {};
    const memory_model = baseline.parallelVulkanMemoryModel = {};
    const fragment_atomics = baseline.fragmentVulkanMemoryModelAtomics = {};
    for(const [name, icd, driver] of [["lavapipe", "lvp", 13], ["venus", "virtio", 22]])
    {
        const prefix = "VK_DRIVER_FILES=/usr/share/vulkan/icd.d/" + icd + "_icd.x86_64.json /tmp/vktest --";
        const verify_driver = log => assert.match(log, new RegExp("^VKTEST driver " + driver + " ", "m"));
        const writes_before = remote.stats.writes;
        const result = await capture_venus_output(name + "-address-copy", prefix + "address-copy");
        assert.equal(result.status, 0, result.log);
        verify_driver(result.log);
        assert.match(result.log, /^VKTEST address-copy ok sets=2 allocations=3 alias=256 copiedWords=4 verifiedWords=384$/m);
        copies[name] = { guestExitCode: result.status, descriptorSets: 2, allocations: 3, aliasOffset: 256, copiedWords: 4, verifiedWords: 384 };
        if(name === "venus")
        {
            copies[name].rendererReadbacks = remote.stats.writes - writes_before;
            assert.ok(copies[name].rendererReadbacks > 0, "physical copy results must reach the guest from the renderer");
        }
        const struct_start = remote.stats.writes;
        const structured = await capture_venus_output(name + "-address-copy-struct", prefix + "address-copy-struct");
        assert.equal(structured.status, 0, structured.log);
        verify_driver(structured.log);
        assert.match(structured.log, /^VKTEST address-copy-struct ok sets=2 allocations=3 alias=256 copiedWords=4 verifiedWords=384$/m);
        copies[name].structStride = 12;
        if(name === "venus")
        {
            copies[name].structReadbacks = remote.stats.writes - struct_start;
            assert.ok(copies[name].structReadbacks > 0, "structured physical copy must reach the guest from the renderer");
        }
        const alias_start = remote.stats.writes;
        const alias = await capture_venus_output(name + "-address-ssbo-alias", prefix + "address-ssbo-alias");
        assert.equal(alias.status, 0, alias.log);
        verify_driver(alias.log);
        assert.match(alias.log, /^VKTEST address-ssbo-alias ok aliasDispatches=3 separateDispatches=1 dynamicOffset=256 verifiedWords=1024$/m);
        aliases[name] = { exitCode: alias.status, aliasDispatches: 3, separateDispatches: 1, dynamicOffset: 256, verifiedWords: 1024 };
        if(name === "venus")
        {
            aliases[name].rendererReadbacks = remote.stats.writes - alias_start;
            assert.ok(aliases[name].rendererReadbacks > 0, "aliased descriptor results must reach the guest from the renderer");
        }
        const serial_before = remote.stats.serialDispatches ?? 0;
        const copy_reads = remote.stats.writes;
        const physical = await capture_venus_output(name + "-address-copy-vulkan", prefix + "address-copy-vulkan");
        assert.equal(physical.status, 0, physical.log);
        verify_driver(physical.log);
        assert.match(physical.log, /^VKTEST address-copy-vulkan ok sets=2 allocations=3 alias=256 copiedWords=4 verifiedWords=384$/m);
        const drawing_reads = remote.stats.writes;
        const graphics = await capture_venus_output(name + "-memory-model-draw", prefix + "memory-model-draw");
        assert.equal(graphics.status, 0, graphics.log);
        verify_driver(graphics.log);
        assert.match(graphics.log, /^VKTEST memory-model-draw ok checkedPixels=4$/m);
        const drawing_done = remote.stats.writes;
        const atomic = await capture_venus_output(name + "-memory-model-device-atomic", prefix + "memory-model-device-atomic");
        assert.equal(atomic.status, 0, atomic.log);
        verify_driver(atomic.log);
        assert.match(atomic.log, /^VKTEST memory-model-device-atomic ok workgroups=8 dispatches=2 counter=512 uniqueReturns=256$/m);
        memory_model[name] = { verifiedWords: 384, verifiedPixels: 4, atomicCount: 512, verifiedAtomicReturns: 256,
            copyExitCode: physical.status, drawExitCode: graphics.status, atomicExitCode: atomic.status };
        if(name === "venus")
        {
            const serial_dispatches = (remote.stats.serialDispatches ?? 0) - serial_before;
            const copy_readbacks = drawing_reads - copy_reads;
            const graphics_readbacks = drawing_done - drawing_reads, atomic_readbacks = remote.stats.writes - drawing_done;
            assert.equal(serial_dispatches, 0, "copy, draw and relaxed counter must run on the parallel path");
            assert.ok(copy_readbacks > 0 && graphics_readbacks > 0 && atomic_readbacks > 0, "each result must reach the guest from the renderer");
            Object.assign(memory_model[name], { serialDispatches: serial_dispatches, copyReadbacks: copy_readbacks,
                drawReadbacks: graphics_readbacks, atomicReadbacks: atomic_readbacks });
        }
        const fragment = fragment_atomics[name] = {};
        for(const [suffix, scope] of [["queue", "queue-family"], ["device", "device"]])
        {
            const start = remote.stats.writes, serial_start = remote.stats.serialDispatches ?? 0;
            const test = await capture_venus_output(name + "-memory-model-fragment-" + suffix + "-atomics", prefix + "memory-model-fragment-" + suffix + "-atomics");
            assert.equal(test.status, 0, test.log);
            verify_driver(test.log);
            assert.ok(test.log.includes(`VKTEST memory-model-fragment-atomics ok scope=${scope} draws=2 pixels=128 operations=8 tickets=128 storageWords=1154`), test.log);
            const evidence = fragment[scope] = { exitCode: test.status, draws: 2, pixels: 128, operations: 8, tickets: 128, storageWords: 1154 };
            if(name === "venus")
            {
                evidence.rendererReadbacks = remote.stats.writes - start;
                evidence.serialDispatches = (remote.stats.serialDispatches ?? 0) - serial_start;
                assert.ok(evidence.rendererReadbacks > 0, "fragment atomic color and buffer results must return from the renderer");
                assert.equal(evidence.serialDispatches, 0, "fragment atomics must use native graphics execution");
            }
        }
    }
}

async function has_descriptor_indexing(prefix)
{
    const info = await capture_venus_output("cts-descriptor-indexing-feature", prefix + "vulkaninfo >/tmp/cts-descriptor-info && " +
        "grep -E '^[[:space:]]*(descriptorIndexing[[:space:]]*=|VK_EXT_descriptor_indexing[[:space:]]*:)' /tmp/cts-descriptor-info");
    assert.equal(info.status, 0);
    assert.match(info.log, /^\s*descriptorIndexing\s*= (true|false)\s*$/m);
    return /VK_EXT_descriptor_indexing\s*:|descriptorIndexing\s*= true/.test(info.log);
}

// A 3D image has exactly one array layer. These CTS cases combine a
// depth of three with nonzero array offsets. Exercise each axis separately.
const volume_array_cases = new Set(["1_6_2", "4_3_1"].map(offsets =>
    "dEQP-VK.image.host_image_copy.array.r16_unorm.optimal." + offsets + ".14x14x3"));

function index_access_unsupported(name)
{
    return name.includes("draw_multi_indexed") ? "VK_EXT_multi_draw is not supported at vktTestCase.cpp:1395" :
        name.includes("_indirect_count") ? "VK_KHR_draw_indirect_count is not supported at vktTestCase.cpp:1395" :
        name.includes("_2") ? "VK_KHR_robustness2 and VK_EXT_robustness2 are not supported at vktRobustnessIndexAccessTests.cpp:637" :
        name.includes("_geom_") ? "Requested core feature is not supported: geometryShader at vktTestCase.cpp:1499" :
        name.includes("_tess_") ? "Requested core feature is not supported: tessellationShader at vktTestCase.cpp:1499" : null;
}

function robust_draw_unsupported(id)
{
    if(id.includes(".bind_index_buffer2."))
    {
        if(id.includes(".draw_multi_indexed")) return "VK_EXT_multi_draw is not supported at vktTestCase.cpp:1395";
        if(id.includes(".draw_indexed_indirect_count")) return "VK_KHR_draw_indirect_count is not supported at vktTestCase.cpp:1395";
        return "VK_KHR_robustness2 and VK_EXT_robustness2 are not supported at vktRobustnessIndexAccessTests.cpp:637";
    }
    if(/\.vertex_access\.r64_(sint|uint)\./.test(id))
        return "VK_EXT_shader_image_atomic_int64 is not supported at vktTestCase.cpp:1395";
    return null;
}

function mutable_view_unsupported(id)
{
    const name = id.split(".").at(-1);
    if(name.startsWith("r8g8b8a8_snorm_") || name.includes("_store_") || /_(clear|copy|draw)_load(_format_list|_extended_flags)?$/.test(name))
        return "Maximum available sample count is VK_SAMPLE_COUNT_1_BIT at vktImageMutableTests.cpp:";
    if(name.endsWith("_extended_flags")) return "VK_KHR_extended_flags is not supported at vktTestCase.cpp:";
    return null;
}

function extended_view_unsupported(id)
{
    const [, , , access, format] = id.split(".");
    const unsupported = "Test skipped due to feature is not supported by the format";
    const uniform = "All formats in group contain tested feature. Test is impossible.";
    if(format.includes("scaled")) return unsupported;
    if(access.startsWith("attachment"))
    {
        if(format.includes("_snorm") || /^r16.*_unorm$/.test(format)) return unsupported;
        return format.startsWith("r32g32b32a32_") ? uniform : null;
    }
    if(format.startsWith("a8b8g8r8_"))
        return access === "texture_read" ? "Required image usage flags are not supported by the format" : unsupported;
    return access === "texture_read" || /^(r8_|r16g16b16a16_|r32g32)/.test(format) ? uniform : null;
}

function extended_usage_unsupported(id)
{
    const format = id.split(".").at(-1);
    if(format.includes("_linear_") && !/^(r8|r8g8b8a8)_unorm_linear_/.test(format)) return "Format not supported";
    if(format.includes("_transfer_")) return null;
    if(format.includes("_linear_") || format.startsWith("bc1_") && !format.endsWith("_sampled_bit") ||
        format.startsWith("d32_") && /_(color_attachment|storage)_bit$/.test(format) ||
        !format.startsWith("d32_") && format.endsWith("_depth_stencil_attachment_bit"))
        return "Usage is not supported by any compatible format";
    return null;
}

function image_scope_unsupported(id)
{
    if(id.endsWith("_linear")) return "Format not supported for storage images";
    if(id.includes(".comp_draw.") && (id.endsWith("_snorm") || /\.r16\w*_unorm$/.test(id))) return "Format unsupported for tiling";
    return null;
}

async function run_device_scope_cts()
{
    const prefix = "unset MESA_VK_VERSION_OVERRIDE; export VK_DRIVER_FILES=/usr/share/vulkan/icd.d/virtio_icd.x86_64.json; ";
    const summary = await capture_venus_output("venus-vulkaninfo-summary", prefix + "vulkaninfo --summary");
    assert.equal(summary.status, 0);
    const identity = read_vulkaninfo(summary.log, drivers.venus);
    if(check_cts_api)
    {
        const requestedApi = baseline.api;
        const probe = await capture_venus_output("cts-api-preflight", prefix + "/tmp/vktest --api " + requestedApi + " buffer-copy");
        baseline.ctsPreflight = { requestedApi, identity, guestExitCode: probe.status };
        verify_vktest(probe.log, probe.status, identity, ["buffer-copy"], requestedApi);
    }
    if(full_cts)
    {
        assert.equal(identity.apiVersion, "1.4.0");
        const binary = await capture_venus_output("cts-binary", "sha256sum /tmp/cts/deqp-vk");
        assert.equal(binary.status, 0);
        const digest = binary.log.split(/\s+/)[0];
        assert.equal(digest, "951a733bb2cb731fe2257ab1c19af3ec3ac7b98215d88d0ea95852d12e8fba40");
        const record = baseline.fullCTS = { identity, binarySha256: digest, master: "vk-default.txt",
            configurationSha256: baseline.p3Combined.configurationSha256,
            runtimeSha256: await full_runtime,
            ...(fraction && { fraction }),
            complete: false, stopOnFailure: process.env.GPU_VENUS_CTS_FAIL_FAST === "1", counts: {}, failures: [] };
        const media = await capture_venus_output("cts-mount", "mkdir -p /mnt/cts-lists && mount -t iso9660 -o ro /dev/sr0 /mnt/cts-lists && " +
            "cd /tmp/cts && ln -s /mnt/cts-lists/vk-default vk-default && sha256sum /mnt/cts-lists/vk-default.txt && stty -F /dev/ttyS1 raw -echo clocal -crtscts");
        assert.equal(media.status, 0, media.log);
        assert.match(media.log, /^172a92c1772597de24fc9cb0a53af0e63b6bf70e3eda7f9337d0761a667d4284 /m);
        write_baseline();
        const required = new Set(["core14-info", "core14-core-limits", "core14-device-mandatory", "core14-subgroups", "core14-stage-memory", "core14-stage-image",
            "core14-stage-image-atomics", "core14-compute-image-atomics", "core14-formats", "core14-image-format-properties",
            "core14-host-image-copy-formats", "core14-packed-4444", "core14-layout-allocators",
            "core14-address-conversion", "core14-address-depth", "core14-address-scalar", "core14-address-fragment-store",
            "core14-shadow-1d",
            "core14-query-lod",
            "core14-query-ms",
            "core14-grad-offset",
            "core14-lod-offset",
            "core14-implicit-offset",
            "core14-projective",
            "core14-logical-copy",
            "core14-format-reinterpret",
            "core14-repeat-offset",
            "core14-linear-uint",
            "core14-memory-access",
            "core14-memory-message",
            "core14-ordered-resources",
            "core14-image-qualifiers",
            "core14-offset-recheck",
            "core14-barrier-graphics",
            "core14-memory-reverse",
            "core14-shared-layout",
            "core14-pipeline-views",
            "core14-shared-fences",
            "core14-control-scope",
            "core14-device-shared",
            "core14-shared-access",
            "core14-device-guard",
            "core14-device-fences",
            "core14-payload-fences",
            "core14-lane-publication",
            "core14-group-publication",
            "core14-offset-arrays",
            "core14-integer-cube-grid",
            "core14-cube-components",
            "core14-separate-cube-grid",
            "core14-gather-border",
            "core14-cache-control",
            "core14-address-alias",
            "core14-packed-border",
            "core14-integer-limits",
            "core14-multisample-fetch",
            "core14-input-passes",
            "core14-view-samplers",
            "core14-swapchain-views",
            "core14-saturating-dot",
            "core14-physical-matrices",
            "core14-pass-attachments",
            "core14-scalar-ssbo",
            "core14-occlusion-clear",
            "core14-diff-attachments",
            "core14-robust-ranges",
            "core14-sample-coverage",
            "core14-spirv-objects",
            "core14-nested-ssbo",
            "core14-spirv-narrow",
            "core14-dot-products",
            "core14-pass-grid",
            "core14-descriptor-grid",
            "core14-pass-ranges",
            "core14-spirv-layouts",
            "core14-host-storage-barrier",
            "core14-mod-assign",
            "core14-prior-failures",
            "core14-wide-attachments",
            "core14-multiview-points",
            "core14-mixed-planes",
            "core14-sample-inputs",
            "core14-cube-bias",
            "core14-normalized-blend",
            "core14-host-cubes",
            "core14-vertex-outputs",
            "core14-spirv-access",
            "core14-physical-arrays",
            "core14-rg32-inputs",
            "core14-strip-volume",
            "core14-device-views",
            "core14-special-floats",
            "core14-signed-branches",
            "core14-physical-fields",
            "core14-special-stages",
            "core14-frag-depth",
            "core14-physical-unsized",
            "core14-nested-insert",
            "core14-physical-multi",
            "core14-mask-pattern",
            "core14-sparse-planes",
            "core14-indexed-interpolation",
            "core14-depth-view",
            "core14-storage-views",
            "core14-single-coverage",
            "core14-compute-branches",
            "core14-vertex-discard",
            "core14-source-null",
            "core14-shift-right",
            "core14-clustered-half",
            "core14-sync-transfers",
            "core14-sync-order",
            "core14-border-filter",
            "core14-depth-secondary",
            "core14-border-mips",
            "core14-border-array",
            "core14-border-volume",
            "core14-volume-transfer-filter",
            "core14-address-fragment",
            "core14-address-fragment-grid",
            "core14-unused-coverage",
            "core14-unused-functions",
            "core14-nested-unsized",
            "core14-sampler-aniso",
            "core14-feedback-fuzz",
            "core14-plane-ints",
            "core14-block-components",
            "core14-anisotropic-grid",
            "core14-image-write-width",
            "core14-multiple-compute",
            "core14-scalar-sixteen",
            "core14-broadcast-narrow",
            "core14-swapchain-alias",
            "core14-ubo-narrow-tail",
            "core14-snorm-depth",
            "core14-short-products",
            "core14-arithmetic-narrow",
            "core14-feedback-basic",
            "core14-ubo-instances",
            "core14-feedback-resume",
            "core14-matrix-inverse",
            "core14-fuzz-control",
            "core14-mutable-draw",
            "core14-graphicsfuzz",
            "core14-reinterpolation",
            "core14-assembly-layout",
            "core14-driver-properties",
            "core14-shadow-replacement",
            "core14-xfb-restart",
            "core14-plane-views",
            "core14-unbound-clears2",
            "core14-helper-vote",
            "core14-mutable-array",
            "core14-independent-sets",
            "core14-no-contraction",
            "core14-sampler-param",
            "core14-ubo-final-layout",
            "core14-projected-mip",
            "core14-ldexp-half",
            "core14-ubo-cross-stage",
            "core14-ubo-shared-narrow",
            "core14-mapping-image",
            "core14-volatile-atomic", "core14-pointer-layout", "core14-helper-barriers", "core14-unbound-clears", "core14-uniform-id", "core14-ubo-nested16",
            "core14-matrix-index", "core14-mixed-flow", "core14-half-products", "core14-half-vector", "core14-half-struct", "core14-half-math", "core14-bitfield-extract", "core14-early-fragment", "core14-graphics-atomics", "core14-atomic-reference", "core14-component-io", "core14-packed-float-attachments", "core14-output-location", "core14-dynamic-viewport",
            "core14-compute-basic", "core14-linear-interpolation", "core14-implicit-sample", "core14-binding-stages", "core14-triangle-fan", "core14-viewport-extent", "core14-draw-interfaces",
            "core14-device-group", "core14-texel-pressure", "core14-inline-random", "core14-immutable-sampler", "core14-sparse-bindings", "core14-sparse-updates", "core14-storage-shapes",
            "core14-address-misc", "core14-dynamic-offset", "core14-descriptor-update", "core14-descriptor-random",
            "core14-storage-blits", "texel-buffer", "bc-native", "core14-queue-feedback", "core14-buffer-view", "buffer-array-indexing", "image-array-indexing",
            "scalar-layout", "narrow-integers", "native-storage-images"].flatMap(suite =>
            fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get(suite)), "utf8").trim().split("\n")));
        for(const suite of ["core14-precision-convert", "core14-atan2", "core14-glsl-functions"])
        {
            const list = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get(suite)), "utf8");
            for(const id of list.trim().split("\n"))
                if(!id.endsWith(".vec5") && !/\.divbyzero_(geom|tesc|tese)$/.test(id) && !/\.f16_to_(f32|i32|u32)_size_1$/.test(id)) required.add(id);
        }
        for(const suite of ["core14-cube-shadow", "core14-projective-offset", "core14-projective-border"])
        {
            const list = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get(suite)), "utf8");
            for(const id of list.trim().split("\n"))
                if(!/\.(texture|textureprojoffset)\..*_compute$/.test(id)) required.add(id);
        }
        for(const suite of ["core14-subgroup-shared", "core14-ordered-shared", "core14-shared-payload", "core14-wide-shared"])
        {
            const shared = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get(suite)), "utf8");
            for(const id of shared.trim().split("\n")) if(!/\.(payload|guard)_nonlocal\.image\./.test(id)) required.add(id);
        }
        for(const suite of ["core14-unordered", "core14-spirv-ids", "core14-cross-interface"])
        {
            const cases = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get(suite)), "utf8");
            for(const id of cases.trim().split("\n")) if(!/_(geom|tess[ce])$/.test(id)) required.add(id);
        }
        required.add("dEQP-VK.shader_object.misc.state.pipeline.vert_frag.color_write.disabled");
        required.add("dEQP-VK.rasterization.line_continuity.line-strip");
        const feedback = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts/p3-feedback-vertex-required.txt"), "utf8");
        for(const id of feedback.trim().split("\n")) required.add(id);
        const unnormalized = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get("core14-unnormal-grid")), "utf8");
        const stencil_cubes = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts/p3-stencil-cubes.txt"), "utf8");
        for(const list of [unnormalized, stencil_cubes])
            for(const id of list.trim().split("\n")) if(!texture_filter_limit(id)) required.add(id);
        const ordered_mrt = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get("core14-ordered-mrt")), "utf8");
        for(const id of ordered_mrt.trim().split("\n")) if(id.includes(".attachments_4_")) required.add(id);
        const attachment_order = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get("core14-attachment-order")), "utf8");
        for(const id of attachment_order.trim().split("\n")) if(!integer_attachment_msaa(id)) required.add(id);
        const volume_resolves = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get("core14-resolve-volume")), "utf8");
        for(const id of volume_resolves.trim().split("\n")) if(!id.endsWith("_1_0_8_7")) required.add(id);
        const vertex_sync = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get("core14-vertex-sync")), "utf8");
        for(const id of vertex_sync.trim().split("\n")) if(!id.endsWith("_maintenance9")) required.add(id);
        const phi = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get("core14-phi-order")), "utf8");
        for(const id of phi.trim().split("\n")) if(!id.endsWith(".vartype_longvec")) required.add(id);
        const stores = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get("core14-pointer-stores")), "utf8");
        for(const id of stores.trim().split("\n"))
            if(!id.endsWith(".opselect_different_strides")) required.add(id);
        const empty_fs = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get("core14-empty-fs")), "utf8");
        for(const id of empty_fs.trim().split("\n"))
            if(!id.includes(".tess_") && !id.endsWith(".primitive_discard")) required.add(id);
        const discard = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get("core14-query-discard")), "utf8");
        for(const id of discard.trim().split("\n"))
            if(id.includes(".normal.") && id.includes(".none.") && !id.endsWith("_dynamic")) required.add(id);
        const bitcount = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get("core14-mixed-bitcount")), "utf8");
        for(const id of bitcount.trim().split("\n")) if(/-base_[sv]32[iu]$/.test(id)) required.add(id);
        const physicalRandom = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get("core14-physical-random")), "utf8");
        for(const id of physicalRandom.trim().split("\n")) if(!physical_over_limit.has(id)) required.add(id);
        const aspectBorder = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get("core14-aspect-border")), "utf8");
        for(const id of aspectBorder.trim().split("\n")) if(!requires_swizzle_one(id)) required.add(id);
        for(const suite of ["core14-wide-resolve", "core14-sample-depth-grid", "core14-wide-inputs"])
        {
            const cases = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get(suite)), "utf8");
            for(const id of cases.trim().split("\n"))
                if(!id.includes(".dynamic_rendering.") || id.includes(".multisample_resolve.")) required.add(id);
        }
        const stencil = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get("core14-stencil-absent")), "utf8");
        for(const id of stencil.trim().split("\n")) if(!id.endsWith(".d16_unorm_s8_uint")) required.add(id);
        const cache_data = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get("core14-cache-data")), "utf8");
        for(const id of cache_data.trim().split("\n")) if(!id.endsWith(".internally_synchronized_test")) required.add(id);
        const allocations = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get("core14-memory-pressure")), "utf8");
        for(const id of allocations.trim().split("\n"))
            if(!/\.basic\.size_[48]KiB\.(forward|reverse|mixed)\.count_4000$/.test(id)) required.add(id);
        const wide_clears = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get("core14-wide-clears")), "utf8");
        for(const id of wide_clears.trim().split("\n")) if(!id.includes(".r32g32b32_")) required.add(id);
        const index_access = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts/p3-index-access.txt"), "utf8");
        for(const id of index_access.trim().split("\n")) if(!index_access_unsupported(id)) required.add(id);
        const robust_draw = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get("core14-robust-draw")), "utf8");
        for(const id of robust_draw.trim().split("\n")) if(!robust_draw_unsupported(id)) required.add(id);
        const large = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get("core14-large-host")), "utf8");
        for(const id of large.trim().split("\n")) if(!id.includes("_d32_sfloat_")) required.add(id);
        const exact = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get("core14-exact-sampling")), "utf8");
        for(const id of exact.trim().split("\n")) if(!/\.r32_(sfloat|uint|sint)\.solid_color\./.test(id)) required.add(id);
        for(const id of volume_array_cases) required.delete(id);
        const deferred = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get("core14-deferred-swapchain")), "utf8");
        for(const id of deferred.trim().split("\n")) if(/\.(fifo|mailbox)\.bind_image_multi_swapchain$/.test(id)) required.add(id);
        const mutable_views = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get("core14-mutable-views")), "utf8");
        for(const id of mutable_views.trim().split("\n")) if(!mutable_view_unsupported(id)) required.add(id);
        const extended_views = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get("core14-extended-views")), "utf8");
        for(const id of extended_views.trim().split("\n")) if(!extended_view_unsupported(id)) required.add(id);
        const extended = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get("core14-extended-usage")), "utf8");
        for(const id of extended.trim().split("\n")) if(!extended_usage_unsupported(id)) required.add(id);
        const image_scope = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get("core14-image-scope")), "utf8");
        for(const id of image_scope.trim().split("\n")) if(!image_scope_unsupported(id)) required.add(id);
        const concurrent = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get("core14-concurrent-3d")), "utf8");
        for(const id of concurrent.trim().split("\n"))
            if(!id.includes(".vk_format_r32g32_sfloat.vk_image_tiling_linear.") && !id.endsWith(".2d_array_compatible")) required.add(id);
        const operands = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get("core14-extend-operands")), "utf8");
        for(const id of operands.trim().split("\n")) if(!id.includes(".r64_")) required.add(id);
        const integers = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get("core14-extended-integer")), "utf8");
        for(const id of integers.trim().split("\n")) if(!id.endsWith("_geometry")) required.add(id);
        const fans = fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", cts_suites.get("core14-instanced-fan")), "utf8");
        for(const id of fans.trim().split("\n")) if(!id.includes(".instanced.dynamic_state_")) required.add(id);
        if(!await has_descriptor_indexing(prefix)) required.delete(optional_indexing_limits);
        const qpa = receive_mustpass(emulator, out, record, write_baseline, required, fraction ? full_media.mandatory : []);
        let run;
        try
        {
            // Keep stdout bounded independently of the lossless, host-side QPA.
            const start = await capture_venus_output("cts-full-start", prefix + "cd /tmp/cts && mkfifo /tmp/full-stdout && { " +
                "(tail -n 30 </tmp/full-stdout > /tmp/cts-tail & reader=$!; LD_LIBRARY_PATH=/tmp/cts/lib ./deqp-vk " +
                "--deqp-caselist-file=/mnt/cts-lists/vk-default.txt --deqp-log-images=disable --deqp-log-shader-sources=disable " +
                (fraction ? "--deqp-fraction=" + fraction.join(",") + " --deqp-fraction-mandatory-caselist-file=/mnt/cts-lists/vk-fraction-mandatory-tests.txt " : "") +
                "--deqp-log-flush=disable --deqp-log-filename=/dev/ttyS1 " + (record.stopOnFailure ? "--deqp-terminate-on-fail=enable " : "") +
                ">/tmp/full-stdout 2>&1; result=$?; wait $reader; " +
                "echo $result >/tmp/cts-full.rc) </dev/null >/dev/null 2>&1 & }");
            assert.equal(start.status, 0, start.log);
            for(;;)
            {
                await delay(15000);
                // Subsequent fence failures after device loss provide no
                // independent CTS results. Keep the original Metal error.
                if(lost_gpu) throw new Error(lost_gpu);
                const progress = await capture_venus_output("cts-full-progress", "if test -f /tmp/cts-full.rc; then cat /tmp/cts-full.rc; " +
                    "else for p in $(pidof deqp-vk); do cat /proc/$p/stat /proc/$p/io /proc/$p/wchan; done; fi");
                assert.equal(progress.status, 0, progress.log);
                if(/^\d+\n$/.test(progress.log))
                {
                    run = await capture_venus_output("cts-full", "cat /tmp/cts-tail; exit $(cat /tmp/cts-full.rc)");
                    break;
                }
                assert.match(progress.log, /\(deqp-vk\)/, "full CTS process disappeared without an exit status");
                serial = ""; // The full QPA is on the other port.
            }
        }
        finally { qpa.close(); }
        record.guestExitCode = run.status;
        qpa.verify(full_media.expected);
        assert.equal(run.status, 0, run.log);
        assert.equal(remote.stats.drawErrors, 0, "full CTS renderer draw errors");
        assert.deepEqual(maintenance4_renderer_errors, [], "full CTS WebGPU errors");
        if(fraction) record.fractionComplete = true;
        else record.complete = true;
        return;
    }
    const requested_candidate_cases = ["capabilities", "host-query-reset", "timeline", "separate-depth-stencil"];
    if(core13_candidate) requested_candidate_cases.push("dynamic-rendering", "sync2", "local-size-id");
    const candidate_list = combined_core_cts ? await capture_venus_output("core-vktest-cases", "/tmp/vktest list all") : null;
    if(candidate_list) assert.equal(candidate_list.status, 0, "candidate vktest case list");
    const candidate_cases = candidate_list ? read_cases(candidate_list.log, requested_candidate_cases) : [];
    const candidate_test = combined_core_cts ?
        await capture_venus_output("core" + candidate_api.replace(".", "") + "-vktest", prefix + "/tmp/vktest --api " +
            candidate_api + " " + candidate_cases.join(" ")) : null;
    const list = p2_cts_list || "p1-memory-model.txt";
    const qpaName = p2_cts ? list.replace(".txt", ".qpa") : "device-scope.qpa";
    const lists = cts_suite === "core14-format-operations" ? [cts_suites.get("bc-native"), "p3-texel-buffer.txt"] :
        cts_suite === "core14-queue-feedback" ? [list, cts_suites.get("core14-buffer-view")] :
        cts_suite === "core14-sample-regression" ? ["large-points-wide", "core14-float-msaa", "core14-linear-interpolation",
            "core14-implicit-sample", "core14-binding-stages", "core14-compute-basic"].map(s => cts_suites.get(s)) :
        cts_suite === "core14-address" ? ["conversion", "depth", "scalar", "fragment-store"].map(s => cts_suites.get("core14-address-" + s)) :
        cts_suite === "core14-shaders" ? ["buffer-array-indexing", "image-array-indexing",
        "scalar-layout", "narrow-integers", "native-storage-images"].map(s => cts_suites.get(s)) : [list];
    const pinned = lists.map(file => fs.readFileSync(path.join(root, "tests/x64/vulkan-cts", file), "utf8")).join("");
    const requested = (process.env.GPU_VENUS_CTS_CASES || "").trim().split(/\s+/).filter(Boolean);
    assert.ok(!requested.length || p2_cts && requested.length === new Set(requested).size &&
        requested.every(name => pinned.split("\n").includes(name)), "select exact case IDs from the pinned Venus suite");
    const expected = requested.length ? requested.join("\n") + "\n" : pinned;
    // Reuse the pinned CTS disk for multiple lists. Pass only repository test IDs.
    let installList = "";
    if(p2_cts)
    {
        const guestList = "/tmp/cts/" + list;
        await send_guest_base64(guestList + ".b64", expected);
        installList = "base64 -d " + guestList + ".b64 > " + guestList + " && ";
    }
    const cases = await capture_venus_output("cts-cases", installList + "cat /tmp/cts/" + list);
    assert.equal(cases.status, 0);
    assert.equal(cases.log, expected, "CTS package must use the pinned case list");
    const binary = await capture_venus_output("cts-binary", "sha256sum /tmp/cts/deqp-vk");
    assert.equal(binary.status, 0);
    const digest = binary.log.trim().split(/\s+/)[0];
    if(p2_cts) assert.equal(digest, "951a733bb2cb731fe2257ab1c19af3ec3ac7b98215d88d0ea95852d12e8fba40", "P2 CTS binary identity");
    const timeout = ["core14-half-vector", "core14-half-products", "core14-prior-failures", "core14-physical-random", "core14-feedback-vertex", "core14-graphicsfuzz"].includes(cts_suite) ? 14400 : ["core14-no-contraction", "core14-independent-sets", "core14-mutable-array", "core14-helper-vote", "core14-unbound-clears2", "core14-plane-views", "core14-xfb-restart", "core14-shadow-replacement", "core14-ubo-nested16", "core14-stencil-cubes", "core14-pointer-layout", "core14-index-access", "core14-volatile-atomic", "core14-mapping-image", "core14-ubo-shared-narrow", "core14-ubo-cross-stage", "core14-deferred-swapchain", "core14-ldexp-half", "core14-ubo-final-layout", "core14-projected-mip", "core14-assembly-layout", "core14-reinterpolation", "core14-mutable-draw", "core14-fuzz-control", "core14-driver-properties", "core14-matrix-inverse", "core14-ubo-instances", "core14-feedback-resume", "core14-feedback-basic", "core14-arithmetic-narrow", "core14-snorm-depth", "core14-short-products", "core14-swapchain-alias", "core14-ubo-narrow-tail", "core14-ordered-mrt", "core14-unnormal-grid", "core14-broadcast-narrow", "core14-scalar-sixteen", "core14-cross-interface", "core14-multiple-compute", "core14-resolve-volume", "core14-attachment-order", "core14-image-write-width", "core14-block-components", "core14-anisotropic-grid", "core14-plane-ints", "core14-sampler-aniso", "core14-feedback-fuzz", "core14-nested-unsized", "core14-unused-functions", "core14-unused-coverage", "core14-address-fragment-grid", "core14-volume-transfer-filter", "core14-address-fragment", "core14-border-volume", "core14-border-array", "core14-spirv-ids", "core14-border-mips", "core14-depth-secondary", "core14-sync-order", "core14-sync-transfers", "core14-vertex-sync", "core14-clustered-half", "core14-shift-right", "core14-phi-order", "core14-source-null", "core14-vertex-discard", "core14-pointer-stores", "core14-compute-branches", "core14-single-coverage", "core14-color-write", "core14-line-continuity", "core14-storage-views", "core14-depth-view", "core14-sparse-planes", "core14-indexed-interpolation", "core14-mask-pattern", "core14-empty-fs", "core14-physical-multi", "core14-physical-unsized", "core14-nested-insert", "core14-frag-depth", "core14-wide-inputs", "core14-query-discard", "core14-special-stages", "core14-physical-fields", "core14-mixed-bitcount", "core14-signed-branches", "core14-special-floats", "core14-device-views", "core14-strip-volume", "core14-rg32-inputs", "core14-stencil-absent", "core14-physical-arrays", "core14-spirv-access", "core14-vertex-outputs", "core14-sample-depth-grid", "core14-wide-resolve", "core14-host-cubes", "core14-normalized-blend", "core14-cube-bias", "core14-sample-inputs", "core14-mixed-planes", "core14-cache-data", "core14-multiview-points", "core14-wide-attachments", "core14-mod-assign", "core14-memory-pressure", "core14-host-storage-barrier", "core14-wide-clears", "core14-spirv-layouts", "core14-pass-ranges", "core14-descriptor-grid", "core14-dot-products", "core14-pass-grid", "core14-diff-attachments", "core14-view-samplers", "core14-integer-limits", "core14-packed-border", "core14-aspect-border", "core14-gather-border", "core14-group-publication", "core14-lane-publication", "core14-wide-shared", "core14-robust-draw", "core14-large-host", "core14-projective-border", "core14-exact-sampling", "core14-pipeline-views", "core14-shared-layout", "core14-memory-reverse", "core14-offset-recheck", "core14-barrier-graphics", "core14-image-qualifiers", "core14-extend-operands", "core14-ordered-resources", "core14-memory-message", "core14-memory-access", "core14-linear-uint", "core14-repeat-offset", "core14-precision-resume", "core14-concurrent-3d", "core14-image-scope", "core14-projective-offset", "core14-projective", "core14-implicit-offset", "core14-lod-offset", "core14-grad-offset", "core14-cube-shadow", "core14-query-lod", "core14-matrix-index", "core14-precision-convert", "core14-half-struct", "core14-half-math", "core14-atan2", "core14-graphics-atomics", "core14-atomic-reference", "core14-component-io", "core14-extended-integer", "core14-packed-float-attachments", "core14-instanced-fan", "core14-sample-regression", "core14-inline-random", "core14-sparse-updates", "core14-sparse-bindings", "core14-descriptor-indexed", "core14-descriptor-random", "core14-descriptor-update", "core14-descriptor-copy", "core14-address", "core14-format-clears", "float-transcendentals", "float-transcendentals-f16", "core14-shaders", "core14-packed-4444", "core14-format-operations", "core14-image-format-properties"].includes(cts_suite) ? 1800 :
        maintenance4_cts || ["core14-triangle-fan", "core14-address-scalar", "core14-address-depth", "core14-address-conversion", "core14-float-msaa", "core14-color-msaa-copy", "memory-queue-family", "core14-subgroups", "ycbcr", "native-storage-images", "image-array-indexing"].includes(cts_suite) ? 600 :
        cts_suite === "private-data" || cts_suite === "inline-uniform-block" || cts_suite === "spirv-core12" ||
        cts_suite === "gather-offsets" || cts_suite === "graphics-variable-pointers" ? 300 : 180;
    const ordered_before = remote.stats.stageOrderedDraws || 0;
    const renderer_reads_before = remote.stats.writes;
    const serial_before = remote.stats.serialDispatches ?? 0;
    const exec = await capture_venus_output("cts", prefix + "cd /tmp/cts && LD_LIBRARY_PATH=/tmp/cts/lib " +
        (p2_cts ? "timeout -k 5 " + timeout + " " : "") + "./deqp-vk --deqp-caselist-file=" + list + " --deqp-log-filename=" + qpaName + " " +
        "--deqp-log-images=" + (process.env.GPU_VENUS_CTS_LOG_IMAGES === "1" ? "enable" : "disable") + " --deqp-log-shader-sources=disable");
    const qpa = await capture_venus_output("cts-qpa", "cat /tmp/cts/" + qpaName, qpaName);
    const dispatches = (remote.stats.serialDispatches ?? 0) - serial_before;
    const record = baseline[p2_cts ? "p2CTS" : "deviceScopeCTS"] = { identity, binarySha256: digest, exitCode: exec.status,
        serialCompute: cts_serial_compute, serialDispatches: dispatches };
    if(maintenance4_cts) record.rendererErrors = maintenance4_renderer_errors;
    if(p2_cts) record.suite = cts_suite;
    if(cts_suite === "gpu-timestamps") record.timestampWrites = remote.stats.timestampWrites || 0;
    assert.equal(qpa.status, 0, exec.log);
    const blocks = qpa.log.split(/^#beginTestCaseResult /m).slice(1);
    const results = blocks.map(block => {
        const name = block.slice(0, block.indexOf("\n")).trim();
        const complete = /^#endTestCaseResult$/m.test(block) && !/^#terminateTestCaseResult/m.test(block);
        return [name, complete ? /<Result StatusCode="([^"]+)"/.exec(block)?.[1] : "Incomplete"];
    });
    record.results = Object.fromEntries(results);
    if(cts_suite === "multi-viewport")
    {
        record.rendererReadbacks = remote.stats.writes - renderer_reads_before;
        assert.ok(record.rendererReadbacks >= results.length, "viewport CTS must read attachment bytes from the renderer");
    }
    if(cts_suite === "helper-query" || cts_suite === "core13-semantics")
    {
        // A skipped draw could match the derivative test's clear image.
        // Each derivative case draws a 4×4 grid with two triangles per cell.
        record.helperQueryDraws = remote.stats.helperQueryDraws || 0;
        const derivative_cases = expected.trim().split("\n").filter(name => name.endsWith("_deriv")).length;
        assert.equal(record.helperQueryDraws, 32 * derivative_cases, "helper queries ran for every indexed triangle");
    }
    if(candidate_test)
    {
        record.coreDevice = { apiVersion: identity.apiVersion, vktestStatus: candidate_test.status, cases: candidate_cases };
        try
        {
            assert.equal(identity.apiVersion, candidate_api + ".0", "Venus negotiated its own Vulkan candidate");
            verify_vktest(candidate_test.log, candidate_test.status, identity, candidate_cases, candidate_api);
            record.coreDevice.passed = true;
        }
        catch(error)
        {
            record.coreDevice.passed = false;
            record.coreDevice.error = error.message;
        }
    }
    assert.equal(exec.status, 0, exec.log);
    assert.match(qpa.log, /^#endSession$/m);
    if(["core14-stage-memory", "core14-stage-image", "core14-stage-image-atomics"].includes(cts_suite))
    {
        record.orderedDraws = (remote.stats.stageOrderedDraws || 0) - ordered_before;
        assert.ok(record.orderedDraws >= results.length * 200, "upstream memory litmus draws must execute on the renderer");
    }
    // These update-after-bind limits apply when the optional extension or
    // Vulkan 1.2 descriptorIndexing feature is exposed. The core dynamic
    // indexing cases have independent mandatory pass checks.
    if(cts_suite === "core14-core-limits" && record.results[optional_indexing_limits] === "NotSupported")
    {
        assert.equal(await has_descriptor_indexing(prefix), false, "advertised descriptor indexing requires its limits");
        const block = blocks.find(b => b.startsWith(optional_indexing_limits + "\n"));
        assert.match(block, /<Result StatusCode="NotSupported">VK_EXT_descriptor_indexing is not supported at vktApiFeatureInfo.cpp:\d+<\/Result>/);
        record.optionalNotSupported = { [optional_indexing_limits]: "VK_EXT_descriptor_indexing absent, descriptorIndexing=false" };
    }
    const feedbackRequired = cts_suite === "core14-feedback-vertex" ?
        new Set(fs.readFileSync(path.join(root, "tests/x64/vulkan-cts/p3-feedback-vertex-required.txt"), "utf8").trim().split("\n")) : null;
    const statusFor = name => {
        if(feedbackRequired && !feedbackRequired.has(name))
        {
            const block = blocks.find(b => b.startsWith(name + "\n"));
            const limit = block?.match(/<Result StatusCode="NotSupported">(maxTransformFeedbackBufferDataSize=512|maxVertexOutputComponents=68) is less than required \((\d+)\) at vktTransformFeedbackFuzzLayoutCase.cpp:174[28]<\/Result>/);
            if(limit && Number(limit[2]) > Number(limit[1].split("=")[1]) ||
                block?.includes('<Result StatusCode="NotSupported">Requested core feature is not supported: shaderFloat64 at vktTestCase.cpp:1499</Result>'))
                return "NotSupported";
        }
        const block = blocks.find(b => b.startsWith(name + "\n"));
        if(cts_suite === "core14-index-access")
        {
            // Follow checkSupport order. Both robustness1 vertex/fragment
            // paths (direct and indirect) must actually execute.
            const reason = index_access_unsupported(name);
            if(reason && block?.includes(`<Result StatusCode="NotSupported">${reason}</Result>`)) return "NotSupported";
        }
        if(["core14-unordered", "core14-spirv-ids", "core14-cross-interface"].includes(cts_suite) && (
            name.endsWith("_geom") && block?.includes('<Result StatusCode="NotSupported">Geometry not supported at vktSpvAsmGraphicsShaderTestUtil.cpp:3148</Result>') ||
            /_tess[ce]$/.test(name) && block?.includes('<Result StatusCode="NotSupported">Tessellation not supported at vktSpvAsmGraphicsShaderTestUtil.cpp:3151</Result>')))
            return "NotSupported";
        // A 32-pixel resolve at mip 7 requires a 4096-wide 3D image.
        if(cts_suite === "core14-resolve-volume" && name.endsWith("_1_0_8_7") &&
            block?.includes('<Result StatusCode="NotSupported">Required image parameters not supported at vktRenderPassMultisampleResolveTests.cpp:3145</Result>'))
            return "NotSupported";
        if(["core14-unnormal-grid", "core14-stencil-cubes"].includes(cts_suite) && texture_filter_limit(name) &&
            block?.includes(`<Result StatusCode="NotSupported">${texture_filter_limit(name)}</Result>`))
            return "NotSupported";
        if(cts_suite === "core14-ordered-mrt" && name.includes(".attachments_8_") &&
            block?.includes('<Result StatusCode="NotSupported">Feedback attachment number not supported at vktRasterizationOrderAttachmentAccessTests.cpp:907</Result>'))
            return "NotSupported";
        if(cts_suite === "core14-attachment-order" && integer_attachment_msaa(name) &&
            block?.includes('<Result StatusCode="NotSupported">Sample count not supported at vktRasterizationOrderAttachmentAccessTests.cpp:878</Result>'))
            return "NotSupported";
        if(cts_suite === "core14-vertex-sync" && name.endsWith("_maintenance9") &&
            block?.includes('<Result StatusCode="NotSupported">VK_KHR_maintenance9 is not supported at vktTestCase.cpp:1395</Result>'))
            return "NotSupported";
        if(cts_suite === "core14-phi-order" && name.endsWith(".vartype_longvec") &&
            block?.includes('<Result StatusCode="NotSupported">longVector not supported at vktSpvAsmComputeShaderCase.cpp:504</Result>'))
            return "NotSupported";
        if(cts_suite === "core14-pointer-stores" && name.endsWith(".opselect_different_strides") &&
            block?.includes('<Result StatusCode="NotSupported">mutableDescriptorType not supported by device at vktSpvAsmOpSelectDifferentStridesTests.cpp:228</Result>'))
            return "NotSupported";
        if(cts_suite === "core14-color-write" && /\.color_write\.(true|false)$/.test(name) &&
            block?.includes('<Result StatusCode="NotSupported">VK_EXT_color_write_enable is not supported at vktTestCase.cpp:1395</Result>'))
            return "NotSupported";
        if(cts_suite === "core14-line-continuity" && name.endsWith(".polygon-mode-lines") &&
            block?.includes('<Result StatusCode="NotSupported">Test requires unsupported features: Features.fillModeNonSolid at vktAmberTestCase.cpp:248</Result>'))
            return "NotSupported";
        if(cts_suite === "core14-empty-fs")
        {
            const feature = name.includes(".tess_") ? "tessellationShader" : name.endsWith(".primitive_discard") ? "shaderCullDistance" : null;
            if(feature && block?.includes('<Result StatusCode="NotSupported">Requested core feature is not supported: ' +
                feature + " at vktTestCase.cpp:1499</Result>")) return "NotSupported";
        }
        if(cts_suite === "core14-query-discard")
        {
            const reason = name.endsWith("_dynamic") ? "extendedDynamicState3AlphaToCoverageEnable not supported at vktQueryPoolDiscardTests.cpp:484" :
                name.includes(".precise.") ? "occlusionQueryPrecise not supported at vktQueryPoolDiscardTests.cpp:488" :
                name.includes(".early.") ? "earlyFragmentSampleMaskTestBeforeSampleCounting not supported at vktQueryPoolDiscardTests.cpp:493" : null;
            if(reason && block?.includes('<Result StatusCode="NotSupported">' + reason + "</Result>")) return "NotSupported";
        }
        if(cts_suite === "core14-mixed-bitcount" && /-base_[sv](8|16)[iu]$/.test(name) &&
            block?.includes('<Result StatusCode="NotSupported">VK_KHR_maintenance9 is not supported at vktTestCase.cpp:1395</Result>'))
            return "NotSupported";
        if(cts_suite === "core14-physical-random" && physical_over_limit.has(name) &&
            block?.includes('<Result StatusCode="NotSupported">Descriptor set storage buffers count higher than the maximum supported by the driver at vktSSBOLayoutCase.cpp:2820</Result>'))
            return "NotSupported";
        if(cts_suite === "core14-aspect-border" && requires_swizzle_one(name) &&
            block?.includes('<Result StatusCode="NotSupported">Swizzle results are undefined without depthStencilSwizzleOneSupport at vktPipelineSamplerBorderSwizzleTests.cpp:254</Result>'))
            return "NotSupported";
        if(cts_suite === "core14-host-image-copy-formats" && volume_array_cases.has(name) &&
            block?.includes('<Result StatusCode="NotSupported">Required image array layers not supported. at vktImageHostImageCopyTests.cpp:'))
            return "NotSupported";
        if(cts_suite === "core14-deferred-swapchain" &&
            /\.(continuous|demand|fifo_latest_ready|fifo_relaxed|immediate)\.bind_image_multi_swapchain$/.test(name) &&
            block?.includes('<Result StatusCode="NotSupported">Present mode not supported at vktWsiMaintenance1Tests.cpp:'))
            return "NotSupported";
        if(cts_suite === "core14-mutable-views")
        {
            const reason = mutable_view_unsupported(name);
            if(reason && block?.includes('<Result StatusCode="NotSupported">' + reason)) return "NotSupported";
        }
        if(cts_suite === "core14-extended-views")
        {
            const reason = extended_view_unsupported(name);
            if(reason && block?.includes('<Result StatusCode="NotSupported">' + reason + " at vktImageTranscodingSupportTests.cpp:"))
                return "NotSupported";
        }
        if(cts_suite === "core14-extended-usage")
        {
            const reason = extended_usage_unsupported(name);
            if(reason && block?.includes('<Result StatusCode="NotSupported">' + reason + "</Result>")) return "NotSupported";
        }
        if(cts_suite === "core14-image-scope")
        {
            const reason = image_scope_unsupported(name);
            if(reason && block?.includes('<Result StatusCode="NotSupported">' + reason + " at vktImageLoadStoreTests.cpp:"))
                return "NotSupported";
        }
        if(cts_suite === "core14-concurrent-3d")
        {
            const reason = name.includes(".vk_format_r32g32_sfloat.vk_image_tiling_linear.") ?
                "Format unsupported at vktImageConcurrentCopyTests.cpp:" :
                name.endsWith(".2d_array_compatible") ? "VK_KHR_maintenance9 is not supported at vktTestCase.cpp:" : null;
            if(reason && block?.includes('<Result StatusCode="NotSupported">' + reason)) return "NotSupported";
        }
        if(["core14-subgroup-shared", "core14-ordered-shared", "core14-shared-payload", "core14-wide-shared"].includes(cts_suite) && /\.(payload|guard)_nonlocal\.image\./.test(name))
        {
            const reason = " with description: Test variant uses non-device-local memory, which is not supported at vktMemoryModelMessagePassing.cpp:1604";
            if(block?.includes('<Result StatusCode="NotSupported">') && [0, 2].every(queue =>
                block.includes("Test exception (NotSupported) thrown on queue family " + queue + reason))) return "NotSupported";
        }
        if(["core14-wide-resolve", "core14-sample-depth-grid", "core14-wide-inputs"].includes(cts_suite) &&
            name.includes(".dynamic_rendering.") && !name.includes(".multisample_resolve."))
        {
            const site = name.includes(".multisample.") ? "vktRenderPassMultisampleTests.cpp:2389" : "vktRenderPassTests.cpp:5636";
            if(block?.includes('<Result StatusCode="NotSupported">dynamicRenderingLocalReadMultisampledAttachments not supported at ' + site + "</Result>"))
                return "NotSupported";
        }
        if(cts_suite === "core14-stencil-absent" && name.endsWith(".d16_unorm_s8_uint") &&
            block?.includes('<Result StatusCode="NotSupported">Format does not support the required features at vktPipelineStencilTests.cpp:994</Result>'))
            return "NotSupported";
        if(cts_suite === "core14-cache-data" && name.endsWith(".internally_synchronized_test") &&
            block?.includes('<Result StatusCode="NotSupported">VK_KHR_maintenance8 is not supported at vktTestCase.cpp:1395</Result>'))
            return "NotSupported";
        // The pinned CTS checks the granularity-rounded total against
        // each heap before attempting the allocation loop.
        if(cts_suite === "core14-memory-pressure" && /\.basic\.size_[48]KiB\.(forward|reverse|mixed)\.count_4000$/.test(name) &&
            block?.includes('<Result StatusCode="NotSupported">Memory heap doesn&apos;t have enough memory. at vktMemoryAllocationTests.cpp:452</Result>'))
            return "NotSupported";
        // Three-component RGB32 images lack transfer support on this profile.
        if(cts_suite === "core14-wide-clears" && name.includes(".r32g32b32_") &&
            block?.includes('<Result StatusCode="NotSupported">Format not supported for transfer at vktApiImageClearingTests.cpp:2108</Result>'))
            return "NotSupported";
        if(cts_suite === "core14-robust-draw")
        {
            const reason = robust_draw_unsupported(name);
            if(reason && block?.includes('<Result StatusCode="NotSupported">' + reason + "</Result>")) return "NotSupported";
        }
        if(cts_suite === "core14-large-host" && name.includes("_d32_sfloat_"))
        {
            const reason = name.includes(".memory_to_image_") ?
                "Image format not supported. at vktImageHostImageCopyTests.cpp:1318" :
                "Format feature host image transfer not supported for optimal tiling. at vktImageHostImageCopyTests.cpp:1340";
            if(block?.includes('<Result StatusCode="NotSupported">' + reason + "</Result>")) return "NotSupported";
        }
        // The solid-color cases require linear filtering, unavailable on these R32 formats.
        if(cts_suite === "core14-exact-sampling" && /\.r32_(sfloat|uint|sint)\.solid_color\./.test(name) &&
            block?.includes('<Result StatusCode="NotSupported">Selected format does not support the required features at vktPipelineSamplerTests.cpp:1732</Result>'))
            return "NotSupported";
        if((cts_suite === "core14-cube-shadow" && name.includes(".texture.") ||
            ["core14-projective-offset", "core14-projective-border"].includes(cts_suite) && name.includes(".textureprojoffset.")) && name.endsWith("_compute") &&
            block?.includes('<Result StatusCode="NotSupported">VK_KHR_compute_shader_derivatives is not supported at vktTestCase.cpp:'))
            return "NotSupported";
        if(cts_suite === "core14-glsl-functions" && /\.divbyzero_(geom|tesc|tese)$/.test(name))
        {
            const feature = name.endsWith("_geom") ? "geometryShader" : "tessellationShader";
            if(block?.includes('<Result StatusCode="NotSupported">Test requires unsupported features: Features.' +
                feature + " at vktAmberTestCase.cpp:")) return "NotSupported";
        }
        if(cts_suite === "core14-precision-convert" && /\.f16_to_(f32|i32|u32)_size_1$/.test(name) &&
            block?.includes('<Result StatusCode="NotSupported">Test requires 66288 compute work groups, but device limit is 65535 at vktShaderFConvertTests.cpp:'))
            return "NotSupported";
        if(cts_suite === "core14-atan2" && name.endsWith(".vec5") &&
            block?.includes('<Result StatusCode="NotSupported">longVector not supported at vktShaderBuiltinPrecisionTests.cpp:'))
            return "NotSupported";
        if(record.optionalNotSupported?.[name]) return "NotSupported";
        if(p2_cts_list === "p2-zero-workgroup.txt" && name.endsWith(".composites.4") &&
            block?.includes("shaderFloat16 not supported")) return "NotSupported";
        if(p2_cts_list === "p2-uniform-layout.txt" && /\.compute(?:_comp_access)?$/.test(name) &&
            block?.includes("Exclusive compute queue not supported.")) return "NotSupported";
        if(cts_suite === "mirror-clamp" && name === "dEQP-VK.texture.filtering.2d.combinations.linear.linear.mirror_clamp_to_edge.clamp_to_edge_compute" &&
            block?.includes("Exclusive compute queue not supported.")) return "NotSupported";
        if(cts_suite === "address-access-chain" && name.endsWith(".addrs_in_ssbo") && block?.includes("Int64 not supported"))
            return "NotSupported";
        if(cts_suite === "index-uint8" && /\.no_restart_(point|line|triangle)_list$/.test(name) &&
            block?.includes("VK_EXT_primitive_topology_list_restart is not supported"))
            return "NotSupported";
        if(cts_suite === "vertex-divisor" && /\.draw_(?:indexed_)?indirect\.zero\.\d+$/.test(name) &&
            block?.includes("VK_KHR_draw_indirect_count is not supported")) return "NotSupported";
        if(cts_suite === "pipeline-robustness" && name.endsWith(".vert") &&
            block?.includes("Vertex pipeline stores and atomics not supported")) return "NotSupported";
        if((cts_suite === "float-controls2" || cts_suite === "float-controls2-f16") &&
            block?.includes("requested feature is not supported: Float controls properties") &&
            /\.(?:add_(?:AllowTransform_OR_AllowReassoc_OR_AllowContract|None)_exec_grammar_test|add_sub_reassociable_testedWithout_NotInf_OR_AllowReassoc_arg1_max_arg2_(?:huge|max)_res_inf_(?:deco|exec)|(?:add|mul)_testedWithout_NotInf_arg1_huge_arg2_huge_res_inf_(?:deco|exec))$/.test(name))
            return "NotSupported";
        if(p2_cts_list === "p2-imageless.txt" && name.includes(".extended_flags.")) {
            if(block?.includes("VK_KHR_extended_flags is not supported")) return "NotSupported";
        }
        if(p2_cts_list === "p2-null-descriptor.txt" &&
            /\.(?:storage_buffer(?:_dynamic)?|uniform_buffer)\./.test(name) &&
            block?.includes("Scalar block layout not supported")) return "NotSupported";
        if(p2_cts_list === "p2-pipeline-cache-control.txt" &&
            /\.(?:batch_pipelines_early_return|single_pipeline_no_compile)$/.test(name) &&
            /<Result StatusCode="QualityWarning">pipeline creation took longer than 500us \(actual time: \d+us\)<\/Result>/.test(block || ""))
            return "QualityWarning";
        if(p2_cts_list === "p2-inline-uniform-block.txt")
        {
            if(name.startsWith("dEQP-VK.api.maintenance3_check.support_count_inline_uniform_block") &&
                block?.includes("VK_EXT_descriptor_indexing is not supported")) return "NotSupported";
            if(/\.descriptor_copy\.(compute|graphics)\.inline_uniform_block_[36]$/.test(name) &&
                block?.includes("Maximum bound descriptor sets limit exceeded.")) return "NotSupported";
        }
        if(cts_suite === "core14-extend-operands" && name.includes(".r64_") &&
            block?.includes('<Result StatusCode="NotSupported">64-bit integers not supported in shaders at vktImageLoadStoreTests.cpp:2815</Result>'))
            return "NotSupported";
        if(cts_suite === "core14-extended-integer" && name.endsWith("_geometry") &&
            block?.includes('<Result StatusCode="NotSupported">Requested core feature is not supported: geometryShader at vktTestCase.cpp:1499</Result>'))
            return "NotSupported";
        if(cts_suite === "core14-instanced-fan" && name.includes(".instanced.dynamic_state_") &&
            block?.includes('<Result StatusCode="NotSupported">Implementation does not support vertexInputDynamicState at vktDrawInstancedTests.cpp:362</Result>'))
            return "NotSupported";
        if(cts_suite === "core14-descriptor-indexed" &&
            /\.(dynindexed|unifindexed)\..*\.frag\.ialimitlow\.\d+$/.test(name) &&
            block?.includes('<Result StatusCode="NotSupported">Dynamic indexing not supported at vktBindingDescriptorSetRandomTests.cpp:423</Result>'))
            return "NotSupported";
        if(cts_suite === "core14-descriptor-copy")
        {
            // Keep every in-limit case mandatory, including the dynamic
            // array1 copies. Check both the selected variant and the CTS limit.
            const limits = [
                [/^inline_uniform_block_3$/, "Number of per stage inline uniform blocks exceeds limits."],
                [/^input_attachment_array[02]$/, "Maximum per descriptor set input attachment limit exceeded."],
                [/^input_attachment_(3|array1)$/, "Maximum per stage input attachment limit exceeded."],
                [/^storage_buffer_array2$/, "Maximum per stage storage buffer limit exceeded."],
                [/^storage_buffer_dynamic_array[02]$/, "Maximum per descriptor set storage buffer dynamic limit exceeded."],
                [/^uniform_buffer_dynamic_array2$/, "Maximum per descriptor set uniform buffer dynamic limit exceeded."],
                [/^(mix_array[01]|storage_(image|texel_buffer)_(3|array[012]))$/, "Maximum per stage storage image limit exceeded."],
            ];
            const reason = limits.find(([pattern]) => pattern.test(name.split(".").at(-1)))?.[1];
            if(reason && block?.includes('<Result StatusCode="NotSupported">' + reason + " at vktBindingDescriptorCopyTests.cpp:"))
                return "NotSupported";
        }
        if(inline_expanded && /\.descriptor_copy\.(compute|graphics)\.inline_uniform_block_3$/.test(name) &&
            block?.includes("Number of per stage inline uniform blocks exceeds limits.")) return "NotSupported";
        return p2_cts || cts_serial_compute ? "Pass" : "NotSupported";
    };
    assert.deepEqual(results.sort(), expected.trim().split("\n").map(name => [name, statusFor(name)]).sort());
    if(maintenance4_cts || cts_suite?.startsWith("core14-") || cts_suite === "secondary-commands")
    {
        assert.deepEqual(maintenance4_renderer_errors, [], "WebGPU validation or pipeline errors");
        assert.equal(remote.stats.drawErrors, 0, "renderer execution errors");
    }
    if(!p2_cts && !cts_serial_compute) assert.ok(blocks.every(block => block.includes("vulkanMemoryModel not supported")));
    // The pinned MultiQueueRunner executes each compute case on the universal
    // queue and again on a distinct compute-only family when present.
    // A device-wide fence on an external guard replays whole workgroups.
    // Shared guards and atomic-only publication stay on the parallel path.
    const memory_cases = cts_suite === "core14-wide-shared" ?
        results.filter(([name, status]) => status === "Pass" &&
            /\.(atomic_fence|fence_atomic|fence_fence)\..*\.payload_nonlocal\.workgroup\.guard_(non)?local\.(buffer|image|physbuffer)\./.test(name)).length :
        ["core14-memory-reverse", "core14-memory-message", "core14-ordered-resources", "core14-payload-fences"].includes(cts_suite) ?
        results.filter(([name]) => name.endsWith(".comp")).length :
        cts_suite === "core13-semantics" ?
        results.filter(([name]) => name.startsWith("dEQP-VK.memory_model.")).length :
        cts_serial_compute ? results.length : 0;
    let queuePasses = 1;
    if(memory_cases)
    {
        const name = "venus-vulkaninfo.txt";
        const info = baseline.files[name] ? fs.readFileSync(path.join(out, name), "utf8") :
            (await capture_venus_output("cts-queue-flags", prefix + "vulkaninfo | grep 'queueFlags'")).log;
        const flags = Array.from(info.matchAll(/^\s*queueFlags\s*=\s*(.+)$/gm), m => m[1]);
        assert.ok(flags.some(f => f.includes("QUEUE_GRAPHICS_BIT") && f.includes("QUEUE_COMPUTE_BIT")), "guest universal queue");
        if(flags.some(f => f.includes("QUEUE_COMPUTE_BIT") && !f.includes("QUEUE_GRAPHICS_BIT"))) queuePasses++;
        record.computeQueuePassesPerCase = queuePasses;
    }
    const permuted = cts_suite === "core14-shared-layout" ?
        results.filter(([name]) => name.includes(".message_passing.permuted_index.")).length : 0;
    assert.equal(dispatches, memory_cases * queuePasses * 4 * 50 + permuted, "serial compute dispatch count");
    if(cts_suite === "gpu-timestamps")
        assert.equal(record.timestampWrites, 214, "the pinned timestamp suite must use GPU query writes");
    if(record.coreDevice) assert.ok(record.coreDevice.passed, record.coreDevice.error);
}

async function run_venus_baseline()
{
    const { api, injection } = baseline;
    const selected = (process.env.VKTEST_ONLY || "").trim().split(/\s+/).filter(Boolean);
    const metadata = await capture_venus_output("guest", "uname -a; cat /etc/alpine-release; apk info -v | sort; " +
        "sha256sum /usr/share/vulkan/icd.d/virtio_icd.x86_64.json /usr/share/vulkan/icd.d/lvp_icd.x86_64.json /tmp/vktest");
    assert.equal(metadata.status, 0, "guest package inventory and ICD manifests");
    const list = await capture_venus_output("vktest-cases", "/tmp/vktest list" + (selected.length ? " all" : ""));
    assert.equal(list.status, 0, "vktest list exit code");
    const cases = baseline.cases = read_cases(list.log, selected);
    const api_option = process.env.VKTEST_API || candidate_api ? " --api " + api : "";
    const errors = [];
    for(const [name, driver] of Object.entries(drivers))
    {
        const icd = `/usr/share/vulkan/icd.d/${driver.icd}_icd.x86_64.json`;
        const env = `unset VK_ICD_FILENAMES VK_ADD_DRIVER_FILES VK_LOADER_DRIVERS_SELECT VK_LOADER_DRIVERS_DISABLE; export VK_DRIVER_FILES=${icd}; `;
        const row = baseline.drivers[name] = { icd };
        const summary = await capture_venus_output(name + "-vulkaninfo-summary", env + "vulkaninfo --summary");
        row.summaryStatus = summary.status;
        const full = await capture_venus_output(name + "-vulkaninfo", env + "vulkaninfo --show-formats");
        row.vulkaninfoStatus = full.status;
        const inject = name === "venus" && injection ? " --inject " + injection : "";
        const colors_before = remote?.stats.orderedColorDraws || 0;
        const reads_before = remote?.stats.writes ?? 0, serial_before = remote?.stats.serialDispatches ?? 0;
        const test = await capture_venus_output(name + "-vktest", env + `/tmp/vktest${api_option}${inject} ${selected.join(" ")}`);
        row.vktestStatus = test.status;
        console.log(`[${elapsed()}] ${name} vktest rc=${test.status}\n${test.log.trimEnd()}`);
        try
        {
            assert.equal(summary.status, 0, "vulkaninfo --summary exit code");
            assert.equal(full.status, 0, "vulkaninfo --show-formats exit code");
            row.identity = read_vulkaninfo(summary.log, driver);
            assert.deepEqual(read_vulkaninfo(full.log, driver, true), row.identity);
            verify_vktest(test.log, test.status, row.identity, cases, api);
            if(bc_profile)
            {
                assert.match(test.log, /^VKTEST BC alias ok sampled=3$/m);
                row.bcAliasFormats = 3;
            }
            if(selected.includes("linear-memory-alias"))
            {
                const match = /^VKTEST linear alias verify buffer=1 images=2 rowPitch=(\d+),(\d+) bytes=(\d+)$/m.exec(test.log);
                assert.ok(match, test.log);
                row.linearMemoryAlias = { buffer: 1, images: 2, rowPitches: [Number(match[1]), Number(match[2])], checkedBytes: Number(match[3]) };
            }
            if(selected.includes("compute-image-atomics"))
            {
                assert.match(test.log, /^VKTEST image atomics workgroups=12 descriptors=4 images=2 tickets=32,16 winners=2 signedMin=-48$/m);
                row.computeImageAtomics = { workgroups: 12, descriptorViews: 4, images: 2, tickets: [32, 16], winners: 2, signedMin: -48 };
                if(name === "venus" && remote)
                {
                    row.computeImageAtomics.rendererReadbacks = remote.stats.writes - reads_before;
                    assert.ok(row.computeImageAtomics.rendererReadbacks > 0, "image atomics must reach renderer readback");
                    if(selected.length === 1)
                        assert.equal((remote.stats.serialDispatches || 0) - serial_before, 0, "image atomics must use native dispatch");
                }
            }
            if(selected.includes("host-image-copy-formats"))
            {
                const formats = Object.fromEntries(Array.from(test.log.matchAll(
                    /^HOSTCOPY FORMAT PASS (\S+) mip=(\d+) layer=(\d+) slices=(\d+) copied=(\d+) full=(\d+) untouched=(\d+)$/gm),
                ([, format, mip, layer, slices, copied, full, untouched]) =>
                    [format, { mip: +mip, layer: +layer, slices: +slices, copied: +copied, full: +full, untouched: +untouched }]));
                for(const format of ["r8", "rg16", "b4", "bc1", "bc3", "r8-3d", "r8-large"])
                    assert.ok(formats[format]?.copied && formats[format]?.untouched, test.log);
                if(name === "venus" && core14_candidate)
                    for(const plane of ["nv12-luma", "nv12-chroma"])
                        assert.ok(formats[plane]?.copied && formats[plane]?.untouched, test.log);
                assert.ok(formats["r8-large"].copied > 4 * 1024 * 1024, "host copy must span multiple renderer readbacks");
                assert.match(test.log, /^HOSTCOPY FORMATS PASS passed=\d+ skipped=\d+ failed=0$/m);
                row.hostImageCopyFormats = formats;
            }
            if(stage_ordering)
            {
                const direct = selected.includes("stage-memory-order");
                const indexed = selected.includes("stage-memory-order-indexed");
                const reverse = selected.includes("stage-memory-order-reverse");
                const indirect = selected.includes("stage-memory-order-indirect");
                if(direct) assert.match(test.log, /^VKTEST stage-order probe scope=device draws=2 flags=1,2 payloads=37,40$/m);
                if(indexed) assert.match(test.log, /^VKTEST stage-order-indexed probe scope=device draws=2 widths=16,32 flags=1,2 payloads=37,40$/m);
                row.stageOrdering = { draws: 2 * (Number(direct) + Number(indexed)) + Number(reverse) + 3 * Number(indirect), scope: "device" };
                let highSetReplays = 0;
                for(const [suite, key, active] of [["high", "highSets", 3], ["merged", "mergedSets", 7]])
                {
                    if(!selected.includes(`stage-memory-order-${suite}-sets`)) continue;
                    const match = new RegExp(`^VKTEST high sets=7 active=${active} draws=3 offsets=(\\d+),(\\d+)$`, "m").exec(test.log);
                    assert.ok(match, test.log);
                    row.stageOrdering[key] = { sets: 7, active, offsets: [Number(match[1]), Number(match[2])], subsequentDraw: true };
                    row.stageOrdering.draws += 2;
                    highSetReplays += 2;
                }
                if(highSetReplays && name === "venus" && core14_candidate)
                    assert.ok((remote.stats.orderedColorDraws || 0) - colors_before >= highSetReplays, "ordered draws must replay their fragment colors");
                if(selected.includes("stage-memory-order-image"))
                {
                    const match = /^VKTEST stage-order-image draws=1 fragments=4 acquired=([0-4]) copiedTexels=8$/m.exec(test.log);
                    assert.ok(match, test.log);
                    row.stageOrdering.image = { fragments: 4, acquired: Number(match[1]), copiedTexels: 8 };
                    row.stageOrdering.draws++;
                    if(api === "1.4")
                    {
                        assert.match(test.log, /^VKTEST stage-order-mrt rgba8\+r32ui pixels=4096$/m);
                        row.stageOrdering.image.colorAttachments = ["RGBA8_UNORM", "R32_UINT"];
                        if(name === "venus") assert.ok(remote.stats.orderedColorDraws - colors_before >= 2, "MRT replay crossed two tile scissors");
                    }
                    if(name === "venus") assert.equal(row.stageOrdering.image.acquired, 4);
                }
                if(selected.includes("stage-memory-order-coverage"))
                {
                    assert.match(test.log, /^VKTEST stage-order-coverage tickets=234 fragments=234 pixels=117 instances=2$/m);
                    row.stageOrdering.coveredFragments = 234;
                    row.stageOrdering.draws++;
                }
                if(selected.includes("stage-memory-order-fences"))
                {
                    assert.match(test.log, /^VKTEST stage-order-fences pixels=117$/m);
                    row.stageOrdering.fencedPixels = 117;
                    row.stageOrdering.draws++;
                }
                if(selected.includes("stage-memory-order-coverage-large"))
                {
                    assert.match(test.log, /^VKTEST stage-order-coverage tickets=1014 fragments=234 pixels=117 instances=130$/m);
                    row.stageOrdering.largeDrawTickets = 1014;
                    row.stageOrdering.draws++;
                }
                if(selected.includes("stage-memory-order-coverage-shared"))
                {
                    assert.match(test.log, /^VKTEST stage-order-coverage tickets=246 fragments=234 pixels=117 instances=2$/m);
                    assert.match(test.log, /^VKTEST stage-order-coverage tickets=242 fragments=234 pixels=117 instances=2$/m);
                    row.stageOrdering.sharedTickets = { list: 246, strip: 242 };
                    row.stageOrdering.draws += 2;
                }
                if(selected.includes("stage-memory-order-serial"))
                {
                    const match = /^VKTEST stage-order-serial primitives=2 vertices=6 fragments=4 tickets=(\d+)$/m.exec(test.log);
                    assert.ok(match, test.log);
                    row.stageOrdering.serialTickets = Number(match[1]);
                    const lines = /^VKTEST stage-order-serial primitives=2 vertices=4 fragments=4 tickets=(\d+)$/m.exec(test.log);
                    const points = /^VKTEST stage-order-serial primitives=2 vertices=2 fragments=2 tickets=(\d+)$/m.exec(test.log);
                    assert.ok(lines && points, test.log);
                    row.stageOrdering.lineTickets = Number(lines[1]);
                    row.stageOrdering.pointTickets = Number(points[1]);
                    row.stageOrdering.draws += 3;
                    if(name === "venus") assert.deepEqual([row.stageOrdering.lineTickets, row.stageOrdering.pointTickets], [8, 4]);
                    if(name === "venus") assert.equal(row.stageOrdering.serialTickets, 10);
                    if(name === "venus" && core14_candidate)
                    {
                        row.stageOrdering.colorReplayPrimitives = (remote.stats.orderedColorDraws || 0) - colors_before;
                        assert.ok(row.stageOrdering.colorReplayPrimitives >= 6, "each ordered point, line and triangle produced a color");
                    }
                }
                if(selected.includes("stage-memory-order-topology"))
                {
                    const outcomes = {};
                    for(const topology of ["strip", "fan"])
                    {
                        const result = new RegExp("^VKTEST stage-order-connected topology=" + topology +
                            " provoking=first restart=0 vertices=8 fragments=8 acquired=([0-4])$", "m").exec(test.log);
                        assert.ok(result, test.log);
                        outcomes[topology] = Number(result[1]);
                        if(name === "venus") assert.equal(outcomes[topology], 4);
                    }
                    if(name === "venus") assert.ok((remote.stats.orderedColorDraws || 0) - colors_before >= 8);
                    row.stageOrdering.dynamicTopology = outcomes;
                    row.stageOrdering.draws += 2;
                }
                if(selected.includes("stage-memory-order-connected"))
                {
                    const connected = {};
                    for(const topology of ["strip", "fan"])
                    {
                        connected[topology] = {};
                        for(const provoking of ["first", "last"])
                        {
                            const pattern = `^VKTEST stage-order-connected topology=${topology} provoking=${provoking} restart=0 vertices=8 fragments=8 acquired=([0-4])$`;
                            const result = new RegExp(pattern, "m").exec(test.log);
                            assert.ok(result, test.log);
                            const acquired = Number(result[1]);
                            connected[topology][provoking] = { vertices: 8, fragments: 8, acquired };
                            if(name === "venus") assert.equal(acquired, 4);
                        }
                        const pattern = `^VKTEST stage-order-connected topology=${topology} provoking=first restart=1 vertices=9 fragments=8 acquired=([0-4])$`;
                        const result = new RegExp(pattern, "m").exec(test.log);
                        assert.ok(result, test.log);
                        connected[topology].restart = { vertices: 9, fragments: 8, acquired: Number(result[1]) };
                        if(name === "venus") assert.equal(connected[topology].restart.acquired, 4);
                    }
                    row.stageOrdering.connected = connected;
                    row.stageOrdering.draws += 6;
                    if(name === "venus")
                    {
                        connected.colorReplayPrimitives = (remote.stats.orderedColorDraws || 0) - colors_before;
                        assert.ok(connected.colorReplayPrimitives >= 26, "all ordered strip and fan primitives ran color replay");
                    }
                }
                if(selected.includes("stage-memory-order-depth"))
                {
                    const late = /^VKTEST stage-order-depth mode=late vertices=9 fragments=5 occluded=2 acquired=(0|51|71) depths=0\.25,0\.5,1$/m.exec(test.log);
                    const early = /^VKTEST stage-order-depth mode=early vertices=9 fragments=3 occluded=0 acquired=(0|51) depths=0\.25,0\.5,1$/m.exec(test.log);
                    assert.ok(late && early, test.log);
                    row.stageOrdering.depth = { vertices: 9, values: [0.25, 0.5, 1],
                        late: { fragments: 5, occluded: 2, acquired: Number(late[1]) },
                        early: { fragments: 3, occluded: 0, acquired: Number(early[1]) } };
                    row.stageOrdering.draws += 2;
                    if(name === "venus")
                    {
                        assert.equal(row.stageOrdering.depth.late.acquired, 71);
                        assert.equal(row.stageOrdering.depth.early.acquired, 51);
                        assert.ok((remote.stats.orderedColorDraws || 0) - colors_before >= 6, "depth-tested primitives ran color replay");
                    }
                }
                if(selected.includes("stage-memory-order-queries"))
                {
                    const queries = {};
                    for(const mode of ["late", "early"])
                    {
                        const match = new RegExp(`^VKTEST stage-order-queries mode=${mode} samples=(\\d+),0,(\\d+) transient=1$`, "m").exec(test.log);
                        assert.ok(match, test.log);
                        queries[mode] = [Number(match[1]), 0, Number(match[2])];
                    }
                    row.stageOrdering.queries = queries;
                    row.stageOrdering.draws += 8;
                    if(name === "venus")
                    {
                        assert.deepEqual(queries, { late: [2, 0, 1], early: [2, 0, 1] });
                        assert.ok((remote.stats.orderedColorDraws || 0) - colors_before >= 8, "queried draws ran color replay");
                    }
                }
                if(selected.includes("stage-memory-order-stencil"))
                {
                    const stencil = {};
                    for(const format of ["D24S8", "S8"])
                    {
                        stencil[format] = {};
                        for(const mode of ["early", "late"])
                        {
                            const masks = format === "S8" && mode === "early" ? "dynamic" : "fixed";
                            const pattern = `^VKTEST stage-order-stencil format=${format} mode=${mode} masks=${masks} vertices=12 fragments=(\\d+) stencil-failed-effects=(\\d+) depth-failed-effects=(\\d+) acquired=(\\d+),(\\d+),(\\d+) color=(\\d+),(\\d+),(\\d+) stencil=(\\d+),(\\d+),(\\d+)$`;
                            const result = new RegExp(pattern, "m").exec(test.log);
                            assert.ok(result, test.log);
                            const values = result.slice(1).map(Number);
                            stencil[format][mode] = { masks, vertices: 12, fragments: values[0], stencilFailedEffects: values[1],
                                depthFailedEffects: values[2], acquired: values.slice(3, 6), color: values.slice(6, 9), stencil: values.slice(9, 12) };
                        }
                    }
                    if(name === "venus")
                    {
                        stencil.colorReplayPrimitives = (remote.stats.orderedColorDraws || 0) - colors_before;
                        assert.ok(stencil.colorReplayPrimitives >= 16, "stencil-tested primitives ran color replay");
                    }
                    row.stageOrdering.stencil = stencil;
                    row.stageOrdering.draws += 4;
                }
                if(selected.includes("stage-memory-order-bidirectional"))
                {
                    const match = /^VKTEST stage-order-bidirectional draws=1 primitives=2 vertexToFragment=(\d+) fragmentToVertex=(\d+)$/m.exec(test.log);
                    assert.ok(match, test.log);
                    row.stageOrdering.bidirectional = { vertexToFragment: Number(match[1]), fragmentToVertex: Number(match[2]) };
                    row.stageOrdering.draws++;
                    if(name === "venus") assert.deepEqual(row.stageOrdering.bidirectional, { vertexToFragment: 23, fragmentToVertex: 77 });
                }
                if(indirect)
                {
                    assert.match(test.log, /^VKTEST stage-order-indirect probe scope=device indexed=1 reverse=0 draws=2$/m);
                    assert.match(test.log, /^VKTEST stage-order-indirect probe scope=device indexed=0 reverse=1 draws=1$/m);
                    row.stageOrdering.indirectDraws = 3;
                    row.stageOrdering.indirectCommands = api === "1.4" ? 259 : 3;
                    if(name === "venus") assert.equal(remote.stats.stageOrderedIndirectCommands, row.stageOrdering.indirectCommands);
                }
                if(direct || indexed) Object.assign(row.stageOrdering, { flags: [1, 2], payloads: [37, 40] });
                if(indexed) row.stageOrdering.indexWidths = [16, 32];
                if(reverse)
                {
                    const result = /^VKTEST stage-order-reverse probe scope=device draws=1 primitives=2 received=(0|77)$/m.exec(test.log);
                    assert.ok(result, test.log);
                    const received = Number(result[1]);
                    if(name === "venus") assert.equal(received, 77, test.log);
                    row.stageOrdering.reverse = { draws: 1, primitives: 2, received };
                }
                if(name === "venus" && remote)
                {
                    row.stageOrdering.rendererReadbacks = remote.stats.writes - reads_before;
                    assert.ok(row.stageOrdering.rendererReadbacks > 0, "stage ordering must be visible in renderer output");
                    assert.equal(remote.stats.drawErrors, 0, "ordered graphics draws must complete");
                }
            }
            if(strong_cas_profile)
            {
                const result = /^STRONG-CAS VERIFIED workgroups=4 matches=64 mismatches=64 contest=64 winner=(\d+) checkedWords=321$/m.exec(test.log);
                assert.ok(result, test.log);
                row.strongCAS = { workgroups: 4, matches: 64, mismatches: 64, contest: 64, winner: Number(result[1]), verifiedWords: 321 };
                if(name === "venus")
                {
                    row.strongCAS.rendererReadbacks = (remote?.stats.writes ?? 0) - reads_before;
                    row.strongCAS.serialDispatches = (remote?.stats.serialDispatches ?? 0) - serial_before - serial_probe_count;
                    assert.ok(row.strongCAS.rendererReadbacks > 0, "strong CAS must be visible in real renderer output");
                    assert.equal(row.strongCAS.serialDispatches, 0, "strong CAS must execute through the native compute path");
                }
            }
            if(ordered_cas_profile)
            {
                const match = /^VKTEST ordered CAS ok workgroups=4 acquired=([0-3]) payload=77 stride=8 copy=8 signedMin=-19$/m.exec(test.log);
                assert.ok(match, test.log);
                row.orderedCAS = { workgroups: 4, acquired: Number(match[1]), payload: 77, stride: 8, copyBytes: 8, signedMinimum: -19 };
                if(name === "venus")
                {
                    assert.equal(row.orderedCAS.acquired, 3);
                    row.orderedCAS.serialDispatches = (remote?.stats.serialDispatches ?? 0) - serial_before - serial_probe_count + 1;
                    assert.equal(row.orderedCAS.serialDispatches, 1);
                }
            }
            if(workgroup_memory_profile)
            {
                const match = /^VKTEST workgroup memory ok groups=4 lanes=4 prior=([0-9]+) acquired=([0-9]+) bytes=400$/m.exec(test.log);
                assert.ok(match, test.log);
                row.workgroupMemory = { workgroups: 4, lanes: 4, priorObservations: Number(match[1]),
                    crossLaneAcquires: Number(match[2]), verifiedBytes: 400 };
                if(name === "venus")
                {
                    assert.equal(row.workgroupMemory.priorObservations, 12);
                    assert.equal(row.workgroupMemory.crossLaneAcquires, 16);
                    row.workgroupMemory.serialDispatches = (remote?.stats.serialDispatches ?? 0) - serial_before - serial_probe_count + 1;
                    assert.equal(row.workgroupMemory.serialDispatches, 1);
                }
            }
            for(const [enabled, label, key] of [[divergent_memory_profile, "divergent", "divergentMemory"],
                [mixed_memory_profile, "mixed", "mixedMemory"]])
            {
                if(!enabled) continue;
                const match = new RegExp("^VKTEST " + label + " memory ok grid=2x2 lanes=4 acquired=([0-9]+) bytes=96$", "m").exec(test.log);
                assert.ok(match, test.log);
                const evidence = row[key] = { workgroups: 4, lanes: 4, crossLaneAcquires: Number(match[1]), verifiedBytes: 96 };
                if(label === "mixed")
                {
                    assert.match(test.log, /^VKTEST mixed barriers conditionalGroups=2 retainedWords=16 peerReads=24$/m);
                    Object.assign(evidence, { conditionalGroups: 2, retainedWords: 16, peerReads: 24 });
                }
                if(name === "venus")
                {
                    assert.equal(evidence.crossLaneAcquires, 12);
                    evidence.serialDispatches = (remote?.stats.serialDispatches ?? 0) - serial_before - serial_probe_count + 1;
                    assert.equal(evidence.serialDispatches, 1);
                }
            }
            row.passed = true;
        }
        catch(error)
        {
            row.passed = false;
            row.error = error.message;
            errors.push(name + ": " + error.message);
        }
    }
    assert.equal(errors.length, 0, errors.join("\n"));
}

async function run_host_image_copy()
{
    const results = baseline.hostImageCopy = {};
    for(const [name, driver] of Object.entries(drivers))
    {
        const prefix = `export VK_DRIVER_FILES=/usr/share/vulkan/icd.d/${driver.icd}_icd.x86_64.json; `;
        const summary = await capture_venus_output(name + "-vulkaninfo-summary", prefix + "vulkaninfo --summary");
        assert.equal(summary.status, 0, summary.log);
        const identity = read_vulkaninfo(summary.log, driver);
        const test = await capture_venus_output(name + "-host-image-copy", prefix + "/tmp/vktest --api " + baseline.api + " --host-image-copy");
        console.log(`[${elapsed()}] ${name} host image copy rc=${test.status}\n${test.log.trimEnd()}`);
        const match = /^HOSTCOPY PASS mip=1 layers=1,2 full-mip=192 upload=108 pitched-download=120 tight-download=16 raw=([1-9]\d*) padding=(\d+)\/88$/m.exec(test.log);
        results[name] = { identity, exitCode: test.status, rawBytes: Number(match?.[1]), preservedPaddingBytes: Number(match?.[2]) };
        assert.equal(test.status, 0, test.log);
        assert.ok(match, test.log);
        assert.ok(test.log.includes("VKTEST requested Vulkan " + baseline.api + "\n"), test.log);
        assert.match(test.log, /^HOSTCOPY ALIAS PASS handles=2 bytes=4$/m);
        results[name].aliasedCopyBytes = 4;
    }
    assert.equal(results.venus.rawBytes, 64, "prototype raw RGBA8 layout size");
    assert.equal(results.lavapipe.preservedPaddingBytes, 88, "reference padding");
    if(venus_icd_library || p3_combined) assert.equal(results.venus.preservedPaddingBytes, 88, "patched Venus preserves the application padding");
    // The P1 host-copy record preserves the measured padding outcome. The separate transfer queue supplies the alternative path.
}

async function run_transfer_queue(venus)
{
    const results = baseline.transferQueue = {};
    for(const [name, driver] of Object.entries(drivers))
    {
        const prefix = `export VK_DRIVER_FILES=/usr/share/vulkan/icd.d/${driver.icd}_icd.x86_64.json; `;
        const summary = await capture_venus_output(name + "-vulkaninfo-summary", prefix + "vulkaninfo --summary");
        assert.equal(summary.status, 0, summary.log);
        const identity = read_vulkaninfo(summary.log, driver);
        const test = await capture_venus_output(name + "-transfer-queue", prefix + "/tmp/vktest --transfer-queue");
        console.log(`[${elapsed()}] ${name} transfer queue rc=${test.status}\n${test.log.trimEnd()}`);
        const match = /^MULTIQUEUE PASS family=(\d+) wait-before-signal=(\d) timelines=3,7 binary=1 verified-bytes=64$/m.exec(test.log);
        assert.equal(test.status, 0, test.log);
        assert.ok(match, test.log);
        results[name] = { identity, exitCode: test.status, transferFamily: Number(match[1]), waitBeforeSignal: match[2] === "1" };
    }
    assert.equal(results.venus.transferFamily, 1, "distinct transfer queue family must be available to Mesa");
    assert.equal(results.venus.waitBeforeSignal, true, "guest did not exercise wait-before-signal");
    results.venus.transferSubmissions = venus.vk.stats.transfer_queue_submissions;
    results.venus.rendererReadbacks = remote.stats.writes;
    // Mesa also submits its own fence feedback and idle checks on this queue.
    assert.ok(results.venus.transferSubmissions >= 2, "both application transfer batches must reach VX");
    assert.ok(results.venus.rendererReadbacks >= 4, "real renderer must return submitted bytes");
}

/** A step's third element: { screenshot, after } */
const arguments_of = step => step[2] || {};

let failed = false;
try
{
    await new Promise((resolve, reject) => {
        emulator.add_listener("emulator-loaded", resolve);
        emulator.add_listener("emulator-error", reject);
    });
    const cpu = emulator.v86.cpu;
    if(!arm) cpu.wm.exports.set_x64_test_capabilities(1);
    const venus = cpu.devices.graphics_adapter && cpu.devices.graphics_adapter.device["virtio_gpu"]?.venus;
    if(dxvk_candidate) venus.vk.enable_dxvk_candidate();
    if(p3_combined)
    {
        assert.ok(remote?.webgpu?.adapter, "the combined P3 run requires an observed Chrome WebGPU adapter");
        venus.vk.enable_p3_candidate(remote.webgpu, core14_candidate);
    }
    else if(core13_candidate && !dxvk_candidate) venus.vk.enable_core13_candidate();
    else if(core12_candidate && !core13_candidate) venus.vk.enable_core12_candidate();
    if(cts_suite === "narrow-integers") venus.vk.experimental_narrow_integers = true;
    if(cts_suite === "image-array-indexing")
    {
        venus.vk.experimental_image_array_indexing = true;
        venus.vk.experimental_texel_buffers = true;
    }
    if(cts_suite === "scalar-layout") venus.vk.experimental_scalar_layout = true;
    if(cts_suite === "buffer-array-indexing") venus.vk.experimental_buffer_array_indexing = true;
    if(native_storage_images)
    {
        assert.ok(remote?.webgpu?.features.includes("texture-formats-tier2"), "native storage images require texture-formats-tier2");
        venus.vk.experimental_native_storage_images = true;
    }
    if(cts_serial_compute || address_snapshot || strong_cas_profile || serial_probe_count || stage_ordering) venus.vk.experimental_serial_compute = true;
    if(stage_ordering) venus.vk.experimental_stage_ordering = true;
    if(process.env.GPU_VENUS_SYNC2 === "1" || p2_cts_list === "p2-sync-copy.txt") venus.vk.experimental_sync2 = true;
    if(process.env.GPU_VENUS_DYNAMIC_STATE === "1" || p2_cts_list === "p2-dynamic-state.txt") venus.vk.experimental_dynamic_state = true;
    if(p2_cts_list === "p2-uniform-layout.txt") venus.vk.experimental_uniform_layout = true;
    if(process.env.GPU_VENUS_SEPARATE_DEPTH_STENCIL === "1" || p2_cts_list === "p2-separate-depth-stencil.txt")
        venus.vk.experimental_separate_depth_stencil = true;
    if(cts_suite === "inline-uniform-block" || inline_expanded) venus.vk.experimental_inline_uniform_block = true;
    if(p2_cts_list === "p2-null-descriptor.txt") venus.vk.experimental_null_descriptor = true;
    if(cts_suite === "robust-images") venus.vk.experimental_robust_images = true;
    if(cts_suite === "robust-buffers")
    {
        venus.vk.experimental_robust_buffers = true;
        venus.vk.experimental_null_descriptor = true;
    }
    if(cts_suite === "geometry" || cts_suite === "multi-viewport") venus.vk.experimental_geometry = true;
    if(cts_suite === "multi-viewport") venus.vk.experimental_multi_viewport = true;
    if(cts_suite === "cull-distances") venus.vk.experimental_cull_distances = true;
    if(cts_suite === "clip-distances") venus.vk.experimental_clip_distances = true;
    if(non_solid_profile) venus.vk.experimental_non_solid = true;
    if(cts_suite === "large-points" || cts_suite === "large-points-wide") venus.vk.experimental_large_points = true;
    if(cts_suite === "large-points-wide") venus.vk.experimental_wide_points = true;
    if(cts_suite === "bresenham-lines") venus.vk.experimental_bresenham_lines = true;
    if(cts_suite === "ycbcr" || ycbcr_snapshot) venus.vk.experimental_ycbcr = true;
    if(cts_f16 || float_suites.includes(cts_suite)) venus.vk.experimental_float_controls2 = true;
    if(cts_f16)
    {
        venus.vk.experimental_float16 = true;
        if(baseline) baseline.float16Mode = software_half ? "software" : "native";
    }
    if(cts_suite === "variable-pointers" || cts_suite === "graphics-variable-pointers") venus.vk.experimental_variable_pointers = true;
    if(cts_suite === "subgroup-clustered") venus.vk.experimental_subgroup_clustered = true;
    if(cts_suite === "gpu-timestamps")
    {
        venus.vk.experimental_gpu_timestamps = true;
        venus.vk.experimental_transfer_queue = true;
    }
    if(cts_suite === "ycbcr") venus.vk.experimental_compute_queue = true;
    if(cts_suite === "gather-offsets")
    {
        venus.vk.experimental_gather_offsets = true;
        venus.vk.experimental_compute_queue = true;
    }
    if(cts_suite === "push-descriptor")
    {
        venus.vk.experimental_push_descriptor = true;
        venus.vk.experimental_texel_buffers = true;
        venus.vk.experimental_maintenance5 = true;
        venus.vk.experimental_maintenance6 = true;
    }
    if(cts_suite === "texel-buffer") venus.vk.experimental_texel_buffers = true;
    if(cts_suite === "maintenance5") venus.vk.experimental_maintenance5 = true;
    if(cts_suite === "sampler-lod-bias")
    {
        venus.vk.experimental_lod_bias = true;
        venus.vk.experimental_compute_queue = true;
    }
    if(cts_suite === "vertex-divisor")
    {
        venus.vk.experimental_vertex_divisor = true;
        venus.vk.experimental_dynamic_rendering = true;
        venus.vk.experimental_linear_transfer = true;
    }
    if(cts_suite === "load-store-none")
    {
        venus.vk.experimental_load_store_none = true;
        venus.vk.experimental_dynamic_rendering = true;
        venus.vk.experimental_rendering_local_read = true;
        venus.vk.experimental_sync2 = true;
    }
    if(cts_suite === "pipeline-robustness")
    {
        venus.vk.experimental_pipeline_robustness = true;
        venus.vk.experimental_robust_images = true;
    }
    if(cts_suite === "expect-assume") venus.vk.experimental_expect_assume = true;
    if(cts_suite === "global-priority") venus.vk.experimental_global_priority = true;
    if(cts_suite === "index-uint8") venus.vk.experimental_index_uint8 = true;
    if(cts_suite === "indirect-first-instance")
    {
        venus.vk.experimental_indirect_first_instance = true;
        venus.vk.experimental_linear_transfer = true;
    }
    if(cts_suite === "subgroup-rotate")
    {
        venus.vk.experimental_subgroup_size_control = true;
        venus.vk.experimental_subgroup_rotate = true;
    }
    if(cts_suite === "rendering-local-read")
    {
        venus.vk.experimental_rendering_local_read = true;
        venus.vk.experimental_sync2 = true;
    }
    if(native_array_layers)
    {
        assert.ok(remote, "native array layers require the Chrome renderer feature probe");
        venus.vk.experimental_native_array_layers = true;
    }
    if(cts_suite === "maintenance6")
    {
        venus.vk.experimental_push_descriptor = true;
        venus.vk.experimental_maintenance6 = true;
    }
    if(cts_suite === "precise-occlusion") venus.vk.experimental_precise_occlusion = true;
    if(cts_suite === "helper-query") venus.vk.experimental_helper_query = true;
    if(cts_suite === "mirror-clamp") venus.vk.experimental_mirror_clamp = true;
    if(bc_profile) venus.vk.experimental_bc = true;
    if(cts_suite === "bc-native") venus.vk.experimental_bc_native = true;
    if(p2_cts_list === "p2-depth-clamp.txt")
    {
        assert.ok(remote, "depth clamp tests require the Chrome renderer feature probe");
        venus.vk.experimental_depth_clamp = true;
    }
    if(p2_cts_list === "p2-integer-dot.txt") venus.vk.experimental_integer_dot = true;
    if(sample_rate_profile) venus.vk.experimental_sample_rate_shading = true;
    if(p2_cts_list === "p2-subgroup-size-control.txt") venus.vk.experimental_subgroup_size_control = true;
    if(p2_cts_list === "p2-terminate-invocation.txt") venus.vk.experimental_terminate_invocation = true;
    if(p2_cts_list === "p2-pipeline-cache-control.txt") venus.vk.experimental_pipeline_cache_control = true;
    if(p2_cts_list === "p2-zero-workgroup.txt") venus.vk.experimental_zero_workgroup = true;
    if(p2_cts_list === "p2-multiview.txt") venus.vk.experimental_multiview = true;
    if(maintenance4_profile) venus.vk.experimental_maintenance4 = true;
    if(cts_suite === "spirv14") venus.vk.experimental_spirv14 = true;
    if(cts_suite === "non-semantic-info") venus.vk.experimental_non_semantic_info = true;
    if(address_snapshot || cts_suite === "address-access-chain") venus.vk.experimental_address = true;
    if(cts_suite === "address-access-chain") venus.vk.experimental_spirv14 = true;
    if(descriptor_pressure || inline_expanded) venus.vk.experimental_descriptors = true;
    if(descriptor_counts) venus.vk.experimental_descriptor_counts = true;
    if(host_image_copy) venus.vk.experimental_host_image_copy = true;
    if(transfer_queue) venus.vk.experimental_transfer_queue = true;
    if(p3_combined)
    {
        baseline.p3Combined = combined_configuration(venus.vk);
        if(auto14) assert.equal(baseline.p3Combined.configurationSha256, qualified.configuration,
            "automatic Venus profile differs from the qualified configuration");
    }
    if(venus && +process.env.VENUS_TRACE)
    {
        venus.on_command = (name, a) => {
            if(!venus_trace(name)) return;
            if(name === "vkCreateShaderModule" && process.env.VENUS_TRACE_SPIRV === "1" && a.pCreateInfo?.pCode)
            {
                const code = a.pCreateInfo.pCode;
                fs.writeFileSync(path.join(out, "guest-" + venus.stats.commands + ".spv"), new Uint8Array(code.buffer, code.byteOffset, code.byteLength));
            }
            const brief = JSON.stringify(a, (k, v) => typeof v === "bigint" ? String(v) :
                ArrayBuffer.isView(v) ? "[" + v.length + " bytes]" : v);
            console.log("venus: " + name + " " + brief.slice(0, 300));
        };
        if(+process.env.VENUS_TRACE > 1) venus.vk.debug = text => console.log("venus-device: " + text);
    }
    if(venus && process.env.VENUS_SUBMIT_HISTORY === "1")
    {
        venus.vk.debug = line => { submission_history[submission_trace_count++ % 512] = line; };
    }
    emulator.run();
    // GPU_DEBUG_BLITS=n: the first n BLIT_SURFACE_TO_SCREEN commands and what came of them
    const svga3d_debug = cpu.devices.graphics_adapter && cpu.devices.graphics_adapter.device["svga"]?.svga3d;
    if(svga3d_debug && +process.env.GPU_DEBUG_BLITS)
    {
        let left = +process.env.GPU_DEBUG_BLITS;
        const blit = svga3d_debug.blit_surface_to_screen.bind(svga3d_debug), to_desktop = svga3d_debug.to_desktop.bind(svga3d_debug);
        svga3d_debug.blit_surface_to_screen = p => { if(left > 0) console.log("BLIT_SURFACE_TO_SCREEN " + Array.from(p).join(" ")); blit(p); };
        svga3d_debug.to_desktop = (...args) => {
            if(left-- > 0)
            {
                const [surface] = args;
                console.log("to_desktop format=" + surface.format + " sizes=" + JSON.stringify(surface.sizes) + " " + args.slice(1).map(a => JSON.stringify(a)).join(" ") +
                    " screens=" + JSON.stringify([...svga3d_debug.device.screens.screens.values()].map(s => [s.id, s.x, s.y, s.width, s.height])));
            }
            to_desktop(...args);
        };
    }

    // virgl's shaders as they come (TGSI text): GPU_OUT/tgsi/, each once
    const virgl = cpu.devices.graphics_adapter && cpu.devices.graphics_adapter.device["virtio_gpu"]?.virgl;
    if(virgl)
    {
        const dir = path.join(out, "tgsi");
        fs.mkdirSync(dir, { recursive: true });
        if(+process.env.GPU_DEBUG_VIRGL) virgl.debug_log = text => console.log("virgl-debug " + text);
        const seen = new Set();
        virgl.shader_log = (type, text) => {
            if(seen.has(text)) return;
            seen.add(text);
            const stage = ["vs", "fs", "gs", "tcs", "tes", "cs"][type] || "s" + type;
            fs.writeFileSync(path.join(dir, String(seen.size).padStart(3, "0") + "-" + stage + ".txt"), text);
        };
    }

    // vmware_svga's DX shaders as they come (VGPU10 tokens): GPU_OUT/dxbc/, each once
    if(svga3d_debug)
    {
        const dir = path.join(out, "dxbc");
        fs.mkdirSync(dir, { recursive: true });
        const seen = new Set();
        svga3d_debug.shader_log = (shid, type, bytes) => {
            const key = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
            if(seen.has(key)) return;
            seen.add(key);
            fs.writeFileSync(path.join(dir, String(seen.size).padStart(3, "0") + "-" + type + ".bin"), bytes);
        };
    }

    await wait_for(/[a-z0-9.-]+ login:/i, 0);
    emulator.serial0_send("root\n");
    await wait_for(root_prompt, 0);
    console.log(`[${elapsed()}] logged in`);
    {
        const from = serial.length;
        emulator.serial0_send(DISKS + "\n");
        const tail = await wait_for(root_prompt, from);
        assert.match(tail, /\nSTEP_DISKS \/dev\/\w+ ?(\/dev\/\w+)?\r?\n/);
        console.log(`[${elapsed()}] disks: ${tail.match(/\nSTEP_DISKS ([^\r\n]*)/)[1]}`);
    }

    for(const step of steps)
    {
        const [command, expect] = step;
        if(command.startsWith("HOST "))
        {
            // the page's side: HOST set_display_size <width> <height> [display],
            // HOST snapshot (saved, then restored in place)
            const [verb, ...values] = command.slice(5).split(" ");
            if(verb === "venus-baseline") await run_venus_baseline();
            else if(verb === "dxvk-gt1") await run_dxvk_gt1();
            else if(verb === "host-image-copy") await run_host_image_copy();
            else if(verb === "transfer-queue") await run_transfer_queue(venus);
            else if(verb === "descriptor-pressure") await run_descriptor_pressure();
            else if(verb === "address-snapshot") await run_address_snapshot();
            else if(verb === "wsi-snapshot") await run_wsi_snapshot();
            else if(verb === "ycbcr-snapshot") await run_ycbcr_snapshot(venus);
            else if(verb === "device-scope-cts") await run_device_scope_cts();
            else if(verb === "set_display_size") emulator.set_display_size(...values.map(Number));
            // HOST pointer <x> <y> (fractions of the screen), HOST click, HOST type <text>,
            // HOST touch [<x> <y> ...] (the touches now, fractions of the screen; none: all lifted)
            else if(verb === "pointer") emulator.bus.send("mouse-absolute", [Number(values[0]) * 1000, Number(values[1]) * 1000, 1000, 1000]);
            else if(verb === "click")
            {
                emulator.bus.send("mouse-click", [true, false, false]);
                await delay(100);
                emulator.bus.send("mouse-click", [false, false, false]);
            }
            // (slowly: a guest compositor under emulation that renders in
            // software for a while lets evdev's 64 events overflow, SYN_DROPPED,
            // and libinput drops the keys)
            else if(verb === "type") await emulator.keyboard_send_text(values.join(" ").replace(/\\n/g, "\n"), 400);
            else if(verb === "touch")
            {
                const touches = [];
                for(let i = 0; i + 1 < values.length; i += 2) touches.push([i / 2, Number(values[i]) * 1000, Number(values[i + 1]) * 1000]);
                emulator.bus.send("touch", { "touches": touches, "width": 1000, "height": 1000 });
            }
            else if(verb === "stats")
            {
                // what the adapter's device has done (virtio_gpu: commands, virgl's)
                const device = emulator.v86.cpu.devices.graphics_adapter.device;
                const gpu = device["virtio_gpu"];
                if(gpu) console.log("virtio-gpu " + JSON.stringify({ stats: gpu.stats, active: gpu.active,
                    scanouts: gpu.scanouts.map(s => [s.enabled, s.resource_id, s.width, s.height, !!s.rgba]), pending: gpu.pending && gpu.pending.length,
                    virgl: gpu.virgl && { counts: gpu.virgl.counts, warnings: gpu.virgl.warnings, submitted: gpu.virgl.submitted, completed: gpu.virgl.completed,
                        requests: gpu.virgl.requests.size, completions: gpu.virgl.completions.length },
                    venus: gpu.venus && { stats: gpu.venus.stats, vk: gpu.venus.vk.stats, warnings: gpu.venus.vk.warnings,
                        contexts: [...gpu.venus.contexts.values()].map(c => ({ rings: c.rings.size, objects: c.objects.size })) } }));
            }
            else if(verb === "snapshot")
            {
                const bytes = await save_and_restore();
                console.log(`[${elapsed()}] snapshot: ${(bytes / 1048576).toFixed(1)} MiB, restored`);
            }
            else throw new Error("unknown HOST step " + verb);
            console.log(`[${elapsed()}] ${command}`);
            continue;
        }
        if(command.startsWith("SCREENSHOT "))
        {
            // nothing presents in node: ask for a whole frame first
            cpu.devices.display.request_frame(true);
            const file = save_png(sink, out, command.slice(11));
            console.log(`[${elapsed()}] screenshot ${file || "(text mode)"}`);
            continue;
        }
        const from = serial.length;
        emulator.serial0_send(command + "\n");
        const options = arguments_of(step);
        if(options.screenshot)
        {
            // (GPU_SCREENSHOT_AFTER: ms, for every screenshot step instead of its
            // own; the arm64 guest's llvmpipe takes three times as long to start)
            await delay(Number(process.env.GPU_SCREENSHOT_AFTER || options.after * (arm && !LEVEL_3D ? 3 : 1)));
            cpu.devices.display.request_frame(true);
            console.log(`[${elapsed()}] screenshot ${save_png(sink, out, options.screenshot)}`);
        }
        // the command is done when the prompt comes back after its output
        const tail = await wait_for(root_prompt, from + command.length);
        console.log(`[${elapsed()}] $ ${command}\n` + tail.replace(/\r/g, "").split("\n").slice(1, -1).join("\n"));
        if(!expect.test(tail)) throw new Error("step failed: " + command);
    }
    if(venus_baseline && remote && !(dxvk_disk && dxvk_icd === "lavapipe"))
    {
        const info = remote.webgpu?.adapter;
        assert.ok(info?.backend && info.type && typeof info.isFallbackAdapter === "boolean" && remote.stats.vxBatches,
            "no Venus work on an identified WebGPU device");
        if(remote.webgpu.requestedSwiftShader)
        {
            assert.equal(info.isFallbackAdapter, true, "SwiftShader must be a fallback adapter");
            assert.match(info.architecture, /^swiftshader$/i);
        }
        baseline.webgpu = { backend: info.backend, type: info.type, fallback: info.isFallbackAdapter,
            vxBatches: remote.stats.vxBatches };
    }
}
catch(error)
{
    failed = true;
    if(baseline) baseline.error = error.message;
    if(submission_history.length)
    {
        const start = submission_trace_count % submission_history.length;
        fs.writeFileSync(path.join(out, "submission-history.txt"),
            submission_history.slice(start).concat(submission_history.slice(0, start)).join("\n") + "\n");
    }
    console.error("LINUX_GPU_FAIL " + adapter + ": " + error.message + "\n" + error.stack);
    emulator.v86 && emulator.v86.cpu.devices.display && emulator.v86.cpu.devices.display.request_frame(true);
    save_png(sink, out, "failure");
}
finally
{
    fs.writeFileSync(path.join(out, "serial.log"), serial);
    // gltest's failures: its pictures (PPM in base64) as PNG
    const pictures = new Map();
    for(const m of serial.replace(/\r/g, "").matchAll(/^GLIMG (\S+) (\S+) (\d+) (\S+)$/gm))
    {
        const key = m[1] + "-" + m[2];
        pictures.set(key, (pictures.get(key) || "") + m[4]);
    }
    for(const [key, text] of pictures)
    {
        const ppm = Buffer.from(text, "base64");
        const header = /^P6\n(\d+) (\d+)\n255\n/.exec(ppm.subarray(0, 32).toString("latin1"));
        if(!header) continue;
        const width = +header[1], height = +header[2], rgb = ppm.subarray(header[0].length);
        const rgba = new Uint8Array(width * height * 4);
        for(let i = 0; i < width * height; i++) rgba.set([rgb[3 * i], rgb[3 * i + 1], rgb[3 * i + 2], 255], 4 * i);
        console.log("gltest picture " + save_png({ width, height, rgba }, out, "gltest-" + key));
    }
    const svga3d = emulator.v86 && emulator.v86.cpu.devices.graphics_adapter && emulator.v86.cpu.devices.graphics_adapter.device["svga"]?.svga3d;
    if(svga3d) console.log("svga3d commands: " + JSON.stringify(svga3d.counts) + " warnings: " + JSON.stringify(svga3d.warnings));
    const virgl_end = emulator.v86 && emulator.v86.cpu.devices.graphics_adapter && emulator.v86.cpu.devices.graphics_adapter.device["virtio_gpu"]?.virgl;
    if(virgl_end) console.log("virgl: " + JSON.stringify({ counts: virgl_end.counts, warnings: virgl_end.warnings }));
    if(remote)
    {
        if(venus_baseline)
        {
            const json = JSON.stringify({ ...remote.stats, webgpu: remote.webgpu }, null, 2) + "\n";
            fs.writeFileSync(path.join(out, "renderer.json"), json);
            baseline.files["renderer.json"] = { bytes: Buffer.byteLength(json) };
        }
        await remote.close();
        console.log("renderer: " + JSON.stringify(remote.stats));
    }
    if(trace)
    {
        trace.close();
        console.log("trace: " + JSON.stringify(trace.stats) + " in " + path.join(out, "trace.bin"));
    }
    emulator.destroy();
}
if(!failed) console.log("LINUX_GPU_DONE " + adapter + " " + scenario);
process.exit(failed ? 1 : 0);
