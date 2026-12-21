// Only select the guest/renderer pair exercised by the complete Linux master.
// The runner hashes the boot media, RAM size, BIOS, emulator and device sources
// with the same runtime_fingerprint as the parallel CTS supervisor.
import { createHash } from "node:crypto";

export const qualified = Object.freeze({
    runtime: "6025156dd29d128b4890458d03f664c61db4309857ca38cd6eb0667b2eedd426",
    icd: "8e6f500cca6bb13ee60dbae0f6e61ac4ac56358c7c58004d00edde313ae9dc9b",
    renderer: "d841ace67495c1cdc9c7f78758752c29db9b5277520524a460df7f867091eb40",
    configuration: "6e51f3707a04beb9d59361034e7280833826f214469078bb99c94634f2786644",
});

export function renderer_identity(assets, webgpu)
{
    if(!assets || !webgpu || webgpu.requestedSwiftShader ||
        webgpu.adapter?.isFallbackAdapter !== false || !Array.isArray(webgpu.features)) return null;
    const { adapter, version, features, limits } = webgpu;
    return createHash("sha256").update(JSON.stringify([assets, adapter, version, [...features].sort(), limits])).digest("hex");
}

export function qualified_api({ runtime, icd, renderer })
{
    return runtime === qualified.runtime && icd === qualified.icd && renderer === qualified.renderer ? "1.4" : "1.1";
}
