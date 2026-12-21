import { hostImageCopy, venusHostImageCopy } from "./host-image-copy.mjs";

const FULLSCREEN = `
    @vertex fn vs(@builtin(vertex_index) vertex: u32) -> @builtin(position) vec4f {
        let positions = array(vec2f(-1, 1), vec2f(3, 1), vec2f(-1, -3));
        return vec4f(positions[vertex], 0, 1);
    }`;

function colorTarget(device, width, height, extraUsage = 0)
{
    return device.createTexture({
        size: [width, height], format: "rgba8uint",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | extraUsage,
    });
}

function renderPipeline(device, code, targetCount = 1, topology = "triangle-list", multisample)
{
    const module = device.createShaderModule({ code });
    return device.createRenderPipelineAsync({
        layout: "auto", vertex: { module, entryPoint: "vs" },
        fragment: { module, entryPoint: "fs", targets: Array.from({ length: targetCount }, () => ({ format: "rgba8uint" })) },
        primitive: { topology }, multisample,
    });
}

function render(encoder, pipeline, targets, { loadOp = "clear", scissor, bindGroup, vertices = 3 } = {})
{
    const pass = encoder.beginRenderPass({
        colorAttachments: targets.map(texture => ({
            view: texture.createView(), loadOp, storeOp: "store", clearValue: [0, 0, 0, 0],
        })),
    });
    pass.setPipeline(pipeline);
    if(bindGroup) pass.setBindGroup(0, bindGroup);
    if(scissor) pass.setScissorRect(...scissor);
    pass.draw(vertices);
    pass.end();
}

async function readPixels({ device, readBytes }, texture)
{
    const { width, height } = texture;
    const bytesPerRow = Math.ceil(width * 4 / 256) * 256;
    const size = bytesPerRow * height;
    const buffer = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    try
    {
        const encoder = device.createCommandEncoder();
        encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, [width, height]);
        device.queue.submit([encoder.finish()]);
        const bytes = await readBytes(device, buffer, size);
        return Array.from({ length: width * height }, (_, pixel) => {
            const offset = Math.floor(pixel / width) * bytesPerRow + pixel % width * 4;
            return Array.from(bytes.subarray(offset, offset + 4));
        });
    }
    finally
    {
        buffer.destroy();
    }
}

function comparePixels(check, actual, expected, label)
{
    check(actual.length === expected.length, label + " pixel count");
    for(const [i, pixel] of actual.entries())
    {
        check(pixel.every((value, channel) => value === expected[i][channel]),
            `${label} pixel ${i}: got [${pixel}], expected [${expected[i]}]`);
    }
}

function bind(device, pipeline, resources)
{
    return device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: resources.map((resource, binding) => ({ binding, resource })),
    });
}

