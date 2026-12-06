// P1 representation for single-mip, unfiltered integer 2D array accesses.
// Tile several logical layers within each physical array slice. The physical
// dimensions, mip count and format are part of the representation's domain.
function tiledLayout(width, height, layers, limits)
{
    const perSlice = Math.ceil(layers / limits.maxTextureArrayLayers);
    const columns = Math.min(perSlice, Math.floor(limits.maxTextureDimension2D / width));
    if(!columns) return null;
    const rows = Math.ceil(perSlice / columns);
    if(rows * height > limits.maxTextureDimension2D) return null;
    return { columns, perSlice, extent: [columns * width, rows * height, Math.ceil(layers / perSlice)] };
}

export async function tiledArrayViews({ device, check, readBytes })
{
    const viewCount = 16, width = 3, height = 2, layers = 2048;
    // Exercise the 256-layer configuration even on an adapter offering 2048.
    const limits = { maxTextureArrayLayers: 256, maxTextureDimension2D: device.limits.maxTextureDimension2D };
    const layout = tiledLayout(width, height, layers, limits);
    check(layout && device.limits.maxSampledTexturesPerShaderStage >= viewCount, "missing WebGPU limits");
    check(tiledLayout(limits.maxTextureDimension2D, limits.maxTextureDimension2D, layers, limits) === null,
        "an oversized tiled image must be rejected");
    const texture = () => device.createTexture({ size: layout.extent, format: "r32uint",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    const images = Array.from({ length: viewCount }, texture);
    const indices = [0, 1, 7, 8, 254, 255, 256, 257, 2046, 2047];
    const n = viewCount * indices.length;
    const inputs = new Uint32Array(n * 4);
    const input = device.createBuffer({ size: inputs.byteLength, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.STORAGE });
    const output = device.createBuffer({ size: n * 4, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.STORAGE });
    const baseColor = (view, layer, x, y) => (view + 1) * 1000000 + layer * 6 + y * width + x;
    const upload = (view, layer, bias) => {
        const tile = layer % layout.perSlice;
        const origin = [tile % layout.columns * width, Math.floor(tile / layout.columns) * height, Math.floor(layer / layout.perSlice)];
        const bytes = Uint32Array.from({ length: width * height }, (_, i) => baseColor(view, layer, i % width, Math.floor(i / width)) + bias);
        device.queue.writeTexture({ texture: images[view], origin }, bytes, { bytesPerRow: 4 * width }, [width, height, 1]);
    };
    try
    {
        for(let view = 0; view < viewCount; view++) for(const layer of indices) upload(view, layer, 0);
        const bindings = images.map((_, i) => `@group(0) @binding(${i}) var t${i}: texture_2d_array<u32>;`).join("\n");
        const branches = images.map((_, i) => `case ${i}u: { result[id.x] = textureLoad(t${i}, xy, slice, 0).r; }`).join("\n");
        const shader = device.createShaderModule({ code: `
            ${bindings}
            @group(0) @binding(16) var<storage, read> requests: array<vec4u>;
            @group(0) @binding(17) var<storage, read_write> result: array<u32>;
            @compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3u) {
                let q = requests[id.x];
                let layer = q.y + q.z;
                let tile = layer % ${layout.perSlice}u;
                let xy = vec2u((tile % ${layout.columns}u) * ${width}u + q.w % ${width}u,
                               (tile / ${layout.columns}u) * ${height}u + q.w / ${width}u);
                let slice = layer / ${layout.perSlice}u;
                switch q.x { ${branches} default: {} }
            }` });
        const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: shader, entryPoint: "main" } });
        const changedView = 14, changedLayer = 256, bias = 99999;
        for(let pass = 0; pass < 2; pass++)
        {
            if(pass) upload(changedView, changedLayer, bias);
            const order = images.map((_, i) => pass ? (i + 5) % viewCount : i);
            const entries = order.map((physical, binding) => ({ binding, resource: images[physical].createView({ dimension: "2d-array" }) }));
            entries.push({ binding: 16, resource: { buffer: input } }, { binding: 17, resource: { buffer: output } });
            const expected = new Uint32Array(n);
            for(let j = 0; j < n; j++)
            {
                const binding = (j % viewCount * 3) % viewCount, physical = order[binding];
                const layer = indices[Math.floor(j / viewCount)], base = layer >= 255 && j % 2 ? 255 : 0;
                const pixel = (j + pass) % (width * height);
                inputs.set([binding, base, layer - base, pixel], j * 4);
                expected[j] = baseColor(physical, layer, pixel % width, Math.floor(pixel / width)) +
                    (pass && physical === changedView && layer === changedLayer ? bias : 0);
            }
            device.queue.writeBuffer(input, 0, inputs);
            const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries });
            const encoder = device.createCommandEncoder(), compute = encoder.beginComputePass();
            compute.setPipeline(pipeline);
            compute.setBindGroup(0, group);
            compute.dispatchWorkgroups(n);
            compute.end();
            device.queue.submit([encoder.finish()]);
            const read = await readBytes(device, output, expected.byteLength);
            check(new Uint32Array(read.buffer).every((v,i) => v === expected[i]), "tiled array view readback, pass " + pass);
        }
        return { mode: "emulated", evidence: { logicalViews: viewCount, logicalLayers: layers,
            physicalTextureBindings: viewCount, physicalExtent: layout.extent, validatedTexels: 2 * n,
            scope: "Single-mip R32_UINT texel fetch, 16 full arrays, view-relative runtime layers, descriptor rebind and image update. Oversized tilings are rejected." } };
    }
    finally { input.destroy(); output.destroy(); images.forEach(image => image.destroy()); }
}
