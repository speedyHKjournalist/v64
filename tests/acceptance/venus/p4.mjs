// Run audit_qpa.py on the completed parallel output before this check.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { qualified, renderer_identity } from "../../x64/venus_release.mjs";

const [master, runs] = process.argv.slice(2);
assert.ok(master && runs, "usage: node p4.mjs <parallel-directory> <regression-directory>");
const read = (dir, name) => fs.readFileSync(path.join(dir, name));
const json = (dir, name) => JSON.parse(read(dir, name));
const digest = data => createHash("sha256").update(data).digest("hex");
const p3 = json(import.meta.dirname, "p3-progress.json");
const full = json(master, "full.json");
const audit = json(master, "qpa-audit.json");
assert.equal(p3.stagePassed, true);
assert.equal(full.status, "passed");
assert.equal(full.allCaseIdsVerified, true);
assert.equal(full.executed, 3215124);
assert.equal(full.snapshots, 16);
assert.equal(full.configurationSha256, qualified.configuration);
assert.equal(full.runtimeSha256, qualified.runtime);
assert.equal(audit.binarySha256, p3.ctsBinarySha256);
assert.equal(audit.requiredPassed, 24196);
for(const key of ["counts", "configurationSha256", "runtimeSha256", "requiredSha256", "requiredPassed"])
    assert.deepEqual(full[key], audit[key]);
assert.deepEqual(audit.fractions, p3.qualification.qpa);
assert.ok(audit.wsi.headless.Pass > 0);
const support = json(import.meta.dirname, "p3-support-review.json");
assert.equal(support.configurationSha256, qualified.configuration);
assert.deepEqual(audit.reasons, Object.fromEntries(Object.entries(support.reasons)
    .map(([reason, { count, firstCase }]) => [reason, { count, firstCase }])));
for(let i = 0; i < 16; i++)
{
    const folder = path.join(master, "fraction-" + i);
    const b = json(folder, "baseline.json");
    const renderer = json(folder, "renderer.json");
    assert.equal(b.status, "passed");
    assert.equal(b.venusIcdSha256, qualified.icd);
    assert.equal(b.ycbcrSnapshot.timeline, 3);
    assert.equal(b.fullCTS.runtimeSha256, qualified.runtime);
    assert.equal(b.fullCTS.configurationSha256, qualified.configuration);
    assert.equal(b.fullCTS.binarySha256, audit.binarySha256);
    assert.equal(b.fullCTS.requiredSha256, audit.requiredSha256);
    assert.deepEqual(b.fullCTS.failures, []);
    assert.deepEqual(b.fullCTS.fraction, [i, 16]);
    assert.equal(renderer_identity(renderer.rendererSha256, renderer.webgpu), qualified.renderer);
    assert.equal(digest(read(folder, "vk-default.qpa.gz")), audit.fractions[i].sha256);
}

const guests = {};
for(const [name, api] of Object.entries({ legacy: "1.1", candidate: "1.4", auto: "1.4", fallback: "1.1" }))
{
    const folder = path.join(runs, name);
    const b = json(folder, "baseline.json");
    const renderer = json(folder, "renderer.json");
    assert.equal(b.status, "passed");
    assert.equal(b.api, api);
    assert.equal(b.drivers.venus.identity.apiVersion, api + ".0");
    assert.ok(b.drivers.venus.passed && b.drivers.lavapipe.passed);
    assert.equal(b.cases.length, 29);
    assert.ok(b.cases.includes("draw") && b.cases.includes("compute"));
    assert.ok(b.webgpu.vxBatches > 0 && renderer.drawErrors === 0);
    assert.ok(b.wsiSnapshot.snapshotBytes > 0);
    assert.deepEqual(b.wsiSnapshot.presented, ["64x48", "96x64"]);
    if(api === "1.4") assert.equal(b.p3Combined.configurationSha256, qualified.configuration);
    if(name === "auto" || name === "fallback")
    {
        assert.equal(b.automaticProfile.icd, qualified.icd);
        assert.equal(b.automaticProfile.renderer, qualified.renderer);
        assert.equal(b.automaticProfile.runtime === qualified.runtime, name === "auto");
    }
    guests[name] = { api, casesPerDriver: b.cases.length, vxBatches: b.webgpu.vxBatches, wsi: b.wsiSnapshot,
        baselineSha256: digest(read(folder, "baseline.json")), rendererSha256: digest(read(folder, "renderer.json")) };
}
const gpu = json(path.join(runs, "auto"), "renderer.json").webgpu;
const checks = {};
for(const [log, expected] of [["render", 3], ["devices", 83]])
{
    const data = read(runs, log + ".log").toString();
    assert.doesNotMatch(data, /^FAIL/m);
    checks[log] = data.match(/^PASS:/gm)?.length;
    assert.equal(checks[log], expected);
}
const transfer = JSON.parse(read(runs, "transfer.log").toString().trim().split("\n").at(-1));
assert.equal(transfer.status, "PASS");
assert.match(transfer.details, /^PASS 84 checks/);
checks.transfer = 84;
const output = { checks, internal: "passed", khronos: "not submitted", qualified,
    guest: read(path.join(runs, "auto"), "guest.txt").toString().split("\n").slice(0, 2),
    browser: gpu.version, adapter: gpu.adapter, cts: p3.ctsRelease, binarySha256: audit.binarySha256,
    master: "vk-default.txt", baseSeed: 0, fractions: audit.fractions.map(f => f.fraction),
    counts: audit.counts, requiredPassed: audit.requiredPassed, wsi: audit.wsi,
    auditSha256: digest(read(master, "qpa-audit.json")), guests };
console.log(JSON.stringify(output, null, 2));