async function localRead(ctx)
{
    const { device, check } = ctx;
    const width = 4, height = 2;
    const sources = [0, 1].map(() => colorTarget(device, width, height, GPUTextureUsage.TEXTURE_BINDING));
    const before = colorTarget(device, width, height);
    const after = colorTarget(device, width, height);
    try
    {
        const makeWriter = (first, second) => renderPipeline(device, FULLSCREEN + `
            struct Outputs {
                @location(0) first: vec4u,
                @location(1) second: vec4u,
            }
            @fragment fn fs(@builtin(position) position: vec4f) -> Outputs {
                let n = u32(position.x) + 4u * u32(position.y);
                return Outputs(vec4u(${first}u + n, 0, 0, 255), vec4u(${second}u + n, 0, 0, 255));
            }`, 2);
        const writeFirst = await makeWriter(10, 40);
        const overwrite = await makeWriter(70, 100);
        const read = await renderPipeline(device, FULLSCREEN + `
            @group(0) @binding(0) var input0: texture_2d<u32>;
            @group(0) @binding(1) var input1: texture_2d<u32>;
            @fragment fn fs(@builtin(position) position: vec4f) -> @location(0) vec4u {
                let pixel = vec2i(position.xy);
                let a = textureLoad(input0, pixel, 0).r;
                let b = textureLoad(input1, pixel, 0).r;
                return vec4u(a, b, a + b, 255);
            }`);

        // Each array is indexed by physical attachment slot. Build the inverse
        // so the backend's target and binding order match the mapped index.
        const byIndex = mapping => {
            const ordered = [];
            mapping.forEach((index, slot) => { ordered[index] = sources[slot]; });
            return ordered;
        };
        const firstLocations = [1, 0], firstInputs = [0, 1];
        const nextLocations = [0, 1], nextInputs = [1, 0];
        const encoder = device.createCommandEncoder();
        render(encoder, writeFirst, byIndex(firstLocations));
        render(encoder, read, [before], { bindGroup: bind(device, read, byIndex(firstInputs).map(texture => texture.createView())) });
        render(encoder, overwrite, byIndex(nextLocations), { loadOp: "load", scissor: [1, 0, 2, height] });
        render(encoder, read, [after], { bindGroup: bind(device, read, byIndex(nextInputs).map(texture => texture.createView())) });
        device.queue.submit([encoder.finish()]);
        const beforePixels = await readPixels(ctx, before), afterPixels = await readPixels(ctx, after);
        const firstPairs = [[40, 10], [41, 11], [42, 12], [43, 13], [44, 14], [45, 15], [46, 16], [47, 17]];
        const nextPairs = [[10, 40], [101, 71], [102, 72], [13, 43], [14, 44], [105, 75], [106, 76], [17, 47]];
        const rgba = pairs => pairs.map(([a, b]) => [a, b, a + b, 255]);
        comparePixels(check, beforePixels, rgba(firstPairs), "local read before overwrite");
        comparePixels(check, afterPixels, rgba(nextPairs), "local read after scissored overwrite and remap");
        return { mode: "emulated", evidence: {
            scope: "WebGPU split render passes", sampleCount: 1, width, height,
            locationsByAttachment: [firstLocations, nextLocations],
            inputIndicesByAttachment: [firstInputs, nextInputs], beforePixels, afterPixels,
        } };
    }
    finally
    {
        for(const texture of [...sources, before, after]) texture.destroy();
    }
}

const SIZE = 12;
const COVERAGE_VERTICES = `
    @group(0) @binding(0) var<uniform> data: vec4i;
    fn clip(pixel: vec2f) -> vec4f {
        return vec4f(pixel.x * 2.0 / ${SIZE}.0 - 1.0, 1.0 - pixel.y * 2.0 / ${SIZE}.0, 0, 1);
    }`;

function coverageCoordinates(pixels)
{
    return pixels.flatMap((pixel, index) => pixel[3] ? [[index % SIZE, Math.floor(index / SIZE)]] : []);
}

function coveragePixels(points)
{
    const pixels = Array.from({ length: SIZE * SIZE }, () => [0, 0, 0, 0]);
    for(const [x, y] of points) pixels[y * SIZE + x] = [229, 43, 71, 255];
    return pixels;
}

