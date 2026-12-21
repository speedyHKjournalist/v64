// Run a recorded GPU configuration and keep all readbacks for inspection.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [backend, selected] = process.argv.slice(2);
assert.ok(["metal", "swiftshader"].includes(backend) && process.argv.length <= 4,
    "Usage: node tests/acceptance/venus/p1.mjs metal|swiftshader [case ID]");
const baseline = JSON.parse(fs.readFileSync(new URL("./p1-feasibility.json", import.meta.url)));
const { prototype, serialProbe } = JSON.parse(fs.readFileSync(new URL("./p1-device-scope.json", import.meta.url)));
const review = JSON.parse(fs.readFileSync(new URL("./p1-review.json", import.meta.url)));
const expected = { ...baseline.runs[backend].cases, [prototype.id]: prototype.mode, [serialProbe.id]: serialProbe.mode,
    ...review.caseOverrides };
if(selected) assert.ok(Object.hasOwn(expected, selected), "Unknown P1 case: " + selected);

const root = fileURLToPath(new URL("../../../", import.meta.url));
const query = new URLSearchParams({ adapter: backend });
if(selected) query.set("case", selected);
const run = spawnSync(process.execPath, ["tests/glbridge/gl_multipass_browser_runner.js",
    "venus_p1_browser_test.html?" + query], {
    cwd: root, env: { ...process.env, GL_SWIFTSHADER: backend === "swiftshader" ? "1" : "0" },
    encoding: "utf8", maxBuffer: 8 << 20,
});
if(run.error) throw run.error;
if(run.status !== 0) {
    process.stderr.write(run.stdout + run.stderr);
    process.exit(run.status ?? 1);
}
const { status, details } = JSON.parse(run.stdout.trim().split("\n").at(-1));
assert.equal(status, "PASS");
assert.match(details, /^PASS /);
const report = JSON.parse(details.slice(5));
const directory = path.join(root, "build/venus-p1");
fs.mkdirSync(directory, { recursive: true });
const output = path.join(directory, [backend, selected, "json"].filter(Boolean).join("."));
fs.writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
console.log(path.relative(root, output));
const observed = Object.fromEntries(Object.entries(report.cases).map(([id, value]) => [id, value.mode]));
assert.deepEqual(observed, selected ? { [selected]: expected[selected] } : expected,
    "P1 classifications changed. Inspect GPU evidence and review the recorded baseline.");
for(const [id, mode] of Object.entries(observed)) console.log(mode.padEnd(8), id);
