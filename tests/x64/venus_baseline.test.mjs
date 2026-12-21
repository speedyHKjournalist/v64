import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { drivers, read_cases, read_vulkaninfo, verify_vktest } from "./venus_baseline.mjs";
import { ensure_node_fs, node_disk_snapshot_identity } from "../../src/disk_writeback.js";
import { mustpass_media, receive_mustpass } from "./venus_full_cts.mjs";
import { gunzipSync } from "node:zlib";

// Synthetic subprocesses must not inherit a real guest or CTS selection.
const fixtureEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GPU_|VKTEST_)/.test(key)));

const summary = `GPU0:
    apiVersion = 1.1.0
    deviceName = v86 WebGPU
    driverID = DRIVER_ID_MESA_VENUS
    driverName = Venus
`;
const cases = read_cases("buffer-copy\ndraw\n", []);
const identity = read_vulkaninfo(summary, drivers.venus);
test("an official fraction must execute every repeated information case exactly once", t => {
    for(const cases of [["info", "shader"], ["shader"], ["info", "info", "shader"]])
    {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "venus-fraction-"));
        t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
        const record = { counts: {}, failures: [] };
        let receive;
        const log = receive_mustpass({ add_listener(_, cb) { receive = cb; }, remove_listener() {} },
            dir, record, () => {}, new Set(["shader"]), ["info"]);
        const qpa = cases.map(name => "#beginTestCaseResult " + name +
            '\n<Result StatusCode="Pass">Pass</Result>\n#endTestCaseResult\n').join("") + "#endSession\n";
        for(const byte of Buffer.from(qpa)) receive(byte);
        log.close();
        if(cases.length === 2)
        {
            log.verify();
            assert.deepEqual(record.fractionInfoResults, { info: "Pass" });
            assert.deepEqual(record.passedCandidateCases, ["shader"]);
            assert.equal(record.allCaseIdsVerified, undefined);
        }
        else assert.throws(() => log.verify(), /missing mandatory|Duplicate/);
    }
});

test("preserve a partial full-run QPA across UART chunks and reject an unfinished case", t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "venus-full-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    let send;
    const emulator = {
        add_listener(event, listener) { assert.equal(event, "serial1-output-byte"); send = listener; },
        remove_listener(event, listener) { assert.equal(event, "serial1-output-byte"); assert.equal(listener, send); },
    };
    const record = { counts: {}, failures: [] };
    const receiver = receive_mustpass(emulator, dir, record, () => {});
    const qpa = "#beginSession\n" + " ".repeat(65518) + "\n#beginTestCaseResult dEQP-VK.finished\n" +
        '<Result StatusCode="Pass">pass</Result>\n#endTestCaseResult\n#beginTestCaseResult dEQP-VK.interrupted\n';
    for(const byte of Buffer.from(qpa)) send(byte);
    receiver.close();
    assert.equal(gunzipSync(fs.readFileSync(path.join(dir, "vk-default.qpa.gz"))).toString(), qpa);
    assert.equal(fs.readFileSync(path.join(dir, "vk-default-observed.txt"), "utf8"), "dEQP-VK.finished\n");
    assert.deepEqual(record.counts, { Pass: 1 });
    assert.equal(record.endSession, false);
    assert.deepEqual(record.failures, [{ name: "dEQP-VK.interrupted", status: "Incomplete" }]);
    assert.throws(() => receiver.verify(), /Incomplete/);
});
test("record a required case skipped by the master", t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "venus-mustpass-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    let onByte;
    const receiver = { add_listener(_, cb) { onByte = cb; }, remove_listener() {} };
    const record = { counts: {}, failures: [] };
    const capture = receive_mustpass(receiver, dir, record, () => {}, new Set(["dEQP-VK.required"]));
    for(const name of ["dEQP-VK.required", "dEQP-VK.optional"])
    {
        const block = "#beginTestCaseResult " + name +
            '\n<Result StatusCode="NotSupported">feature disabled at sample.cpp:42</Result>\n#endTestCaseResult\n';
        for(const byte of Buffer.from(block)) onByte(byte);
    }
    for(const byte of Buffer.from("#endSession\n")) onByte(byte);
    capture.close();
    assert.equal(record.requiredPassed, 0);
    assert.equal(fs.readFileSync(path.join(dir, "vk-default-required.txt"), "utf8"), "dEQP-VK.required\n");
    assert.match(record.requiredSha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(record.failures, [{ name: "dEQP-VK.required", status: "NotSupported" }]);
    const sites = JSON.parse(fs.readFileSync(path.join(dir, record.notSupportedSummary)));
    assert.equal(sites["sample.cpp:42"].count, 2);
});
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

test("a duplicate shared CTS worker cannot overwrite a fraction", () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "v86-venus-fraction-"));
    try
    {
        const file = path.join(out, "baseline.json");
        const original = JSON.stringify({ status: "running", pid: process.pid });
        fs.writeFileSync(file, original);
        const runner = fileURLToPath(new URL("./linux_gpu.mjs", import.meta.url));
        const run = spawnSync(process.execPath, [runner], { encoding: "utf8", env: {
            ...fixtureEnv, GPU_ARCH: "x86_64", GPU_ADAPTER: "virtio_gpu", GPU_LEVEL: "venus",
            GPU_SCENARIO: "venus", GPU_RENDERER: "chrome", GPU_OUT: out, GPU_VENUS_CORE14: "1",
            GPU_VENUS_CTS_SUITE: "full", GPU_VENUS_CTS_TAR: fileURLToPath(import.meta.url),
            GPU_SYSTEM_DISK: path.join(out, "missing.img"), GPU_VENUS_CTS_FRACTION: "1,2", GPU_VENUS_CTS_SHARED_MEDIA: "mustpass-media-abcdef",
        } });
        assert.equal(run.status, 1);
        assert.match(run.stderr, /EEXIST.*baseline\.json/);
        assert.equal(fs.readFileSync(file, "utf8"), original);
    }
    finally
    {
        fs.rmSync(out, { recursive: true, force: true });
    }
});

