import "../../../src/browser/glbridge/vx/vx_executor.js";

async function gpuTimestamps({ device, readBytes, check })
{
    check(device.features.has("timestamp-query"), "WebGPU timestamp-query is unavailable");
    const vx = new globalThis.V86VXExecutor.VXExecutor({ device });
    try
    {
        vx.createMemory(1, 32);
        const texture = device.createTexture({ size: [4, 4], format: "rgba8unorm", usage: GPUTextureUsage.RENDER_ATTACHMENT });
        try
        {
            device.pushErrorScope("validation");
            vx.writeTimestamp([1, 0, 1]);
            vx.pass = vx.encoder().beginRenderPass({ colorAttachments: [{
                view: texture.createView(), loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 1],
            }] });
            vx.writeTimestamp([1, 1, 1]);
            check(vx.stats.timestampWrites === 1, "the active render pass must remain open");
            vx.endPass();
            vx.writeTimestamp([1, 2, 2]);
            vx.flushEncoder();
            const error = await device.popErrorScope();
            check(!error, error?.message);
            const bytes = await readBytes(device, vx.memory(1).buffer, 32);
            const ticks = new BigUint64Array(bytes.buffer);
            check(ticks[0] > 0n && ticks[0] <= ticks[1] && ticks[1] <= ticks[2] && ticks[2] === ticks[3],
                "GPU timestamps did not resolve in order: " + ticks.join());
            // Cross the query-set capacity and reuse slots across submissions.
            const count = 72;
            vx.createMemory(2, count * 8);
            for(let i = 0; i < count; i++)
            {
                vx.writeTimestamp([2, i, 1]);
                if(i % 8 === 7) vx.flushEncoder();
            }
            const reused = new BigUint64Array((await readBytes(device, vx.memory(2).buffer, count * 8)).buffer);
            const failed = reused.findIndex((tick, i) => tick === 0n || (i && tick < reused[i - 1]));
            check(failed === -1, "invalid timestamp at slot " + failed + ": " + reused.slice(Math.max(0, failed - 2), failed + 3).join());
            return { mode: "native", evidence: { timestampWrites: vx.stats.timestampWrites, nonzero: true, ordered: true, reused: count } };
        }
        finally { texture.destroy(); }
    }
    finally { vx.reset(); }
}

export const cases = { "p3.gpu-timestamps": gpuTimestamps };
