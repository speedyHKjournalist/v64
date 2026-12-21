export async function testMirrorClamp({ w, VX, json, f32, read, check, vertex })
{
    const shaderBytes = async name => {
        const response = await fetch(new URL(`spirv/${name}.spv`, import.meta.url));
        if(!response.ok) throw new Error("mirror-clamp SPIR-V: " + response.status);
        return new Uint8Array(await response.arrayBuffer());
    };
    const spirv = await shaderBytes("sampler-mirror-clamp");
    const texture = 65000, view = 65001, shader = 65002, pipeline = 65003, memory = 65004, output = 65005;
    const coords = [
        [-0.375, 0.375, 0], [-1.375, 0.625, 0], [-0.625, -0.375, 0], [-2.125, -1.375, 0],
        [0.625, 0.125, 0], [0, 0.875, 0], [1.375, 1.375, 0], [-1.375, -1.375, 1],
    ];
    const levels = [[[23, 61, 113, 197], [31, 73, 127, 209]], [[83, 167], [97, 181]]];
    w.command(VX.MEMORY_CREATE, [memory, 512, 0]);
    w.command(VX.MEMORY_CREATE, [output, 256, 0]);
    w.command(VX.TEXTURE_CREATE, [texture, 37, 1, 4, 4, 1, 2, 1, 1, 0x6, 0]);
    w.command(VX.VIEW_CREATE, [view, texture, 1, 37, 1, 0, 2, 0, 1, 0, 0, 0, 0]);
    const input = new Uint8Array(512);
    for(let lod = 0; lod < levels.length; lod++)
    {
        const [reds, greens] = levels[lod];
        greens.forEach((green, y) => reds.forEach((red, x) => input.set([red, green, 0, 255], lod * 64 + (y * reds.length + x) * 4)));
    }
    new Float32Array(input.buffer, 256).set(coords.flatMap(([u, v, lod]) => [u, v, lod, 0]));
    w.command(VX.MEMORY_WRITE, [memory, 0, 0, input.length], input);
    w.command(VX.SHADER_CREATE, [shader, spirv.length], spirv);
    w.command(VX.PIPELINE_CREATE, [pipeline], json({ kind: "compute",
        stages: [{ shader, stage: 32, entry: "main", constants: {} }], set_count: 1, push_size: 0 }));
    w.command(VX.BEGIN, []);
    for(let lod = 0; lod < levels.length; lod++)
    {
        const width = levels[lod][0].length;
        w.command(VX.COPY_BUFFER_IMAGE, [1, memory, lod * 64, 0, 0, 0, texture, 1, lod, 0, 1, 0, 0, 0, width, width, 1]);
    }
    w.command(VX.END, []);

    const reference = (value, texels, mirror, linear) => {
        const coord = mirror ? Math.abs(value) : value;
        const at = index => texels[Math.min(texels.length - 1, Math.max(0, index))];
        const x = coord * texels.length;
        if(!linear) return at(Math.floor(x));
        const lo = Math.floor(x - 0.5), fraction = x - 0.5 - lo;
        return at(lo) * (1 - fraction) + at(lo + 1) * fraction;
    };
    for(const filter of [0, 1])
    {
        const samplers = [[4, 2], [2, 4], [2, 2]];
        samplers.forEach(([u, v], i) => w.command(VX.SAMPLER_CREATE,
            [65006 + 3 * filter + i, filter, filter, filter, u, v, 2, 0, f32(1), 0, 0, 0, f32(2), 1]));
        for(const [combined, separate] of [[0, 1], [2, 2], [1, 0]])
        {
            const ids = [combined, separate].map(i => 65006 + 3 * filter + i);
            w.command(VX.BEGIN, []);
            w.command(VX.BIND_PIPELINE, [pipeline]);
            w.command(VX.SET_BIND_GROUP, [1 << 16, 5,
                0, 0, 1, view, ids[0], 0, 0, 0, 1, 0, 2, view, 0, 0, 0, 0, 2, 0, 0, 0, ids[1], 0, 0, 0,
                3, 0, 7, output, 0, 0, 0, 128, 4, 0, 7, memory, 0, 256, 0, 128]);
            w.command(VX.DISPATCH, [1, 1, 1]);
            w.command(VX.END, []);
            const values = Array.from(new Float32Array((await read(output, 0, 128)).buffer), x => Math.round(x * 255));
            const expected = coords.flatMap(([u, v, lod]) => [combined, separate].flatMap(i => [u, v]
                .map((coord, axis) => reference(coord, levels[lod][axis], samplers[i][axis] === 4, filter))));
            check(values.every((value, i) => Math.abs(value - expected[i]) <= (filter ? 1 : 0)),
                `2D explicit LOD ${filter ? "linear" : "nearest"} combined/separate sampler ${combined}/${separate}: ${values.join()}`);
        }
    }

    const frag = await shaderBytes("sampler-mirror-clamp-lod");
    const fragment = 65012, graphics = 65013, surface = 65014, target = 65015;
    w.command(VX.SHADER_CREATE, [fragment, frag.length], frag);
    w.command(VX.TEXTURE_CREATE, [surface, 37, 1, 4, 2, 1, 1, 1, 1, 0x11, 0]);
    w.command(VX.VIEW_CREATE, [target, surface, 1, 37, 1, 0, 1, 0, 1, 0, 0, 0, 0]);
    w.command(VX.PIPELINE_CREATE, [graphics], json({ kind: "graphics", stages: [
        { shader: vertex, stage: 1, entry: "main", constants: {} }, { shader: fragment, stage: 16, entry: "main", constants: {} }],
        buffers: [], attributes: [], topology: 4, samples: 1, sample_mask: 0xFFFFFFFF, depth_format: 0,
        targets: [{ format: 37, blend: false, write_mask: 15 }], dynamic: [], blend_constants: [0, 0, 0, 0], set_count: 1, push_size: 0,
        viewport: { x: 0, y: 0, width: 4, height: 2, minDepth: 0, maxDepth: 1 }, scissor: { offset: { x: 0, y: 0 }, extent: { width: 4, height: 2 } } }));
    w.command(VX.BEGIN, []);
    w.command(VX.BEGIN_PASS, [], json({ colors: [{ view: target, load: 1, store: 0, clear: [0, 0, 0, 0], resolve: 0 }], width: 4, height: 2 }));
    w.command(VX.BIND_PIPELINE, [graphics]);
    w.command(VX.SET_BIND_GROUP, [0, 1, 0, 0, 1, view, 65006, 0, 0, 0]);
    w.command(VX.DRAW, [4, 1, 0, 0]);
    w.command(VX.END_PASS, []);
    w.command(VX.COPY_BUFFER_IMAGE, [0, output, 0, 0, 16, 2, surface, 1, 0, 0, 1, 0, 0, 0, 4, 2, 1]);
    w.command(VX.END, []);
    const pixels = await read(output, 0, 128);
    const rows = [0, 64].map(row => Array.from(pixels.subarray(row, row + 16)).join());
    check(rows.every(row => row === "83,97,0,255,83,97,0,255,61,31,0,255,61,31,0,255"),
        "2D implicit LOD at the mirror seam and an interior quad: " + rows.join(" / "));
}
