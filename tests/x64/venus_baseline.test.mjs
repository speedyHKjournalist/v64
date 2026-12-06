import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { drivers, read_cases, read_vulkaninfo, verify_vktest } from "./venus_baseline.mjs";

const summary = `GPU0:
    apiVersion = 1.1.0
    deviceName = v86 WebGPU
    driverID = DRIVER_ID_MESA_VENUS
    driverName = Venus
`;
const cases = read_cases("buffer-copy\ndraw\n", []);
const identity = read_vulkaninfo(summary, drivers.venus);
const output = `VKTEST requested Vulkan 1.1
VKTEST device v86 WebGPU, Vulkan 1.1.0
VKTEST driver 22 Venus
VKTEST start buffer-copy
VKTEST buffer-copy ok
VKTEST start draw
VKTEST draw ok
VKTEST done 0 failures
`;

test("validate the selected ICD and the full case list", () => {
    verify_vktest(output, 0, identity, cases, "1.1");
    assert.deepEqual(read_vulkaninfo(summary.replace("1.1.0", "1.1.0 (4198400)") +
        "VkPhysicalDeviceFeatures\nVkPhysicalDeviceLimits\nVkQueueFamilyProperties\nFORMAT_R8G8B8A8_UNORM\n",
        drivers.venus, true), identity);
    assert.throws(() => read_vulkaninfo(summary, drivers.lavapipe));
    assert.throws(() => read_vulkaninfo(summary + summary, drivers.venus));
    assert.throws(() => verify_vktest(output.replace("22 Venus", "13 llvmpipe"), 0, identity, cases, "1.1"));
    assert.throws(() => read_cases("draw\ndraw\n", []));
    assert.throws(() => read_cases("draw\n", ["unknown"]));
});

test("reject a nonzero exit even when the log reports success", () => {
    assert.throws(() => verify_vktest(output, 1, identity, cases, "1.1"), /guest exit code/);
});

test("reject incomplete, duplicated, or failed cases with a zero exit", () => {
    const verify = log => verify_vktest(log, 0, identity, cases, "1.1");
    assert.throws(() => verify(output.split("VKTEST start draw")[0]), /final summary/);
    assert.throws(() => verify(output.replace("VKTEST start draw\nVKTEST draw ok\n", "")), /exactly once/);
    assert.throws(() => verify(output.replace("VKTEST draw ok", "VKTEST draw ok\nVKTEST draw ok")), /exactly once/);
    assert.throws(() => verify(output.replace("VKTEST draw ok", "VKTEST draw FAIL injected")), /exactly once/);
});

test("replace a previous pass when the next run fails before boot", () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "v86-venus-baseline-"));
    try
    {
        const file = path.join(out, "baseline.json");
        fs.writeFileSync(file, JSON.stringify({ status: "passed", files: { "old.txt": {} } }));
        const runner = fileURLToPath(new URL("./linux_gpu.mjs", import.meta.url));
        const run = spawnSync(process.execPath, [runner], { env: {
            ...process.env, GPU_ARCH: "x86_64", GPU_SCENARIO: "venus", GPU_OUT: out,
            GPU_SYSTEM_DISK: path.join(out, "missing.img"), VKTEST_API: "", VKTEST_INJECT: "",
        } });
        assert.equal(run.status, 1);
        const report = JSON.parse(fs.readFileSync(file, "utf8"));
        assert.equal(report.status, "failed");
        assert.equal(report.hostExitCode, run.status);
        assert.match(report.error, /GPU_SYSTEM_DISK does not exist/);
        assert.deepEqual(report.files, {});
        const disk = path.join(out, "system.img");
        fs.writeFileSync(disk, Buffer.alloc(512));
        const no_renderer = spawnSync(process.execPath, [runner], { env: {
            ...process.env, GPU_ARCH: "x86_64", GPU_ADAPTER: "virtio_gpu", GPU_LEVEL: "venus",
            GPU_SCENARIO: "venus", GPU_OUT: out, GPU_SYSTEM_DISK: disk, GPU_RENDERER: "",
            VKTEST_API: "", VKTEST_INJECT: "",
        } });
        assert.equal(no_renderer.status, 1);
        const config_report = JSON.parse(fs.readFileSync(file, "utf8"));
        assert.equal(config_report.status, "failed");
        assert.match(config_report.error, /GPU_SYSTEM_DISK requires .*GPU_RENDERER=chrome/);
    }
    finally
    {
        fs.rmSync(out, { recursive: true, force: true });
    }
});