async function bresenhamLines(ctx)
{
    const { device, check } = ctx;
    const candidate = await renderPipeline(device, FULLSCREEN + COVERAGE_VERTICES + `
        @fragment fn fs(@builtin(position) position: vec4f) -> @location(0) vec4u {
            let delta = data.zw - data.xy;
            let offset = vec2i(position.xy) - data.xy;
            var major = delta.x;
            var minor = delta.y;
            var along = offset.x;
            var across = offset.y;
            if (abs(delta.y) > abs(delta.x)) {
                major = delta.y;
                minor = delta.x;
                along = offset.y;
                across = offset.x;
            }
            let step = along * sign(major);
            let count = abs(major);
            if (step < 0 || step >= count) { discard; }
            // These lines have no halfway cases at pixel centers.
            let expected = sign(minor) * ((2 * step * abs(minor) + count) / (2 * count));
            if (across != expected) { discard; }
            return vec4u(229, 43, 71, 255);
        }`);
    const native = await renderPipeline(device, COVERAGE_VERTICES + `
        @vertex fn vs(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
            let pixel = select(data.xy, data.zw, index == 1u);
            return clip(vec2f(pixel) + vec2f(0.5));
        }
        @fragment fn fs() -> @location(0) vec4u { return vec4u(229, 43, 71, 255); }
    `, 1, "line-list");
    const fixtures = [
        { from: [2, 3], to: [9, 6], points: [[2, 3], [3, 3], [4, 4], [5, 4], [6, 5], [7, 5], [8, 6]] },
        { from: [9, 6], to: [2, 3], points: [[9, 6], [8, 6], [7, 5], [6, 5], [5, 4], [4, 4], [3, 3]] },
        { from: [3, 9], to: [6, 2], points: [[3, 9], [3, 8], [4, 7], [4, 6], [5, 5], [5, 4], [6, 3]] },
        { from: [9, 9], to: [2, 9], points: [[9, 9], [8, 9], [7, 9], [6, 9], [5, 9], [4, 9], [3, 9]] },
        { from: [6, 1], to: [6, 8], points: [[6, 1], [6, 2], [6, 3], [6, 4], [6, 5], [6, 6], [6, 7]] },
    ];
    const emulatedTarget = colorTarget(device, SIZE, SIZE), nativeTarget = colorTarget(device, SIZE, SIZE);
    const uniform = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const emulatedBind = bind(device, candidate, [{ buffer: uniform }]);
    const nativeBind = bind(device, native, [{ buffer: uniform }]);
    try
    {
        const lines = [];
        for(const { from, to, points } of fixtures)
        {
            device.queue.writeBuffer(uniform, 0, new Int32Array([...from, ...to]));
            const encoder = device.createCommandEncoder();
            render(encoder, candidate, [emulatedTarget], { bindGroup: emulatedBind });
            render(encoder, native, [nativeTarget], { bindGroup: nativeBind, vertices: 2 });
            device.queue.submit([encoder.finish()]);
            const actual = await readPixels(ctx, emulatedTarget);
            const nativePixels = await readPixels(ctx, nativeTarget);
            const expectedPixels = coveragePixels(points);
            comparePixels(check, actual, expectedPixels, `Bresenham ${from} to ${to}`);
            const nativeMismatchedPixels = nativePixels.filter((pixel, index) => pixel[3] !== expectedPixels[index][3]).length;
            lines.push({
                from, to, expected: coverageCoordinates(expectedPixels), emulated: coverageCoordinates(actual),
                webgpuLineList: coverageCoordinates(nativePixels), nativeMismatchedPixels,
            });
        }
        return { mode: "emulated", evidence: { scope: "WebGPU shader prototype", reference: "half-open lines between pixel centers", lines } };
    }
    finally
    {
        emulatedTarget.destroy();
        nativeTarget.destroy();
        uniform.destroy();
    }
}

