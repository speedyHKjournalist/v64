// Run the P2 end-to-end gate from the repository root. Individual named
// scenarios can also be selected when iterating on a single feature.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { verify_dxvk_scene_review } from "./dxvk_scene_review.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const [backend, ...requested] = process.argv.slice(2);
const cts = ["p2", "imageless", "uniform-layout", "dynamic-state", "separate-depth-stencil", "multiview",
    "subgroups", "private-data", "inline-uniform-block", "zero-workgroup", "pipeline-cache-control", "maintenance4",
    "terminate-invocation", "subgroup-size-control", "integer-dot", "null-descriptor", "depth-clamp", "memory-queue-family",
    "sample-rate-shading", "robust-images", "robust-buffers", "geometry", "precise-occlusion", "mirror-clamp", "spirv14", "spirv-core12",
    "non-semantic-info", "helper-query", "cull-distances", "non-solid", "multi-viewport", "large-points", "scaled-vertex"];
const scenarios = {
    "core-1.2": { VKTEST_API: "1.2", VKTEST_ONLY: "capabilities host-query-reset timeline" },
    "core-1.2-candidate": { GPU_VENUS_CORE12: "1", VKTEST_API: "1.2", VKTEST_ONLY: "capabilities host-query-reset timeline separate-depth-stencil" },
    "core-1.3": { VKTEST_API: "1.3", VKTEST_ONLY: "capabilities dynamic-rendering sync2" },
    "core-1.3-candidate": { GPU_VENUS_CORE13: "1", VKTEST_API: "1.3", VKTEST_ONLY: "capabilities dynamic-rendering sync2 local-size-id" },
    capabilities: { VKTEST_ONLY: "capabilities host-query-reset" },
    sync: { GPU_VENUS_SYNC2: "1", VKTEST_ONLY: "sync2 timeline" },
    depth: { GPU_VENUS_SEPARATE_DEPTH_STENCIL: "1", VKTEST_ONLY: "separate-depth-stencil" },
    address: { GPU_VENUS_ADDRESS_SNAPSHOT: "1" },
    "bc-textures": { VKTEST_ONLY: "texture bc-textures" },
    "sample-rate-coverage": { VKTEST_ONLY: "sample-rate-shading blend-msaa" },
    "non-solid-index": { VKTEST_ONLY: "non-solid-index" },
    ...Object.fromEntries(cts.map(suite => ["cts-" + suite, { GPU_VENUS_CTS_SUITE: suite }])),
    "cts-spirv-core13": { GPU_VENUS_CORE13: "1", GPU_VENUS_CTS_SUITE: "spirv-core13" },
    "cts-core13-semantics": { GPU_VENUS_CORE13: "1", GPU_VENUS_CTS_SUITE: "core13-semantics" },
    "cts-clip-distances": { GPU_VENUS_CTS_SUITE: "clip-distances" },
    "cts-bc-native": { GPU_VENUS_CTS_SUITE: "bc-native" },
    proxycon: { GPU_VENUS_DXVK_CANDIDATE: "1" },
    "proxycon-default": {},
    "proxycon-core13": { GPU_VENUS_CORE13: "1" },
};
assert.ok(["metal", "swiftshader"].includes(backend) && requested.every(name => Object.hasOwn(scenarios, name)),
    "Usage: node tests/acceptance/venus/p2.mjs metal|swiftshader [scenario ...]\nScenarios: " + Object.keys(scenarios).join(" "));
const controls = new Set(["core-1.2", "core-1.3", "proxycon-default", "proxycon-core13",
    ...(backend === "swiftshader" ? ["cts-clip-distances", "cts-bc-native", "proxycon"] : [])]);
const selected = requested.length ? [...new Set(requested)] : Object.keys(scenarios).filter(name => !controls.has(name));
const base = path.join(root, "build/venus-p2/review", backend);
fs.mkdirSync(base, { recursive: true });