test("replace a previous pass when the next run fails before boot", () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "v86-venus-baseline-"));
    try
    {
        const file = path.join(out, "baseline.json");
        fs.writeFileSync(file, JSON.stringify({ status: "passed", files: { "old.txt": {} } }));
        const runner = fileURLToPath(new URL("./linux_gpu.mjs", import.meta.url));
        const run = spawnSync(process.execPath, [runner], { env: {
            ...fixtureEnv, GPU_ARCH: "x86_64", GPU_SCENARIO: "venus", GPU_OUT: out,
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
            ...fixtureEnv, GPU_ARCH: "x86_64", GPU_ADAPTER: "virtio_gpu", GPU_LEVEL: "venus",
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

test("resuming official fractions preserves evidence and reruns incomplete workers and modified manifests", t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "venus-resume-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const out = path.join(dir, "out");
    fs.mkdirSync(out);
    const runner = path.join(dir, "venus_parallel_cts.mjs");
    for(const file of ["venus_parallel_cts.mjs", "venus_full_cts.mjs"])
        fs.copyFileSync(new URL(file, import.meta.url), path.join(dir, file));
    // Stop before merge so synthetic worker results cannot qualify as evidence.
    fs.writeFileSync(path.join(dir, "linux_gpu.mjs"), `
        import fs from "node:fs";
        fs.appendFileSync("started", process.env.GPU_VENUS_CTS_FRACTION + "\\n");
        process.exit(1);
    `);
    fs.writeFileSync(path.join(out, "full.json"), JSON.stringify({ status: "running", fractions: 3 }));
    for(const i of [0, 1, 2])
    {
        const fraction = path.join(out, "fraction-" + i);
        fs.mkdirSync(fraction);
        fs.writeFileSync(path.join(fraction, "guest-run.log"), "prior-" + i);
        fs.writeFileSync(path.join(fraction, "vk-default-required.txt"), i === 2 ? "modified" : "case\n");
        fs.writeFileSync(path.join(fraction, "baseline.json"), JSON.stringify({
            status: i === 1 ? "running" : "passed",
            fullCTS: { fractionComplete: i !== 1, requiredSha256: createHash("sha256").update("case\n").digest("hex") },
        }));
    }
    const run = (count, resume) => spawnSync(process.execPath, [runner, String(count), "1"], {
        cwd: dir, env: { ...fixtureEnv, GPU_OUT: out, GPU_VENUS_CTS_RESUME: resume }, encoding: "utf8",
    });
    assert.match(run(3, "0").stderr, /fresh GPU_OUT/);
    assert.match(run(2, "1").stderr, /fraction count/);
    assert.equal(run(3, "1").status, 1);
    assert.equal(fs.readFileSync(path.join(dir, "started"), "utf8"), "1,3\n2,3\n");
    const summary = JSON.parse(fs.readFileSync(path.join(out, "full.json")));
    assert.equal(summary.status, "failed");
    assert.equal(summary.archived.length, 2);
    assert.equal(fs.readFileSync(path.join(out, summary.archived[1], "vk-default-required.txt"), "utf8"), "modified");
    assert.equal(fs.readFileSync(path.join(out, summary.archived[0], "guest-run.log"), "utf8"), "prior-1");
    assert.equal(fs.readFileSync(path.join(out, "fraction-0/guest-run.log"), "utf8"), "prior-0");
});

test("starting a later CTS fraction preserves the mounted ISO identity", {
    skip: !process.env.GPU_VENUS_CTS_SOURCE_TAR && !process.env.GPU_VENUS_CTS_TAR,
}, async t => {
    const archive = process.env.GPU_VENUS_CTS_SOURCE_TAR ||
        path.join(path.dirname(process.env.GPU_VENUS_CTS_TAR), "source.tar.gz");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "venus-cts-media-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const source = fs.mkdtempSync(path.join(dir, "mustpass-media-"));
    mustpass_media(archive, source);
    const mount = i => {
        const out = path.join(dir, "fraction-" + i);
        fs.mkdirSync(out);
        return mustpass_media(archive, out, path.basename(source));
    };
    const first = mount(0);
    await ensure_node_fs();
    const identity = node_disk_snapshot_identity(first.iso);
    const second = mount(1);
    assert.deepEqual(node_disk_snapshot_identity(first.iso), identity);
    assert.deepEqual(node_disk_snapshot_identity(second.iso), identity);
    assert.notEqual(first.expected, second.expected);
    assert.deepEqual(first.mandatory, second.mandatory);
});

test("automatic Venus 1.4 selection requires the complete qualified profile", async () => {
    const { qualified, qualified_api, renderer_identity } = await import("./venus_release.mjs");
    assert.equal(qualified_api(qualified), "1.4");
    for(const key of ["runtime", "renderer", "icd"])
        assert.equal(qualified_api({ ...qualified, [key]: "changed" }), "1.1");
    const gpu = { adapter: { isFallbackAdapter: false }, version: "test", features: ["b", "a"], limits: { x: 1 } };
    const hash = renderer_identity({}, gpu);
    assert.ok(hash);
    assert.equal(renderer_identity({}, { ...gpu, features: ["a", "b"] }), hash);
    assert.notEqual(renderer_identity({}, { ...gpu, limits: { x: 2 } }), hash);
    assert.equal(renderer_identity({}, { ...gpu, requestedSwiftShader: true }), null);
    assert.equal(renderer_identity({}, { ...gpu, adapter: { isFallbackAdapter: true } }), null);
});
