import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import "../../../src/browser/glbridge/vx/precise_occlusion.js";

test("D24 bias uses the existing fragment position and preserves color, discard and explicit depth", t => {
    const { appendFragmentOutput } = globalThis.V86VXPreciseOcclusion;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "venus-d24-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "bias.wgsl");
    const bias = { depthBias: 4194304, depthBiasSlopeScale: 2, depthBiasClamp: -0.5 };
    for(const source of [
        "@fragment fn fs() {}",
        "@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f { if (p.x < 1.0) { discard; } return p; }",
    ]) {
        const code = appendFragmentOutput(source, "fs", Infinity, bias);
        assert.equal(code.match(/@builtin\(position\)/g).length, 1);
        assert.match(code, /@builtin\(frag_depth\)/);
        assert.ok(code.includes(String(bias.depthBias / 0xffffff)));
        assert.match(code, /dpdx\(/);
        assert.equal(appendFragmentOutput(code, "fs", Infinity, bias), code);
        fs.writeFileSync(file, appendFragmentOutput(code, "fs", 1));
        execFileSync(process.env.NAGA || "naga", [file]);
    }
});