const env = { ...process.env, GPU_ADAPTER: "virtio_gpu", GPU_LEVEL: "venus", GPU_SCENARIO: "venus", GPU_RENDERER: "chrome",
    GL_SWIFTSHADER: backend === "swiftshader" ? "1" : "0",
    WASM_PATH: process.env.WASM_PATH || path.join(root, "build/v86.wasm"),
    GPU_SYSTEM_DISK: process.env.GPU_SYSTEM_DISK || path.join(root, "../retro-gaming-site/linux/alpine-virt-3.24-x86_64.img") };
for(const key of Object.keys(env))
    if(key.startsWith("GPU_VENUS_") || ["VKTEST_API", "VKTEST_ONLY", "VKTEST_INJECT", "MESA_VK_VERSION_OVERRIDE"].includes(key)) delete env[key];

function correct_adapter(renderer)
{
    const adapter = renderer?.webgpu?.adapter;
    return backend === "metal" ? adapter?.backend === "metal" && !adapter.isFallbackAdapter :
        adapter?.architecture?.toLowerCase() === "swiftshader" && adapter.isFallbackAdapter;
}

const results = {};
for(const name of selected)
{
    const application = name.startsWith("proxycon");
    const reviewed = name === "proxycon" && process.env.GPU_VENUS_DXVK_REVIEW_DIR;
    if(reviewed)
    {
        const out = path.resolve(reviewed);
        const report = path.join(out, "baseline.json");
        try
        {
            const renderer = JSON.parse(fs.readFileSync(path.join(out, "renderer.json")));
            assert.ok(correct_adapter(renderer) && renderer.vxBatches > 0, "the reviewed renderer does not match " + backend);
            const review = verify_dxvk_scene_review(out);
            results[name] = { passed: true, report: path.relative(root, report), fps: review.fps, frames: review.frames };
        }
        catch(error) { results[name] = { passed: false, report: path.relative(root, report), error: error.message }; }
        console.log(backend, name, results[name].passed ? "passed" : "failed", path.relative(root, out));
        continue;
    }
    // A new directory means an early launch error cannot inherit prior evidence.
    const out = fs.mkdtempSync(path.join(base, name + "-"));
    const log = path.join(out, "host.log");
    const actual = { ...env, GPU_OUT: out, ...scenarios[name] };
    if(name.startsWith("cts-"))
        actual.GPU_VENUS_CTS_TAR = process.env.GPU_VENUS_CTS_TAR || path.join(root, "build/venus-p1/cts-1.4.7.1/cts.tar");
    if(application)
    {
        actual.GPU_VENUS_DXVK_DISK = process.env.GPU_VENUS_DXVK_DISK || path.join(root, "../retro-gaming-site/game/3dmark06.img");
        actual.GPU_VENUS_DXVK_RUNTIME_TAR = process.env.GPU_VENUS_DXVK_RUNTIME_TAR || "";
    }
    const fd = fs.openSync(log, "w");
    let child;
    try { child = spawnSync(process.execPath, ["tests/x64/linux_gpu.mjs"], { cwd: root, env: actual, stdio: ["ignore", fd, fd] }); }
    finally { fs.closeSync(fd); }
    const report = path.join(out, "baseline.json");
    const stats = path.join(out, "renderer.json");
    const run = fs.existsSync(report) ? JSON.parse(fs.readFileSync(report)) : null;
    const renderer = fs.existsSync(stats) ? JSON.parse(fs.readFileSync(stats)) : null;
    const passed = child.status === 0 && run?.hostExitCode === 0 && run.status === "passed" &&
        correct_adapter(renderer) && renderer.vxBatches > 0;
    results[name] = { passed: !!passed, status: child.status, report: run ? path.relative(root, report) : null,
        log: path.relative(root, log), error: child.error?.message || run?.error };
    console.log(backend, name, passed ? "passed" : "failed", path.relative(root, out));
}

const passed = Object.values(results).every(result => result.passed);
fs.writeFileSync(path.join(base, requested.length ? "selected.json" : "gate.json"),
    JSON.stringify({ backend, complete: !requested.length, passed, results }, null, 2) + "\n");
if(!passed) process.exitCode = 1;
