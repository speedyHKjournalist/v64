#!/usr/bin/env node
// Record which captured scanouts a reviewer inspected after a successful DXVK run.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

function captured_evidence(directory, selected)
{
    assert.ok(selected.length >= 2 && selected.length === new Set(selected).size, "review requires two or more different frame names");
    const baseline = fs.readFileSync(path.join(directory, "baseline.json"));
    const run = JSON.parse(baseline.toString("utf8"));
    const renderer = JSON.parse(fs.readFileSync(path.join(directory, "renderer.json"), "utf8"));
    const evidence = run.dxvkGt1;
    assert.equal(run.status, "needs-scene-review", "review requires a successful Venus GT1 run");
    assert.ok(run.hostExitCode === 0 && run.webgpu?.vxBatches > 0 && evidence?.icd === "venus" &&
        evidence.drawCommands > 0 && Number.isFinite(evidence.fps) && evidence.fps > 0 && !evidence.apiOverride,
        "review requires completed Venus rendering and a benchmark FPS");
    assert.equal(evidence.physicalDevice?.apiVersion, "1.3.0", "expected the Vulkan 1.3 candidate");
    assert.equal(evidence.physicalDevice?.driverID, 22, "expected the Venus ICD");
    assert.equal(evidence.venusErrors?.count, 0, "Venus command processing reported errors");
    assert.equal(renderer.drawErrors, 0, "WebGPU could not execute one or more Vulkan draws");
    assert.ok(evidence.deviceAttempts?.some(attempt => attempt.result === 0 && attempt.extensions.includes("VK_EXT_robustness2")),
        "the original DXVK logical device was not recorded on the Venus ring");

    const result = fs.readFileSync(path.join(directory, "proxycon.3dr"));
    assert.equal(sha256(result), evidence.resultSha256, "benchmark result changed after the run");
    const frames = selected.map(name => {
        assert.match(name, /^dxvk-frame-\d+\.png$/);
        const frame = evidence.frames.find(item => item.file === name);
        assert.ok(frame, `${name} is absent from the completed run`);
        assert.ok(frame.drawCommands > 0, `${name} preceded the Venus draws`);
        assert.equal(sha256(fs.readFileSync(path.join(directory, name))), frame.pngSha256, `${name} changed after capture`);
        return { file: name, sha256: frame.pngSha256 };
    });
    assert.equal(new Set(frames.map(frame => frame.sha256)).size, frames.length, "review requires distinct images");
    return { baselineSha256: sha256(baseline), resultSha256: evidence.resultSha256, fps: evidence.fps, frames };
}

export function verify_dxvk_scene_review(directory)
{
    const review = JSON.parse(fs.readFileSync(path.join(directory, "scene-review.json"), "utf8"));
    const { reviewedAt, note, ...actual } = review;
    assert.ok(typeof note === "string" && note.trim() && Number.isFinite(Date.parse(reviewedAt)), "missing scene observation or review time");
    assert.ok(Array.isArray(actual.frames), "missing reviewed frames");
    assert.deepEqual(actual, captured_evidence(directory, actual.frames.map(frame => frame.file)), "the reviewed run or captures changed");
    return review;
}

if(process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
{
    const [directory, note, ...selected] = process.argv.slice(2);
    if(directory === "--verify") console.log(JSON.stringify(verify_dxvk_scene_review(note), null, 2));
    else
    {
        assert.ok(directory && note?.trim(), "Usage: node dxvk_scene_review.mjs OUTPUT 'observed scene details' FRAME FRAME [...]");
        const review = { reviewedAt: new Date().toISOString(), ...captured_evidence(directory, selected), note: note.trim() };
        const file = path.join(directory, "scene-review.json");
        fs.writeFileSync(file, JSON.stringify(review, null, 2) + "\n", { flag: "wx" });
        console.log(file);
    }
}
