import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import "../../../src/browser/glbridge/vx/lines.js";
import executor from "../../../src/browser/glbridge/vx/vx_executor.js";

test("Bresenham list and strip shaders with clipping and depth clamp", t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "venus-lines-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "lines.wgsl");
    const varyings = [{ location: 0, width: 4, mode: 2, kind: "f" }, { location: 1, width: 1, mode: 3, kind: "u" }];
    for(const strip of [false, true]) for(const clamp of [false, true])
    {
        const wgsl = globalThis.V86VXLines.lineShader(3, 16, varyings, strip, true, clamp);
        assert.ok(wgsl.includes("i < " + (clamp ? 4 : 6) + "u"));
        assert.equal(wgsl.includes("clamp(depth,"), clamp);
        fs.writeFileSync(file, wgsl);
        execFileSync(process.env.NAGA || "naga", [file]);
    }
});

test("ordered line commands use signed base vertices and skip zero-count draws", async () => {
    const commands = Uint32Array.of(4, 2, 0, -2, 3, 0, 0, 1, 4, 0, 0, 0, 3, 1, 7, 4, 2);
    const draws = [];
    const vx = Object.assign(Object.create(executor.VXExecutor.prototype), {
        state: { graphics: { geometry: { bresenhamLine: true } }, xfb: {} },
        pass: {}, stats: {}, canSplitDescriptorPass: () => true,
        memory: () => ({ size: commands.byteLength }),
        readOrderedDrawBytes: (_, offset, length) => commands.buffer.slice(offset, offset + length),
        draw: (args, kind) => draws.push([args, kind]),
    });
    const draw = executor.VXExecutor.prototype.draw.bind(vx);
    await draw([1, 0, 0, 3, 24, 1], 2);
    assert.deepEqual(draws, [[[4, 2, 0, -2, 3], 1], [[3, 1, 7, 4, 2], 1]]);
    assert.equal(vx.stats.bresenhamIndirectCommands, 3);
    await assert.rejects(draw([1, 0, 0, 3, 28, 1], 2), /command range/);
});
