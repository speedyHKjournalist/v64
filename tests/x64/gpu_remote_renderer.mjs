// A real GPU for a guest running in node: the display adapter's 3D renderer
// (src/browser/glbridge/svga_renderer.js) in a headless Chrome with WebGPU,
// connected to the device by a WebSocket. The node harnesses keep their
// automation (screenshots of the device's own picture, keys, overlays) and
// the guest's 3D is drawn by the same code a page runs.
//
//   const remote = await create_remote_renderer();
//   new V86({ ..., graphics_adapter_test: { level: "vgpu9", renderer: remote.renderer } });
//
// GL_CHROME selects the browser. Frames on the socket: a type byte, then
//   1 submit: seq (u32), the batch      2 reset      7 submit of a GX batch
//   3 write: offset (u32), the bytes    4 done: seq (u32)
//   5 lost: the reason (UTF-8)          6 ready: optional Vulkan profile capability bits (little-endian)
//   8 log: a line of the renderer's     9 submit of a VX batch (Venus)
//   10 caps: presentation/BC flags      11 hello: ask for renderer capabilities
//   12 webgpu_info: actual executor adapter and device properties (JSON)

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createHash as create_hash } from "node:crypto";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TYPES = { submit: 1, reset: 2, write: 3, done: 4, lost: 5, ready: 6, submit_gx: 7, log: 8, submit_vx: 9, caps: 10, hello: 11, webgpu_info: 12, serial_dispatches: 13, helper_query_draws: 14, timestamp_writes: 15, ordered_indirect: 16, ordered_draws: 17, ordered_colors: 18 };

/** One binary WebSocket frame, server to client (not masked) */
function frame(payload)
{
    const length = payload.length;
    const header = length < 126 ? Buffer.from([0x82, length]) :
        length < 65536 ? Buffer.from([0x82, 126, length >> 8, length & 0xFF]) :
        Buffer.concat([Buffer.from([0x82, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(length)); return b; })()]);
    return Buffer.concat([header, payload]);
}

// XOR complete aligned words with the rotated wire mask. The prefix/tail
// retain byte semantics, including unaligned Buffer views and tiny messages.
export function unmask_frame(payload, mask)
{
    let at=0;
    if(payload.length<16)
    {
        for(;at<payload.length;at++)payload[at]^=mask[at&3];
        return;
    }
    while((payload.byteOffset+at)&3) {payload[at]^=mask[at&3];at++;}
    const rotated=Uint8Array.of(mask[at&3],mask[(at+1)&3],mask[(at+2)&3],mask[(at+3)&3]);
    const key=new Uint32Array(rotated.buffer)[0];
    const words=new Uint32Array(payload.buffer,payload.byteOffset+at,Math.floor((payload.length-at)/4));
    for(let i=0;i<words.length;i++)words[i]^=key;
    at+=words.length*4;
    for(;at<payload.length;at++)payload[at]^=mask[at&3];
}

/**
 * The messages in what the client sent so far (masked frames, maybe
 * fragmented); keeps what is incomplete
 */
export function frame_reader(on_message)
{
    let pending = Buffer.alloc(65536), start = 0, end = 0, fragments = [];
    return chunk => {
        // Readbacks arrive in many socket chunks. Recopying the entire
        // incomplete frame on each chunk makes a large image quadratic.
        const used=end-start;
        if(pending.length-end<chunk.length)
        {
            if(pending.length>=used+chunk.length)pending.copy(pending,0,start,end);
            else
            {
                const next=Buffer.allocUnsafe(Math.max(pending.length*2,used+chunk.length));
                pending.copy(next,0,start,end);pending=next;
            }
            start=0;end=used;
        }
        chunk.copy(pending,end);end+=chunk.length;
        for(;;)
        {
            const available=end-start;
            if(available < 2) return;
            const fin = pending[start] & 0x80, opcode = pending[start] & 0xF, masked = pending[start+1] & 0x80;
            let length = pending[start+1] & 0x7F, at = start+2;
            if(length === 126) { if(available < 4) return; length = pending.readUInt16BE(start+2); at = start+4; }
            else if(length === 127) { if(available < 10) return; length = Number(pending.readBigUInt64BE(start+2)); at = start+10; }
            const mask = masked ? pending.subarray(at, at + 4) : null;
            if(masked) at += 4;
            if(end < at + length) return;
            const payload = Buffer.from(pending.subarray(at, at + length));
            if(mask) unmask_frame(payload,mask);
            start=at+length;
            if(start===end)start=end=0;
            if(opcode === 8) { on_message(null); return; }
            if(opcode === 0 || opcode === 1 || opcode === 2)
            {
                fragments.push(payload);
                if(fin)
                {
                    const message=fragments.length===1?fragments[0]:Buffer.concat(fragments);
                    fragments=[];on_message(message);
                }
            }
        }
    };
}