async function largePoints(ctx)
{
    const { device, check } = ctx;
    const candidate = await renderPipeline(device, COVERAGE_VERTICES + `
        struct Vertex {
            @builtin(position) position: vec4f,
            @location(0) pointCoord: vec2f,
        }
        @vertex fn vs(@builtin(vertex_index) vertex: u32) -> Vertex {
            let corners = array(vec2f(0, 0), vec2f(1, 0), vec2f(0, 1),
                                vec2f(0, 1), vec2f(1, 0), vec2f(1, 1));
            let pointCoord = corners[vertex];
            let center = vec2f(data.xy) + vec2f(0.5);
            return Vertex(clip(center + (pointCoord - vec2f(0.5)) * f32(data.z)), pointCoord);
        }
        @fragment fn fs(input: Vertex) -> @location(0) vec4u {
            let pointPixel = vec2u(input.pointCoord * f32(data.z));
            return vec4u(pointPixel, u32(data.z), 255);
        }`);
    const native = await renderPipeline(device, COVERAGE_VERTICES + `
        @vertex fn vs() -> @builtin(position) vec4f {
            return clip(vec2f(data.xy) + vec2f(0.5));
        }
        @fragment fn fs() -> @location(0) vec4u { return vec4u(229, 43, 71, 255); }
    `, 1, "point-list");
    const emulatedTarget = colorTarget(device, SIZE, SIZE), nativeTarget = colorTarget(device, SIZE, SIZE);
    const uniform = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const emulatedBind = bind(device, candidate, [{ buffer: uniform }]);
    const nativeBind = bind(device, native, [{ buffer: uniform }]);
    try
    {
        const points = [];
        for(const [centerX, centerY, size] of [[4, 4, 1], [6, 7, 5], [0, 1, 3]])
        {
            device.queue.writeBuffer(uniform, 0, new Int32Array([centerX, centerY, size, 0]));
            const encoder = device.createCommandEncoder();
            render(encoder, candidate, [emulatedTarget], { bindGroup: emulatedBind, vertices: 6 });
            render(encoder, native, [nativeTarget], { bindGroup: nativeBind, vertices: 1 });
            device.queue.submit([encoder.finish()]);
            const actual = await readPixels(ctx, emulatedTarget);
            const nativePixels = await readPixels(ctx, nativeTarget);
            const radius = (size - 1) / 2;
            const left = centerX - radius, top = centerY - radius;
            const expected = Array.from({ length: SIZE * SIZE }, (_, index) => {
                const x = index % SIZE - left, y = Math.floor(index / SIZE) - top;
                return x >= 0 && x < size && y >= 0 && y < size ? [x, y, size, 255] : [0, 0, 0, 0];
            });
            comparePixels(check, actual, expected, `point ${centerX},${centerY} size ${size}`);
            comparePixels(check, nativePixels, coveragePixels([[centerX, centerY]]), "WebGPU point-list control");
            points.push({
                center: [centerX, centerY], size, webgpuPointList: coverageCoordinates(nativePixels),
                emulated: coverageCoordinates(actual).map(([x, y]) => [x, y, ...actual[y * SIZE + x].slice(0, 2)]),
            });
        }
        return { mode: "emulated", evidence: { scope: "WebGPU quad expansion", pointSamples: "[x, y, pointCoord.x * size, pointCoord.y * size]", points } };
    }
    finally
    {
        emulatedTarget.destroy();
        nativeTarget.destroy();
        uniform.destroy();
    }
}

