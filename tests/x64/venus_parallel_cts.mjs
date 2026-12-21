import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mustpass_media, valid_required_manifest, verify_fractions } from "./venus_full_cts.mjs";

const count = Number(process.argv[2]);
assert.ok(Number.isInteger(count) && count >= 2 && count <= 16, "usage: node tests/x64/venus_parallel_cts.mjs <2..16>");
// Keep official fraction IDs independent of the number of concurrent
// guests. This bounds each Chrome session without oversubscribing Metal.
const jobs = Number(process.argv[3] ?? count);
assert.ok(Number.isInteger(jobs) && jobs >= 1 && jobs <= count, "invalid concurrent guest count");
const out = path.resolve(process.env.GPU_OUT || "build/venus-p3/full-parallel");
fs.mkdirSync(out, { recursive: true });
const dirs = Array.from({ length: count }, (_, i) => path.join(out, "fraction-" + i));
const summary = path.join(out, "full.json");
const resume = process.env.GPU_VENUS_CTS_RESUME === "1";
const archived = [];
if(resume)
{
    const previous = JSON.parse(fs.readFileSync(summary));
    assert.equal(previous.fractions, count, "cannot change the official fraction count when resuming");
    archived.push(...previous.archived || []);
}
else assert.ok(!fs.existsSync(summary), "select a fresh GPU_OUT or resume an interrupted run");
const save = result => {
    fs.writeFileSync(summary + ".tmp", JSON.stringify({ ...result, archived }, null, 2) + "\n");
    fs.renameSync(summary + ".tmp", summary);
};
save({ status: "running", fractions: count });
let stopped = false;
const workers = new Set();
for(const signal of ["SIGINT", "SIGTERM"])
    process.once(signal, () => { stopped = true; for(const worker of workers) worker.kill(signal); });
try
{
    // All fractions read the identical pinned master list. Build a fresh
    // image once per launch. Only the text lists need per-worker links.
    let media;
    if(process.env.GPU_VENUS_CTS_TAR)
    {
        media = fs.mkdtempSync(path.join(out, "mustpass-media-"));
        mustpass_media(process.env.GPU_VENUS_CTS_SOURCE_TAR ||
            path.join(path.dirname(process.env.GPU_VENUS_CTS_TAR), "source.tar.gz"), media);
    }
    const run = (dir, i) => new Promise((resolve, reject) => {
        fs.mkdirSync(dir, { recursive: true });
        const log = fs.openSync(path.join(dir, "guest-run.log"), "w");
        const env = { ...process.env, GPU_OUT: dir, GPU_VENUS_CTS_SUITE: "full", GPU_VENUS_CTS_FRACTION: [i, count].join(",") };
        if(media) env.GPU_VENUS_CTS_SHARED_MEDIA = path.basename(media);
        let worker;
        try
        {
            worker = spawn(process.execPath, [fileURLToPath(new URL("linux_gpu.mjs", import.meta.url))],
                { env, stdio: ["ignore", log, log] });
        }
        finally { fs.closeSync(log); }
        workers.add(worker);
        worker.on("error", reject);
        worker.on("close", (code, signal) => {
            workers.delete(worker);
            if(code === 0) resolve();
            else reject(new Error("fraction " + i + " exited " + (signal || code) + ", see " + dir));
        });
    });
    let next = 0;
    const failures = [];
    await Promise.all(Array.from({ length: jobs }, async () => {
        while(!stopped && next < dirs.length)
        {
            const index = next++;
            const dir = dirs[index];
            try
            {
                if(resume && fs.existsSync(dir))
                {
                    const file = path.join(dir, "baseline.json");
                    const baseline = fs.existsSync(file) && JSON.parse(fs.readFileSync(file));
                    // The final merge still checks the exact device, runtime,
                    // media, case coverage and per-fraction snapshot.
                    if(baseline?.status === "passed" && baseline.fullCTS?.fractionComplete &&
                        valid_required_manifest(dir, baseline.fullCTS)) continue;
                    const prior = path.basename(dir) + "-interrupted-" + Date.now();
                    fs.renameSync(dir, path.join(out, prior));
                    archived.push(prior);
                    save({ status: "running", fractions: count });
                }
                await run(dir, index);
            }
            catch(error) { failures.push(error.message); }
        }
    }));
    if(stopped) throw new Error("CTS interrupted");
    if(failures.length) throw new Error(failures.join("\n"));
    save({ status: "passed", fractions: count, ...verify_fractions(dirs, out) });
}
catch(error)
{
    save({ status: "failed", fractions: count, error: error.message });
    throw error;
}
