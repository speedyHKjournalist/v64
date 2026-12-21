import { STAGE } from "../../../src/gles/glslang.js";
import { FORMATS } from "../../../src/graphics_adapters/virtio_gpu/venus_device_info.js";
import { GXWriter, VX, VX_MAGIC } from "../../../src/graphics_adapters/renderer_protocol.js";
import { compileSpirv } from "../venus_p1/descriptor-mapping.mjs";

export async function clipDistances({ device, readBytes, check })
{
    if(!device.features.has("clip-distances")) return { mode: "blocked", reason: "The device lacks clip-distances.",
        evidence: { clipDistances: false } };
    const width = 8, height = 4, size = width * height * 4;
    const vx = new globalThis.V86VXExecutor.VXExecutor({ device, formats: FORMATS,
        experimentalFragmentClipDistance: true,
        nagaUrl: new URL("../../../build/glbridge/vx_naga.wasm", import.meta.url).href });
    try
    {
        const vertices = [false, true].map(clip => `#version 450
${clip ? `out gl_PerVertex { vec4 gl_Position; float gl_ClipDistance[8]; };
layout(location=0) out vec4 userValues;
layout(location=2) flat out uint lastPlane;
layout(location=3) out vec4 unusedByFragment;` : ""}
void main() {
    vec2 p = vec2((gl_VertexIndex << 1) & 2, gl_VertexIndex & 2) * 2.-1.;
    float w = p.x < 0. ? 1. : 2.;
    gl_Position = vec4(p * w, 0., w);
    ${clip ? `for (int i = 0; i < 8; i++) gl_ClipDistance[i] = 1.;
    gl_ClipDistance[0] = p.x * w;
    gl_ClipDistance[7] = (0.5 - p.x) * w;
    userValues = vec4(84. / 255., 0., 0.25, 0.5);
    lastPlane = 7u;
    unusedByFragment = vec4(0.);` : ""}
}`);
        const fragments = [`#version 450
layout(location=0) out vec4 color;
void main() { color = vec4(0., 1., 0., 1.); }`, `#version 450
in float gl_ClipDistance[8];
layout(location=0) flat in vec2 userValues;
layout(location=2) flat in uint lastPlane;
layout(location=0) out vec4 color;
void main() {
    color = vec4(gl_ClipDistance[0] * 128. / 255., userValues.x + float(lastPlane) / 255.,
        gl_ClipDistance[lastPlane] * 128. / 255., 1.);
}`];
        const modules = await Promise.all([...vertices.map(source => [STAGE.vertex, source]), ...fragments.map(source => [STAGE.fragment, source])].map(
            async ([stage, source]) => (await compileSpirv([{ stage, source }], check))[0].words));
        const batch = new GXWriter(VX_MAGIC);
        const json = value => new TextEncoder().encode(JSON.stringify(value));
        for(const [index, words] of modules.entries()) batch.command(VX.SHADER_CREATE, [index + 1, words.byteLength],
            new Uint8Array(words.buffer, words.byteOffset, words.byteLength));
        const texture = 8, view = 9;
        batch.command(VX.TEXTURE_CREATE, [texture, 37, 1, width, height, 1, 1, 1, 1, 0x13, 0]);
        batch.command(VX.VIEW_CREATE, [view, texture, 1, 37, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
        const descriptor = (vertex, fragment) => ({ kind: "graphics",
            stages: [{ shader: vertex, stage: 1, entry: "main", constants: {} }, { shader: fragment, stage: 16, entry: "main", constants: {} }],
            buffers: [], attributes: [], topology: 3, targets: [{ format: 37, write_mask: 15 }],
            samples: 1, sample_mask: 0xffffffff, depth: { test: false }, depth_format: 0,
            blend_constants: [0, 0, 0, 0], dynamic: [], set_count: 0, push_size: 0,
        });
        for(const [i, [vertex, fragment]] of [[1, 3], [2, 3], [2, 4]].entries())
        {
            const pipeline = 5 + i, readback = 10 + i;
            batch.command(VX.PIPELINE_CREATE, [pipeline], json(descriptor(vertex, fragment)));
            batch.command(VX.MEMORY_CREATE, [readback, size, 0]);
            batch.command(VX.BEGIN_PASS, [], json({ colors: [{ view, load: 1, store: 0, clear: [0, 0, 0, 0] }], width, height }));
            batch.command(VX.BIND_PIPELINE, [pipeline]);
            batch.command(VX.DRAW, [3, 1, 0, 0]);
            batch.command(VX.END_PASS, []);
            batch.command(VX.COPY_BUFFER_IMAGE, [0, readback, 0, 0, 0, 0, texture, 1, 0, 0, 1, 0, 0, 0, width, height, 1]);
        }
        batch.command(VX.END, []);
        await vx.submit(batch.finish(), { writeResponse() {} });
        const linked = vx.objects.get(7);
        check(vx.objects.get(5)?.gpu && vx.objects.get(6)?.gpu && linked?.gpu && !vx.errors && !vx.warnings.length && vx.stats.draws === 3,
            "User clipping pipelines: " + vx.warnings.join(" "));
        check(linked.clipLocations.join() === "1,4" && linked.wideVaryings && linked.vertexLink.length,
            "Unexpected clip locations or user varying link");
        const coverage = [];
        const fragmentPixels = [];
        // The right vertex has w=2. Perspective interpolation divides the
        // distances by 1 - (x_ndc + 1)/8, or 55/64 and 53/64 at the lit centers.
        const clippedPixels = [[19, 91, 56, 255], [58, 91, 19, 255]];
        for(const i of [0, 1, 2])
        {
            const pixels = await readBytes(device, vx.memory(10 + i).buffer, size);
            for(let y = 0; y < height; y++) for(let x = 0; x < width; x++)
            {
                const offset = (y * width + x) * 4;
                const covered = i === 0 || x === 4 || x === 5;
                const expected = !covered ? [0, 0, 0, 0] : i !== 2 ? [0, 255, 0, 255] : clippedPixels[x - 4];
                const actual = Array.from(pixels.subarray(offset, offset + 4));
                check(actual.every((channel, index) => channel === expected[index]),
                    `User clipping mismatch in draw ${i} at ${x}, ${y}: ${actual} expected ${expected}`);
                if(i === 2 && y === 0 && covered) fragmentPixels.push(actual);
            }
            coverage.push(Array.from(pixels).filter((value, index) => index % 4 === 3 && value === 255).length);
        }
        const locations = Array.from({ length: device.limits.maxInterStageShaderVariables - 2 }, (_, i) => i)
            .filter(i => i !== 0 && i !== 2 && i !== 3);
        const crowded = vertices[1].replace("void main()", locations.map(i => `layout(location=${i}) out vec4 extra${i};`).join("\n") + "\nvoid main()")
            .replace("unusedByFragment = vec4(0.);", locations.map(i => `extra${i} = vec4(1.);`).join("\n") + "\nunusedByFragment = vec4(0.);");
        const [{ words }] = await compileSpirv([{ stage: STAGE.vertex, source: crowded }], check);
        const pressure = new GXWriter(VX_MAGIC);
        pressure.command(VX.SHADER_CREATE, [13, words.byteLength], new Uint8Array(words.buffer, words.byteOffset, words.byteLength));
        pressure.command(VX.PIPELINE_CREATE, [14], json(descriptor(13, 3)));
        pressure.command(VX.PIPELINE_CREATE, [15], json(descriptor(13, 4)));
        pressure.command(VX.END, []);
        await vx.submit(pressure.finish(), { writeResponse() {} });
        const rejected = vx.objects.get(15);
        check(vx.objects.get(14)?.gpu && !rejected?.gpu && rejected?.error?.includes("inter-stage shader location limit"),
            "Clip distance pressure check: " + vx.warnings.join(" "));
        return { mode: "emulated", evidence: { nativeVertexClipping: true, arrayLength: 8, activePlanes: [0, 7],
            size: [width, height], coverage, clipLocations: linked.clipLocations, fragmentPixels,
            maximumVertexLocations: locations.length + 3, pressureRejected: true } };
    }
    finally { vx.reset(); }
}