async function sampleRateShading({ device, readBytes, check })
{
    const width = 2, height = 2, count = 4;
    const makePipeline = (epoch, mask) => renderPipeline(device, `
        struct Vertex {
            @builtin(position) position: vec4f,
            @location(0) @interpolate(linear, sample) pixel: vec2f,
        }
        @vertex fn vs(@builtin(vertex_index) index: u32) -> Vertex {
            let corners = array(vec2f(0, 0), vec2f(4, 0), vec2f(0, 4));
            let pixel = corners[index];
            return Vertex(vec4f(pixel.x - 1, 1 - pixel.y, 0, 1), pixel);
        }
        @fragment fn fs(input: Vertex, @builtin(sample_index) index: u32) -> @location(0) vec4u {
            let subpixel = vec2u(fract(input.pixel) * 64.0);
            return vec4u(index + 1u, subpixel, ${epoch}u);
        }`, 1, "triangle-list", { count, mask });
    const first = await makePipeline(1, 0b1111), second = await makePipeline(2, 0b1011);
    const read = await device.createComputePipelineAsync({
        layout: "auto", compute: { module: device.createShaderModule({ code: `
            @group(0) @binding(0) var source: texture_multisampled_2d<u32>;
            @group(0) @binding(1) var<storage, read_write> output: array<vec4u>;
            @compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3u) {
                output[(id.y * 2u + id.x) * 4u + id.z] = textureLoad(source, vec2i(id.xy), i32(id.z));
            }` }), entryPoint: "main" },
    });
    const samples = device.createTexture({
        size: [width, height], format: "rgba8uint", sampleCount: count,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    const size = width * height * count * 16;
    const output = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    try
    {
        const encoder = device.createCommandEncoder();
        render(encoder, first, [samples]);
        render(encoder, second, [samples], { loadOp: "load", scissor: [1, 0, 1, 1] });
        const pass = encoder.beginComputePass();
        pass.setPipeline(read);
        pass.setBindGroup(0, bind(device, read, [samples.createView(), { buffer: output }]));
        pass.dispatchWorkgroups(width, height, count);
        pass.end();
        device.queue.submit([encoder.finish()]);
        const bytes = await readBytes(device, output, size);
        const values = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
        const pixels = [];
        for(let y = 0; y < height; y++)
        {
            for(let x = 0; x < width; x++)
            {
                const pixel = [];
                const subpixels = new Set();
                for(let sample = 0; sample < count; sample++)
                {
                    const start = ((y * width + x) * count + sample) * 4;
                    const [sampleTag, sx, sy, epoch] = values.subarray(start, start + 4);
                    const expectedEpoch = x === 1 && y === 0 && sample !== 2 ? 2 : 1;
                    check(sampleTag === sample + 1 && epoch === expectedEpoch,
                        `pixel (${x},${y}) sample ${sample}: got tag ${sampleTag} epoch ${epoch}, expected tag ${sample + 1} epoch ${expectedEpoch}`);
                    check(sx < 64 && sy < 64, "sample interpolation must be inside the pixel");
                    subpixels.add(sx + "," + sy);
                    pixel.push([sampleTag, sx, sy, epoch]);
                }
                check(subpixels.size === count, `pixel (${x},${y}) did not get four distinct interpolants`);
                pixels.push(pixel);
            }
        }
        return { mode: "native", evidence: {
            scope: "WebGPU 4x sample_index and sample interpolation", width, height, samplesPerPixel: count,
            values: "[sample index + 1, subpixel x * 64, subpixel y * 64, draw epoch]", secondDrawMask: "0b1011", pixels,
        } };
    }
    finally
    {
        samples.destroy();
        output.destroy();
    }
}

const TEXEL_FORMATS = [
    {
        name: "VK_FORMAT_R8G8B8A8_UNORM", words: 1, decode: "unpack4x8unorm(buffer[i])",
        store: "output[i] = pack4x8unorm(value);",
        input: [0xff408000, 0x0020c0ff], sampled: [[0, 128 / 255, 64 / 255, 1], [1, 192 / 255, 32 / 255, 0]],
        written: [[1, 0, 64 / 255, 1], [0, 1, 32 / 255, 0]], packed: [0xff4000ff, 0x0020ff00],
    },
    {
        name: "VK_FORMAT_R8G8B8A8_SNORM", words: 1, decode: "unpack4x8snorm(buffer[i])",
        store: "output[i] = pack4x8snorm(value);",
        input: [0x7f408080, 0x00c07f81], sampled: [[-1, -1, 64 / 127, 1], [-1, 1, -64 / 127, 0]],
        written: [[-1, -64 / 127, 64 / 127, 1], [0, 1, 0, -1]], packed: [0x7f40c081, 0x81007f00],
    },
    {
        name: "VK_FORMAT_R16G16B16A16_SFLOAT", words: 2,
        decode: "vec4f(unpack2x16float(buffer[2u * i]), unpack2x16float(buffer[2u * i + 1u]))",
        store: "output[2u * i] = pack2x16float(value.xy); output[2u * i + 1u] = pack2x16float(value.zw);",
        input: [0xc0003c00, 0x40003800, 0x44000000, 0x3400bc00], sampled: [[1, -2, 0.5, 2], [0, 4, -1, 0.25]],
        written: [[-0.5, 1, 4, -2], [0, 0.25, -1, 0.5]], packed: [0x3c00b800, 0xc0004400, 0x34000000, 0x3800bc00],
    },
    {
        name: "VK_FORMAT_R32_UINT", words: 1, integer: true, decode: "vec4u(buffer[i], 0u, 0u, 1u)",
        store: "output[i] = value.x;",
        input: [0xfedcba98, 0x01234567], sampled: [[0xfedcba98, 0, 0, 1], [0x01234567, 0, 0, 1]],
        written: [[0xffffffff, 0, 0, 1], [0x80000001, 0, 0, 1]], packed: [0xffffffff, 0x80000001],
    },
];

async function verifyTexelFormat({ device, readBytes, check }, format)
{
    const vec = format.integer ? "vec4u" : "vec4f";
    const alignment = device.limits.minStorageBufferOffsetAlignment;
    const offset = Math.max(alignment, 4);
    const viewSize = 2 * format.words * 4, bufferSize = offset + viewSize + 16;
    const resultSize = 2 * 4 * 4;
    const makeBuffer = (size, usage) => device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | usage });
    const source = makeBuffer(bufferSize, GPUBufferUsage.COPY_DST);
    const output = makeBuffer(bufferSize, GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
    const order = makeBuffer(8, GPUBufferUsage.COPY_DST);
    const decoded = makeBuffer(resultSize * 2, GPUBufferUsage.COPY_SRC);
    try
    {
        const readShader = `
            @group(0) @binding(0) var<storage, read> buffer: array<u32>;
            @group(0) @binding(1) var<storage, read> order: array<u32>;
            @group(0) @binding(2) var<storage, read_write> decoded: array<${vec}>;
            fn load(i: u32) -> ${vec} { return ${format.decode}; }
        `;
        const replacement = format.written.map(values => `${vec}(${values.map(value => format.integer ? value + "u" : value + "f").join(",")})`);
        const module = device.createShaderModule({ code: readShader + `
            @group(0) @binding(3) var<storage, read_write> output: array<u32>;
            @compute @workgroup_size(1) fn write(@builtin(global_invocation_id) invocation: vec3u) {
                let i = invocation.x;
                let replacement = array(${replacement.join(",")});
                let value = replacement[i];
                decoded[i] = load(order[i]);
                ${format.store}
            }
            @compute @workgroup_size(1) fn reread(@builtin(global_invocation_id) invocation: vec3u) {
                let i = invocation.x;
                decoded[i + 2u] = load(order[i]);
            }` });
        const writer = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "write" } });
        const reader = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "reread" } });
        const initialized = new Uint8Array(bufferSize).fill(0xcd);
        device.queue.writeBuffer(output, 0, initialized);
        new Uint32Array(initialized.buffer, offset, format.input.length).set(format.input);
        device.queue.writeBuffer(source, 0, initialized);
        device.queue.writeBuffer(order, 0, new Uint32Array([1, 0]));
        const view = buffer => ({ buffer, offset, size: viewSize });
        for(const [pipeline, bindings] of [
            [writer, [view(source), { buffer: order }, { buffer: decoded }, view(output)]],
            [reader, [view(output), { buffer: order }, { buffer: decoded }]],
        ])
        {
            const encoder = device.createCommandEncoder();
            const pass = encoder.beginComputePass();
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, bind(device, pipeline, bindings));
            pass.dispatchWorkgroups(2);
            pass.end();
            device.queue.submit([encoder.finish()]);
        }
        const result = await readBytes(device, decoded, resultSize * 2);
        const ValueArray = format.integer ? Uint32Array : Float32Array;
        const values = new ValueArray(result.buffer, result.byteOffset, result.byteLength / 4);
        const expected = [format.sampled[1], format.sampled[0], format.written[1], format.written[0]].flat();
        check(values.every((value, index) => Math.abs(value - expected[index]) <= 1e-7),
            `${format.name}: got [${values}], expected [${expected}]`);
        const contents = await readBytes(device, output, bufferSize);
        const words = new Uint32Array(contents.buffer, contents.byteOffset + offset, format.packed.length);
        check(words.every((word, index) => word === format.packed[index]),
            `${format.name} storage writes: got [${words}], expected [${format.packed}]`);
        check(contents.subarray(0, offset).every(byte => byte === 0xcd) &&
            contents.subarray(offset + viewSize).every(byte => byte === 0xcd),
        format.name + " changed bytes outside of the bound view");
        return { format: format.name, byteOffset: offset, viewSize, uniformReads: Array.from(values.subarray(0, 8)),
            storageReadback: Array.from(values.subarray(8)), encodedWords: Array.from(words), guardBytesChecked: bufferSize - viewSize };
    }
    finally
    {
        for(const buffer of [source, output, order, decoded]) buffer.destroy();
    }
}

async function texelBuffers(ctx)
{
    const formats = [];
    for(const format of TEXEL_FORMATS) formats.push(await verifyTexelFormat(ctx, format));
    return { mode: "emulated", evidence: { scope: "WebGPU storage buffer views with explicit conversion", gatherIndices: [1, 0], formats } };
}

export const cases = {
    "graphics.local-read": localRead,
    "graphics.bresenham-lines": bresenhamLines,
    "graphics.large-points": largePoints,
    "graphics.sample-rate-shading": sampleRateShading,
    "graphics.texel-buffers": texelBuffers,
    "graphics.host-image-copy": hostImageCopy,
    "graphics.host-image-copy-venus": venusHostImageCopy,
};
