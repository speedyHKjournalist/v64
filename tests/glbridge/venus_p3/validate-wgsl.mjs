import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Exercise the same WASM ABI as VXExecutor and validate the final source,
// including WGSL generated after Naga's intermediate representation check.
export async function validator(t)
{
    const wasm = fs.readFileSync(new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url));
    const naga = (await WebAssembly.instantiate(wasm)).instance.exports;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "venus-bits-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return (bytes, flags = 0, capture = false, slots = null, wraps = null) => {
        const input = naga.vx_alloc(bytes.length);
        new Uint8Array(naga.memory.buffer, input, bytes.length).set(bytes);
        let out;
        if(capture)
        {
            const words = [0xa0000002, ...Array.isArray(capture) ? capture : [0, 0], flags];
            const config = naga.vx_alloc(words.length * 4);
            new Uint32Array(naga.memory.buffer, config, words.length).set(words);
            out = naga.vx_translate_xfb(input, bytes.length, 1, 998, 0, 0, config, words.length);
            naga.vx_free(config, words.length * 4);
        }
        else if(slots)
        {
            const config = naga.vx_alloc(slots.length * 4);
            new Uint32Array(naga.memory.buffer, config, slots.length).set(slots);
            out = naga.vx_translate_mapped(input, bytes.length, 1, 998, flags, 0, 0, 0, 0, 2, config, slots.length / 4);
            naga.vx_free(config, slots.length * 4);
        }
        else if(wraps)
        {
            const config = naga.vx_alloc(wraps.length * 4);
            new Uint32Array(naga.memory.buffer, config, wraps.length).set(wraps);
            out = naga.vx_translate(input, bytes.length, 1, 998, flags, 0, 0, config, wraps.length / 2);
            naga.vx_free(config, wraps.length * 4);
        }
        else out = naga.vx_translate(input, bytes.length, 1, 998, flags);
        naga.vx_free(input, bytes.length);
        const length = new DataView(naga.memory.buffer).getUint32(out, true);
        const result = JSON.parse(new TextDecoder().decode(new Uint8Array(naga.memory.buffer, out + 4, length)));
        naga.vx_free(out, length + 4);
        assert.ok(result.wgsl, result.error);
        const file = path.join(dir, "shader.wgsl");
        fs.writeFileSync(file, result.wgsl);
        execFileSync(process.env.NAGA || "naga", [file]);
        return result;
    };
}