/**
 * @param {{timeout: (number|undefined), shader_dir: (string|undefined), maintenance4: (boolean|undefined), depth_clamp: (boolean|undefined), bc_textures: (boolean|undefined), precise_occlusion: (boolean|undefined), helper_query: (boolean|undefined)}=} options
 * @return {!Promise<{renderer: !Object, close: function(), stats: !Object}>}
 */
export async function create_remote_renderer(options = {})
{
    let socket = null, to_device = null, ready_resolve, ready_reject, closing = false;
    const ready = new Promise((resolve, reject) => { ready_resolve = resolve; ready_reject = reject; });
    const stats = { batches: 0, bytes: 0, writes: 0, drawErrors: 0 };
    const lost = reason => {
        if(closing || stats.lost) return;
        stats.lost = { reason, at: new Date().toISOString(), batches: stats.batches };
        ready_reject(new Error(reason));
        if(options.on_log) options.on_log("[webgpu-host] GPUDevice lost: " + reason);
        if(to_device) to_device({ type: "lost", reason });
    };
    let webgpu = null;
    const executable = process.env.GL_CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const software = process.env.GL_SWIFTSHADER === "1";
    const version = options.webgpu_info ? spawnSync(executable, ["--version"], { encoding: "utf8" }).stdout?.trim() : undefined;
    if(options.webgpu_info) stats.vxBatches = 0;

    // A lengthy CTS run can request the translator well after loading the
    // renderer script. Serve both from the same captured build throughout.
    const assets = new Map();
    if(options.pin_venus_build)
    {
        // Keep diagnostic builds separate from a running mustpass campaign.
        const build = path.resolve(root, process.env.GPU_VENUS_BUILD_DIR || "build/glbridge");
        const manifest = JSON.parse(fs.readFileSync(path.join(build, "manifest.json"), "utf8"));
        stats.rendererSha256 = {};
        for(const name of ["libv86-webgpu.js", "vx_naga.wasm"])
        {
            const file = path.join(root, "build/glbridge", name);
            const data = fs.readFileSync(path.join(build, name));
            const digest = create_hash("sha256").update(data).digest("hex");
            if(manifest.venusSha256?.[name] !== digest)
                throw new Error("Venus renderer build is incomplete or changed during startup: " + name);
            assets.set(file, data);
            stats.rendererSha256[name] = digest;
        }
    }

    const server = http.createServer((req, res) => {
        if(new URL(req.url,"http://localhost").pathname==="/favicon.ico") {res.writeHead(204).end();return;}
        const file = path.resolve(root, "." + new URL(req.url, "http://localhost").pathname);
        if(!file.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
        const send = (error, data) => {
            if(error) { res.writeHead(404).end(); return; }
            res.setHeader("Content-Type", /\.(js|mjs)$/.test(file) ? "text/javascript" : file.endsWith(".wasm") ? "application/wasm" : "text/html");
            res.end(data);
        };
        if(assets.has(file)) send(null, assets.get(file));
        else fs.readFile(file, send);
    });
    server.on("upgrade", (req, connection) => {
        const accept = create_hash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
        connection.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
        connection.setNoDelay(true);
        socket = connection;
        connection.on("data", frame_reader(message => {
            if(!message) return;
            const type = message[0];
            if(type === TYPES.ready) { ready_resolve((message[1] || 0) | (message[2] || 0) << 8); return; }
            if(type === TYPES.timestamp_writes && message.length === 5)
            {
                stats.timestampWrites = (stats.timestampWrites || 0) + message.readUInt32LE(1);
                return;
            }
            if(type === TYPES.ordered_colors && message.length === 5)
            {
                stats.orderedColorDraws = (stats.orderedColorDraws || 0) + message.readUInt32LE(1);
                return;
            }
            if(type === TYPES.ordered_draws && message.length === 5)
            {
                stats.stageOrderedDraws = (stats.stageOrderedDraws || 0) + message.readUInt32LE(1);
                return;
            }
            if(type === TYPES.ordered_indirect && message.length === 5)
            {
                stats.stageOrderedIndirectCommands = (stats.stageOrderedIndirectCommands || 0) + message.readUInt32LE(1);
                return;
            }
            if(type === TYPES.log)
            {
                const line = message.subarray(1).toString();
                if(/^\[vx\] VX op (?:31|32|33) failed:/.test(line)) stats.drawErrors++;
                if(options.on_log) options.on_log(line);
                else console.log("renderer: " + line);
                return;
            }
            if(type === TYPES.serial_dispatches && options.serial_compute && message.length === 5)
            {
                stats.serialDispatches = (stats.serialDispatches || 0) + message.readUInt32LE(1);
                return;
            }
            if(type === TYPES.helper_query_draws && options.helper_query && message.length === 5)
            {
                stats.helperQueryDraws = (stats.helperQueryDraws || 0) + message.readUInt32LE(1);
                return;
            }
            if(type === TYPES.webgpu_info && options.webgpu_info)
            {
                webgpu = { ...JSON.parse(message.subarray(1).toString()), version, requestedSwiftShader: software };
                return;
            }
            if(type === TYPES.lost) return lost(message.subarray(1).toString());
            if(!to_device) return;
            if(type === TYPES.write)
            {
                stats.writes++;
                to_device({ "type": "write", "offset": message.readUInt32LE(1), "bytes": new Uint8Array(message.subarray(5)) });
            }
            else if(type === TYPES.done) to_device({ "type": "done", "seq": message.readUInt32LE(1) });
            else if(type === TYPES.caps && message.length>=5) {
                const flags=message.readUInt32LE(1);
                to_device({ "type":"caps", "present":!!(flags&1), "textureCompressionBC":!!(flags&2) });
            }
        }));
        connection.on("error", error => lost("GPU renderer connection error: " + error.message));
        connection.on("close", () => lost("GPU renderer connection closed"));
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "v86-gpu-renderer-"));
    const browser = spawn(executable, [
        "--headless=new", "--enable-unsafe-webgpu", "--no-first-run", "--no-default-browser-check",
        "--disable-background-networking", "--disable-renderer-backgrounding", "--disable-background-timer-throttling",
        `--user-data-dir=${profile}`,
        ...(software ? ["--use-webgpu-adapter=swiftshader", "--use-gpu-in-tests"] : []),
        ...(options.webgpu_info ? ["--enable-webgpu-developer-features"] : []),
        `http://127.0.0.1:${port}/tests/glbridge/${options.page || "svga_remote_renderer.html"}?ws=ws://127.0.0.1:${port}/renderer` +
            (options.webgpu_info ? "&webgpu_info=1" : "") + (options.serial_compute ? "&serial_compute=1" : "") +
            (options.maintenance4 ? "&maintenance4=1" : "") + (options.depth_clamp ? "&depth_clamp=1" : "") +
            (options.native_array_layers ? "&native_array_layers=1" : "") +
            (options.indirect_first_instance ? "&indirect_first_instance=1" : "") +
            (options.gpu_timestamps ? "&gpu_timestamps=1" : "") +
            (options.bc_textures ? "&bc_textures=1" : "") + (options.bc_native ? "&bc_native=1" : "") +
            (options.precise_occlusion ? "&precise_occlusion=1" : "") +
            (options.helper_query ? "&helper_query=1" : "") + (options.clip_distances ? "&clip_distances=1" : ""),
    ], { stdio: ["ignore", "ignore", "pipe"] });
    // A harness stopped by a signal skips close(); Chrome would outlive it
    const kill_browser = () => browser.kill("SIGKILL");
    process.on("exit", kill_browser);
    for(const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]])
    {
        if(!process.listenerCount(signal)) process.once(signal, () => process.exit(code));
    }
    let stderr = "";
    browser.stderr.on("data", data => { stderr = (stderr + data).slice(-4000); });
    browser.on("error", error => ready_reject(error));
    browser.on("exit", (code, signal) => {
        if(!closing) stats.browserExit = { code, signal, stderr };
        lost("Chrome exited (" + (signal || code) + "): " + stderr);
    });
    const timer = setTimeout(() => ready_reject(new Error("the renderer page did not come up\n" + stderr)), options.timeout || 30000);
    try
    {
        const features = await ready;
        if(options.maintenance4 && !(features & 1))
            throw new Error("The WebGPU device needs a 1 GiB buffer limit for Venus maintenance4");
        if(options.native_array_layers && !(features & 32))
            throw new Error("The WebGPU device needs 2048 native texture array layers");
        if(options.indirect_first_instance && !(features & 64))
            throw new Error("The WebGPU device needs indirect-first-instance");
        if(options.software_half && features & 128)
            throw new Error("Software half diagnostics require a GPUDevice without shader-f16");
        if(options.float16 && !(features & 128))
            throw new Error("The WebGPU device needs shader-f16 for the Venus native f16 experiment");
        if(options.gpu_timestamps && !(features & 256))
            throw new Error("The WebGPU device needs timestamp-query for the Venus GPU timestamp experiment");
        if(options.depth_clamp && !(features & 2))
            throw new Error("The WebGPU device needs depth-clip-control for Venus depth clamp");
        if(options.bc_textures && !(features & 4))
            throw new Error("The WebGPU device needs texture-compression-bc for the Venus BC experiment");
        if(options.bc_native && !(features & 16))
            throw new Error("The Venus full BC profile needs native 2D/3D BC, unaligned compressed textures and component swizzle");
        if(options.clip_distances && !(features & 8))
            throw new Error("The WebGPU device needs clip-distances for the Venus clipping experiment");
    }
    catch(error)
    {
        closing = true;
        socket && socket.destroy();
        kill_browser();process.off("exit", kill_browser);server.close();
        await new Promise((resolve, reject) => setTimeout(() => fs.rm(profile, {recursive:true,force:true,maxRetries:5}, error => error ? reject(error) : resolve()), 2000));
        throw error;
    }
    finally
    {
        clearTimeout(timer);
    }

    // options.shader_dir: Venus's shaders (VX SHADER_CREATE: SPIR-V, by
    // content) and pipelines (PIPELINE_CREATE, with their shaders' files)
    // written there, a corpus for VX's translation (vx/naga)
    const shader_files = new Map();
    const dump_vx = bytes => {
        const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 2);
        if(words[0] !== 0x30315856) return;
        for(let at = 4, end = Math.min(words[2], words.length); at + 2 <= end;)
        {
            const op = words[at], n = words[at + 1], body = words.subarray(at + 2, at + 2 + n);
            at += 2 + n;
            if(op === 18)
            {
                const spirv = Buffer.from(body.buffer, body.byteOffset + 8, body[1]);
                const name = create_hash("sha1").update(spirv).digest("hex").slice(0, 16) + ".spv";
                shader_files.set(body[0], name);
                if(!fs.existsSync(options.shader_dir + "/" + name)) fs.writeFileSync(options.shader_dir + "/" + name, spirv);
            }
            else if(op === 19)
            {
                let text = Buffer.from(body.buffer, body.byteOffset + 4, (n - 1) * 4).toString("utf8").replace(/\0+$/, "");
                try
                {
                    const desc = JSON.parse(text);
                    for(const stage of desc["stages"] || []) stage["file"] = shader_files.get(stage["shader"]);
                    fs.appendFileSync(options.shader_dir + "/pipelines.jsonl", JSON.stringify(desc) + "\n");
                }
                catch(e) {}
            }
        }
    };
    if(options.shader_dir) fs.mkdirSync(options.shader_dir, { recursive: true });
    const renderer = {
        "post": message => {
            if(!socket) return;
            if(message["type"] === "submit")
            {
                const bytes = message["bytes"], head = Buffer.alloc(5);
                if(options.shader_dir && message["stream"] === "vx") dump_vx(bytes);
                head[0] = message["stream"] === "gx" ? TYPES.submit_gx : message["stream"] === "vx" ? TYPES.submit_vx : TYPES.submit;
                head.writeUInt32LE(message["seq"], 1);
                stats.batches++;
                if(options.webgpu_info && message["stream"] === "vx") stats.vxBatches++;
                stats.bytes += bytes.length;
                socket.write(frame(Buffer.concat([head, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)])));
            }
            else if(message["type"] === "reset")
            {
                socket.write(frame(Buffer.from([TYPES.reset])));
            }
            else if(message["type"] === "hello") socket.write(frame(Buffer.from([TYPES.hello])));
        },
        "listen": handler => { to_device = handler; },
    };
    return {
        renderer,
        stats,
        get webgpu() { return webgpu; },
        close: () => {
            closing = true;
            socket && socket.destroy();
            browser.kill();
            process.off("exit", kill_browser);
            server.close();
            // Await this promise in a failing harness: an uncaught exception
            // exits even with referenced timers and would leave the profile.
            return new Promise((resolve, reject) => setTimeout(() => fs.rm(profile,
                {recursive:true,force:true,maxRetries:5}, error => error ? reject(error) : resolve()), 1000));
        },
    };
}
