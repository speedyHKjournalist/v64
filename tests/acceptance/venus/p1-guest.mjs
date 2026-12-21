// Run the P1 guest experiments against the same image and WebGPU backend.
// Each boot writes its own QPA or byte-comparison record under build/.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const [backend, ...selection] = process.argv.slice(2);
const cases = {
    baseline: null,
    descriptors: "GPU_VENUS_DESCRIPTOR_PRESSURE",
    address: "GPU_VENUS_ADDRESS_SNAPSHOT",
    transfer: "GPU_VENUS_TRANSFER_QUEUE",
    "host-copy": "GPU_VENUS_HOST_IMAGE_COPY",
    cts: "GPU_VENUS_CTS_TAR",
};
assert.ok(["metal", "swiftshader"].includes(backend) && selection.every(name => Object.hasOwn(cases, name)),
    "Usage: node tests/acceptance/venus/p1-guest.mjs metal|swiftshader [baseline|descriptors|address|transfer|host-copy|cts ...]");
const selected = selection.length ? selection : Object.keys(cases);
const base = path.join(root, "build/venus-p1/review", backend);
fs.mkdirSync(base, { recursive: true });
const env = { ...process.env, GPU_ADAPTER: "virtio_gpu", GPU_LEVEL: "venus", GPU_SCENARIO: "venus", GPU_RENDERER: "chrome",
    GL_SWIFTSHADER: backend === "swiftshader" ? "1" : "0", WASM_PATH: process.env.WASM_PATH || path.join(root, "build/v86.wasm"),
    GPU_SYSTEM_DISK: process.env.GPU_SYSTEM_DISK || path.join(root, "../retro-gaming-site/linux/alpine-virt-3.24-x86_64.img") };
for(const key of [...Object.values(cases).filter(Boolean), "GPU_VENUS_CTS_DEFAULT", "VKTEST_ONLY", "VKTEST_INJECT", "VKTEST_API"])
    delete env[key];
const cts = process.env.GPU_VENUS_CTS_TAR || path.join(root, "build/venus-p1/cts-1.4.7.1/cts.tar");
for(const name of selected)
{
    const option = cases[name], out = path.join(base, name);
    const log = path.join(base, name + ".log");
    const fd = fs.openSync(log, "w");
    try
    {
        const run = spawnSync(process.execPath, ["tests/x64/linux_gpu.mjs"], { cwd: root, stdio: ["ignore", fd, fd],
            env: { ...env, GPU_OUT: out, ...(option ? { [option]: name === "cts" ? cts : "1" } : {}) } });
        if(run.error) throw run.error;
        assert.equal(run.status, 0, "P1 " + backend + "/" + name + " failed; see " + log);
    }
    finally { fs.closeSync(fd); }
    const summary = JSON.parse(fs.readFileSync(path.join(out, "baseline.json")));
    const renderer = JSON.parse(fs.readFileSync(path.join(out, "renderer.json")));
    const adapter = renderer.webgpu.adapter;
    assert.ok(summary.status === "passed" && summary.hostExitCode === 0 && renderer.vxBatches > 0);
    if(backend === "metal") assert.ok(adapter.backend === "metal" && !adapter.isFallbackAdapter);
    else assert.ok(adapter.architecture.toLowerCase() === "swiftshader" && adapter.isFallbackAdapter);
    console.log(backend, name, summary.status, path.relative(root, out));
}
