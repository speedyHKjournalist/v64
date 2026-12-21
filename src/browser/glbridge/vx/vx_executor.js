// VX: the renderer of virtio-gpu's Venus contexts (Vulkan; docs/gpu-devices.md,
// "Venus (Vulkan)"), on WebGPU. The device
// (src/graphics_adapters/virtio_gpu/venus_vk*.js) keeps the guest's Vulkan
// objects and sends VX batches: the GPU objects to make, the bytes the guest
// wrote into mapped memory, each submission's commands (BEGIN .. END: one
// command encoder), and readbacks of memory, answered through the response
// region as GX answers its own.
//
// - A VkDeviceMemory is a GPUBuffer; buffers are ranges of it, named in
//   each command by (memory, offset). A VkImage is a GPUTexture (cubes are
//   2D arrays), its views GPUTextureViews.
// - WebGPU copies between buffers and textures only with rows of a multiple
//   of 256 bytes: other pitches go through a staging buffer, row by row.
// - Clears, blits and resolves are render passes.
(function(global) {
    "use strict";

    const VX_MAGIC = 0x30315856;
    const VX = {
        MEMORY_CREATE: 1, DESTROY: 2, MEMORY_WRITE: 3, MEMORY_READ: 4, TEXTURE_CREATE: 5, VIEW_CREATE: 6, SAMPLER_CREATE: 7,
        BEGIN: 8, END: 9, COPY_BUFFER: 10, FILL_BUFFER: 11, UPDATE_BUFFER: 12, COPY_BUFFER_IMAGE: 13, COPY_IMAGE: 14,
        BLIT_IMAGE: 15, CLEAR_IMAGE: 16, RESOLVE_IMAGE: 17,
        SHADER_CREATE: 18, PIPELINE_CREATE: 19, BEGIN_PASS: 20, END_PASS: 21, BIND_PIPELINE: 22, SET_BIND_GROUP: 23,
        SET_VERTEX_BUFFER: 24, SET_INDEX_BUFFER: 25, SET_PUSH_CONSTANTS: 26, SET_VIEWPORT: 27, SET_SCISSOR: 28,
        SET_BLEND_CONSTANTS: 29, SET_STENCIL_REFERENCE: 30, DRAW: 31, DRAW_INDEXED: 32, DRAW_INDIRECT: 33,
        DISPATCH: 34, DISPATCH_INDIRECT: 35, CLEAR_ATTACHMENTS: 36,
        QUERY_POOL_CREATE: 37, BEGIN_QUERY: 38, END_QUERY: 39, COPY_QUERY_RESULTS: 40, TEXTURE_READ: 41, TEXTURE_WRITE: 42,
        TEXTURE_IMPORT: 43, XFB_BIND: 44, XFB_BEGIN: 45, XFB_END: 46, SET_STENCIL_COMPARE_MASK: 47, SET_STENCIL_WRITE_MASK: 48,
        SET_DEPTH_BIAS: 49, COMPUTE_BARRIER: 50, SET_DYNAMIC_STATE: 51, SET_STAGE_PUSH_CONSTANTS: 52, WRITE_TIMESTAMP: 53,
        COPY_BUFFER_ROWS: 54, TEXTURE_COMPOSE: 55,
    };
    const DYNAMIC = {
        CULL: 1000267000, FRONT: 1000267001, TOPOLOGY: 1000267002, VIEWPORT_COUNT: 1000267003, SCISSOR_COUNT: 1000267004,
        STRIDE: 1000267005, DEPTH_TEST: 1000267006, DEPTH_WRITE: 1000267007, DEPTH_COMPARE: 1000267008,
        STENCIL_TEST: 1000267010, STENCIL_OP: 1000267011, DISCARD: 1000377001, DEPTH_BIAS: 1000377002, RESTART: 1000377004,
    };
    const DYNAMIC_RASTER = new Set([3, DYNAMIC.CULL, DYNAMIC.FRONT, DYNAMIC.TOPOLOGY, DYNAMIC.DEPTH_TEST, DYNAMIC.DEPTH_WRITE,
        DYNAMIC.DEPTH_COMPARE, DYNAMIC.STENCIL_TEST, DYNAMIC.STENCIL_OP, DYNAMIC.DEPTH_BIAS]);
    // VK_QUERY_TYPE_TRANSFORM_FEEDBACK_STREAM_EXT; VkPrimitiveTopology's vertices a primitive (lists only)
    const QUERY_XFB = 1000028004;
    const LIST_VERTICES = { 0: 1, 1: 2, 3: 3 };
    // where the bundle is: naga's wasm is beside it
    const SCRIPT = typeof document !== "undefined" && document.currentScript ? document.currentScript.src : null;
    // Vulkan's enums, as WebGPU's
    const TOPOLOGY = ["point-list", "line-list", "line-strip", "triangle-list", "triangle-strip", null];
    // WGSL's bindings of a Vulkan binding b (vx/naga's rebind): 2b, 2b + 1 for
    // a combined image sampler's sampler; for element e > 0 of a descriptor
    // array (vx/naga/src/blockarrays.rs) ELEMENTS + 2 (16b + e), and one more
    // for its sampler (below 960: xfb.rs binds from there)
    const ELEMENTS = 300, ELEMENTS_END = 960;
    // Extended logical slots are remapped before creating a WebGPU pipeline.
    const WIDE_ELEMENTS = 1024, WIDE_STRIDE = 200, WIDE_END = WIDE_ELEMENTS + 2 * 150 * WIDE_STRIDE;
    /** vx_naga's translation flags */
    const TRANSLATE = { KEEP: 1, NO_DEPTH: 2, REVERSE_DEPTH: 4, SERIAL_COMPUTE: 16, WIDE_VARYINGS: 32, STANDARD_UNIFORM_LAYOUT: 64,
        SINGLETON_SUBGROUPS: 128, SPLIT_RGBA32: 256, SAMPLE_SHADING: 512, SAMPLE_ALPHA_COVERAGE: 1024,
        REFLECT_CLIP_DISTANCES: 2048, ROBUST_IMAGES: 4096, ROBUST_FIXED_BUFFERS: 8192, HELPER_QUERY: 16384, POINT_COORD_ZERO: 32768,
        SERIAL_WORKGROUP: 65536, SERIAL_WORKGROUP_LANES: 131072, REPLAY_FRAGMENT: 262144, REPLAY_COLOR: 524288, REPLAY_EARLY_DEPTH: 1048576, SOFTWARE_HALF: 2097152, FOUR_SAMPLES: 4194304, SERIAL_POLL: 8388608, SPLIT_RG32: 0x80000000 };
    /** The descriptor (binding * 1024 + element) a WGSL binding is of */
    const descriptorKey = binding => {
        if (binding >= WIDE_ELEMENTS) {
            const element = (binding - WIDE_ELEMENTS) >> 1;
            return Math.floor(element / WIDE_STRIDE) * 1024 + element % WIDE_STRIDE;
        }
        if (binding >= ELEMENTS && binding < ELEMENTS_END)
            return ((binding - ELEMENTS) >> 5) * 1024 + ((binding - ELEMENTS) >> 1 & 15);
        return (binding >> 1) * 1024;
    };
    const spirvElementBinding = (binding, element) => {
        if (!element) return binding;
        if (binding <= 19 && element < 16) return 0x20000 + 16 * binding + element;
        return 0x40000 + WIDE_STRIDE * binding + element;
    };
    const spirvDescriptor = slot => {
        const sampler = slot & 0x10000;
        slot -= sampler;
        if (slot < 0x20000) return [slot, 0, sampler];
        const wide = slot >= 0x40000;
        const element = slot - (wide ? 0x40000 : 0x20000);
        const stride = wide ? WIDE_STRIDE : 16;
        return [Math.floor(element / stride), element % stride, sampler];
    };
    const samplerBinding = binding => (binding & 1) === 1;
    /** A render pass's or pipeline's attachments, as WebGPU compares them (trailing empty colors aside) */
    const attachmentState = (colors, depth, samples) => {
        const c = colors.map(f => f || "-");
        while (c.length && c[c.length - 1] === "-") c.pop();
        return c.join(",") + "|" + (depth || "") + "|" + samples;
    };
    const BLEND_FACTOR = ["zero", "one", "src", "one-minus-src", "dst", "one-minus-dst", "src-alpha", "one-minus-src-alpha",
        "dst-alpha", "one-minus-dst-alpha", "constant", "one-minus-constant", "constant", "one-minus-constant",
        "src-alpha-saturated", "src1", "one-minus-src1", "src1-alpha", "one-minus-src1-alpha"];
    const BLEND_OP = ["add", "subtract", "reverse-subtract", "min", "max"];
    const STENCIL_OP = ["keep", "zero", "replace", "increment-clamp", "decrement-clamp", "invert", "increment-wrap", "decrement-wrap"];
    // the group and binding of push constants (vx/naga): after the sets, or in the last group
    // GPUDepthStencilState.depthBias is a WebIDL long. Out-of-range
    // values must saturate before crossing the WebGPU boundary.
    const depthBiasUnits = value => Math.max(-2147483648, Math.min(2147483647, Math.round(value)));
    const PUSH_BINDING = 998;
    const VERTEX_DESCRIPTOR_BANK = 999;
    const HELPER_QUERY_BINDING = 996;
    const INDEX_TYPE_UINT8 = 1000265000;
    // (WebGPU's uniform buffers a stage, the default limit; the rest a stage
    // uses are read-only storage buffers: createPipeline)
    const MAX_UNIFORMS_PER_STAGE = 12;
    /** the attachment of passes and pipelines without any (WebGPU needs one) */
    const PLACEHOLDER_FORMAT = "r8unorm";
    const pushGroup = setCount => setCount < 4 ? setCount : 3;
    const QUERY_REGION_BYTES = 16 * 1024, RESPONSE_OK = 1, RESPONSE_FAILED = 2;
    const BUFFER = { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };
    const TEXTURE = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };
    // VkImageUsageFlagBits
    const USAGE = { TRANSFER_DST: 0x2, SAMPLED: 0x4, STORAGE: 0x8, COLOR: 0x10, DEPTH: 0x20, INPUT: 0x80 };
    // VkFormat -> [integer carrier, optional normalization scale, bits per packed channel].
    const STORAGE_CARRIERS = { 10: [14, -127, 0], 16: [74, 255, 8], 17: [74, -127, 8],
        20: [74, null, 8], 21: [74, null, 8], 64: [98, 1023, 10], 68: [98, null, 10], 70: [74, 65535, 0], 71: [75, -32767, 0],
        77: [98, 65535, 16], 78: [98, -32767, 16], 81: [98, null, 16], 82: [98, null, 16], 83: [98, null, 16],
        91: [95, 65535, 0], 92: [96, -32767, 0],
        101: [95, null, 32], 102: [95, null, 32], 103: [95, null, 32], 122: [98, null, 11] };
    const CLEAR_CARRIERS = { ...STORAGE_CARRIERS, 38: [42, -127, 0], 52: [42, -127, 0], 123: [98, null, 0] };
    // VkImageAspectFlagBits
    const ASPECT = { COLOR: 1, DEPTH: 2, STENCIL: 4 };

    const align = (value, to) => Math.ceil(value / to) * to;

    function smallFloat(bits, fractionWidth, signed) {
        const negative = bits >>> 31;
        const sign = signed ? negative << 15 : 0;
        const exponent = bits >>> 23 & 0xff, fraction = bits & 0x7fffff;
        const infinity = 31 << fractionWidth;
        if (exponent === 255 && fraction) return sign | infinity | 1 << (fractionWidth - 1);
        if (!signed && negative) return 0;
        if (exponent >= 143) return sign | infinity;
        const normalShift = 23 - fractionWidth;
        if (exponent < 89 + normalShift) return sign;
        const subnormal = exponent <= 112;
        const shift = subnormal ? 113 + normalShift - exponent : normalShift;
        const mantissa = subnormal ? fraction | 0x800000 : fraction;
        const truncated = mantissa >>> shift;
        const remainder = mantissa & ((1 << shift) - 1), midpoint = 1 << (shift - 1);
        const rounded = truncated + Number(remainder > midpoint || remainder === midpoint && (truncated & 1) !== 0);
        const encodedExponent = (subnormal ? 0 : exponent - 112) << fractionWidth;
        return sign | (encodedExponent + rounded);
    }
    /** The bytes of a WebGPU vertex format ("float32x3": 12, "unorm10-10-10-2": 4) */
    const vertexFormatBytes = format => {
        const m = /^[a-z]+(8|16|32)(?:x([234]))?$/.exec(format);
        return m ? +m[1] / 8 * (+m[2] || 1) : 4;
    };
    /**
     * How a view bound as `kind` is sampled through a copy (VX.swizzleCopies),
     * the view's field holding it: "depthRead" for a depth view bound as a float
     * texture, "swizzled" for a swizzled color view; null: the view itself
     */
    const copyMode = (v, kind) => {
        if (v.texture.samples > 1 && ["texture", "texture-sint", "texture-uint"].includes(kind))
            return "sampleLayers";
        if (v.reinterpreted && !(kind === "texture" && /16[su]norm$/.test(v.f.gpu))) return "reinterpreted";
        if (v.ycbcrConverted) return "ycbcrConverted";
        if (v.f.block > 1 && v.texture.decodeBc) return "bcRead";
        if (kind === "texture" && v.f.hasDepth && v.descriptor.aspect !== "stencil-only" && v.texture.samples <= 1) return "depthRead";
        // Normalized 16-bit textures are unfilterable in WebGPU. A Vulkan
        // nearest sampler still needs a float binding in an auto layout.
        if (kind === "texture" && /16[su]norm$/.test(v.f.gpu) && v.texture.samples === 1) return "swizzled";
        if (v.swizzle && kind === "texture-uint" && v.descriptor.format === "stencil8" && v.texture.samples === 1) return "swizzled";
        if (v.swizzle && !v.f.depth && v.texture.samples <= 1 && kind !== "storage-texture") return "swizzled";
        return null;
    };
    /** VK_FORMAT_R5G6B5_UNORM_PACK16: an rgba8unorm texture whose alpha stays 1 (draws and clears leave it) */
    const R5G6B5 = 4;
    const B4G4R4A4 = 3;
    const A1B5G5R5 = 1000470000;
    // Expand absent channels before applying the image view swizzle.
    // Standard border colors have just four sources: zero, one, RGB, alpha.
    function borderChannels(view) {
        const format = view?.f?.gpu || "";
        const single = view?.f?.depth || /^r[0-9]/.test(format);
        const pair = single || /^rg[0-9]/.test(format);
        const opaque = pair || view?.f?.packed === R5G6B5 || view?.f?.opaqueAlpha || /^(rg11b10|rgb9e5)/.test(format);
        const sources = [0, 1, 2, single ? 0 : 2, pair ? 0 : 2, opaque ? 1 : 3];
        return [0, 1, 2, 3].map(i => sources[view?.swizzle?.[i] ?? (view?.descriptor?.swizzle ?
            "01rgba".indexOf(view.descriptor.swizzle[i]) : i + 2)]);
    }

    /** The color write mask a format's target takes: no alpha into R5G6B5 */
    const alphaMask = f => f && f.packed === R5G6B5 ? 0x7 : 0xF;
    /** The most vertices a draw's packed vertex input has (VX.packVertices) */
    const PACKED_ROWS = 1 << 20;
    const f32 = bits => new Float32Array(new Uint32Array([bits]).buffer)[0];
    const SRGB_TWIN = { "rgba8unorm": "rgba8unorm-srgb", "rgba8unorm-srgb": "rgba8unorm", "bgra8unorm": "bgra8unorm-srgb", "bgra8unorm-srgb": "bgra8unorm" };
    const VIEW_DIMENSION = ["2d", "2d", "3d", "cube", "2d-array", "2d-array", "cube-array"];
    const ADDRESS = ["repeat", "mirror-repeat", "clamp-to-edge", "clamp-to-edge", "mirror-repeat"];
    const INTEGER_MIN_LOD = 0x05000000;
    const INTEGER_MAX_LOD = 0x06000000;
    const INTEGER_BIAS = 0x07000000;
    const UNNORMALIZED_SAMPLER = 0x10000000;
    const LOD_BIAS_SAMPLER = 0x20000000;
    const MIRROR_SAMPLER = 0x40000000;
    const BORDER_COLOR = 0x80000000;
    const COMPARE = ["never", "less", "equal", "less-equal", "greater", "not-equal", "greater-equal", "always"];
    // Absent components of VkClearColorValue can contain arbitrary bits.
    // WebIDL validates all four GPUColor values, even for R and RG targets.
    const floatClear = (format, bits) => {
        const count = /^rg11b10/.test(format) ? 3 : /^r[0-9]/.test(format) ? 1 : /^rg[0-9]/.test(format) ? 2 : 4;
        return bits.map((word, i) => i < count ? f32(word) : 0);
    };
    // NONE and DONT_CARE leave the initial value undefined inside the render area.
    // Loading preserves pixels outside that area.
    const attachmentLoad = op => op === 0 || op === 2 || op === 1000400000 ? "load" : "clear";

    /** Check only the section before the first SPIR-V function. */
    function needsSpecialization(spirv) {
        const words = new Uint32Array(spirv.buffer, spirv.byteOffset, spirv.byteLength >>> 2);
        for (let i = 5; i < words.length;) {
            const size = words[i] >>> 16, opcode = words[i] & 0xFFFF;
            if (!size || size > words.length - i || opcode === 54) break; // OpFunction
            if (opcode >= 48 && opcode <= 52) return true; // OpSpecConstant*
            if (opcode === 331 && words[i + 2] === 38) return true; // OpExecutionModeId LocalSizeId
            if (opcode === 71 && size === 4 && words[i + 2] === 11 && words[i + 3] === 25) return true; // BuiltIn WorkgroupSize
            i += size;
        }
        return false;
    }

    function spirvCapability(shader, capability) {
        const bytes = shader.spirv;
        const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 2);
        for (let i = 5; i + 1 < words.length && words[i] === 0x00020011; i += 2) { // OpCapability
            if (words[i + 1] === capability) return true;
        }
        return false;
    }

    // FloatControls2 works on half bits. Carry decoded values in f32 registers
    // and use the pre-widening Naga offsets and strides for buffer accesses.
    function softwareHalf(code, layouts, entries) {
        if (!code.includes("enable f16;")) return code;
        if (/var<(uniform|push_constant|workgroup)>[^;]*\bf16\b/.test(code))
            throw new Error("software half requires numerical values and direct buffer accesses");
        const blocks = new Map(), helpers = [], fields = [];
        let prefix = "vx_soft_half";
        while (code.includes(prefix)) prefix += "x";
        // FloatControls2 performs arithmetic on the integer representation.
        // Keep NaN payloads in an exactly representable finite range outside
        // binary16 while travelling between those helpers and buffer I/O.
        const raw = /bitcast<vec2<f16>>|bitcast<u32>\(vec2<f16>/.test(code);
        if (raw) {
            helpers.push(`fn ${prefix}_decode(word: u32) -> f32 {
    let bits = word & 65535u;
    if ((bits & 32767u) > 31744u) { return f32(bits + 65536u); }
    return unpack2x16float(bits).x;
}
fn ${prefix}_encode(v: f32) -> u32 {
    if (v >= 65536.0 && v < 131072.0) { return u32(v) - 65536u; }
    return pack2x16float(vec2f(v, 0.0)) & 65535u;
}`);
            code = code.replace(/bitcast<vec2<f16>>\((\w+)\)\.x/g, prefix + "_decode($1)")
                .replace(/bitcast<u32>\(vec2<f16>\((\w+), 0\.0h\)\)/g, prefix + "_encode($1)");
            if (/bitcast<vec2<f16>>|bitcast<u32>\(vec2<f16>/.test(code)) throw new Error("unexpected half reinterpretation");
        }
        // Pointer lowering can leave local aggregate values after replacing
        // their storage with raw words. Only flatten host-visible structures.
        const structures = new Map([...code.matchAll(/struct (\w+) \{([^}]*)\}/g)].map(m => [m[1], m[2]]));
        const visible = new Set([...code.matchAll(/var<(?:storage|uniform)(?:, read_write)?> \w+: (\w+);/g)].map(m => m[1]));
        for (const type of visible) {
            for (const child of structures.get(type)?.match(/\w+/g) || []) if (structures.has(child)) visible.add(child);
        }
        code = code.replace(/struct (\w+) \{([^}]*)\}/g, (decl, type, body) => {
            if (!visible.has(type)) return decl;
            if (!/\bf16\b/.test(body) && !body.match(/\w+/g)?.some(id => blocks.has(id))) return decl;
            const members = body.trim().split("\n").map(line => {
                const member = /^(?:@size\(\d+\) )?(\w+): (.+),$/.exec(line.trim());
                if (!member) throw new Error("unsupported software half member");
                const array = /^array<(.+?)(?:, (\d+)u?)?>$/.exec(member[2]);
                const child = blocks.get(array ? array[1] : member[2]);
                if (child) return { field: member[1], child, array: !!array, count: array?.[2] };
                const shape = /^(?:vec([234])<(f16|f32|u32|i32)>|(f16|f32|u32|i32))$/.exec(array ? array[1] : member[2]);
                if (member[2] === "atomic<u32>") return { field: member[1], atomic: true, scalar: "u32", lanes: 1 };
                const matrix = /^mat([234])x([234])<(f16|f32)>$/.exec(array ? array[1] : member[2]);
                if (matrix) return { field: member[1], scalar: matrix[3], lanes: +matrix[2], columns: +matrix[1],
                    array: !!array, count: array?.[2] };
                if (!shape) throw new Error("unsupported software half field " + member[2]);
                return { field: member[1], scalar: shape[2] || shape[3], lanes: Number(shape[1] || 1),
                    array: !!array, count: array?.[2] };
            });
            blocks.set(type, members);
            return "";
        });
        const declaration = /(@group\((\d+)\)\s+@binding\((\d+)\)\s+)var<(storage|uniform)(, read_write)?> (\w+): (\w+);/g;
        code = code.replace(declaration, (decl, attrs, group, binding, space, write, name, type) => {
            const root = blocks.get(type);
            if (!root) return decl;
            const layout = layouts?.find(([g, b]) => g === +group && b === +binding);
            const members = [];
            const flatten = (list, offsets, parent, path, dims) => {
                if (!offsets || offsets.length !== list.length) throw new Error("missing software half offsets");
                for (const [n, m] of list.entries()) {
                    const [relative, stride, matrixPitch] = offsets[n];
                    const offset = parent + relative;
                    const field = path + "." + m.field;
                    const indices = m.array ? [...dims, { stride, count: m.count, offset, field }] : dims;
                    const access = field + (m.array ? "[]" : "");
                    if (m.child) flatten(m.child, offsets[n][3], offset, access, indices);
                    else members.push({ ...m, field, access, indices, offset, matrixPitch });
                }
            };
            flatten(root, layout?.[3], 0, "", []);
            const uniform = space === "uniform";
            if (uniform) {
                // A padded final matrix can extend beyond Naga's native span.
                for (const m of members) {
                    if (!m.matrixPitch) continue;
                    let end = m.offset + (m.columns - 1) * m.matrixPitch + m.lanes * (m.scalar === "f16" ? 2 : 4);
                    for (const dim of m.indices) end += (dim.count - 1) * dim.stride;
                    layout[2] = Math.max(layout[2], end);
                }
                for (const entry of entries) for (const item of entry.bindings) {
                    if (item[0] === +group && item[1] === +binding) item[3] = align(layout[2], 16);
                }
            }
            const words = uniform ? Math.ceil(layout[2] / 16) * 4 + "u" : `arrayLength(&${name})`;
            const read = at => uniform ? `${name}[(${at}) >> 2u][(${at}) & 3u]` :
                write ? `atomicLoad(&${name}[${at}])` : `${name}[${at}]`;
            const store = `${prefix}_store_${group}_${binding}`;
            if (write && members.some(m => m.scalar === "f16")) {
                // Different invocations can own adjacent halfwords.
                helpers.push(`fn ${store}(half_index: u32, v: f32) {
    let shift = (half_index & 1u) * 16u;
    let bits = ${raw ? prefix + "_encode(v)" : "pack2x16float(vec2<f32>(v, 0.0))"} << shift;
    let index = half_index >> 1u;
    var old = atomicLoad(&${name}[index]);
    loop {
        let next = (old & ~(65535u << shift)) | bits;
        let result = atomicCompareExchangeWeak(&${name}[index], old, next);
        if (result.exchanged) { break; }
        old = result.old_value;
    }
}`);
            }
            for (const member of members) {
                const { scalar, lanes, columns, offset, matrixPitch, indices } = member;
                const stride = indices[0]?.stride || 0;
                if (member.atomic) {
                    if (!write || offset % 4 || indices.length) throw new Error("unsupported software half atomic field");
                    fields.push({ ...member, name, word: offset / 4 });
                    continue;
                }
                const half = scalar === "f16", width = half ? 2 : 4;
                if (offset % width || indices.some(d => !d.stride || d.stride % width || uniform && !d.count))
                    throw new Error("invalid software half offsets");
                const fn = prefix + fields.length;
                const component = half ? "f32" : scalar;
                const vector = lanes === 1 ? component : `vec${lanes}<${component}>`;
                const value = columns ? `mat${columns}x${lanes}<${component}>` : vector;
                const pitch = matrixPitch ? matrixPitch / width : lanes === 3 ? 4 : lanes;
                if (!Number.isInteger(pitch) || pitch < lanes) throw new Error("invalid matrix pitch");
                const extent = columns ? (columns - 1) * pitch + lanes : lanes;
                const params = ["i: u32"], terms = [], checks = [];
                let length;
                for (const [j, dim] of indices.entries()) {
                    const id = j ? "i" + j : "i";
                    if (j) params.push(id + ": u32");
                    if (dim.count) checks.push(`${id} >= ${dim.count}u`);
                    if (!j) {
                        const available = `(${words} - min(${words}, ${dim.offset >> 2}u))`;
                        length = `((${available} * 2u - min(${available} * 2u, ${dim.offset / 2 % 2}u)) / ${stride / 2}u)`;
                        checks.push(`i >= ${length}`);
                    }
                    terms.push(`${id} * ${dim.stride / width}u`);
                }
                if (!indices.length) checks.push(`${words} < ${Math.ceil((offset + width * extent) / 4)}u`);
                const outside = checks.join(" || ");
                const base = `let base = ${offset / width}u + ${terms.join(" + ") || "i * 0u"};`;
                const args = params.join(", ");
                const values = [], stores = [];
                for (let col = 0; col < (columns || 1); col++) {
                    const loads = [];
                    const source = columns ? `v[${col}]` : "v";
                    for (let lane = 0; lane < lanes; lane++) {
                        const at = `(base + ${col * pitch + lane}u)`;
                        const v = lanes === 1 ? source : source + "." + "xyzw"[lane];
                        if (half && !raw && lanes > 1 && lane + 1 < lanes && !(offset % 4 || indices.some(d => d.stride % 4) || pitch % 2 && columns)) {
                            loads.push(`unpack2x16float(${read(at + " >> 1u")})`);
                            stores.push(`atomicStore(&${name}[${at} >> 1u], pack2x16float(${source}.${lane ? "zw" : "xy"}));`);
                            lane++;
                        } else if (half) {
                            loads.push(raw ? `${prefix}_decode(${read(at + " >> 1u")} >> ((${at} & 1u) * 16u))` :
                                `unpack2x16float(${read(at + " >> 1u")})[${at} & 1u]`);
                            stores.push(`${store}(${at}, ${v});`);
                        } else {
                            loads.push(`bitcast<${scalar}>(${read(at)})`);
                            stores.push(`atomicStore(&${name}[${at}], bitcast<u32>(${v}));`);
                        }
                    }
                    values.push(loads.length === 1 ? loads[0] : vector + "(" + loads.join(", ") + ")");
                }
                helpers.push(`fn ${fn}_read(${args}) -> ${value} {
    if (${outside}) { return ${value}(); }
    ${base}
    return ${columns ? value + "(" + values.join(", ") + ")" : values[0]};
}`);
                if (write) helpers.push(`fn ${fn}_write(${args}, v: ${value}) {
    if (${outside}) { return; }
    ${base}
    ${stores.join("\n    ")}
}`);
                if (write && columns) {
                    helpers.push(`fn ${fn}_column(${args}, col: u32, v: ${vector}) {
    if (${outside} || col >= ${columns}u) { return; }
    ${base}
    for (var lane = 0u; lane < ${lanes}u; lane++) {
        let at = base + col * ${pitch}u + lane;
        ${half ? `${store}(at, v[lane]);` : `atomicStore(&${name}[at], bitcast<u32>(v[lane]));`}
    }
}`);
                }
                if (write && lanes > 1) {
                    // Component stores must not write back a stale sibling lane.
                    const at = `base + col * ${pitch}u + lane`;
                    helpers.push(`fn ${fn}_part(${args}, col: u32, lane: u32, v: ${component}) {
    if (${outside} || col >= ${columns || 1}u || lane >= ${lanes}u) { return; }
    ${base}
    ${half ? `${store}(${at}, v);` : `atomicStore(&${name}[${at}], bitcast<u32>(v));`}
}`);
                }
                fields.push({ ...member, name, fn, write, length });
            }
            return attrs + (uniform ? `var<uniform> ${name}: array<vec4<u32>, ${Math.ceil(layout[2] / 16)}>;` :
                `var<storage${write || ""}> ${name}: array<${write ? "atomic<u32>" : "u32"}>;`);
        });
        for (const type of blocks.keys()) {
            if (new RegExp("\\b" + type + "\\b").test(code)) throw new Error("indirect software half block");
        }
        for (const { name, field, access, indices, fn, write, array, length, lanes, columns, atomic, word } of fields) {
            const index = "\\[([^\\[\\];]+)\\]";
            const path = suffix => "\\b" + name + suffix.replaceAll(".", "\\.").replaceAll("[]", index);
            if (atomic) {
                code = code.replace(new RegExp(path(field) + "\\b", "g"), name + "[" + word + "u]");
                continue;
            }
            if (indices.length && !indices[0].count) {
                const outer = path(indices[0].field);
                code = code.replace(new RegExp("arrayLength\\((?:&" + outer + "|\\(&" + outer + "\\))\\)", "g"), length);
            }
            const match = path(access) + (array ? "" : "\\b");
            const substitute = (suffix, emit) => {
                code = code.replace(new RegExp(match + suffix, "g"), (_, ...captures) => {
                    const ids = captures.splice(0, indices.length).map(i => "u32(" + i + ")").join(", ");
                    return emit(ids || "u32(0)", ...captures);
                });
            };
            if (write && lanes > 1) {
                if (columns) substitute(index + " = ([^;]+);",
                    (ids, col, v) => `${fn}_column(${ids}, u32(${col}), ${v});`);
                const component = (columns ? index : "()") + "(?:\\.([xyzw])|" + index + ")";
                substitute(component + " = ([^;]+);", (ids, col, swizzle, lane, v) => {
                    const componentIndex = swizzle ? "xyzw".indexOf(swizzle) : lane;
                    return `${fn}_part(${ids}, u32(${col || 0}), u32(${componentIndex}), ${v});`;
                });
            }
            if (write) substitute(" = ([^;]+);", (ids, v) => `${fn}_write(${ids}, ${v});`);
            substitute("", ids => `${fn}_read(${ids})`);
        }
        for (const { name } of fields) {
            if (new RegExp("\\b" + name + "\\.").test(code)) throw new Error("unsupported software half access " + name);
        }
        const widened = code.replace("enable f16;", "").replace(/\bf16\b/g, "f32")
            .replace(/\b(\d+(?:\.\d*)?(?:e[+-]?\d+)?)h\b/gi, "$1f") + "\n" + helpers.join("\n");
        // Some software adapters pack infinity as 0x7fff. Convert the
        // exponent and significand directly, including ties to even at
        // the normal/subnormal boundary. Use the same conversion for the
        // generated buffer accessors and FloatControls2 intermediates.
        return widened.replace(/\bpack2x16float\(/g, prefix + "_pack(")
            .replace(/\bunpack2x16float\(/g, prefix + "_unpack(") + `
fn ${prefix}_bits(v: f32) -> u32 {
    let bits = bitcast<u32>(v);
    let sign = (bits >> 16u) & 32768u;
    let mag = bits & 0x7fffffffu;
    if (mag > 0x7f800000u) { return sign | 0x7e00u | ((mag >> 13u) & 511u); }
    if (mag >= 0x477ff000u) { return sign | 0x7c00u; }
    if (mag < 0x33000000u) { return sign; }
    if (mag < 0x38800000u) {
        let shift = 126u - (mag >> 23u);
        let mantissa = (mag & 0x7fffffu) | 0x800000u;
        let bias = (1u << (shift - 1u)) - 1u + ((mantissa >> shift) & 1u);
        return sign | ((mantissa + bias) >> shift);
    }
    return sign | ((mag - 0x38000000u + 4095u + ((mag >> 13u) & 1u)) >> 13u);
}
fn ${prefix}_pack(v: vec2f) -> u32 {
    return ${prefix}_bits(v.x) | (${prefix}_bits(v.y) << 16u);
}
fn ${prefix}_value(h: u32) -> f32 {
    let sign = (h & 32768u) << 16u;
    let mag = h & 32767u;
    if (mag < 1024u) {
        return bitcast<f32>(sign | bitcast<u32>(f32(mag) * 0x1p-24f));
    }
    let bias = select(0x38000000u, 0x70000000u, mag >= 31744u);
    return bitcast<f32>(sign | (bias + (mag << 13u)));
}
fn ${prefix}_unpack(word: u32) -> vec2f {
    return vec2f(${prefix}_value(word), ${prefix}_value(word >> 16u));
}
`;
    }

    const usesClipDistance = shader => shader.clipDistance ??= spirvCapability(shader, 32);
    const usesCullDistance = shader => shader.cullDistance ??= spirvCapability(shader, 33);
    const usesTexelBuffer = shader => shader.texelBuffer ??= spirvCapability(shader, 46) || spirvCapability(shader, 47);

    function queriesArrayLength(shader) {
        if (shader.queriesLength !== undefined) return shader.queriesLength;
        const words = new Uint32Array(shader.spirv.buffer, shader.spirv.byteOffset, shader.spirv.byteLength >>> 2);
        for (let at = 5; at < words.length;) {
            const size = words[at] >>> 16;
            if (!size || size > words.length - at || (words[at] & 0xffff) === 68) // OpArrayLength
                return shader.queriesLength = true;
            at += size;
        }
        return shader.queriesLength = false;
    }

    function requiresImageQuery(shader) {
        if (shader.imageQuery !== undefined) return shader.imageQuery;
        const words = new Uint32Array(shader.spirv.buffer, shader.spirv.byteOffset, shader.spirv.byteLength >>> 2);
        let msArray = false;
        for (let at = 5; at < words.length;) {
            const size = words[at] >>> 16, op = words[at] & 0xffff;
            if (!size || size > words.length - at) break;
            if (op === 25 && words[at + 6]) {
                if (words[at + 3] === 6) return shader.imageQuery = true; // multisampled input attachment
                if (words[at + 3] === 1 && words[at + 7] === 1) msArray = true;
            }
            if (op >= 91 && op <= 94 || op === 105 || op === 89 && size >= 8 && (words[at + 6] & 25) || op === 90 ||
                (op === 87 || op === 88) && size >= 7 && (words[at + 5] & 28) || msArray && (op === 95 || op === 104 || op === 107)) return shader.imageQuery = true;
            at += size;
        }
        return shader.imageQuery = false;
    }

    // Each multisampled 32-bit channel uses its own R32Float or
    // RGBA8Uint texture, including for clears inside a render pass.
    const splitSampleFormat = f => /^(r|rg|rgba)32[us]int$/.test(f?.gpu) ||
        f?.gpu === "rgba32float" || f?.gpu === "rg32float";

    // SPIR-V storage image formats indexed by the actual view. WebGPU
    // requires an exact type even for a Vulkan read with undefined texels.
    const storageImageFormats = {
        rgb10a2unorm: 11, rgb10a2uint: 34, rg11b10ufloat: 8,
        rgba16unorm: 10, rg16unorm: 12, rg8unorm: 13, r16unorm: 14, r8unorm: 15,
        rgba16snorm: 16, rg16snorm: 17, rg8snorm: 18, r16snorm: 19, r8snorm: 20,
        rgba32float: 1, rgba16float: 2, r32float: 3, rgba8unorm: 4, rgba8snorm: 5, rg32float: 6, rg16float: 7, r16float: 9,
        rgba32uint: 30, rgba16uint: 31, rgba8uint: 32, r32uint: 33, rg32uint: 35, rg16uint: 36, rg8uint: 37, r16uint: 38, r8uint: 39,
        rgba32sint: 21, rgba16sint: 22, rgba8sint: 23, r32sint: 24, rg32sint: 25, rg16sint: 26, rg8sint: 27, r16sint: 28, r8sint: 29,
    };

    /** Determine the storage-image descriptors that share the atomic buffer representation. */
    function imageAtomicBindings(shader, includeOrdinary = false) {
        if (shader.imageAtomicBindings) return includeOrdinary || shader.imageAtomicBindings.usesAtomicStorage ?
            shader.imageAtomicBindings.bindings : [];
        const words = new Uint32Array(shader.spirv.buffer, shader.spirv.byteOffset, shader.spirv.byteLength >>> 2);
        const images = new Map(), arrays = new Map(), constants = new Map(), pointers = new Map();
        const formats = new Map(), types = new Map(), views = new Map();
        const variables = new Map(), sources = new Map(), bindings = new Map(), coherent = new Set();
        let atomic = false;
        for (let at = 5; at < words.length;) {
            const size = words[at] >>> 16, op = words[at] & 0xffff;
            if (!size || size > words.length - at) break;
            const [a, b, c, , , , g, h] = words.subarray(at + 1, at + size);
            if (op === 25 && c < 4 && g === 2 && h > 0 && h <= 39) formats.set(a, at + 8);
            if (op === 32 && b === 0 && formats.has(c)) types.set(a, formats.get(c));
            if (op === 59 && types.has(a)) views.set(b, types.get(a));
            if (op === 25 && c < 4 && g === 2 && (h === 24 || h === 33)) images.set(a, h === 24 ? 99 : 98);
            if (op === 28 && images.has(b)) arrays.set(a, [images.get(b), c]);
            if (op === 32 && b === 0) {
                if (images.has(c)) pointers.set(a, [images.get(c), 0]);
                if (arrays.has(c)) pointers.set(a, arrays.get(c));
            }
            if (op === 43 && size === 4) constants.set(b, c);
            if (op === 59 && pointers.has(a)) variables.set(b, pointers.get(a));
            if (op === 71 && (b === 33 || b === 34)) {
                if (!bindings.has(a)) bindings.set(a, []);
                bindings.get(a)[34 - b] = c;
            }
            if (op === 71 && (b === 21 || b === 23)) coherent.add(a); // Volatile or Coherent
            if ((op === 61 || op === 65 || op === 66 || op === 83) && (variables.has(c) || sources.has(c)))
                sources.set(b, sources.get(c) ?? c);
            if (op === 60 && variables.has(sources.get(c) ?? c)) atomic = true;
            at += size;
        }
        const usesAtomicStorage = atomic || [...variables.keys()].some(id => coherent.has(id));
        const declared = [...variables].map(([id, [format, length]]) =>
            [...bindings.get(id), format, constants.get(length) ?? 1]);
        if (!usesAtomicStorage && views.size) {
            shader.storageImages = [...views].filter(([id]) => bindings.has(id))
                .map(([id, offset]) => [...bindings.get(id), offset, words[offset]]);
        }
        shader.imageAtomicBindings = { usesAtomicStorage, bindings: declared };
        return includeOrdinary || usesAtomicStorage ? declared : [];
    }

    // Vertex loads may be taken before the draw only when the shader has
    // no operation that can wait for or synchronize with a fragment write.
    function canSnapshotVertexReads(shader) {
        if (spirvCapability(shader, 5345)) return false; // VulkanMemoryModel
        const words = new Uint32Array(shader.spirv.buffer, shader.spirv.byteOffset, shader.spirv.byteLength >>> 2);
        for (let at = 5; at < words.length;) {
            const length = words[at] >>> 16, op = words[at] & 0xffff;
            if (!length || length > words.length - at) return false;
            const decoration = op === 71 ? words[at + 2] : op === 72 ? words[at + 3] : 0;
            if (op === 224 || op === 225 || op >= 227 && op <= 242 || op === 318 || op === 319 ||
                op === 5614 || op === 5615 || op === 6035 || decoration === 21 || decoration === 23 ||
                op === 61 && length > 4 && (words[at + 4] & 1)) return false;
            at += length;
        }
        return true;
    }

    function geometryUnsupportedBuiltin(shader, allowViewportIndex = false) {
        const bytes = shader.spirv;
        const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 2);
        for (let i = 5; i + 1 < words.length && words[i] === 0x00020011; i += 2) {
            // OpCapability: GeometryPointSize, ClipDistance, CullDistance, MultiViewport, GeometryStreams.
            const capability = words[i + 1];
            if ([24, 32, 33, 54].includes(capability) || capability === 57 && !allowViewportIndex) return true;
        }
        return false;
    }

    function spirvBuiltin(shader, builtin) {
        const bytes = shader.spirv;
        const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 2);
        for (let i = 5; i < words.length;) {
            const count = words[i] >>> 16, op = words[i] & 0xffff;
            if (!count || i + count > words.length || op === 54) break;
            // OpDecorate and OpMemberDecorate, decoration BuiltIn.
            if (op === 71 && count === 4 && words[i + 2] === 11 && words[i + 3] === builtin ||
                op === 72 && count === 5 && words[i + 3] === 11 && words[i + 4] === builtin) return true;
            i += count;
        }
        return false;
    }

    /** Keep native point rasterization when every PointSize store is the default size. */
    function unitPointSize(shader) {
        if (!spirvBuiltin(shader, 1)) return true;
        const bytes = shader.spirv;
        const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 2);
        const members = new Map(), pointerTypes = new Map(), constants = new Map();
        const structures = new Map(), points = new Set();
        const declaredStructTypes = new Set(), directPoints = new Set();
        let declarations = true;
        for (let i = 5; i < words.length;) {
            const count = words[i] >>> 16, op = words[i] & 0xffff;
            if (!count || i + count > words.length) return false;
            const w = words.subarray(i + 1, i + count);
            i += count;
            if (op === 54) declarations = false; // OpFunction
            if (declarations) {
                if (op === 71 && w[1] === 11 && w[2] === 1) directPoints.add(w[0]);
                if (op === 72 && w[2] === 11 && w[3] === 1) members.set(w[0], w[1]);
                if (op === 32 && w[1] === 3) pointerTypes.set(w[0], w[2]); // Output
                if (op === 43 && w.length === 3) constants.set(w[1], w[2]);
                if (op === 59 && w[2] === 3) {
                    const type = pointerTypes.get(w[0]);
                    if (members.has(type)) {
                        declaredStructTypes.add(type);
                        structures.set(w[1], members.get(type));
                    }
                    if (directPoints.has(w[1])) points.add(w[1]);
                    if ((points.has(w[1]) || structures.has(w[1])) && w.length !== 3) return false;
                }
                continue;
            }
            if (op === 65 || op === 66) { // OpAccessChain or OpInBoundsAccessChain
                if (points.has(w[2])) return false;
                if (structures.has(w[2])) {
                    const member = constants.get(w[3]);
                    if (member === undefined) return false;
                    if (member === structures.get(w[2])) {
                        if (w.length !== 4) return false;
                        points.add(w[1]);
                    }
                }
            } else if (op === 62) { // OpStore
                if (structures.has(w[0]) || structures.has(w[1]) || points.has(w[1]) ||
                    points.has(w[0]) && constants.get(w[1]) !== 0x3f800000) return false;
            } else if (op !== 61 && w.some(id => points.has(id) || structures.has(id))) {
                // A load can read PointSize. Other uses may escape the pointer.
                return false;
            }
        }
        return declaredStructTypes.size === members.size && [...directPoints].every(id => points.has(id));
    }

    function geometryViewports(regions) {
        const rect = values => Array.isArray(values) && values.length === 4 &&
            values.every(Number.isSafeInteger) && values[0] >= 0 && values[1] >= 0 &&
            values[2] > 0 && values[3] > 0;
        if (!Array.isArray(regions) || !regions.length || regions.length > 16)
            throw new Error("experimental geometry viewport routing requires one to sixteen regions");
        for (const [index, region] of regions.entries()) {
            const { viewport, scissor } = region || {};
            if (!Array.isArray(viewport) || viewport.length !== 6 || !rect(viewport.slice(0, 4)) ||
                !rect(scissor) || !viewport.slice(4).every(Number.isFinite) ||
                viewport[4] < 0 || viewport[4] > viewport[5] || viewport[5] > 1)
                throw new Error("experimental geometry viewport routing requires positive static rectangles and ordered depth ranges");
            const [x, y, w, h] = viewport, [sx, sy, sw, sh] = scissor;
            if (sx < x || sy < y || sx + sw > x + w || sy + sh > y + h)
                throw new Error("experimental geometry scissor must be contained in its viewport");
            // Distinct scissor regions cannot access the same attachment samples.
            for (let j = 0; j < index; j++) {
                const [ox, oy, ow, oh] = regions[j].scissor;
                if (sx < ox + ow && ox < sx + sw && sy < oy + oh && oy < sy + sh)
                    throw new Error("experimental geometry scissors must be disjoint");
            }
        }
        return regions;
    }

    const triangleIndices = topology => topology === 3 ? "vec3u(3u * prim, 3u * prim + 1u, 3u * prim + 2u)" :
        topology === 4 ? "vec3u(prim, prim + 1u + (prim & 1u), prim + 2u - (prim & 1u))" :
        "vec3u(prim + 1u, prim + 2u, 0u)";

    function shaderEntryIndex(translation, stage) {
        const kind = { 1: "vertex", 16: "fragment", 32: "compute" }[stage.stage];
        return translation.entries.findIndex(entry => entry.name === stage.entry && (!kind || entry.stage === kind));
    }

    function activeViews(mask) {
        const views = [];
        for (let index = 0; mask; index++, mask >>>= 1) if (mask & 1) views.push(index);
        return views;
    }

    /** Specialize ViewIndex for a replay layer or DeviceIndex for the single physical device. */
    function specializeIndex(shader, index, device = false) {
        const capability = device ? 4437 : 4439, builtin = device ? 4438 : 4440;
        const extension = device ? "SPV_KHR_device_group" : "SPV_KHR_multiview";
        const words = new Uint32Array(shader.spirv.buffer, shader.spirv.byteOffset, shader.spirv.byteLength >>> 2);
        const instructions = [], inputs = new Set();
        let enabled = false;
        for (let at = 5; at < words.length;) {
            const length = words[at] >>> 16;
            if (!length || length > words.length - at) throw new Error("invalid SPIR-V in index specialization");
            const inst = words.subarray(at, at + length);
            at += length;
            instructions.push(inst);
            if ((inst[0] & 0xffff) === 17 && inst[1] === capability) enabled = true;
            if ((inst[0] & 0xffff) === 71 && inst[2] === 11 && inst[3] === builtin) inputs.add(inst[1]);
        }
        if (!inputs.size && !enabled) return shader;
        const output = Array.from(words.subarray(0, 5)), pointers = new Map(), constants = new Map(), definitions = [];
        const emit = (opcode, args) => output.push((1 + args.length) << 16 | opcode, ...args);
        let globals = true;
        for (const inst of instructions) {
            const op = inst[0] & 0xffff;
            if (op === 32) pointers.set(inst[1], inst[3]); // OpTypePointer
            if (op === 59 && inputs.has(inst[2])) { // OpVariable
                const type = pointers.get(inst[1]);
                if (!type || inst[3] !== 1) throw new Error("unsupported SPIR-V index input");
                const id = output[3]++;
                definitions.push([type, id, index]);
                constants.set(inst[2], id);
                continue;
            }
            if (op === 17 && inst[1] === capability || (op === 71 || op === 5) && inputs.has(inst[1])) continue;
            if (op === 10) { // OpExtension
                const name = new Uint8Array(inst.buffer, inst.byteOffset + 4, inst.byteLength - 4);
                if (new TextDecoder().decode(name).split("\0", 1)[0] === extension) continue;
            }
            if (op === 15) { // OpEntryPoint: omit the replaced input from the interface
                let end = 3;
                while (end < inst.length) {
                    const part = inst[end++];
                    if (!(part & 255) || !(part & 0xff00) || !(part & 0xff0000) || !(part >>> 24)) break;
                }
                emit(op, [...inst.subarray(1, end), ...inst.subarray(end).filter(id => !inputs.has(id))]);
                continue;
            }
            if (op === 54 && globals) { // OpFunction: constants precede function bodies
                for (const def of definitions) emit(43, def);
                globals = false;
            }
            if (op === 61 && constants.has(inst[3])) { // OpLoad -> OpCopyObject
                emit(83, [inst[1], inst[2], constants.get(inst[3])]);
                continue;
            }
            for (const word of inst) output.push(word);
        }
        return { spirv: new Uint8Array(Uint32Array.from(output).buffer), translations: new Map() };
    }

    // A WebGPU blend constant supplies either RGB or replicated alpha.
    // Fold a static source factor into the fragment result, leaving the
    // destination factor to fixed-function blending. Preserve source alpha.
    function scaleBlendSource(shader, factor, normalized) {
        const words = new Uint32Array(shader.spirv.buffer, shader.spirv.byteOffset, shader.spirv.byteLength >>> 2);
        const floats = new Set(), vectors = new Map(), pointers = new Map(), locations = new Set();
        let entry, output, vector, scalar, firstFunction, glsl, memoryModel;
        const returns = [];
        let active = false;
        for (let i = 5; i < words.length;) {
            const n = words[i] >>> 16, op = words[i] & 0xffff;
            if (!n || i + n > words.length) throw new Error("invalid fragment module");
            if (op === 11 && n === 6 && words[i+2] === 0x4c534c47 && words[i+3] === 0x6474732e &&
                words[i+4] === 0x3035342e) glsl = words[i+1];
            if (op === 14) memoryModel = i;
            if (op === 15 && words[i+1] === 4) {
                if (entry) return null;
                entry = words[i+2];
            }
            if (op === 71 && words[i+2] === 30 && words[i+3] === 0) locations.add(words[i+1]);
            if (op === 22 && words[i+2] === 32) floats.add(words[i+1]);
            if (op === 23 && words[i+3] === 4 && floats.has(words[i+2])) vectors.set(words[i+1], words[i+2]);
            if (op === 32 && words[i+2] === 3) pointers.set(words[i+1], words[i+3]);
            if (op === 59 && words[i+3] === 3 && locations.has(words[i+2])) {
                if (output) return null;
                output = words[i+2];
                vector = pointers.get(words[i+1]);
                scalar = vectors.get(vector);
            }
            if (op === 54) {
                firstFunction ??= i;
                active = words[i+2] === entry;
            }
            if (active && op === 253) returns.push(i);
            i += n;
        }
        if (!scalar || !returns.length) return null;
        const code = Array.from(words.subarray(0, firstFunction));
        const bits = new Uint32Array(new Float32Array([...factor, 1]).buffer);
        const constants = Array.from(bits, value => {
            const id = code[3]++;
            code.push(4 << 16 | 43, scalar, id, value);
            return id;
        });
        const scale = code[3]++;
        code.push(7 << 16 | 44, vector, scale, ...constants);
        // Fixed-point blending clamps before applying the source factor.
        // Multiplying an out-of-range fragment first changes the result.
        let low, high;
        if (normalized) {
            if (!glsl) {
                if (!memoryModel) return null;
                glsl = code[3]++;
                code.splice(memoryModel, 0, 6 << 16 | 11, glsl, 0x4c534c47, 0x6474732e, 0x3035342e, 0);
            }
            const zero = code[3]++, one = constants[3];
            low = code[3]++;
            high = code[3]++;
            code.push(4 << 16 | 43, scalar, zero, 0,
                7 << 16 | 44, vector, low, zero, zero, zero, zero,
                7 << 16 | 44, vector, high, one, one, one, one);
        }
        let from = firstFunction;
        for (const at of returns) {
            for (; from < at; from++) code.push(words[from]);
            const color = code[3]++, scaled = code[3]++;
            code.push(4 << 16 | 61, vector, color, output);
            const source = normalized ? code[3]++ : color;
            if (normalized) code.push(8 << 16 | 12, vector, source, glsl, 43, color, low, high);
            code.push(5 << 16 | 133, vector, scaled, source, scale,
                3 << 16 | 62, output, scaled);
        }
        for (; from < words.length; from++) code.push(words[from]);
        return { ...shader, spirv: new Uint8Array(Uint32Array.from(code).buffer), translations: new Map() };
    }

    // WebGPU dispatches always start at zero. Offset only reads of
    // WorkgroupId and GlobalInvocationId. NumWorkgroups remains the
    // requested extent, and local IDs do not change.
    function dispatchBaseShader(shader, base, size) {
        const words = new Uint32Array(shader.spirv.buffer, shader.spirv.byteOffset, shader.spirv.byteLength >>> 2);
        const ids = new Map(), types = new Map(), inputs = new Map();
        const output = Array.from(words.subarray(0, 5));
        const emit = (op, ...args) => output.push((args.length + 1) << 16 | op, ...args);
        const fresh = () => output[3]++;
        for (let i = 5; i < words.length;) {
            const n = words[i] >>> 16, op = words[i] & 65535;
            if (!n || i + n > words.length) throw new Error("invalid dispatch base module");
            const w = words.subarray(i, i + n);
            i += n;
            if (op === 71 && w[2] === 11 && (w[3] === 26 || w[3] === 28)) ids.set(w[1], w[3]);
            if (op === 23 || op === 32) types.set(w[1], w);
            if (op === 59 && ids.has(w[2])) {
                const vector = types.get(w[1])?.[3], scalar = types.get(vector)?.[2];
                if (!scalar) throw new Error("unsupported dispatch base input");
                const parts = Array.from(base, (value, axis) => {
                    const id = fresh();
                    emit(43, scalar, id, ids.get(w[2]) === 26 ? value : Math.imul(value, size[axis]));
                    return id;
                });
                const delta = fresh();
                emit(44, vector, delta, ...parts);
                inputs.set(w[2], { delta });
            }
            if ((op === 65 || op === 66) && inputs.has(w[3])) {
                if (n !== 5) throw new Error("invalid dispatch base component access");
                inputs.set(w[2], { delta: inputs.get(w[3]).delta, index: w[4] });
            }
            if (op === 83 && inputs.has(w[3])) inputs.set(w[2], inputs.get(w[3]));
            if (op === 61 && inputs.has(w[3])) {
                const { delta, index } = inputs.get(w[3]);
                const value = fresh(), shift = index ? fresh() : delta;
                emit(61, w[1], value, ...w.subarray(3));
                if (index) emit(77, w[1], shift, delta, index); // OpVectorExtractDynamic
                emit(128, w[1], w[2], value, shift); // OpIAdd
            } else for (const word of w) output.push(word);
        }
        return ids.size ? { spirv: new Uint8Array(Uint32Array.from(output).buffer), translations: new Map() } : shader;
    }

    class SerialComputeError extends Error {}
    const { PreciseOcclusionCounter, PreciseOcclusionError = Error, appendFragmentOutput } = global.V86VXPreciseOcclusion || {};

    class VXExecutor {
        /**
         * @param options { device, formats: VkFormat -> [WebGPU format, capabilities, vertex format, bytes] }
         */
        constructor(options) {
            this.device = options.device;
            this.experimentalSerialCompute = options.experimentalSerialCompute === true;
            this.experimentalFragmentClipDistance = options.experimentalFragmentClipDistance === true;
            this.experimentalHelperQuery = options.experimentalHelperQuery === true;
            this.experimentalPreciseOcclusion = options.experimentalPreciseOcclusion === true;
            this.fragmentSources = new WeakMap();
            this.formats = options.formats || global.V86VenusFormats || {};
            /** a pipeline's buffers' least binding sizes (group << 16 | binding), by its groups (which its variants share) */
            this.bindingSizes = new WeakMap();
            this.descriptorMappings = new WeakMap();
            this.capturedDescriptors = new WeakMap();
            // { surface(sid) }: GX's surfaces, for images Venus imports from virtio-gpu resources
            this.peer = options.peer || null;
            this.objects = new Map();
            this.encoderInstance = null;
            this.pending = [];
            this.transient = [];
            this.pipelines = new Map();
            this.warned = new Set();
            this.warnings = [];
            this.errors = 0;
            this.stats = { batches: 0, commands: 0, readbacks: 0, submits: 0, draws: 0, dispatches: 0, pipelines: 0 };
            if (this.experimentalSerialCompute) this.stats.serialDispatches = 0;
            if (this.experimentalHelperQuery) this.stats.helperQueryDraws = 0;
            this.write = null;
            this.nagaUrl = options.nagaUrl || global.V86VenusNagaUrl || (SCRIPT ? new URL("vx_naga.wasm", SCRIPT).href : "vx_naga.wasm");
            this.naga = null;
            this.pass = null;
            this.computePass = null;
            this.queryResolves = [];
            this.passUpdates = [];
            this.passMirrors = [];
            this.passTimestamps = [];
            this.timestampQuery = null;
            this.activeQuery = -1;
            this.nativeQueryParts = null;
            this.preciseOcclusion = null;
            this.ones = null;
            // transform feedback: each counter's bytes (memory:offset -> value), as End wrote it; the active query
            this.xfbCounters = new Map();
            this.xfbQuery = null;
            this.resetState();
        }

        resetState() {
            this.state = {
                graphics: null, compute: null, pipelineApplied: false,
                // group contents by bind point (0 graphics, 1 compute): group -> { version, descriptors }
                groups: [new Map(), new Map()], groupVersion: 0,
                vertex: [], vertexDirty: true, index: null, indexDirty: true,
                push: new Uint8Array(256), stagedPush: new Map(), pushVersion: 0,
                viewport: null, scissor: null, blend: null, stencilReference: 0, stencilMasks: [0xFF, 0xFF], stencilBack: [0xFF, 0xFF, 0], dynamicDirty: true,
                raster: new Map(), stencilOps: [null, null], vertexStrides: [],
                passWidth: 0, passHeight: 0,
                // transform feedback: the buffers ({ memory, offset, size } by binding), whether it is active, the bytes captured into each
                xfb: { buffers: [], active: false, written: [0, 0, 0, 0] },
            };
        }

        /** a JSON body: the bytes after `skip` dwords */
        json(b, skip) {
            const bytes = new Uint8Array(b.buffer, b.byteOffset + skip * 4, b.byteLength - skip * 4);
            let end = bytes.length;
            while (end && !bytes[end - 1]) end--;
            return JSON.parse(new TextDecoder().decode(bytes.subarray(0, end)));
        }

        warn(key, text) {
            if (this.warned.has(key)) return;
            this.warned.add(key);
            if (this.warnings.length < 100) this.warnings.push(text);
            console.warn("[vx] " + text);
        }

        reset() {
            this.nativeQueryParts = null;
            this.flushEncoder();
            for (const object of this.objects.values()) this.release(object);
            this.objects.clear();
            this.timestampQuery?.set.destroy();
            this.timestampQuery?.buffer.destroy();
            this.timestampQuery?.color.destroy();
            this.timestampQuery = null;
            this.depthVisibilityMask?.texture.destroy();
            this.depthVisibilityMask = null;
        }

        release(object) {
            if (object.kind === "memory") {
                object.backing?.destroy();
                return;
            }
            if (object.buffer) object.buffer.destroy();
            if (object.querySet) object.querySet.destroy();
            object.sampleLayers?.texture.destroy();
            object.bcRead?.texture.destroy();
            object.reinterpreted?.texture.destroy();
            object.ycbcrConverted?.texture.destroy();
            // (an imported image's texture is its GX surface's)
            if (object.texture && object.kind === "texture" && !object.borrowed) {
                for (const texture of object.planes?.map(plane => plane.texture) ||
                    object.rgba32Samples?.flat() || object.layerTextures || [object.texture]) texture.destroy();
            }
        }

        /**
         * Run a VX batch
         * @param bytes Uint8Array
         * @param options { writeResponse(offset, bytes) }
         */
        async submit(bytes, options) {
            this.write = options.writeResponse;
            if (bytes.byteOffset & 3) bytes = bytes.slice();
            const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 2);
            if (words[0] !== VX_MAGIC) throw new Error("not a VX batch");
            const end = Math.min(words[2], words.length);
            this.stats.batches++;
            const serialBefore = this.stats.serialDispatches;
            const helperBefore = this.stats.helperQueryDraws;
            const submitsBefore = this.stats.submits;
            // (WebGPU's validation errors come later: what a batch did wrong is warned about)
            this.device.pushErrorScope("validation");
            let multiview = null;
            for (let at = 4; at + 2 <= end;) {
                const op = words[at], n = words[at + 1];
                const body = words.subarray(at + 2, at + 2 + n);
                at += 2 + n;
                this.stats.commands++;
                try {
                    if (multiview) {
                        if (op === VX.END_PASS) {
                            const { desc, commands } = multiview;
                            multiview = null;
                            if (desc.view_mask || desc.splitPlanes) await this.replayViewsOrColors(desc, commands);
                            else await this.replayLayers(desc, commands);
                        } else multiview.commands.push([op, body]);
                        continue;
                    }
                    if (op === VX.BEGIN_PASS) {
                        const desc = this.json(body, 0);
                        if (!desc.split_attachments && (this.passNeedsDrawSplits(words, at, end) ||
                            desc.colors.some(c => c?.resolve && this.objects.get(c.resolve)?.texture.volume)))
                            desc.split_attachments = true;
                        if (desc.view_mask && desc.precise_occlusion)
                            throw new PreciseOcclusionError("precise occlusion with multiview is unsupported");
                        if (!desc.view_mask && !desc.depth && !(desc.layers > 1) && desc.colors.length > 1 &&
                            desc.colors.every(c => c && this.objects.get(c.view)?.texture.rgba32Samples))
                            desc.splitPlanes = true;
                        if (desc.view_mask || desc.layers > 1 || desc.splitPlanes) multiview = { desc, commands: [] };
                        else this.beginPass(desc);
                        continue;
                    }
                    const r = this.command(op, body);
                    // (pipelines wait for their shaders' translation)
                    if (r && r.then) await r;
                } catch (error) {
                    if (this.experimentalPreciseOcclusion && error instanceof PreciseOcclusionError)
                        this.discardPreciseBatch();
                    if (error instanceof SerialComputeError || this.experimentalPreciseOcclusion && error instanceof PreciseOcclusionError) {
                        await this.device.popErrorScope();
                        throw error;
                    }
                    this.errors++;
                    this.warn("exception:" + op + ":" + error.message, "VX op " + op + " failed: " + (error.stack || error));
                }
            }
            if (this.preciseOcclusion) {
                this.discardPreciseBatch();
                await this.device.popErrorScope();
                throw new PreciseOcclusionError("precise occlusion render pass has no end");
            }
            this.endPasses();
            this.flushEncoder();
            const validation = this.device.popErrorScope();
            if (this.stats.serialDispatches !== serialBefore) {
                const error = await validation;
                if (error) throw new SerialComputeError("experimental Vulkan memory model: " + error.message);
            } else if (this.stats.helperQueryDraws !== helperBefore) {
                const error = await validation;
                if (error) throw new Error("experimental helper invocation: " + error.message);
            } else if (this.experimentalPreciseOcclusion) {
                const error = await validation;
                if (error) throw new PreciseOcclusionError(error.message);
            } else validation.then(error => {
                if (!error) return;
                this.errors++;
                this.warn("validation:" + error.message.slice(0, 80), "WebGPU: " + error.message);
            });
            const pending = this.pending.splice(0);
            // A Vulkan submission can signal a fence without any mapped
            // writes. Its acknowledgement still represents GPU completion.
            if (this.stats.submits !== submitsBefore) pending.push(this.device.queue.onSubmittedWorkDone());
            if (pending.length) await Promise.all(pending);
        }

        command(op, b) {
            switch (op) {
                case VX.MEMORY_CREATE: return this.createMemory(b[0], b[1] + b[2] * 0x100000000, b.length > 3 ? b.subarray(3) : null);
                case VX.DESTROY: {
                    const object = this.objects.get(b[0]);
                    if (object) {
                        // Shader and pipeline handles own no destructible GPU
                        // storage. Dropping a temporary module during a draw
                        // must not finish its enclosing render pass.
                        if (object.kind !== "shader" && object.kind !== "pipeline") this.flushEncoder();
                        this.release(object);
                    }
                    this.objects.delete(b[0]);
                    return;
                }
                case VX.MEMORY_WRITE: return this.writeMemory(b);
                case VX.MEMORY_READ: return this.readMemory(b);
                case VX.TEXTURE_CREATE: return this.createTexture(b);
                case VX.TEXTURE_COMPOSE: return this.composeTexture(b);
                case VX.VIEW_CREATE: return this.createView(b);
                case VX.SAMPLER_CREATE: return this.createSampler(b);
                case VX.BEGIN:
                    this.state.raster.clear();
                    this.state.stencilOps.fill(null);
                    this.state.vertexStrides.length = 0;
                    if (this.state.stagedPush.size) {
                        this.state.stagedPush.clear();
                        this.state.pushVersion++;
                    }
                    return;
                case VX.END:
                    if (this.preciseOcclusion) throw new PreciseOcclusionError("precise occlusion render pass has no end");
                    this.stats.submits++;
                    return this.flushEncoder();
                case VX.COMPUTE_BARRIER: return this.endComputePass();
                case VX.COPY_BUFFER: {
                    if (!this.pass) return this.copyBuffer(b);
                    // Internal device-address packing can precede a draw.
                    const query = this.endDescriptorPass();
                    this.copyBuffer(b);
                    this.resumeDescriptorPass(query);
                    return;
                }
                case VX.COPY_BUFFER_ROWS: return this.copyBufferRows(b);
                case VX.FILL_BUFFER: return this.fillBuffer(b);
                case VX.UPDATE_BUFFER: return this.updateBuffer(b);
                case VX.COPY_BUFFER_IMAGE: return this.copyBufferImage(b);
                case VX.COPY_IMAGE: return this.copyImage(b);
                case VX.BLIT_IMAGE: return this.blitImage(b);
                case VX.CLEAR_IMAGE: return this.clearImage(b);
                case VX.RESOLVE_IMAGE: return this.resolveImage(b);
                case VX.SHADER_CREATE: {
                    this.objects.set(b[0], { kind: "shader", spirv: new Uint8Array(b.buffer, b.byteOffset + 8, b[1]).slice(), translations: new Map() });
                    return;
                }
                case VX.PIPELINE_CREATE: return this.createPipeline(b[0], this.json(b, 1));
                case VX.BEGIN_PASS: return this.beginPass(this.json(b, 0));
                case VX.END_PASS: {
                    if (this.preciseOcclusion?.query) throw new PreciseOcclusionError("precise occlusion query has no end");
                    this.endPass();
                    this.preciseOcclusion = null;
                    if (this.passDesc) {
                        if (this.passDesc.split_attachments) this.resolveColorPass(this.passDesc);
                        this.resolveRgba32Pass(this.passDesc);
                        this.resolveShaderPass(this.passDesc);
                    }
                    // (the depth and stencil resolved, VK_KHR_depth_stencil_resolve's sample zero)
                    const depth = this.passDesc && this.passDesc.depth;
                    if (depth && depth.resolve) this.resolveDepthStencil(depth, this.passDesc.view_index);
                    return;
                }
                case VX.BIND_PIPELINE: {
                    const p = this.objects.get(b[0]);
                    if (p && p.kind === "pipeline") {
                        if (p.compute) this.state.compute = p;
                        else { this.state.graphics = p.colorPlanes?.[this.passDesc?.colorIndex] || p.views?.get(this.passDesc?.view_index) || p; this.state.pipelineApplied = false; }
                    }
                    return;
                }
                case VX.SET_BIND_GROUP: return this.setBindGroup(b);
                case VX.SET_VERTEX_BUFFER: {
                    this.state.vertex[b[0]] = { memory: b[1], offset: b[2] + b[3] * 0x100000000, size: b[4] + b[5] * 0x100000000 };
                    if (b.length > 6) this.state.vertexStrides[b[0]] = b[6];
                    this.state.vertexDirty = true;
                    return;
                }
                case VX.SET_INDEX_BUFFER:
                    this.state.index = { memory: b[0], offset: b[1] + b[2] * 0x100000000, size: b[3] + b[4] * 0x100000000, type: b[5] };
                    this.state.indexDirty = true;
                    return;
                case VX.SET_PUSH_CONSTANTS: {
                    this.state.push.set(new Uint8Array(b.buffer, b.byteOffset + 8, Math.min(b[1], 256 - b[0])), b[0]);
                    this.state.pushVersion++;
                    return;
                }
                case VX.SET_STAGE_PUSH_CONSTANTS: {
                    const values = new Uint8Array(b.buffer, b.byteOffset + 12, Math.min(b[1], 256 - b[0]));
                    for (let stage = 1; stage <= 32; stage <<= 1) {
                        if (!(b[2] & stage)) continue;
                        let target = this.state.stagedPush.get(stage);
                        if (!target) this.state.stagedPush.set(stage, target = new Uint8Array(256));
                        target.set(values, b[0]);
                    }
                    this.state.pushVersion++;
                    return;
                }
                case VX.SET_VIEWPORT: this.state.viewport = Array.from(b.subarray(0, 6), f32); this.state.dynamicDirty = true; return;
                case VX.SET_SCISSOR: this.state.scissor = [b[0] | 0, b[1] | 0, b[2], b[3]]; this.state.dynamicDirty = true; return;
                case VX.SET_BLEND_CONSTANTS: this.state.blend = Array.from(b.subarray(0, 4), f32); this.state.dynamicDirty = true; return;
                case VX.SET_STENCIL_REFERENCE:
                    if (b[0] & 1) this.state.stencilReference = b[1];
                    if (b[0] & 2) this.state.stencilBack[2] = b[1];
                    this.state.dynamicDirty = true;
                    return;
                // (the front face's: WebGPU has one pair for both faces)
                // (the back face's: stencilBack, compare and write masks and reference)
                case VX.SET_STENCIL_COMPARE_MASK:
                    if (b[0] & 1) this.state.stencilMasks[0] = b[1] & 0xFF;
                    if (b[0] & 2) this.state.stencilBack[0] = b[1] & 0xFF;
                    return;
                case VX.SET_STENCIL_WRITE_MASK:
                    if (b[0] & 1) this.state.stencilMasks[1] = b[1] & 0xFF;
                    if (b[0] & 2) this.state.stencilBack[1] = b[1] & 0xFF;
                    return;
                case VX.SET_DEPTH_BIAS: this.state.depthBias = Array.from(b.subarray(0, 3), f32); return;
                case VX.SET_DYNAMIC_STATE:
                    if (b[0] === DYNAMIC.STENCIL_OP) {
                        const face = { compare: COMPARE[b[5]], failOp: STENCIL_OP[b[2]], depthFailOp: STENCIL_OP[b[4]], passOp: STENCIL_OP[b[3]] };
                        if (b[1] & 1) this.state.stencilOps[0] = face;
                        if (b[1] & 2) this.state.stencilOps[1] = face;
                    } else this.state.raster.set(b[0], b[1]);
                    return;
                case VX.DRAW: return this.draw(b, 0);
                case VX.DRAW_INDEXED: return this.draw(b, 1);
                case VX.DRAW_INDIRECT: return this.draw(b, 2);
                case VX.DISPATCH: return this.dispatch(b, false);
                case VX.DISPATCH_INDIRECT: return this.dispatch(b, true);
                case VX.CLEAR_ATTACHMENTS:
                    return this.clearAttachments(this.json(b, 0));
                case VX.QUERY_POOL_CREATE:
                    if (b[1] === 0) this.objects.set(b[0], { kind: "queries", querySet: this.device.createQuerySet({ type: "occlusion", count: Math.max(1, b[2]) }) });
                    // (transform feedback's: the captures count the primitives)
                    if (b[1] === QUERY_XFB) this.objects.set(b[0], { kind: "queries", xfb: true, count: b[2] });
                    return;
                case VX.BEGIN_QUERY:
                    if (this.objects.get(b[0]) && this.objects.get(b[0]).xfb) { this.xfbQuery = { pool: b[0], query: b[1], written: 0, needed: 0 }; return; }
                    if (this.preciseOcclusion) {
                        if (!this.pass || this.passInfo.occlusion !== b[0] || b[1] >= this.objects.get(b[0]).querySet.count)
                            throw new PreciseOcclusionError("precise occlusion query is outside its pool's render pass");
                        return this.preciseOcclusion.begin(b[0], b[1]);
                    }
                    if (this.pass && this.passInfo.occlusion === b[0]) {
                        this.nativeQueryParts = null;
                        this.beginNativeQuery(b[1]);
                    }
                    else this.warn("query-outside", "an occlusion query outside of a render pass, or of another pool than the pass's");
                    return;
                case VX.END_QUERY: {
                    if (this.xfbQuery && this.xfbQuery.pool === b[0] && this.xfbQuery.query === b[1]) {
                        // (two u64, primitives written and needed; the queue's write goes before this encoder)
                        const q = this.xfbQuery, memory = this.memory(b[2]);
                        this.xfbQuery = null;
                        if (memory && b[1] * 16 + 16 <= memory.buffer.size) this.device.queue.writeBuffer(memory.buffer, b[1] * 16,
                            new Uint32Array([q.written >>> 0, Math.floor(q.written / 0x100000000), q.needed >>> 0, Math.floor(q.needed / 0x100000000)]));
                        return;
                    }
                    if (this.preciseOcclusion) return this.preciseOcclusion.end(b[0], b[1], this.memory(b[2]), b[3]);
                    if (!this.pass || this.activeQuery !== b[1]) return;
                    const memory = this.memory(b[2]);
                    if (this.nativeQueryParts) {
                        this.finishNativeQuerySegment();
                        if (memory) this.publishQueryResult(this.nativeQueryParts.total, 0, memory, b[1], b[3]);
                        this.nativeQueryParts = null;
                        this.resumePass(true);
                        return;
                    }
                    this.pass.endOcclusionQuery();
                    this.activeQuery = -1;
                    const pool = this.objects.get(b[0]);
                    if (pool && memory) this.queryResolves.push([pool.querySet, b[1], memory, b[3]]);
                    return;
                }
                case VX.COPY_QUERY_RESULTS: return this.copyQueryResults(b);
                case VX.WRITE_TIMESTAMP: return this.writeTimestamp(b);
                case VX.TEXTURE_READ: return this.readTexture(b);
                case VX.TEXTURE_WRITE: return this.writeTexture(b);
                case VX.TEXTURE_IMPORT: return this.importTexture(b);
                case VX.XFB_BIND:
                    this.state.xfb.buffers[b[0] & 3] = { memory: b[1], offset: b[2] + b[3] * 0x100000000, size: b[4] + b[5] * 0x100000000 };
                    return;
                case VX.XFB_BEGIN: return this.xfbBegin(b, true);
                case VX.XFB_END: return this.xfbBegin(b, false);
            }
            this.warn("op" + op, "unknown VX op " + op);
        }

        // ------------------------------------------------------------------
        // The encoder

        encoder() {
            // (copies and render passes are outside of compute passes)
            this.endComputePass();
            if (!this.encoderInstance) this.encoderInstance = this.device.createCommandEncoder();
            return this.encoderInstance;
        }

        endPasses() {
            this.endPass();
            this.endComputePass();
        }

        endComputePass() {
            if (this.computePass) { this.computePass.end(); this.computePass = null; }
        }

        /** Drop an unsupported experimental submission before publishing a query result. */
        discardPreciseBatch() {
            this.pass?.end();
            this.pass = null;
            this.endComputePass();
            this.encoderInstance = null;
            this.preciseOcclusion = null;
            this.nativeQueryParts = null;
            this.queryResolves.length = 0;
            this.passUpdates.length = 0;
            this.passTimestamps.length = 0;
            for (const resource of this.transient.splice(0)) resource.destroy();
        }

        /** the occlusion queries a pass ended: their results into their pools' memory (through 256-aligned places) */
        resolveQueries() {
            const list = this.queryResolves;
            if (!list.length) return;
            this.queryResolves = [];
            const scratch = this.scratch(list.length * 256, BUFFER.QUERY_RESOLVE | BUFFER.COPY_SRC);
            const encoder = this.encoder();
            list.forEach(([set, index, memory, append], i) => {
                encoder.resolveQuerySet(set, index, 1, scratch, i * 256);
                this.publishQueryResult(scratch, i * 256, memory, index, append);
            });
        }

        /** Resolve one physical segment before the next segment reuses the query index. */
        finishNativeQuerySegment() {
            const index = this.activeQuery;
            const pool = this.objects.get(this.passInfo.occlusion);
            this.pass.endOcclusionQuery();
            this.activeQuery = -1;
            this.endPasses();
            if (!this.nativeQueryParts) this.nativeQueryParts = {
                partial: this.scratch(8, BUFFER.QUERY_RESOLVE | BUFFER.STORAGE),
                total: this.scratch(8, BUFFER.STORAGE | BUFFER.COPY_SRC),
            };
            const { partial, total } = this.nativeQueryParts;
            this.encoder().resolveQuerySet(pool.querySet, index, 1, partial, 0);
            this.sumQuerySegments(partial, total);
        }

        publishQueryResult(source, offset, memory, index, append) {
            const encoder = this.encoder();
            if (!append) return encoder.copyBufferToBuffer(source, offset, memory.buffer, index * 8, 8);
            const partial = this.scratch(8, BUFFER.STORAGE | BUFFER.COPY_DST);
            const total = this.scratch(8, BUFFER.STORAGE | BUFFER.COPY_DST | BUFFER.COPY_SRC);
            encoder.copyBufferToBuffer(source, offset, partial, 0, 8);
            encoder.copyBufferToBuffer(memory.buffer, index * 8, total, 0, 8);
            this.sumQuerySegments(partial, total);
            encoder.copyBufferToBuffer(total, 0, memory.buffer, index * 8, 8);
        }

        sumQuerySegments(partial, total) {
            let pipeline = this.pipelines.get("sum-occlusion-segments");
            if (!pipeline) {
                const module = this.device.createShaderModule({ code: `
                    @group(0) @binding(0) var<storage, read> partial: vec2<u32>;
                    @group(0) @binding(1) var<storage, read_write> total: vec2<u32>;
                    @compute @workgroup_size(1) fn main() {
                        let low = total.x + partial.x;
                        total = vec2u(low, total.y + partial.y + select(0u, 1u, low < total.x));
                    }`,
                });
                pipeline = this.device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "main" } });
                this.pipelines.set("sum-occlusion-segments", pipeline);
            }
            const encoder = this.encoder();
            const pass = encoder.beginComputePass();
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
                { binding: 0, resource: { buffer: partial } }, { binding: 1, resource: { buffer: total } },
            ] }));
            pass.dispatchWorkgroups(1);
            pass.end();
        }

        writeTimestamp(b) {
            if (this.pass) {
                // WebGPU timestamps are pass-boundary operations. Retire
                // render-pass timestamps together without splitting a pass
                // that may have a live occlusion query or transient attachments.
                this.passTimestamps.push(b);
                return;
            }
            const [rid, first, count] = b, memory = this.memory(rid);
            if (!memory || !count || (first + count) * 8 > memory.buffer.size)
                throw new Error("invalid VX timestamp result range");
            if (!this.device.features.has("timestamp-query"))
                throw new Error("VX timestamps require WebGPU timestamp-query");
            if (!this.timestampQuery) {
                const color = this.device.createTexture({ size: [1, 1], format: "rgba8unorm", usage: TEXTURE.RENDER_ATTACHMENT });
                this.timestampQuery = {
                    set: this.device.createQuerySet({ type: "timestamp", count: 64 }),
                    buffer: this.device.createBuffer({ size: 256, usage: BUFFER.QUERY_RESOLVE | BUFFER.COPY_SRC }),
                    color, view: color.createView(), next: 0,
                };
            }
            const { set, buffer, view, next } = this.timestampQuery, encoder = this.encoder();
            // A clear supplies a real pass even on backends that omit
            // timestamp writes when optimizing away an empty compute pass.
            encoder.beginRenderPass({
                colorAttachments: [{ view, loadOp: "clear", storeOp: "store" }],
                timestampWrites: { querySet: set, endOfPassWriteIndex: next },
            }).end();
            encoder.resolveQuerySet(set, next, 1, buffer, 0);
            for (let i = 0; i < count; i++) encoder.copyBufferToBuffer(buffer, 0, memory.buffer, (first + i) * 8, 8);
            this.timestampQuery.next = (next + 1) % set.count;
            this.stats.timestampWrites = (this.stats.timestampWrites || 0) + 1;
        }

        /**
         * vkCmdCopyQueryPoolResults: the u64 results (`values` a query: two
         * for transform feedback's), or their low halves, with availability
         * captured at the command. Older batches omit the availability bits.
         */
        copyQueryResults(b) {
            const [from, first, count, to, low, high, stride, flags] = b;
            const values = b[8] || 1;
            const src = this.memory(from), dst = this.memory(to);
            if (!src || !dst) return;
            const offset = low + high * 0x100000000, size = flags & 1 ? 8 : 4;
            if (!this.ones) {
                this.ones = this.device.createBuffer({ size: 16, usage: BUFFER.COPY_SRC, mappedAtCreation: true });
                new Uint32Array(this.ones.getMappedRange()).set([1, 0]);
                this.ones.unmap();
            }
            const encoder = this.encoder();
            for (let i = 0; i < count; i++) {
                const at = offset + i * stride;
                if (at + values * size > dst.buffer.size) break;
                const available = b.length <= 9 || (b[9 + (i >>> 5)] >>> (i & 31) & 1) !== 0;
                if (available || flags & 8) {
                    for (let k = 0; k < values; k++) {
                        const source = available ? src.buffer : this.ones;
                        const start = available ? ((first + i) * values + k) * 8 : 8;
                        encoder.copyBufferToBuffer(source, start, dst.buffer, at + k * size, size);
                    }
                }
                if (flags & 4 && at + (values + 1) * size <= dst.buffer.size)
                    encoder.copyBufferToBuffer(this.ones, available ? 0 : 8, dst.buffer, at + values * size, size);
            }
        }

        flushEncoder() {
            this.endPasses();
            if (this.encoderInstance) {
                this.device.queue.submit([this.encoderInstance.finish()]);
                this.encoderInstance = null;
            }
            const parts = this.nativeQueryParts;
            const transient = this.transient.splice(0);
            for (const buffer of transient) {
                if (buffer === parts?.partial || buffer === parts?.total) this.transient.push(buffer);
                else buffer.destroy();
            }
        }

        /** A buffer with these bytes, to copy from in the encoder */
        staging(bytes) {
            const size = align(Math.max(4, bytes.length), 4);
            const buffer = this.device.createBuffer({ size, usage: BUFFER.COPY_SRC, mappedAtCreation: true });
            new Uint8Array(buffer.getMappedRange()).set(bytes);
            buffer.unmap();
            this.transient.push(buffer);
            return buffer;
        }

        scratch(size, usage) {
            const buffer = this.device.createBuffer({ size: align(Math.max(4, size), 4), usage });
            this.transient.push(buffer);
            return buffer;
        }

        // ------------------------------------------------------------------
        // Memory

        createMemory(id, size, initial) {
            // A multiview pass can replay the same inline descriptor allocation.
            if (initial && this.objects.has(id)) return;
            const limit = this.device.limits.maxBufferSize;
            if (size > limit) {
                this.warn("memory-size", "memory of " + size + " bytes is more than WebGPU's buffers have (" + limit + ")");
                return;
            }
            const usage = BUFFER.COPY_SRC | BUFFER.COPY_DST | BUFFER.INDEX | BUFFER.VERTEX | BUFFER.UNIFORM | BUFFER.STORAGE |
                BUFFER.INDIRECT | BUFFER.QUERY_RESOLVE;
            // Vulkan heap accounting is done by the front end. An unbound
            // allocation (or one backing only native textures) need not
            // reserve a second, potentially very large, Metal buffer.
            const device = this.device;
            const descriptor = { size: align(Math.max(4, size), 4), usage };
            const memory = {
                kind: "memory", size, backing: null,
                get buffer() { return this.backing ??= device.createBuffer(descriptor); },
            };
            if (initial) {
                const buffer = device.createBuffer({ ...descriptor, mappedAtCreation: true });
                new Uint32Array(buffer.getMappedRange()).set(initial);
                buffer.unmap();
                memory.backing = buffer;
            }
            this.objects.set(id, memory);
        }

        memory(id) {
            const m = this.objects.get(id);
            return m && m.kind === "memory" ? m : null;
        }

        writeMemory(b) {
            const m = this.memory(b[0]);
            const offset = b[1] + b[2] * 0x100000000, length = b[3];
            if (!m) return;
            const bytes = new Uint8Array(b.buffer, b.byteOffset + 16, length);
            this.flushEncoder();
            // (whole dwords: the memory's size is rounded up to them)
            const padded = length & 3 || offset & 3 ? null : bytes;
            if (padded) this.device.queue.writeBuffer(m.buffer, offset, padded);
            else {
                const start = offset & ~3, stop = Math.min(m.buffer.size, align(offset + length, 4));
                if (start === offset && length % 4 === 0) this.device.queue.writeBuffer(m.buffer, offset, bytes);
                else {
                    // (an unaligned edge: the bytes around it come from a readback first)
                    this.warn("unaligned-write", "a memory write of " + length + " bytes at " + offset + " is not in whole dwords");
                    const whole = new Uint8Array(stop - start);
                    whole.set(bytes, offset - start);
                    this.device.queue.writeBuffer(m.buffer, start, whole);
                }
            }
        }

        readMemory(b) {
            const [id, low, high, length, request] = b;
            const m = this.memory(id);
            const offset = low + high * 0x100000000;
            if (!m || offset + length > m.buffer.size) return this.respond(request, null);
            this.stats.readbacks++;
            const start = offset & ~3, stop = Math.min(m.buffer.size, align(offset + length, 4));
            const target = this.device.createBuffer({ size: Math.max(4, stop - start), usage: BUFFER.MAP_READ | BUFFER.COPY_DST });
            if (stop > start) this.encoder().copyBufferToBuffer(m.buffer, start, target, 0, stop - start);
            this.flushEncoder();
            this.pending.push(target.mapAsync(1).then(() => {
                const bytes = new Uint8Array(target.getMappedRange()).slice(offset - start, offset - start + length);
                target.destroy();
                this.respond(request, bytes);
            }, () => { target.destroy(); this.respond(request, null); }));
        }

        /** A readback's answer: id, length, 0, status, then the bytes */
        respond(id, bytes) {
            const out = new Uint8Array(16 + (bytes ? bytes.length : 0));
            const view = new DataView(out.buffer);
            view.setUint32(0, id, true);
            view.setUint32(4, bytes ? bytes.length : 0, true);
            view.setUint32(12, bytes ? RESPONSE_OK : RESPONSE_FAILED, true);
            if (bytes) out.set(bytes, 16);
            if (this.write) this.write(QUERY_REGION_BYTES, out);
        }

        copyBuffer(b) {
            const src = this.memory(b[0]), dst = this.memory(b[3]);
            const from = b[1] + b[2] * 0x100000000, to = b[4] + b[5] * 0x100000000, size = b[6] + b[7] * 0x100000000;
            if (!src || !dst) return;
            if ((from | to | size) & 3) {
                this.copyBytes(src.buffer, from, dst.buffer, to, size);
                return;
            }
            if (src === dst) {
                // (WebGPU copies between two buffers only: through another)
                const between = this.scratch(size, BUFFER.COPY_SRC | BUFFER.COPY_DST);
                this.encoder().copyBufferToBuffer(src.buffer, from, between, 0, size);
                this.encoder().copyBufferToBuffer(between, 0, dst.buffer, to, size);
                return;
            }
            this.encoder().copyBufferToBuffer(src.buffer, from, dst.buffer, to, size);
        }

        /**
         * A copy of bytes not in whole dwords (Vulkan's copies have no
         * alignment, WebGPU's are of dwords): repack's, one row
         */
        copyBytes(src, from, dst, to, size) {
            if (size) this.repack(src, { offset: from, pitch: size, image: size }, dst, { offset: to, pitch: size, image: size }, size, 1, 1);
        }

        copyBufferRows(b) {
            const [srcId, fromLo, fromHi, dstId, toLo, toHi, rowBytes, rows, srcPitch, dstPitch] = b;
            const src = this.memory(srcId), dst = this.memory(dstId);
            const from = fromLo + 0x100000000 * fromHi, to = toLo + 0x100000000 * toHi;
            if (!src || !dst || !rowBytes || !rows || srcPitch < rowBytes || dstPitch < rowBytes ||
                from + (rows - 1) * srcPitch + rowBytes > src.size || to + (rows - 1) * dstPitch + rowBytes > dst.size)
                throw new Error("invalid linear image buffer copy");
            if (srcPitch === rowBytes && dstPitch === rowBytes && rowBytes * rows <= 0xffffffff) {
                this.copyBuffer([srcId, fromLo, fromHi, dstId, toLo, toHi, rowBytes * rows, 0]);
                return;
            }
            if (!((from | to | rowBytes | srcPitch | dstPitch) & 3) && src.buffer !== dst.buffer) {
                const encoder = this.encoder();
                for (let row = 0; row < rows; row++)
                    encoder.copyBufferToBuffer(src.buffer, from + row * srcPitch, dst.buffer, to + row * dstPitch, rowBytes);
                return;
            }
            this.repack(src.buffer, { offset: from, pitch: srcPitch, image: srcPitch * rows },
                dst.buffer, { offset: to, pitch: dstPitch, image: dstPitch * rows }, rowBytes, rows, 1);
        }

        /**
         * Rows of bytes from one buffer layout to another, neither in whole
         * dwords: a compute shader writes each destination dword, the
         * source's bytes merged into it (the bytes between the rows kept).
         * Layouts: { offset, pitch (a row's), image (a slice's) }; a repack
         * within one buffer goes through a scratch buffer first
         */
        repack(src, from, dst, to, rowBytes, rows, slices, divisor = 1) {
            const last = (l, rows) => l.offset + (slices - 1) * l.image + (rows - 1) * l.pitch + rowBytes;
            if (src === dst) {
                const start = from.offset & ~3, length = align(last(from, Math.ceil(rows / divisor)) - start, 4);
                const between = this.scratch(length, BUFFER.COPY_SRC | BUFFER.COPY_DST | BUFFER.STORAGE);
                this.encoder().copyBufferToBuffer(src, start, between, 0, length);
                src = between;
                from = Object.assign({}, from, { offset: from.offset - start });
            }
            if (!this.repacker) {
                const code = [
                    "struct P { src: u32, src_pitch: u32, src_image: u32, dst: u32, dst_pitch: u32, dst_image: u32, row: u32, rows: u32, slices: u32, end: u32, divisor: u32, grid: u32 };",
                    "@group(0) @binding(0) var<uniform> p: P;",
                    "@group(0) @binding(1) var<storage, read> s: array<u32>;",
                    "@group(0) @binding(2) var<storage, read_write> d: array<u32>;",
                    "@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3<u32>) {",
                    "    let w = (p.dst >> 2u) + id.x + id.y * p.grid;",
                    "    if (w * 4u >= p.end) { return; }",
                    "    var word = d[w];",
                    "    for (var k = 0u; k < 4u; k++) {",
                    "        let at = w * 4u + k;",
                    "        if (at < p.dst || at >= p.end) { continue; }",
                    "        let rel = at - p.dst;",
                    "        let slice = rel / p.dst_image;",
                    "        let row = (rel % p.dst_image) / p.dst_pitch;",
                    "        let column = (rel % p.dst_image) % p.dst_pitch;",
                    "        if (slice >= p.slices || row >= p.rows || column >= p.row) { continue; }",
                    "        let i = p.src + slice * p.src_image + (row / p.divisor) * p.src_pitch + column;",
                    "        let b = (s[i >> 2u] >> ((i & 3u) * 8u)) & 0xFFu;",
                    "        word = (word & ~(0xFFu << (k * 8u))) | (b << (k * 8u));",
                    "    }",
                    "    d[w] = word;",
                    "}",
                ].join("\n");
                this.repacker = this.device.createComputePipeline({ layout: "auto", compute: { module: this.device.createShaderModule({ code }), entryPoint: "main" } });
            }
            const end = last(to, rows);
            const groups = Math.ceil((Math.ceil(end / 4) - Math.floor(to.offset / 4)) / 64);
            const grid = Math.min(groups, this.device.limits.maxComputeWorkgroupsPerDimension);
            const params = this.device.createBuffer({ size: 48, usage: BUFFER.UNIFORM | BUFFER.COPY_DST });
            this.device.queue.writeBuffer(params, 0, Uint32Array.of(from.offset, from.pitch, from.image, to.offset, to.pitch, to.image,
                rowBytes, rows, slices, end, divisor, grid * 64));
            this.transient.push(params);
            const group = this.device.createBindGroup({ layout: this.repacker.getBindGroupLayout(0), entries: [
                { binding: 0, resource: { buffer: params } }, { binding: 1, resource: { buffer: src } }, { binding: 2, resource: { buffer: dst } }] });
            const pass = this.encoder().beginComputePass();
            pass.setPipeline(this.repacker);
            pass.setBindGroup(0, group);
            pass.dispatchWorkgroups(grid, Math.ceil(groups / grid));
            pass.end();
        }

        fillBuffer(b) {
            const dst = this.memory(b[0]);
            const offset = b[1] + b[2] * 0x100000000, size = b[3] + b[4] * 0x100000000, data = b[5];
            if (!dst || !size) return;
            if (data === 0) {
                this.encoder().clearBuffer(dst.buffer, offset, size);
                return;
            }
            const pattern = new Uint32Array(size / 4).fill(data);
            this.encoder().copyBufferToBuffer(this.staging(new Uint8Array(pattern.buffer)), 0, dst.buffer, offset, size);
        }

        updateBuffer(b) {
            if (this.pass) {
                // The Vulkan model stages timestamps as buffer updates. Their
                // query results are consumed after the render pass closes.
                this.passUpdates.push(b);
                return;
            }
            const dst = this.memory(b[0]);
            const offset = b[1] + b[2] * 0x100000000, length = b[3];
            if (!dst || !length) return;
            const bytes = new Uint8Array(b.buffer, b.byteOffset + 16, length);
            this.encoder().copyBufferToBuffer(this.staging(bytes), 0, dst.buffer, offset, align(length, 4));
        }

        // ------------------------------------------------------------------
        // Textures

        format(vk) {
            const entry = this.formats[vk];
            if (!entry || !entry[0]) return null;
            const [wanted, caps, , bytes, block = 1] = entry;
            // (an optional format the device has not got: the nearest it has)
            const gpu = wanted === "depth32float-stencil8" && this.device && !this.device.features.has(wanted) ? "depth24plus-stencil8" : wanted;
            return { gpu, bytes, block, caps, float: /[fx]/.test(caps), int: caps.includes("i"), depth: caps.includes("d"), packed: caps.includes("p") ? vk : 0,
                renderable: caps.includes("r") || caps.includes("d") || caps.includes("p") ||
                    vk === 122 && this.device?.features.has("rg11b10ufloat-renderable"),
                uint: /uint$/.test(gpu), sint: /sint$/.test(gpu), opaqueAlpha: vk === 131 || vk === 132,
                hasDepth: /^depth/.test(gpu), hasStencil: /stencil/.test(gpu) };
        }

        createTexture(b) {
            const [id, vkformat, type, width, height, depth, mips, layers, samples, usage, flags] = b;
            if (vkformat === 1000156002 || vkformat === 1000156003) {
                const count = vkformat === 1000156002 ? 3 : 2;
                const planes = Array.from({ length: count }, (_, plane) => {
                    const w = plane ? Math.ceil(width / 2) : width, h = plane ? Math.ceil(height / 2) : height;
                    const planeFormat = plane && count === 2 ? 16 : 9;
                    const f = this.format(planeFormat);
                    const texture = this.device.createTexture({ size: [w, h], format: f.gpu,
                        usage: TEXTURE.COPY_SRC | TEXTURE.COPY_DST | TEXTURE.TEXTURE_BINDING });
                    // Plane-compatible views inherit mutable format from the
                    // parent image and reinterpret the selected plane's bytes.
                    return { texture, f, vkformat: planeFormat, width: w, height: h, depth: 1,
                        mips: 1, layers: 1, samples: 1, volume: false, usage, mutable: !!(flags & 0x8) };
                });
                this.objects.set(id, { kind: "texture", texture: planes[0].texture, planes, f: this.format(97), vkformat,
                    width, height, depth, mips, layers, samples, volume: false });
                return;
            }
            const guestFormat = this.format(vkformat);
            const supported = this.device.features;
            const storageFormat = usage & USAGE.STORAGE && supported.has("texture-formats-tier2") && STORAGE_CARRIERS[vkformat];
            const storageMirror = storageFormat && usage & (USAGE.SAMPLED | USAGE.COLOR | USAGE.INPUT) ?
                this.format(storageFormat[0]) : null;
            const storageCarrier = !storageMirror && storageFormat;
            // A shared exponent can encode the same RGB triple several ways.
            // Keep transfer-only texels as raw words so Metal cannot normalize them.
            const rawExponent = vkformat === 123 && !(usage & ~3) && !(flags & 0x400);
            const f = rawExponent ? this.format(98) : storageCarrier ? this.format(storageCarrier[0]) : guestFormat;
            if (!f) {
                this.warn("format" + vkformat, "images of VkFormat " + vkformat + " are not done");
                return;
            }
            if (f.block > 1 && (!(type === 1 || type === 2 && supported.has("texture-compression-bc-sliced-3d")) ||
                ((width % f.block || height % f.block) && !supported.has("texture-compression-unaligned")) ||
                samples !== 1 || !supported.has("texture-compression-bc") ||
                f.opaqueAlpha && !supported.has("texture-component-swizzle"))) {
                this.warn("bc-image", "the requested BC geometry or view semantics exceed the WebGPU device's capabilities");
                return;
            }
            let gpu_usage = TEXTURE.COPY_SRC | TEXTURE.COPY_DST | TEXTURE.TEXTURE_BINDING;
            // (render passes do clears, blits and resolves)
            if (f.renderable) gpu_usage |= TEXTURE.RENDER_ATTACHMENT;
            // (a format WebGPU cannot store to, sRGB: a mutable image's
            // storage views would be of its linear twin, which WebGPU's
            // textures cannot have; without storage, those views fail)
            if (usage & USAGE.STORAGE && (f.caps.includes("s") ||
                f.caps.includes("t") && supported.has("texture-formats-tier2"))) gpu_usage |= TEXTURE.STORAGE_BINDING;
            const volume = type === 2;
            const descriptor = {
                size: [width, volume ? height : Math.max(1, height), volume ? depth : layers],
                dimension: volume ? "3d" : "2d",
                format: f.gpu, mipLevelCount: mips, sampleCount: samples > 1 ? 4 : 1, usage: gpu_usage,
            };
            // VK_IMAGE_CREATE_MUTABLE_FORMAT_BIT: its sRGB twin may view it
            const srgbBc = /^bc[1237]-rgba-unorm(-srgb)?$/.test(f.gpu);
            const twin = SRGB_TWIN[f.gpu] || (srgbBc ? f.gpu.endsWith("-srgb") ? f.gpu.slice(0, -5) : f.gpu + "-srgb" : null);
            if (flags & 0x8 && twin) descriptor.viewFormats = [twin];
            if (samples > 1) descriptor.usage &= ~TEXTURE.STORAGE_BINDING;
            let rgba32Samples = null;
            let layerTextures = null;
            if (!volume && samples === 4 && splitSampleFormat(f)) {
                descriptor.size[2] = 1;
                descriptor.format = f.int ? "rgba8uint" : "r32float";
                rgba32Samples = Array.from({ length: layers }, () => Array.from({ length: f.bytes / 4 }, () => this.device.createTexture(descriptor)));
            } else if (!volume && samples > 1 && layers > 1) {
                // WebGPU multisampled textures have one physical layer. A Vulkan
                // multiview attachment selects one of these textures for each view.
                descriptor.size[2] = 1;
                layerTextures = Array.from({ length: layers }, () => this.device.createTexture(descriptor));
            }
            const texture = rgba32Samples?.[0][0] || layerTextures?.[0] || this.device.createTexture(descriptor);
            // SwiftShader's direct BC sampling can return zero for valid
            // uploaded data. Keep the encoded texture for copies/snapshots.
            const decodeBc = f.block > 1 && this.device.adapterInfo?.architecture === "swiftshader";
            this.objects.set(id, { kind: "texture", texture, layerTextures, rgba32Samples, vkformat, f, volume, width, height, depth, mips, layers, samples,
                decodeBc, storageCarrier, storageMirror, rawExponent, usage, mutable: !!(flags & 0x8),
                extendedUsage: (flags & 0x108) === 0x108 && !(flags & 0x400) ? usage : 0 });
        }

        /**
         * An image bound to an imported virtio-gpu resource: it becomes the
         * texture of the resource's GX surface (same device), so Venus draws
         * into what virgl, the display and the guest's transfers see. The
         * image's own texture goes; GX keeps owning the surface's.
         */
        importTexture(b) {
            const [id, sid] = b;
            const image = this.objects.get(id);
            const surface = this.peer ? this.peer.surface(sid) : null;
            if (!image || image.kind !== "texture") return;
            if (!surface || !surface.texture) {
                this.warn("import" + sid, "resource " + sid + " has no GX texture to import");
                return;
            }
            const texture = surface.texture;
            if (texture.format !== image.f.gpu || texture.width !== image.width || texture.height !== Math.max(1, image.height) ||
                surface.ss[0] !== 1 || surface.ss[1] !== 1) {
                this.warn("import-mismatch" + sid, "resource " + sid + " (" + texture.format + " " + texture.width + "x" + texture.height +
                    ") does not match its image (" + image.f.gpu + " " + image.width + "x" + image.height + ")");
                return;
            }
            this.flushEncoder();
            const old = image.borrowed ? null : image.texture;
            // (in place: a restored state makes the image's views before
            // importing it again, and they are remade on the new texture)
            Object.assign(image, { texture, borrowed: true, mips: texture.mipLevelCount, layers: texture.depthOrArrayLayers });
            for (const v of this.objects.values()) {
                if (v.kind !== "view" || v.texture !== image) continue;
                v.view = this.view(texture, Object.assign({}, v.descriptor));
                v.attachment = v.storage = v.faces = v.swizzled = v.depthRead = null;
            }
            if (old) old.destroy();
        }

        composeTexture([id, vkformat, width, height, ...planeIds]) {
            const planes = planeIds.map(plane => this.texture(plane));
            if (planes.length !== (vkformat === 1000156002 ? 3 : 2) || planes.some(plane => !plane))
                throw new Error("missing textures for independently bound image planes");
            this.objects.set(id, { kind: "texture", texture: planes[0].texture, planes, borrowed: true, f: this.format(97),
                vkformat, width, height, depth: 1, mips: 1, layers: 1, samples: 1, volume: false });
        }

        texture(id) {
            const t = this.objects.get(id);
            return t && t.kind === "texture" ? t : null;
        }

        copyPlane(image, aspect) {
            if (!image?.planes) return image;
            const index = aspect === 16 ? 0 : aspect === 32 ? 1 : aspect === 64 ? 2 : -1;
            return image.planes[index];
        }

        /**
         * A texture view; an sRGB view of a texture that has storage usage
         * leaves it out (a view has its texture's usage unless it says
         * otherwise, and sRGB formats cannot be stored to)
         */
        view(texture, descriptor) {
            if (texture.usage & TEXTURE.STORAGE_BINDING && /-srgb$/.test(descriptor.format)) {
                descriptor.usage = texture.usage & ~TEXTURE.STORAGE_BINDING;
            }
            return texture.createView(descriptor);
        }

        createView(b) {
            const [id, tid, type, vkformat, aspect, baseMip, mips, baseLayer, layers, ...components] = b;
            let t = this.texture(tid);
            if (t?.planes && aspect !== ASPECT.COLOR) t = this.copyPlane(t, aspect);
            if (!t) return;
            if (t.planes) {
                const texture = this.device.createTexture({ size: [t.width, t.height], format: "rgba16float",
                    usage: TEXTURE.STORAGE_BINDING | TEXTURE.TEXTURE_BINDING });
                const view = texture.createView();
                this.objects.set(id, { kind: "view", texture: t, view, f: t.f, aspect, baseMip, mips, baseLayer, layers,
                    dimension: "2d", descriptor: { format: t.f.gpu }, conversion: components.slice(4),
                    ycbcrConverted: { texture, view, generation: -1 } });
                return;
            }
            // A mutable image with extended usage can require capabilities
            // only its view format has. Before the first view or any writes,
            // select that format for the backing store. Transfer commands
            // still address the same bytes per Vulkan texel.
            if (t.extendedUsage) {
                const usage = t.extendedUsage, viewFormat = this.format(vkformat);
                t.extendedUsage = 0;
                const backing = t.rgba32Samples?.flat() || t.layerTextures || [t.texture];
                if (vkformat !== t.vkformat && aspect === ASPECT.COLOR && !backing.some(texture => texture.vxGeneration) &&
                    !t.borrowed && t.f.block === 1 && viewFormat?.block === 1 &&
                    viewFormat.bytes === t.f.bytes && !baseMip && mips === t.mips &&
                    // Array render passes can bind one layer per subpass. The
                    // first view still precedes all writes and selects the
                    // attachment format for every layer, including MSAA planes.
                    ((!baseLayer && layers === t.layers) || (!t.volume && usage & USAGE.COLOR && viewFormat.renderable)) &&
                    (usage & USAGE.STORAGE && !(t.texture.usage & TEXTURE.STORAGE_BINDING) ||
                     usage & USAGE.COLOR && viewFormat.renderable || usage & USAGE.INPUT && !t.f.caps.includes("r"))) {
                    const original = t;
                    this.createTexture([tid, vkformat, t.volume ? 2 : 1, t.width, t.height, t.depth, t.mips, t.layers,
                        t.samples, usage, 0x8]);
                    t = this.texture(tid);
                    // Split 32-bit MSAA formats own one texture per channel.
                    if (t !== original) this.transient.push(...backing);
                }
            }
            const f = t.storageCarrier ? t.f : this.format(vkformat) || t.f;
            // WebGPU has no signed/unsigned view pair for an R32 texture.
            // The atomic buffer reads the texture's original 32-bit words.
            // Sampled views need a typed copy even if a storage binding
            // can use the same bits for signed and unsigned atomics.
            const atomicFormatAlias = t.mutable && (t.usage & USAGE.STORAGE) && vkformat !== t.vkformat &&
                (vkformat === 98 || vkformat === 99) && (t.vkformat === 98 || t.vkformat === 99);
            const dimension = t.volume ? "3d" : t.samples > 1 ? "2d" : VIEW_DIMENSION[type] || "2d";
            const only = aspect === ASPECT.DEPTH && t.f.hasStencil ? "depth-only" : aspect === ASPECT.STENCIL && t.f.hasDepth ? "stencil-only" : "all";
            const descriptor = {
                // (a view of one aspect has that aspect's format: depth24plus of depth24plus-stencil8, stencil8)
                format: only === "depth-only" ? f.gpu.replace(/-stencil8$/, "") : only === "stencil-only" ? "stencil8" :
                    atomicFormatAlias ? t.f.gpu : f.gpu, dimension,
                aspect: only,
                baseMipLevel: baseMip, mipLevelCount: mips,
                baseArrayLayer: t.volume ? 0 : baseLayer, arrayLayerCount: t.volume ? 1 : layers,
            };
            // the view's swizzle (VkComponentMapping: identity 0, zero 1, one 2, r..a 3..6) as
            // codes 0 zero, 1 one, 2..5 r..a; none when it is the identity
            const codes = [0, 1, 2, 3].map(i => !components[i] ? i + 2 : components[i] - 1);
            if (f.opaqueAlpha || f.block > 1 && !t.decodeBc && this.device.features.has("texture-component-swizzle")) {
                descriptor.swizzle = codes.map(code => "01rgba"[f.opaqueAlpha && code === 5 ? 1 : code]).join("");
            }
            // WebGPU allows only sRGB twins as alternate color views. For
            // equal-size mutable texels preserve the bits through a buffer.
            let reinterpreted;
            if (t.mutable && (!atomicFormatAlias || t.usage & USAGE.SAMPLED) && !t.f.depth && t.samples === 1 &&
                t.f.block === 1 && f.block === 1 && f.bytes === t.f.bytes &&
                !t.f.packed && !f.packed && t.f.gpu !== f.gpu && SRGB_TWIN[t.f.gpu] !== f.gpu) {
                const texture = this.device.createTexture({
                    size: [Math.max(1, t.width >> baseMip), Math.max(1, t.height >> baseMip),
                        t.volume ? Math.max(1, t.depth >> baseMip) : layers],
                    dimension: t.volume ? "3d" : "2d", format: f.gpu, mipLevelCount: mips,
                    usage: TEXTURE.COPY_DST | TEXTURE.TEXTURE_BINDING });
                reinterpreted = { texture, view: this.view(texture, { dimension }), generation: -1 };
            }
            // Storage shaders bind the format of the view, including its
            // integer carrier, independently of the base image format.
            let storageMirror = t.storageMirror;
            if (t.mutable && vkformat !== t.vkformat && aspect === ASPECT.COLOR &&
                t.samples === 1 && t.f.block === 1 && !t.f.packed) {
                const carrier = this.device.features.has("texture-formats-tier2") && STORAGE_CARRIERS[vkformat];
                const storage = this.format(carrier ? carrier[0] : vkformat);
                if (storage && !storage.packed && storage.block === 1 && storage.bytes === t.f.bytes &&
                    (storage.gpu !== t.f.gpu || !(t.texture.usage & TEXTURE.STORAGE_BINDING) || reinterpreted))
                    storageMirror = storage;
            }
            const view = reinterpreted ? reinterpreted.view : t.rgba32Samples ? null : t.layerTextures ? this.view(t.layerTextures[baseLayer],
                { ...descriptor, dimension: "2d", baseArrayLayer: 0, arrayLayerCount: 1 }) : this.view(t.texture, { ...descriptor });
            const swizzle = descriptor.swizzle || codes.join() === "2,3,4,5" ? null : codes;
            this.objects.set(id, { kind: "view", view, descriptor, texture: t, f, aspect, baseMip, mips, baseLayer, layers, dimension, swizzle,
                atomicFormatAlias, reinterpreted, storageMirror, vkformat });
        }

        /** A write into a texture (a copy, a clear, a pass's attachment, a storage binding): its swizzled copies are old */
        touch(texture) {
            if (texture) texture.vxGeneration = (texture.vxGeneration || 0) + 1;
        }

        /**
         * The views a pipeline samples that WebGPU cannot bind as they are,
         * through copies: a view with a swizzle (WebGPU's views have none;
         * ANGLE's GL_ALPHA, GL_LUMINANCE and GL ES 3.0's texture swizzles are
         * VkComponentMappings), and a depth view sampled as a float texture
         * (GL's sampler2D of a depth texture; WebGPU binds depth as depth or
         * unfilterable float only): each one's copy made again where its
         * texture was written since (a pass of its own per mip and layer),
         * outside of any pass; true when one was
         */
        swizzleCopies(p, point) {
            const stale = [];
            for (const [group, used] of p.groups) {
                for (const [binding, kind] of used) {
                    if (group === p.push && binding === PUSH_BINDING || samplerBinding(binding) || !/^texture/.test(kind) || kind === "storage-texture") continue;
                    const d = this.boundDescriptor(p, point, group, binding);
                    const v = d && this.objects.get(d.rid);
                    if (!v || v.kind !== "view") continue;
                    const mode = copyMode(v, kind);
                    if (!mode) {
                        if (v.swizzle && (v.f.depth || v.texture.samples > 1)) this.warn("swizzle-kind", "swizzles of depth, stencil and multisampled views are not done");
                        continue;
                    }
                    const generation = mode === "ycbcrConverted" ?
                        v.texture.planes.reduce((sum, plane) => sum + (plane.texture.vxGeneration || 0), 0) :
                        v.texture.borrowed ? NaN : v.texture.texture.vxGeneration || 0;
                    if (!v[mode] || v[mode].generation !== generation) stale.push([v, generation, mode]);
                }
            }
            if (!stale.length) return false;
            const resume = !!this.pass;
            const query = this.endDescriptorPass();
            for (const [v, generation, mode] of stale) this.swizzleCopy(v, generation, mode);
            if (resume) this.resumeDescriptorPass(query);
            return true;
        }

        // WebGPU multisampled textures are single-layer. Gather the native
        // attachments into slices ordered by Vulkan layer, then sample.
        sampleLayers(v) {
            const t = v.texture, planes = t.rgba32Samples?.[0].length || 0;
            const stencil = v.descriptor.format === "stencil8";
            const depth = v.f.hasDepth && !stencil;
            const type = v.f.sint ? "i32" : stencil || v.f.uint ? "u32" : "f32";
            const format = "rgba32" + (v.f.sint ? "sint" : stencil || v.f.uint ? "uint" : "float");
            if (!v.sampleLayers) {
                const texture = this.device.createTexture({ format, size: [t.width, t.height, v.layers * t.samples],
                    usage: TEXTURE.TEXTURE_BINDING | TEXTURE.STORAGE_BINDING });
                v.sampleLayers = { texture, view: texture.createView({ dimension: "2d-array" }) };
                this.swizzleEpoch = (this.swizzleEpoch || 0) + 1;
            }
            const key = "sample-layers:" + format + ":" + planes + ":" + depth;
            let pipeline = this.pipelines.get(key);
            const inputs = Array.from({ length: planes || 1 }, (_, i) => i);
            if (!pipeline) {
                const sourceType = planes && v.f.int ? "u32" : type;
                const inputType = depth ? "texture_depth_multisampled_2d" : "texture_multisampled_2d<" + sourceType + ">";
                const declarations = inputs.map(i =>
                    "@group(0) @binding(" + i + ") var src" + i + ": " + inputType + ";").join("\n");
                const values = inputs.map(i => {
                    const load = "textureLoad(src" + i + ", pos, id.z)";
                    if (depth) return load + ", 0.0, 0.0, 1.0";
                    if (!planes) return load;
                    if (!v.f.int) return load + ".x";
                    return "bitcast<" + type + ">(dot(" + load + ", vec4u(1u,256u,65536u,16777216u)))";
                });
                if (planes) while (values.length < 4) values.push(type + (values.length === 3 ? "(1)" : "(0)"));
                const module = this.device.createShaderModule({ code: `
                    ${declarations}
                    @group(0) @binding(4) var dst: texture_storage_2d_array<${format}, write>;
                    @compute @workgroup_size(8, 8)
                    fn main(@builtin(global_invocation_id) id: vec3u) {
                        if any(id.xy >= textureDimensions(dst)) { return; }
                        let pos = vec2i(id.xy);
                        textureStore(dst, pos, id.z, vec4<${type}>(${values.join(", ")}));
                    }` });
                pipeline = this.device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "main" } });
                this.pipelines.set(key, pipeline);
            }
            const pass = this.encoder().beginComputePass();
            pass.setPipeline(pipeline);
            for (let layer = 0; layer < v.layers; layer++) {
                const index = v.baseLayer + layer;
                const sources = t.rgba32Samples?.[index] || [t.layerTextures?.[index] || t.texture];
                const entries = sources.map((src, binding) => ({ binding, resource: src.createView(depth || stencil ? { aspect: v.descriptor.aspect, format: v.descriptor.format } : undefined) }));
                entries.push({ binding: 4, resource: v.sampleLayers.texture.createView({ dimension: "2d-array",
                    baseArrayLayer: layer * t.samples, arrayLayerCount: t.samples }) });
                pass.setBindGroup(0, this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }));
                pass.dispatchWorkgroups(Math.ceil(t.width / 8), Math.ceil(t.height / 8), t.samples);
            }
            pass.end();
        }

        /** a view's copy (`mode`: copyMode's), drawn again: v[mode].view is the one bound */
        swizzleCopy(v, generation, mode) {
            if (mode === "reinterpreted") {
                const t = v.texture;
                for (let m = 0; m < v.mips; m++) {
                    const mip = v.baseMip + m;
                    const size = [Math.max(1, t.width >> mip), Math.max(1, t.height >> mip),
                        t.volume ? Math.max(1, t.depth >> mip) : v.layers];
                    this.copyViaBuffer({ texture: t.texture, mipLevel: mip, origin: [0, 0, t.volume ? 0 : v.baseLayer] },
                        { texture: v.reinterpreted.texture, mipLevel: m }, size, size, size[0] * v.f.bytes, size[1]);
                }
                v.reinterpreted.generation = generation;
                return;
            }
            if (mode === "sampleLayers") return this.sampleLayers(v);
            if (mode === "bcRead") return this.bcCopy(v, generation);
            if (mode === "ycbcrConverted") return this.ycbcrCopy(v, generation);
            const t = v.texture, f = v.f, depth = mode === "depthRead";
            const stencil = v.descriptor.format === "stencil8";
            const type = stencil || f.uint ? "u32" : f.sint ? "i32" : "f32";
            // (a copy of four components, of the view's kind and at least its precision; depth's in its
            // red, 32-bit where the device filters them)
            const view = v.descriptor.format, wide = this.device.features.has("float32-filterable");
            const format = depth ? (v.swizzle ? "rgba" : "r") + (wide ? "32float" : "16float") : stencil || f.uint ? "rgba32uint" : f.sint ? "rgba32sint" :
                /^(r|rg|rgba|bgra)8unorm-srgb$/.test(view) ? "rgba8unorm-srgb" : /^(r|rg|rgba|bgra)8unorm$/.test(view) ? "rgba8unorm" :
                /32float/.test(view) || wide && /16[su]norm$/.test(view) ? "rgba32float" : "rgba16float";
            if (depth && !wide) this.warn("depth-read16", "depth read as a float texture at 16 bits (the device filters no 32-bit floats)");
            const volume = t.volume, slices = m => volume ? Math.max(1, t.depth >> (v.baseMip + m)) : v.layers;
            if (!v[mode] || !v[mode].texture) {
                const texture = this.device.createTexture({ size: [Math.max(1, t.width >> v.baseMip), Math.max(1, Math.max(1, t.height) >> v.baseMip),
                    volume ? Math.max(1, t.depth >> v.baseMip) : v.layers], dimension: volume ? "3d" : "2d", format, mipLevelCount: v.mips,
                    usage: TEXTURE.TEXTURE_BINDING | TEXTURE.RENDER_ATTACHMENT });
                v[mode] = { texture, view: texture.createView({ dimension: v.dimension, format }) };
                // (bind groups made before bound the view itself)
                this.swizzleEpoch = (this.swizzleEpoch || 0) + 1;
            }
            const key = "swizzle:" + format + ":" + type + (volume ? ":3d" : "") + (depth ? ":depth" : "");
            let pipeline = this.pipelines.get(key);
            if (!pipeline) {
                const texel = depth ? "    let c = vec4f(textureLoad(source, vec2i(at.xy), i32(s.layer), i32(s.mip)), 0.0, 0.0, 1.0);" :
                    volume ? "    let c = textureLoad(source, vec3i(vec2i(at.xy), i32(s.layer)), i32(s.mip));" :
                        "    let c = textureLoad(source, vec2i(at.xy), i32(s.layer), i32(s.mip));";
                const code = [
                    "struct S { swizzle: vec4u, mip: u32, layer: u32 };",
                    "@group(0) @binding(0) var<uniform> s: S;",
                    "@group(0) @binding(1) var source: " + (depth ? "texture_depth_2d_array;" : (volume ? "texture_3d<" : "texture_2d_array<") + type + ">;"),
                    "@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {",
                    "    return vec4f(f32(i & 1u) * 4.0 - 1.0, f32(i >> 1u) * 4.0 - 1.0, 0.0, 1.0);",
                    "}",
                    "fn pick(c: vec4<" + type + ">, k: u32) -> " + type + " {",
                    "    switch k { case 0u: { return " + type + "(0); } case 1u: { return " + type + "(1); } case 2u: { return c.x; }",
                    "        case 3u: { return c.y; } case 4u: { return c.z; } default: { return c.w; } }",
                    "}",
                    "@fragment fn fs(@builtin(position) at: vec4f) -> @location(0) vec4<" + type + "> {",
                    texel,
                    "    return vec4<" + type + ">(pick(c, s.swizzle.x), pick(c, s.swizzle.y), pick(c, s.swizzle.z), pick(c, s.swizzle.w));",
                    "}",
                ].join("\n");
                const module = this.device.createShaderModule({ code });
                pipeline = this.device.createRenderPipeline({ layout: "auto", vertex: { module, entryPoint: "vs" },
                    fragment: { module, entryPoint: "fs", targets: [{ format }] }, primitive: { topology: "triangle-list" } });
                this.pipelines.set(key, pipeline);
            }
            // Reinterpret the plane bytes first. The intermediate texture
            // starts at the view's first mip and layer, not the image origin.
            if (v.reinterpreted && v.reinterpreted.generation !== generation)
                this.swizzleCopy(v, generation, "reinterpreted");
            const input = v.reinterpreted?.texture || t.texture;
            const source = depth || stencil ? t.texture.createView({ dimension: "2d-array", aspect: stencil ? "stencil-only" : "depth-only", format: v.descriptor.format }) :
                input.createView({ dimension: volume ? "3d" : "2d-array", format: v.descriptor.format });
            const encoder = this.encoder();
            for (let m = 0; m < v.mips; m++) {
                for (let l = 0; l < slices(m); l++) {
                    const ubo = this.device.createBuffer({ size: 32, usage: BUFFER.UNIFORM | BUFFER.COPY_DST });
                    this.device.queue.writeBuffer(ubo, 0, Uint32Array.from([...v.swizzle || [2, 3, 4, 5],
                        v.reinterpreted ? m : v.baseMip + m, volume || v.reinterpreted ? l : v.baseLayer + l, 0, 0]));
                    this.transient.push(ubo);
                    const group = this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
                        { binding: 0, resource: { buffer: ubo } }, { binding: 1, resource: source }] });
                    const target = { view: v[mode].texture.createView({ dimension: volume ? "3d" : "2d", baseMipLevel: m, mipLevelCount: 1,
                        baseArrayLayer: volume ? 0 : l, arrayLayerCount: 1 }), loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] };
                    if (volume) target.depthSlice = l;
                    const pass = encoder.beginRenderPass({ colorAttachments: [target] });
                    pass.setPipeline(pipeline);
                    pass.setBindGroup(0, group);
                    pass.draw(3);
                    pass.end();
                }
            }
            v[mode].generation = generation;
            this.stats.swizzleCopies = (this.stats.swizzleCopies || 0) + 1;
        }

        bcCopy(v, generation) {
            const t = v.texture;
            const width = Math.max(1, t.width >> v.baseMip), height = Math.max(1, t.height >> v.baseMip);
            if (!v.bcRead) {
                const srgb = v.f.gpu.endsWith("-srgb");
                const format = srgb ? "rgba8unorm-srgb" : "rgba8unorm";
                const texture = this.device.createTexture({ size: [width, height, v.layers], mipLevelCount: v.mips,
                    format: "rgba8unorm", viewFormats: srgb ? [format] : [],
                    usage: TEXTURE.STORAGE_BINDING | TEXTURE.TEXTURE_BINDING });
                v.bcRead = { texture, view: this.view(texture, { dimension: v.dimension, format }) };
                this.swizzleEpoch = (this.swizzleEpoch || 0) + 1;
            }
            const key = "bc-decode";
            let pipeline = this.pipelines.get(key);
            if (!pipeline) {
                const code = `
struct Params { stride: u32, format: u32, swizzle: u32, pad: u32 }
@group(0) @binding(0) var<storage, read> src: array<u32>;
@group(0) @binding(1) var dst: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(2) var<uniform> p: Params;
fn rgb565(bits: u32) -> vec3u {
    let c = (vec3u(bits) >> vec3u(11, 5, 0)) & vec3u(31, 63, 31);
    return (c << vec3u(3, 2, 3)) | (c >> vec3u(2, 4, 2));
}
fn alpha3(lo: u32, hi: u32, pixel: u32) -> u32 {
    let shift = pixel * 3u;
    let low = (lo >> 16u) | (hi << 16u);
    let high = hi >> 16u;
    var code = high >> ((shift - 32u) & 31u);
    if (shift < 32u) {
        code = low >> shift;
        if (shift > 29u) { code |= high << (32u - shift); }
    }
    code &= 7u;
    let a = lo & 255u;
    let b = (lo >> 8u) & 255u;
    if (code == 0u) { return a; }
    if (code == 1u) { return b; }
    if (a > b) { return ((8u - code) * a + (code - 1u) * b) / 7u; }
    if (code < 6u) { return ((6u - code) * a + (code - 1u) * b) / 5u; }
    return select(0u, 255u, code == 7u);
}
fn component(c: vec4u, channel: u32) -> u32 {
    if (channel < 2u) { return channel * 255u; }
    return c[channel - 2u];
}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
    if (any(id.xy >= textureDimensions(dst))) { return; }
    let index = (id.x & 3u) + 4u * (id.y & 3u);
    let words = select(4u, 2u, p.format == 1u);
    let base = p.stride * (id.y / 4u) + words * (id.x / 4u);
    let colors = src[base + words - 2u];
    let a = rgb565(colors & 65535u);
    let b = rgb565(colors >> 16u);
    let code = (src[base + words - 1u] >> (2u * index)) & 3u;
    var c = vec4u(0, 0, 0, 255);
    if (code == 0u) { c = vec4u(a, 255); }
    else if (code == 1u) { c = vec4u(b, 255); }
    else if (p.format == 1u && (colors & 65535u) <= colors >> 16u) {
        if (code == 2u) { c = vec4u((a + b) / 2u, 255); }
        else { c.a = 0u; }
    } else {
        c = vec4u(((4u - code) * a + (code - 1u) * b) / 3u, 255);
    }
    if (p.format == 2u) {
        c.a = ((src[base + index / 8u] >> (4u * (index % 8u))) & 15u) * 17u;
    } else if (p.format == 3u) { c.a = alpha3(src[base], src[base + 1u], index); }
    let rgba = vec4u(component(c, p.swizzle & 7u), component(c, (p.swizzle >> 3u) & 7u),
        component(c, (p.swizzle >> 6u) & 7u), component(c, (p.swizzle >> 9u) & 7u));
    textureStore(dst, vec2i(id.xy), vec4f(rgba) / 255.0);
}`;
                const module = this.device.createShaderModule({ code });
                pipeline = this.device.createComputePipeline({ layout: "auto", compute: { module } });
                this.pipelines.set(key, pipeline);
            }
            const format = 1 + ((t.vkformat - 133) >> 1);
            const swizzle = (v.swizzle || [2, 3, 4, 5]).reduce((bits, x, i) => bits | x << i * 3, 0);
            const encoder = this.encoder();
            for (let m = 0; m < v.mips; m++) {
                const w = Math.max(1, width >> m), h = Math.max(1, height >> m);
                const pitch = align(align(w, 4) / 4 * t.f.bytes, 256), rows = align(h, 4) / 4;
                const encoded = this.scratch(pitch * rows, BUFFER.COPY_DST | BUFFER.STORAGE);
                const settings = this.device.createBuffer({ size: 16, usage: BUFFER.UNIFORM | BUFFER.COPY_DST });
                this.device.queue.writeBuffer(settings, 0, Uint32Array.of(pitch / 4, format, swizzle, 0));
                this.transient.push(settings);
                for (let l = 0; l < v.layers; l++) {
                    encoder.copyTextureToBuffer({ texture: t.texture, mipLevel: v.baseMip + m, origin: [0, 0, v.baseLayer + l] },
                        { buffer: encoded, bytesPerRow: pitch, rowsPerImage: rows }, [align(w, 4), align(h, 4), 1]);
                    const target = v.bcRead.texture.createView({ dimension: "2d", baseMipLevel: m, mipLevelCount: 1,
                        baseArrayLayer: l, arrayLayerCount: 1 });
                    const group = this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
                        { binding: 0, resource: { buffer: encoded } }, { binding: 1, resource: target },
                        { binding: 2, resource: { buffer: settings } },
                    ] });
                    const pass = encoder.beginComputePass();
                    pass.setPipeline(pipeline);
                    pass.setBindGroup(0, group);
                    pass.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8));
                    pass.end();
                }
            }
            v.bcRead.generation = generation;
        }

        createSampler(b) {
            const [id, mag, min, mipmap, u, v, w, bias, anisotropy, compare, compareOp, minLod, maxLod, mirrorClamp, border, lowerLodBias, unnormalized] = b;
            // WebGPU requires all three filters to be linear when the
            // sampler integrates across the anisotropic footprint.
            const taps = Math.max(1, Math.min(16, Math.floor(f32(anisotropy)) || 1));
            const aniso = taps > 1;
            const addressMode = mode => mirrorClamp && mode === 4 ? "clamp-to-edge" : ADDRESS[mode] || "repeat";
            const descriptor = {
                // A positive minimum LOD forces minification even at explicit LOD zero.
                magFilter: aniso || (f32(minLod) > 0 ? min : mag) === 1 ? "linear" : "nearest", minFilter: aniso || min === 1 ? "linear" : "nearest",
                mipmapFilter: aniso || mipmap === 1 ? "linear" : "nearest",
                addressModeU: addressMode(u), addressModeV: addressMode(v), addressModeW: addressMode(w),
                lodMinClamp: Math.max(0, f32(minLod)), lodMaxClamp: Math.max(Math.max(0, f32(minLod)), Math.min(32, f32(maxLod))),
                maxAnisotropy: taps,
            };
            // Vulkan's single-level nearest mip selection can allow a
            // fractional positive LOD for minification. Linear mip filtering
            // must not blend an inaccessible level into the result.
            if (aniso && !mipmap && descriptor.lodMaxClamp <= 0.5)
                descriptor.lodMinClamp = descriptor.lodMaxClamp = 0;
            if (compare) descriptor.compare = COMPARE[compareOp] || "always";
            if (!lowerLodBias && f32(bias)) this.warn("lod-bias", "samplers' LOD bias is not done");
            const borderMode = u === 3 || v === 3 || w === 3;
            const nearestBorder = borderMode && border !== undefined && !compare && mag === 0 && min === 0 && border <= 5;
            const linearBorder = borderMode && border !== undefined && !compare && (mag | min) === 1 && border <= 5;
            const shadowBorder = borderMode && !!compare && !mag && !min && !mipmap && border <= 5;
            if (borderMode && !nearestBorder && !linearBorder && !shadowBorder) this.warn("border", "clamp-to-border uses clamp to edge for samples without shader border handling");
            // (its address modes, for integer images' samples: vx_naga's int_wraps)
            this.objects.set(id, { kind: "sampler", sampler: this.device.createSampler(descriptor),
                wrap: (u & 15) | (v & 15) << 4 | (w & 15) << 8, mirrorClamp: !!mirrorClamp, unnormalized: !!unnormalized,
                queryBorder: linearBorder || shadowBorder, lodQuery: [minLod, maxLod, bias, mipmap, compareOp, mag | min, u | v << 4 | w << 8 | (border || 0) << 16 | (linearBorder ? mag << 24 | min << 25 | (unnormalized ? 1 << 26 : 0) : 0)],
                depthRead: compare ? { ...descriptor, compare: undefined } : null,
                border: nearestBorder ? border : undefined, lodBias: lowerLodBias ? bias : undefined });
        }

        /** The aspect a copy names, and the bytes of its texels */
        copyAspect(t, aspect) {
            if (aspect === ASPECT.STENCIL) return { aspect: "stencil-only", bytes: 1, gpu: 1 };
            if (aspect === ASPECT.DEPTH) {
                if (t.f.gpu === "depth24plus" || t.f.gpu === "depth24plus-stencil8") return null;
                const bytes = t.f.gpu === "depth16unorm" ? 2 : 4;
                return { aspect: t.f.hasStencil ? "depth-only" : "all", bytes, gpu: bytes };
            }
            // (16-bit packed texels: the texture's are rgba8unorm, `gpu` bytes)
            return { aspect: "all", bytes: t.f.bytes, gpu: t.f.packed ? 4 : t.f.bytes };
        }

        /**
         * Depth from a memory (4 bytes a texel: a float, or 24-bit depth in
         * the low bits) into an image, which WebGPU copies only into
         * depth16unorm: a draw over the region writing frag_depth, a layer at
         * a time; and 24-bit depth out of an image, which WebGPU copies out of
         * no buffer: a dispatch reading it into the memory
         */
        depthByShader(toImage, m, guest, t, mip, layer, layers, x, y, w, h) {
            const d24 = /^depth24/.test(t.f.gpu) ? 1 : 0;
            const key = "depth-" + (toImage ? "up:" + t.f.gpu : "down");
            let pipeline = this.pipelines.get(key);
            if (!pipeline) {
                const common = [
                    "struct P { offset: u32, pitch: u32, x: u32, y: u32, w: u32, h: u32, d24: u32, layer: u32 };",
                    "@group(0) @binding(0) var<uniform> p: P;",
                ];
                const code = toImage ? [...common,
                    "@group(0) @binding(1) var<storage, read> src: array<u32>;",
                    "@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {",
                    "    return vec4f(f32(i & 1u) * 4.0 - 1.0, f32(i >> 1u) * 4.0 - 1.0, 0.0, 1.0);",
                    "}",
                    "@fragment fn fs(@builtin(position) at: vec4f) -> @builtin(frag_depth) f32 {",
                    "    let word = src[(p.offset + (u32(at.y) - p.y) * p.pitch + (u32(at.x) - p.x) * 4u) >> 2u];",
                    // Every positive n/(2^24-1) rounds to the next f32 above
                    // n/2^24. A native reciprocal multiply can overshoot by one.
                    "    let n = word & 0xffffffu;",
                    "    let d = bitcast<f32>(bitcast<u32>(f32(n) * 0x1p-24f) + min(n, 1u));",
                    "    return select(bitcast<f32>(word), d, p.d24 == 1u);",
                    "}",
                ] : [...common,
                    "@group(0) @binding(1) var source: texture_depth_2d_array;",
                    "@group(0) @binding(2) var<storage, read_write> dst: array<u32>;",
                    "@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3<u32>) {",
                    "    if (id.x >= p.w || id.y >= p.h) { return; }",
                    "    let depth = textureLoad(source, vec2u(p.x + id.x, p.y + id.y), p.layer, 0);",
                    "    dst[(p.offset + id.y * p.pitch + id.x * 4u) >> 2u] = u32(round(clamp(depth, 0.0, 1.0) * 16777215.0));",
                    "}",
                ];
                const module = this.device.createShaderModule({ code: code.join("\n") });
                pipeline = toImage ? this.device.createRenderPipeline({ layout: "auto", vertex: { module, entryPoint: "vs" },
                    fragment: { module, entryPoint: "fs", targets: [] }, primitive: { topology: "triangle-list" },
                    depthStencil: { format: t.f.gpu, depthWriteEnabled: true, depthCompare: "always" } }) :
                    this.device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "main" } });
                this.pipelines.set(key, pipeline);
            }
            const encoder = this.encoder();
            for (let i = 0; i < layers; i++) {
                const ubo = this.device.createBuffer({ size: 32, usage: BUFFER.UNIFORM | BUFFER.COPY_DST });
                this.device.queue.writeBuffer(ubo, 0, Uint32Array.from([guest.offset + i * guest.image, guest.pitch, x, y, w, h, d24, layer + i]));
                this.transient.push(ubo);
                if (toImage) {
                    const group = this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
                        { binding: 0, resource: { buffer: ubo } }, { binding: 1, resource: { buffer: m.buffer } }] });
                    const ds = { view: this.attachment(t, mip, layer + i), depthLoadOp: "load", depthStoreOp: "store" };
                    if (t.f.hasStencil) Object.assign(ds, { stencilLoadOp: "load", stencilStoreOp: "store" });
                    const pass = encoder.beginRenderPass({ colorAttachments: [], depthStencilAttachment: ds });
                    pass.setPipeline(pipeline);
                    pass.setBindGroup(0, group);
                    pass.setViewport(x, y, w, h, 0, 1);
                    pass.setScissorRect(x, y, w, h);
                    pass.draw(3);
                    pass.end();
                }
                else {
                    const source = t.texture.createView({ dimension: "2d-array", aspect: "depth-only", baseMipLevel: mip, mipLevelCount: 1,
                        format: t.f.gpu.replace(/-stencil8$/, "") });
                    const group = this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
                        { binding: 0, resource: { buffer: ubo } }, { binding: 1, resource: source }, { binding: 2, resource: { buffer: m.buffer } }] });
                    const pass = encoder.beginComputePass();
                    pass.setPipeline(pipeline);
                    pass.setBindGroup(0, group);
                    pass.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8));
                    pass.end();
                }
            }
        }

        /**
         * A pass's depth and stencil resolved into its resolve view (sample
         * zero, the mode Venus offers; WebGPU resolves colors only): the depth
         * by a draw writing frag_depth from sample 0, the stencil cleared, then
         * written a bit at a time (a draw replacing through a write mask of the
         * bit, discarding where sample 0's bit is clear)
         */
        resolveDepthStencil(desc, index = 0) {
            const v = this.attachmentOf(desc.view, index), r = this.attachmentOf(desc.resolve, index);
            if (!v || !r || v.texture.samples <= 1 || r.texture.samples > 1) return;
            this.transferMultisampleAspects(v, r, desc.resolve_depth, desc.resolve_stencil);
        }

        // A resolve reads sample zero. A copy runs at sample frequency and
        // preserves all samples and both aspects outside the scissor.
        transferMultisampleAspects(v, r, depth, stencil, rect = null) {
            let sourceTexture = v.texture.layerTextures?.[v.baseLayer] || v.texture.texture;
            const target = r.texture.layerTextures?.[r.baseLayer] || r.texture.texture;
            const encoder = this.encoder();
            if (sourceTexture === target) {
                const temp = this.device.createTexture({ size: [v.texture.width, v.texture.height],
                    format: v.f.gpu, sampleCount: 4, usage: TEXTURE.COPY_DST | TEXTURE.TEXTURE_BINDING | TEXTURE.RENDER_ATTACHMENT });
                this.transient.push(temp);
                encoder.copyTextureToTexture({ texture: sourceTexture }, { texture: temp }, [v.texture.width, v.texture.height]);
                sourceTexture = temp;
            }
            const f = r.f, samples = rect ? 4 : 1;
            const offset = rect && this.scratch(8, BUFFER.UNIFORM | BUFFER.COPY_DST);
            if (rect) this.device.queue.writeBuffer(offset, 0, Int32Array.of(rect.sx - rect.dx, rect.sy - rect.dy));
            const ds = { view: r.attachment };
            if (f.hasDepth) Object.assign(ds, { depthLoadOp: "load", depthStoreOp: "store" });
            if (f.hasStencil) Object.assign(ds, { stencilLoadOp: "load", stencilStoreOp: "store" });
            const copy = (isDepth, bits) => {
                const view = sourceTexture.createView({ dimension: "2d", aspect: isDepth ? "depth-only" : "stencil-only",
                    format: isDepth ? v.f.gpu.replace(/-stencil8$/, "") : "stencil8" });
                const pass = encoder.beginRenderPass({ colorAttachments: [], depthStencilAttachment: ds });
                if (rect) pass.setScissorRect(rect.dx, rect.dy, rect.w, rect.h);
                // A stencil loadOp clear would also erase pixels outside the copy.
                // Clear just those pixels with one unmasked draw before setting bits.
                for (let bit = isDepth ? 0 : -1; bit < bits; bit++) {
                    const key = ["msaa-aspect", f.gpu, samples, isDepth, bit].join(":");
                    let pipeline = this.pipelines.get(key);
                    if (!pipeline) {
                        const read = rect ? "textureLoad(src, vec2i(at.xy) + delta, sampleId)" : "textureLoad(src, vec2i(at.xy), 0)";
                        const module = this.device.createShaderModule({ code: `
                            @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
                                return vec4f(f32(i & 1u) * 4.0 - 1.0, f32(i >> 1u) * 4.0 - 1.0, 0.0, 1.0);
                            }
                            @group(0) @binding(0) var src: ${isDepth ? "texture_depth_multisampled_2d" : "texture_multisampled_2d<u32>"};
                            ${rect ? "@group(0) @binding(1) var<uniform> delta: vec2i;" : ""}
                            @fragment fn fs(@builtin(position) at: vec4f${rect ? ", @builtin(sample_index) sampleId: u32" : ""})
                            ${isDepth ? "-> @builtin(frag_depth) f32" : ""} {
                                ${isDepth ? "return " + read + ";" : bit < 0 ? "" :
                                    "if ((" + read + ".x & " + (1 << bit) + "u) == 0u) { discard; }"}
                            }` });
                        const face = { compare: "always", passOp: "replace" };
                        pipeline = this.device.createRenderPipeline({ layout: "auto", vertex: { module, entryPoint: "vs" },
                            fragment: { module, entryPoint: "fs", targets: [] }, multisample: { count: samples },
                            depthStencil: { format: f.gpu, depthWriteEnabled: isDepth, depthCompare: "always",
                                ...(!isDepth && { stencilFront: face, stencilBack: face, stencilWriteMask: bit < 0 ? 255 : 1 << bit }) } });
                        this.pipelines.set(key, pipeline);
                    }
                    pass.setPipeline(pipeline);
                    if (!isDepth) pass.setStencilReference(bit < 0 ? 0 : 255);
                    if (bit >= 0) {
                        const entries = [{ binding: 0, resource: view }];
                        if (rect) entries.push({ binding: 1, resource: { buffer: offset } });
                        pass.setBindGroup(0, this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }));
                    }
                    pass.draw(3);
                }
                pass.end();
            };
            if (depth && f.hasDepth && v.f.hasDepth) copy(true, 1);
            if (stencil && f.hasStencil && v.f.hasStencil) copy(false, 8);
            this.touch(r.texture.texture);
        }

        /**
         * A copy between a memory and part of a depth or stencil aspect
         * (`a`, copyAspect's), which WebGPU copies only whole: the whole
         * subresource through a buffer, the region repacked in it
         */
        copyPartialAspect(toImage, m, guest, t, a, mip, layer, layers, x, y, w, h) {
            const W = Math.max(1, t.width >> mip), H = Math.max(1, Math.max(1, t.height) >> mip), aligned = align(W * a.bytes, 256);
            const staging = this.scratch(aligned * H * layers, BUFFER.COPY_SRC | BUFFER.COPY_DST | BUFFER.STORAGE);
            const whole = { texture: t.texture, mipLevel: mip, origin: [0, 0, layer], aspect: a.aspect };
            const layout = { buffer: staging, offset: 0, bytesPerRow: aligned, rowsPerImage: H };
            const ours = { offset: y * aligned + x * a.bytes, pitch: aligned, image: aligned * H };
            this.encoder().copyTextureToBuffer(whole, layout, [W, H, layers]);
            if (toImage) {
                this.repack(m.buffer, guest, staging, ours, w * a.bytes, h, layers);
                this.encoder().copyBufferToTexture(layout, whole, [W, H, layers]);
            }
            else this.repack(staging, ours, m.buffer, guest, w * a.bytes, h, layers);
        }

        /**
         * A copy between images of depth or stencil that is not of whole
         * subresources: stencil (and 16-bit depth) through buffers, other
         * depth by a draw writing frag_depth from the source's texels
         */
        copyPartialDepthStencil(s, sa, smip, slayer, sx, sy, t, da, dmip, dlayer, dx, dy, w, h, layers) {
            const as = this.copyAspect(s, sa), at = this.copyAspect(t, da);
            if (as && at && (sa === ASPECT.STENCIL || s.f.gpu === "depth16unorm" && t.f.gpu === "depth16unorm")) {
                const SW = Math.max(1, s.width >> smip), SH = Math.max(1, Math.max(1, s.height) >> smip), sAligned = align(SW * as.bytes, 256);
                const staging = this.scratch(sAligned * SH * layers, BUFFER.COPY_SRC | BUFFER.COPY_DST | BUFFER.STORAGE);
                this.encoder().copyTextureToBuffer({ texture: s.texture, mipLevel: smip, origin: [0, 0, slayer], aspect: as.aspect },
                    { buffer: staging, offset: 0, bytesPerRow: sAligned, rowsPerImage: SH }, [SW, SH, layers]);
                const m = { buffer: staging };
                return this.copyPartialAspect(true, m, { offset: sy * sAligned + sx * as.bytes, pitch: sAligned, image: sAligned * SH }, t, at,
                    dmip, dlayer, layers, dx, dy, w, h);
            }
            if (sa !== ASPECT.DEPTH || da !== ASPECT.DEPTH) {
                this.warn("copy-depth-partial", "partial copies between these depth and stencil images are not done");
                return;
            }
            const key = "depth-copy:" + t.f.gpu;
            let pipeline = this.pipelines.get(key);
            if (!pipeline) {
                const code = [
                    "struct P { dx: i32, dy: i32, sx: i32, sy: i32, layer: u32, mip: u32 };",
                    "@group(0) @binding(0) var<uniform> p: P;",
                    "@group(0) @binding(1) var source: texture_depth_2d_array;",
                    "@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {",
                    "    return vec4f(f32(i & 1u) * 4.0 - 1.0, f32(i >> 1u) * 4.0 - 1.0, 0.0, 1.0);",
                    "}",
                    "@fragment fn fs(@builtin(position) at: vec4f) -> @builtin(frag_depth) f32 {",
                    "    return textureLoad(source, vec2i(at.xy) - vec2i(p.dx, p.dy) + vec2i(p.sx, p.sy), p.layer, p.mip);",
                    "}",
                ].join("\n");
                const module = this.device.createShaderModule({ code });
                pipeline = this.device.createRenderPipeline({ layout: "auto", vertex: { module, entryPoint: "vs" },
                    fragment: { module, entryPoint: "fs", targets: [] }, primitive: { topology: "triangle-list" },
                    depthStencil: { format: t.f.gpu, depthWriteEnabled: true, depthCompare: "always" } });
                this.pipelines.set(key, pipeline);
            }
            const source = s.texture.createView({ dimension: "2d-array", aspect: "depth-only", format: s.f.gpu.replace(/-stencil8$/, "") });
            const encoder = this.encoder();
            for (let i = 0; i < layers; i++) {
                const ubo = this.device.createBuffer({ size: 32, usage: BUFFER.UNIFORM | BUFFER.COPY_DST });
                this.device.queue.writeBuffer(ubo, 0, Int32Array.from([dx, dy, sx, sy, slayer + i, smip, 0, 0]));
                this.transient.push(ubo);
                const group = this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
                    { binding: 0, resource: { buffer: ubo } }, { binding: 1, resource: source }] });
                const ds = { view: this.attachment(t, dmip, dlayer + i), depthLoadOp: "load", depthStoreOp: "store" };
                if (t.f.hasStencil) Object.assign(ds, { stencilLoadOp: "load", stencilStoreOp: "store" });
                const pass = encoder.beginRenderPass({ colorAttachments: [], depthStencilAttachment: ds });
                pass.setPipeline(pipeline);
                pass.setBindGroup(0, group);
                pass.setViewport(dx, dy, w, h, 0, 1);
                pass.setScissorRect(dx, dy, w, h);
                pass.draw(3);
                pass.end();
            }
        }

        /**
         * A copy between a memory and an image of 16-bit packed texels
         * (packed Vulkan formats represented by rgba8unorm textures): through
         * a staging buffer of WebGPU's pitch that a compute shader unpacks
         * into or packs from
         */
        copyPacked(m, guest, place, size, toImage, format) {
            const [w, h, slices] = size, aligned = align(w * 4, 256);
            const staging = this.scratch(aligned * h * slices, BUFFER.COPY_SRC | BUFFER.COPY_DST | BUFFER.STORAGE);
            const layout = { buffer: staging, offset: 0, bytesPerRow: aligned, rowsPerImage: h };
            const ours = { offset: 0, pitch: aligned, image: aligned * h };
            if (!this.packer) {
                const code = [
                    "struct P { src: u32, src_pitch: u32, src_image: u32, dst: u32, dst_pitch: u32, dst_image: u32, w: u32, h: u32, slices: u32, end: u32, format: u32, pack: u32 };",
                    "@group(0) @binding(0) var<uniform> p: P;",
                    "@group(0) @binding(1) var<storage, read> s: array<u32>;",
                    "@group(0) @binding(2) var<storage, read_write> d: array<u32>;",
                    "fn to8(x: u32, top: u32) -> u32 { return (x * 255u + top / 2u) / top; }",
                    "fn from8(x: u32, top: u32) -> u32 { return (x * top + 127u) / 255u; }",
                    "fn bits(v: u32, at: u32, n: u32) -> u32 { return (v >> at) & ((1u << n) - 1u); }",
                    "// rgba8 with red in the low byte",
                    "fn unpack(v: u32) -> u32 {",
                    "    var c = vec4u(to8(bits(v, 10u, 5u), 31u), to8(bits(v, 5u, 5u), 31u), to8(bits(v, 0u, 5u), 31u), bits(v, 15u, 1u) * 255u);",
                    `    if (p.format == ${B4G4R4A4}u) { c = vec4u(bits(v, 4u, 4u), bits(v, 8u, 4u), bits(v, 12u, 4u), bits(v, 0u, 4u)) * 17u; }`,
                    "    if (p.format == 4u) { c = vec4u(to8(bits(v, 11u, 5u), 31u), to8(bits(v, 5u, 6u), 63u), to8(bits(v, 0u, 5u), 31u), 255u); }",
                    "    if (p.format == 6u) { c = vec4u(to8(bits(v, 11u, 5u), 31u), to8(bits(v, 6u, 5u), 31u), to8(bits(v, 1u, 5u), 31u), bits(v, 0u, 1u) * 255u); }",
                    `    if (p.format == ${A1B5G5R5}u) { c = c.zyxw; }`,
                    "    return c.x | (c.y << 8u) | (c.z << 16u) | (c.w << 24u);",
                    "}",
                    "fn pack(t: u32) -> u32 {",
                    "    var c = vec4u(bits(t, 0u, 8u), bits(t, 8u, 8u), bits(t, 16u, 8u), bits(t, 24u, 8u));",
                    "    let a = select(0u, 1u, c.w >= 128u);",
                    `    if (p.format == ${B4G4R4A4}u) { return (from8(c.z, 15u) << 12u) | (from8(c.y, 15u) << 8u) | (from8(c.x, 15u) << 4u) | from8(c.w, 15u); }`,
                    "    if (p.format == 4u) { return (from8(c.x, 31u) << 11u) | (from8(c.y, 63u) << 5u) | from8(c.z, 31u); }",
                    "    if (p.format == 6u) { return (from8(c.x, 31u) << 11u) | (from8(c.y, 31u) << 6u) | (from8(c.z, 31u) << 1u) | a; }",
                    `    if (p.format == ${A1B5G5R5}u) { c = c.zyxw; }`,
                    "    return (a << 15u) | (from8(c.x, 31u) << 10u) | (from8(c.y, 31u) << 5u) | from8(c.z, 31u);",
                    "}",
                    "@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3<u32>, @builtin(num_workgroups) n: vec3<u32>) {",
                    "    let i = id.x + id.y * n.x * 64u;",
                    "    if (p.pack == 0u) {",
                    "        // a texel of the image from the memory's 16 bits",
                    "        if (i >= p.w * p.h * p.slices) { return; }",
                    "        let slice = i / (p.w * p.h); let row = (i % (p.w * p.h)) / p.w; let column = i % p.w;",
                    "        let at = p.src + slice * p.src_image + row * p.src_pitch + column * 2u;",
                    "        let v = bits(s[at >> 2u], (at & 3u) * 8u, 16u);",
                    "        d[(p.dst + slice * p.dst_image + row * p.dst_pitch + column * 4u) >> 2u] = unpack(v);",
                    "        return;",
                    "    }",
                    "    // a dword of the memory: its texels in the region packed, the rest kept",
                    "    let w = (p.dst >> 2u) + i;",
                    "    if (w * 4u >= p.end) { return; }",
                    "    var word = d[w];",
                    "    for (var k = 0u; k < 4u; k += 2u) {",
                    "        let at = w * 4u + k;",
                    "        if (at < p.dst || at >= p.end) { continue; }",
                    "        let rel = at - p.dst;",
                    "        let slice = rel / p.dst_image; let row = (rel % p.dst_image) / p.dst_pitch; let byte = (rel % p.dst_image) % p.dst_pitch;",
                    "        if (slice >= p.slices || row >= p.h || byte >= p.w * 2u) { continue; }",
                    "        let texel = s[(p.src + slice * p.src_image + row * p.src_pitch + byte * 2u) >> 2u];",
                    "        word = (word & ~(0xFFFFu << (k * 8u))) | (pack(texel) << (k * 8u));",
                    "    }",
                    "    d[w] = word;",
                    "}",
                ].join("\n");
                this.packer = this.device.createComputePipeline({ layout: "auto", compute: { module: this.device.createShaderModule({ code }), entryPoint: "main" } });
            }
            const run = (src, from, dst, to, pack) => {
                const end = to.offset + (slices - 1) * to.image + (h - 1) * to.pitch + w * (pack ? 2 : 4);
                const params = this.device.createBuffer({ size: 48, usage: BUFFER.UNIFORM | BUFFER.COPY_DST });
                this.device.queue.writeBuffer(params, 0, Uint32Array.from([from.offset, from.pitch, from.image, to.offset, to.pitch, to.image, w, h, slices, end,
                    format, pack ? 1 : 0]));
                this.transient.push(params);
                const group = this.device.createBindGroup({ layout: this.packer.getBindGroupLayout(0), entries: [
                    { binding: 0, resource: { buffer: params } }, { binding: 1, resource: { buffer: src } }, { binding: 2, resource: { buffer: dst } }] });
                const invocations = pack ? ((end + 3) >> 2) - (to.offset >> 2) : w * h * slices;
                const groups = Math.ceil(invocations / 64);
                const pass = this.encoder().beginComputePass();
                pass.setPipeline(this.packer);
                pass.setBindGroup(0, group);
                pass.dispatchWorkgroups(Math.min(groups, 65535), Math.ceil(groups / 65535));
                pass.end();
            };
            if (toImage) {
                run(m.buffer, guest, staging, ours, false);
                this.encoder().copyBufferToTexture(layout, place, size);
            }
            else {
                this.encoder().copyTextureToBuffer(place, layout, size);
                run(staging, ours, m.buffer, guest, true);
            }
        }

        /** a texture's image (one mip, one layer or slice, one aspect), for a snapshot: null where WebGPU cannot copy it (multisampled, 24-bit depth) */
        ycbcrCopy(view, generation) {
            const { planes, width, height } = view.texture;
            const converted = view.ycbcrConverted;
            const [model, range, ...components] = view.conversion;
            const key = "ycbcr:" + [planes.length, model, range, ...components].join(":");
            let pipeline = this.pipelines.get(key);
            if (!pipeline) {
                const code = global.V86VXYcbcr.conversionShader(planes.length, model, range, components);
                const module = this.device.createShaderModule({ code });
                pipeline = this.device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "main" } });
                this.pipelines.set(key, pipeline);
            }
            const entries = planes.map((plane, binding) => ({ binding, resource: plane.texture.createView() }));
            entries.push({ binding: 3, resource: converted.view });
            const group = this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries });
            this.endPasses();
            const pass = this.encoder().beginComputePass();
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, group);
            pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
            pass.end();
            converted.generation = generation;
        }

        readTexture(b) {
            const [id, aspectMask, mip, layer, request] = b;
            const image = this.texture(id), t = this.copyPlane(image, aspectMask);
            // (24-bit depth, which WebGPU copies out of no texture: read by a dispatch, 4 bytes a texel)
            if (t && t.samples <= 1 && aspectMask === ASPECT.DEPTH && /^depth24/.test(t.f.gpu)) {
                const w = Math.max(1, t.width >> mip), h = Math.max(1, t.height >> mip);
                const out = this.device.createBuffer({ size: w * h * 4, usage: BUFFER.STORAGE | BUFFER.COPY_SRC });
                const target = this.device.createBuffer({ size: w * h * 4, usage: BUFFER.MAP_READ | BUFFER.COPY_DST });
                this.transient.push(out);
                this.depthByShader(false, { buffer: out }, { offset: 0, pitch: w * 4, image: w * h * 4 }, t, mip, layer, 1, 0, 0, w, h);
                this.encoder().copyBufferToBuffer(out, 0, target, 0, w * h * 4);
                this.flushEncoder();
                this.pending.push(target.mapAsync(1).then(() => {
                    const bytes = new Uint8Array(target.getMappedRange()).slice();
                    target.destroy();
                    this.respond(request, bytes);
                }, () => { target.destroy(); this.respond(request, null); }));
                return;
            }
            const a = t && t.samples <= 1 ? this.copyAspect(t, t === image ? aspectMask : ASPECT.COLOR) : null;
            if (!a) return this.respond(request, null);
            const block = t.f.block, w = align(Math.max(1, t.width >> mip), block), h = align(Math.max(1, t.height >> mip), block);
            const rows = h / block;
            // (the texture's texels: rgba8unorm ones of 16-bit packed formats)
            const rowBytes = w / block * a.gpu, aligned = align(rowBytes, 256);
            const target = this.device.createBuffer({ size: aligned * rows, usage: BUFFER.MAP_READ | BUFFER.COPY_DST });
            this.encoder().copyTextureToBuffer({ texture: t.texture, mipLevel: mip, origin: [0, 0, layer], aspect: a.aspect },
                { buffer: target, bytesPerRow: aligned, rowsPerImage: rows }, [w, h, 1]);
            this.flushEncoder();
            this.pending.push(target.mapAsync(1).then(() => {
                const all = new Uint8Array(target.getMappedRange()), out = new Uint8Array(rowBytes * rows);
                for (let r = 0; r < rows; r++) out.set(all.subarray(r * aligned, r * aligned + rowBytes), r * rowBytes);
                target.destroy();
                this.respond(request, out);
            }, () => { target.destroy(); this.respond(request, null); }));
        }

        /** a snapshot's image back into its texture (depth WebGPU writes no buffer into: by a draw, depthByShader) */
        writeTexture(b) {
            const [id, aspectMask, mip, layer, length] = b;
            const image = this.texture(id), t = this.copyPlane(image, aspectMask);
            if (!t || t.samples > 1) return;
            this.touch(t.texture);
            if (aspectMask === ASPECT.DEPTH && t.f.hasDepth && t.f.gpu !== "depth16unorm") {
                const w = Math.max(1, t.width >> mip), h = Math.max(1, t.height >> mip);
                if (length < w * h * 4) return;
                const staged = this.device.createBuffer({ size: w * h * 4, usage: BUFFER.STORAGE | BUFFER.COPY_DST });
                this.transient.push(staged);
                this.device.queue.writeBuffer(staged, 0, new Uint8Array(b.buffer, b.byteOffset + 20, w * h * 4));
                this.depthByShader(true, { buffer: staged }, { offset: 0, pitch: w * 4, image: w * h * 4 }, t, mip, layer, 1, 0, 0, w, h);
                return;
            }
            const a = this.copyAspect(t, t === image ? aspectMask : ASPECT.COLOR);
            if (!a) return;
            const block = t.f.block, w = align(Math.max(1, t.width >> mip), block), h = align(Math.max(1, t.height >> mip), block);
            const rowBytes = w / block * a.gpu, rows = h / block;
            if (length < rowBytes * rows) return;
            this.flushEncoder();
            this.device.queue.writeTexture({ texture: t.texture, mipLevel: mip, origin: [0, 0, layer], aspect: a.aspect },
                new Uint8Array(b.buffer, b.byteOffset + 20, length), { bytesPerRow: rowBytes, rowsPerImage: rows }, [w, h, 1]);
        }

        copyBufferImage(b) {
            const [toImage, mid, low, high, rowLength, imageHeight, tid, aspectMask, mip, layer, layers, x, y, z, w, h, d] = b;
            const m = this.memory(mid), image = this.texture(tid), t = this.copyPlane(image, aspectMask);
            if (!m || !t || !w || !h || !d) return;
            if (toImage) this.touch(t.texture);
            // (depth WebGPU copies no buffer into, or 24-bit depth out of: by a draw, a dispatch)
            if (aspectMask === ASPECT.DEPTH && t.f.hasDepth && t.f.gpu !== "depth16unorm" && t.samples <= 1 && (toImage || /^depth24/.test(t.f.gpu))) {
                const offset = low + high * 0x100000000, pitch = (rowLength || w) * 4, rows = imageHeight || h;
                return this.depthByShader(toImage, m, { offset, pitch, image: pitch * rows }, t, mip, layer, layers, x, y, w, h);
            }
            const a = this.copyAspect(t, t === image ? aspectMask : ASPECT.COLOR);
            if (!a) {
                this.warn("copy-d24", "copies of 24-bit depth are not done");
                return;
            }
            const offset = low + high * 0x100000000;
            const block = t.f.block;
            const pitch = align(rowLength || w, block) / block * a.bytes, rows = align(imageHeight || h, block) / block;
            const slices = t.volume ? d : layers;
            const copyRows = align(h, block) / block;
            const rowBytes = align(w, block) / block * a.bytes, aligned = align(rowBytes, 256);
            const place = { texture: t.texture, mipLevel: mip, origin: [x, y, t.volume ? z : layer], aspect: a.aspect };
            const size = [align(w, block), align(h, block), slices];
            if (t.f.packed && a.aspect === "all") return this.copyPacked(m, { offset, pitch, image: pitch * rows }, place, size, toImage, t.f.packed);
            // (depth and stencil: WebGPU copies only whole subresources of them)
            if (t.f.depth && (x || y || w !== Math.max(1, t.width >> mip) || h !== Math.max(1, Math.max(1, t.height) >> mip))) {
                return this.copyPartialAspect(toImage, m, { offset, pitch, image: pitch * rows }, t, a, mip, layer, slices, x, y, w, h);
            }
            const encoder = this.encoder();
            if (pitch % 256 === 0 && offset % (block > 1 ? a.bytes : 4) === 0) {
                const layout = { buffer: m.buffer, offset, bytesPerRow: pitch, rowsPerImage: rows };
                if (toImage) encoder.copyBufferToTexture(layout, place, size);
                else encoder.copyTextureToBuffer(place, layout, size);
                return;
            }
            if ((offset | pitch | rowBytes | pitch * rows) & 3) {
                // (rows not in whole dwords: repacked by a compute shader to and from WebGPU's pitch)
                const staging = this.scratch(aligned * copyRows * slices, BUFFER.COPY_SRC | BUFFER.COPY_DST | BUFFER.STORAGE);
                const layout = { buffer: staging, offset: 0, bytesPerRow: aligned, rowsPerImage: copyRows };
                const guest = { offset, pitch, image: pitch * rows }, ours = { offset: 0, pitch: aligned, image: aligned * copyRows };
                if (toImage) {
                    this.repack(m.buffer, guest, staging, ours, rowBytes, copyRows, slices);
                    this.encoder().copyBufferToTexture(layout, place, size);
                }
                else {
                    this.encoder().copyTextureToBuffer(place, layout, size);
                    this.repack(staging, ours, m.buffer, guest, rowBytes, copyRows, slices);
                }
                return;
            }
            // row by row through a staging buffer of WebGPU's pitch
            const staging = this.scratch(aligned * copyRows * slices, BUFFER.COPY_SRC | BUFFER.COPY_DST);
            const layout = { buffer: staging, offset: 0, bytesPerRow: aligned, rowsPerImage: copyRows };
            if (!toImage) encoder.copyTextureToBuffer(place, layout, size);
            for (let s = 0; s < slices; s++) {
                for (let r = 0; r < copyRows; r++) {
                    const there = offset + s * pitch * rows + r * pitch, here = (s * copyRows + r) * aligned;
                    if (toImage) encoder.copyBufferToBuffer(m.buffer, there, staging, here, rowBytes);
                    else encoder.copyBufferToBuffer(staging, here, m.buffer, there, rowBytes);
                }
            }
            if (toImage) encoder.copyBufferToTexture(layout, place, size);
        }

        copyImage(b) {
            const [sid, sourceAspect, smip, slayer, sx, sy, sz, did, targetAspect, dmip, dlayer, dx, dy, dz, w, h, d, layers] = b;
            const source = this.texture(sid), target = this.texture(did);
            const s = this.copyPlane(source, sourceAspect), t = this.copyPlane(target, targetAspect);
            if (!s || !t) return;
            this.touch(t.texture);
            const sa = s === source ? sourceAspect : ASPECT.COLOR, da = t === target ? targetAspect : ASPECT.COLOR;
            // (depth and stencil: WebGPU copies whole subresources of all their aspects only)
            if (s.f.depth || t.f.depth) {
                if (s.samples === 4 && t.samples === 4) {
                    for (let i = 0; i < layers; i++) {
                        this.transferMultisampleAspects({ texture: s, f: s.f, baseLayer: slayer + i },
                            { texture: t, f: t.f, baseLayer: dlayer + i, attachment: this.attachment(t, dmip, dlayer + i) },
                            sa & ASPECT.DEPTH, sa & ASPECT.STENCIL, { sx, sy, dx, dy, w, h });
                    }
                    return;
                }
                const all = f => (f.hasDepth ? ASPECT.DEPTH : 0) | (f.hasStencil ? ASPECT.STENCIL : 0);
                const full = (f, mip, x0, y0) => !x0 && !y0 && w === Math.max(1, f.width >> mip) && h === Math.max(1, Math.max(1, f.height) >> mip);
                if (s.f.gpu === t.f.gpu && sa === all(s.f) && da === sa && full(s, smip, sx, sy) && full(t, dmip, dx, dy) && s.samples === t.samples) {
                    this.encoder().copyTextureToTexture({ texture: s.texture, mipLevel: smip, origin: [0, 0, slayer] },
                        { texture: t.texture, mipLevel: dmip, origin: [0, 0, dlayer] }, [w, h, layers]);
                    return;
                }
                for (const aspect of [ASPECT.DEPTH, ASPECT.STENCIL]) {
                    if (sa & aspect) this.copyPartialDepthStencil(s, aspect, smip, slayer, sx, sy, t, aspect, dmip, dlayer, dx, dy, w, h, layers);
                }
                return;
            }
            if (s.samples === 4 && t.samples === 4) {
                const planes = (image, layer) => image.rgba32Samples?.[layer] ||
                    [image.layerTextures?.[layer] || image.texture];
                const full = !sx && !sy && !dx && !dy && s.width === w && s.height === h && t.width === w && t.height === h;
                for (let i = 0; i < layers; i++) {
                    const sources = planes(s, slayer + i), targets = planes(t, dlayer + i);
                    if (sources.length !== targets.length) throw new Error("incompatible multisample color planes");
                    for (let j = 0; j < sources.length; j++) {
                        let src = sources[j];
                        const dst = targets[j];
                        this.touch(dst);
                        if (full && src.format === dst.format && src !== dst) {
                            this.encoder().copyTextureToTexture({ texture: src }, { texture: dst }, [w, h]);
                            continue;
                        }
                        if (src === dst) {
                            const temp = this.device.createTexture({ size: [s.width, s.height], format: src.format,
                                sampleCount: 4, usage: TEXTURE.COPY_DST | TEXTURE.TEXTURE_BINDING | TEXTURE.RENDER_ATTACHMENT });
                            this.transient.push(temp);
                            this.encoder().copyTextureToTexture({ texture: src }, { texture: temp }, [s.width, s.height]);
                            src = temp;
                        }
                        this.transferColorSamples(src.createView(), dst.createView(), t.rgba32Samples ? this.format(100) : t.f,
                            [dx, dy, w, h], sx - dx, sy - dy, true);
                    }
                }
                return;
            }
            const as = this.copyAspect(s, sa), at = this.copyAspect(t, da);
            if (!as || !at) {
                this.warn("copy-d24", "copies of 24-bit depth are not done");
                return;
            }
            const block = s.f.block, targetBlock = t.f.block;
            if ((block > 1 || targetBlock > 1) && as.bytes !== at.bytes) {
                this.warn("copy-bc-layout", "image copies require equal bytes per texel block");
                return;
            }
            // Vulkan gives the extent in source texels. Matching blocks cover
            // different texel extents in a size-compatible target format.
            const columns = Math.ceil(w / block), rows = Math.ceil(h / block);
            const slices = s.volume || t.volume ? d : layers;
            const size = [columns * block, rows * block, slices];
            const targetSize = [columns * targetBlock, rows * targetBlock, slices];
            const from = { texture: s.texture, mipLevel: smip, origin: [sx, sy, s.volume ? sz : slayer], aspect: as.aspect };
            const to = { texture: t.texture, mipLevel: dmip, origin: [dx, dy, t.volume ? dz : dlayer], aspect: at.aspect };
            const base = f => f.gpu.replace("-srgb", "");
            if (s.f.packed !== t.f.packed && (s.f.packed || t.f.packed)) {
                if (as.bytes !== at.bytes || block !== 1 || targetBlock !== 1 || s.samples !== 1 || t.samples !== 1) {
                    this.warn("copy-packed", "packed image reinterpretation requires equal texel sizes and one sample");
                    return;
                }
                const pitch = align(columns * as.bytes, 256);
                const buffer = this.scratch(pitch * rows * slices, BUFFER.COPY_SRC | BUFFER.COPY_DST | BUFFER.STORAGE);
                const layout = { buffer, offset: 0, bytesPerRow: pitch, rowsPerImage: rows };
                const guest = { offset: 0, pitch, image: pitch * rows };
                if (s.f.packed) this.copyPacked({ buffer }, guest, from, size, false, s.f.packed);
                else this.encoder().copyTextureToBuffer(from, layout, size);
                if (t.f.packed) this.copyPacked({ buffer }, guest, to, targetSize, true, t.f.packed);
                else this.encoder().copyBufferToTexture(layout, to, targetSize);
                return;
            }
            // Vulkan permits disjoint regions of one subresource, including
            // through two aliasing handles. WebGPU's texture copy cannot use it twice.
            const sharedSubresource = s.texture === t.texture && smip === dmip &&
                (s.volume || slayer < dlayer + slices && dlayer < slayer + slices);
            if (!sharedSubresource && base(s.f) === base(t.f) && s.volume === t.volume) {
                this.encoder().copyTextureToTexture(from, to, size);
                return;
            }
            // formats of the same size: through a buffer
            this.copyViaBuffer(from, to, size, targetSize, columns * as.bytes, rows);
        }

        copyViaBuffer(from, to, size, targetSize, rowBytes, rows) {
            const aligned = align(rowBytes, 256), slices = size[2];
            const staging = this.scratch(aligned * rows * slices, BUFFER.COPY_SRC | BUFFER.COPY_DST);
            const layout = { buffer: staging, offset: 0, bytesPerRow: aligned, rowsPerImage: rows };
            this.encoder().copyTextureToBuffer(from, layout, size);
            this.encoder().copyBufferToTexture(layout, to, targetSize);
        }

        /** A view of one mip and layer (or depth slice's layer: 0) for a render pass */
        attachment(t, mip, layer, format) {
            const texture = t.layerTextures?.[layer] || t.texture;
            return this.view(texture, { format: format || t.f.gpu, dimension: t.volume ? "3d" : "2d", baseMipLevel: mip, mipLevelCount: 1,
                baseArrayLayer: t.volume || t.layerTextures ? 0 : layer, arrayLayerCount: 1 });
        }

        clearImage(b) {
            const [tid, aspect, baseMip, mips, baseLayer, layers, v0, v1, v2, v3] = b;
            const t = this.texture(tid);
            if (!t) return;
            this.touch(t.texture);
            this.clearTexture(t, aspect, baseMip, mips, baseLayer, layers, [v0, v1, v2, v3]);
        }

        clearTexture(t, aspect, baseMip, mips, baseLayer, layers, values) {
            const [v0, v1, v2, v3] = values;
            // Use an integer attachment for formats without a native clear and
            // for packed integer values that must be masked before conversion.
            const carrier = CLEAR_CARRIERS[t.vkformat];
            if (carrier && (!t.f.renderable || t.vkformat === 68 && !t.storageCarrier && t.texture.sampleCount === 1)) {
                for (let mip = baseMip; mip < baseMip + mips; mip++) {
                    const target = this.reinterpretTexture(t, mip, baseLayer, layers, this.format(carrier[0]),
                        TEXTURE.RENDER_ATTACHMENT, null, false);
                    this.clearTexture({ ...target.image, vkformat: t.vkformat, storageCarrier: carrier,
                        rawExponent: t.vkformat === 123 }, aspect, 0, 1, 0, layers, values);
                    target.publish();
                }
                return;
            }
            const encoder = this.encoder();
            if (t.rgba32Samples) {
                for (let layer = baseLayer; layer < baseLayer + layers; layer++) {
                    const colorAttachments = this.rgba32Attachments(t.rgba32Samples[layer], { load: 1, store: 0, clear: [v0, v1, v2, v3] });
                    encoder.beginRenderPass({ colorAttachments }).end();
                }
                return;
            }
            for (let mip = baseMip; mip < baseMip + mips; mip++) {
                const slices = t.volume ? Math.max(1, t.depth >> mip) : layers;
                for (let i = 0; i < slices; i++) {
                    const layer = t.volume ? 0 : baseLayer + i;
                    const view = this.attachment(t, mip, layer);
                    if (t.f.depth) {
                        const ds = { view };
                        if (t.f.hasDepth) Object.assign(ds, aspect & ASPECT.DEPTH ?
                            { depthLoadOp: "clear", depthClearValue: f32(v0), depthStoreOp: "store" } : { depthLoadOp: "load", depthStoreOp: "store" });
                        if (t.f.hasStencil) Object.assign(ds, aspect & ASPECT.STENCIL ?
                            { stencilLoadOp: "clear", stencilClearValue: v1, stencilStoreOp: "store" } : { stencilLoadOp: "load", stencilStoreOp: "store" });
                        encoder.beginRenderPass({ colorAttachments: [], depthStencilAttachment: ds }).end();
                        continue;
                    }
                    if (t.f.gpu === "rgb10a2uint" && t.samples > 1) {
                        const pass = encoder.beginRenderPass({ colorAttachments: [{ view, loadOp: "load", storeOp: "store" }] });
                        this.drawClears({ attachments: [{ index: 0, aspect: ASPECT.COLOR, clear: values }],
                            rects: [{ x: 0, y: 0, width: t.width, height: t.height }] }, pass,
                            { colors: [{ format: t.vkformat }], samples: t.samples }, null, t.width, t.height, 0);
                        pass.end();
                        continue;
                    }
                    if (!t.f.renderable) {
                        this.warn("clear-format" + t.vkformat, "clearing VkFormat " + t.vkformat + " (not renderable) is not done");
                        return;
                    }
                    let clearValue;
                    if (t.rawExponent) {
                        const rgb = values.slice(0, 3).map(v => Math.min(65408, Math.max(0, f32(v) || 0)));
                        const peak = Math.max(...rgb);
                        let exponent = Math.max(0, Math.floor(Math.log2(peak)) + 16);
                        if (Math.round(peak * 2 ** (24 - exponent)) === 512) exponent++;
                        const [r, g, b] = rgb.map(v => Math.round(v * 2 ** (24 - exponent)));
                        clearValue = [(r | g << 9 | b << 18 | exponent << 27) >>> 0, 0, 0, 0];
                    } else if (t.storageCarrier) {
                        const [, scale, packedBits] = t.storageCarrier;
                        clearValue = t.vkformat === 83 ? values.map(bits => smallFloat(bits, 10, true)) :
                            t.vkformat === 122 ? values.map((bits, i) => smallFloat(bits, i === 2 ? 5 : 6, false)) :
                            scale === null ? values.slice() : values.map((bits, i) =>
                            Math.round(Math.max(scale < 0 ? -1 : 0, Math.min(1, f32(bits))) * (packedBits === 10 && i === 3 ? 3 : Math.abs(scale))));
                        if (packedBits === 32) {
                            clearValue = [values[0] & 65535, values[0] >>> 16, values[1] & 65535, values[1] >>> 16];
                        } else if (packedBits) {
                            let word = 0;
                            const channels = packedBits === 10 ? 4 : packedBits === 11 ? 3 : 2;
                            for (let i = 0; i < channels; i++) {
                                const width = Math.min(packedBits, 32 - packedBits * i);
                                word |= (clearValue[i] & ((1 << width) - 1)) << (packedBits * i);
                            }
                            clearValue[0] = word >>> 0;
                        }
                    } else clearValue = t.f.uint ? values.map(v => v >>> 0) : t.f.sint ? values.map(v => v | 0) : floatClear(t.f.gpu, values);
                    if (t.f.packed === R5G6B5) clearValue[3] = 1;
                    if (t.f.packed === A1B5G5R5 || t.f.packed === B4G4R4A4) {
                        for (let channel = 0; channel < 4; channel++) {
                            const levels = t.f.packed === B4G4R4A4 ? 15 : channel === 3 ? 1 : 31;
                            clearValue[channel] = Math.round(Math.min(1, Math.max(0, clearValue[channel])) * levels) / levels;
                        }
                    }
                    const attachment = { view, loadOp: "clear", storeOp: "store", clearValue: { r: clearValue[0], g: clearValue[1], b: clearValue[2], a: clearValue[3] } };
                    if (t.volume) attachment.depthSlice = i;
                    encoder.beginRenderPass({ colorAttachments: [attachment] }).end();
                }
            }
        }

        resolveImage(b) {
            const [sid, smip, slayer, sx, sy, did, dmip, dlayer, dx, dy, w, h, layers] = b;
            const s = this.texture(sid), t = this.texture(did);
            if (!s || !t) return;
            if (!s.rgba32Samples && (s.f.int || s.f.gpu === "r32float")) {
                this.touch(t.texture);
                for (let i = 0; i < layers; i++)
                    this.transferColorSamples(this.attachment(s, smip, slayer + i), this.attachment(t, dmip, dlayer + i),
                        t.f, [dx, dy, w, h], sx - dx, sy - dy);
                return;
            }
            this.resolveColorRegion(s, t, [smip, slayer, sx, sy], [dmip, dlayer, dx, dy], [w, h, layers]);
        }

        resolveColorRegion(s, t, [smip, slayer, sx, sy], [dmip, dlayer, dx, dy], [w, h, layers], sourceFormat = s.f.gpu, targetFormat = t.f.gpu) {
            this.touch(t.texture);
            const sw = Math.max(1, s.width >> smip), sh = Math.max(1, s.height >> smip);
            const tw = Math.max(1, t.width >> dmip), th = Math.max(1, t.height >> dmip);
            // (a render pass resolves all of an attachment into one of its
            // size: a region, or an image of another size, is resolved whole
            // into a single-sample copy, and the region copied from there)
            // WebGPU resolves only to a 2D view. Copy the result into the
            // selected depth slice even for a full-size volume resolve.
            const whole = !t.volume && !sx && !sy && !dx && !dy && w === sw && h === sh && tw === sw && th === sh;
            let single = null;
            if (!whole) {
                single = this.device.createTexture({ size: [sw, sh, 1], format: sourceFormat, usage: TEXTURE.RENDER_ATTACHMENT | TEXTURE.COPY_SRC });
                this.transient.push(single);
            }
            for (let i = 0; i < layers; i++) {
                const resolveTarget = whole ? this.attachment(t, dmip, dlayer + i, targetFormat) : this.view(single, { dimension: "2d" });
                if (s.rgba32Samples) this.resolveRgba32(s.rgba32Samples[slayer + i], resolveTarget, targetFormat);
                else this.encoder().beginRenderPass({ colorAttachments: [{
                    view: this.attachment(s, smip, slayer + i, sourceFormat), resolveTarget, loadOp: "load", storeOp: "store",
                }] }).end();
                if (!whole) {
                    this.encoder().copyTextureToTexture({ texture: single, mipLevel: 0, origin: [sx, sy, 0] },
                        { texture: t.texture, mipLevel: dmip, origin: [dx, dy, dlayer + i] }, [w, h, 1]);
                }
            }
        }

        resolveColorPass(d) {
            const [x, y, width, height] = d.render_area || [0, 0, d.width, d.height];
            const layer = d.view_index || 0;
            for (const color of d.colors) {
                if (!color?.resolve) continue;
                const source = this.objects.get(color.view), target = this.objects.get(color.resolve);
                if (source?.kind !== "view" || target?.kind !== "view" || source.f.int || source.f.gpu === "r32float" || source.texture.rgba32Samples) continue;
                this.resolveColorRegion(source.texture, target.texture, [source.baseMip, source.baseLayer + layer, x, y],
                    [target.baseMip, target.baseLayer + layer, x, y], [width, height, 1], source.f.gpu, target.f.gpu);
            }
        }

        /** An integer resolve selects sample zero. A partial MSAA copy keeps each sample. */
        transferColorSamples(source, target, format, area, xOffset = 0, yOffset = 0, copy = false) {
            const key = (copy ? "copy-msaa:" : "resolve-integer:") + format.gpu;
            let pipeline = this.pipelines.get(key);
            if (!pipeline) {
                const type = format.sint ? "i32" : format.uint ? "u32" : "f32";
                const module = this.device.createShaderModule({ code: `
                    @group(0) @binding(0) var source: texture_multisampled_2d<${type}>;
                    @group(0) @binding(1) var<uniform> offset: vec2i;
                    @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
                        return vec4f(f32(i & 1u) * 4.0 - 1.0, f32(i >> 1u) * 4.0 - 1.0, 0.0, 1.0);
                    }
                    @fragment fn fs(@builtin(position) at: vec4f${copy ? ", @builtin(sample_index) sampleId: u32" : ""}) -> @location(0) vec4<${type}> {
                        let pos = vec2i(at.xy) + offset;
                        ${!copy && format.gpu === "r32float" ?
                            "return 0.25 * (textureLoad(source, pos, 0) + textureLoad(source, pos, 1) + textureLoad(source, pos, 2) + textureLoad(source, pos, 3));" :
                            "return textureLoad(source, pos, " + (copy ? "sampleId" : "0") + ");"}
                    }` });
                pipeline = this.device.createRenderPipeline({ layout: "auto", vertex: { module, entryPoint: "vs" },
                    multisample: { count: copy ? 4 : 1 }, fragment: { module, entryPoint: "fs", targets: [{ format: format.gpu }] } });
                this.pipelines.set(key, pipeline);
            }
            const params = this.scratch(8, BUFFER.UNIFORM | BUFFER.COPY_DST);
            this.device.queue.writeBuffer(params, 0, Int32Array.of(xOffset, yOffset));
            const group = this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
                { binding: 0, resource: source }, { binding: 1, resource: { buffer: params } },
            ] });
            const pass = this.encoder().beginRenderPass({ colorAttachments: [{ view: target, loadOp: "load", storeOp: "store" }] });
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, group);
            pass.setScissorRect(...area);
            pass.draw(3);
            pass.end();
        }

        resolveShaderPass(d) {
            for (const color of d.colors) {
                const f = color?.resolve && this.objects.get(color.view)?.f;
                if (!f || this.objects.get(color.view).texture.rgba32Samples || !f.int && f.gpu !== "r32float") continue;
                const source = this.attachmentOf(color.view, d.view_index);
                const target = this.attachmentOf(color.resolve, d.view_index);
                if (!source || !target) continue;
                this.transferColorSamples(source.attachment, target.attachment, target.f, d.render_area || [0, 0, d.width, d.height]);
                this.touch(target.texture.texture);
            }
        }

        /** The blit pipeline into a format: a quad sampling the source */
        /** a blit's pipeline into `format` from a texture of `kind` (f, u, i), a 3D one when `volume` (at the depth rect.w) */
        blitPipeline(format, kind, volume, mask = 0xF) {
            const key = format + ":" + kind + (volume ? ":3d" : "") + ":" + mask;
            let p = this.pipelines.get(key);
            if (p) return p;
            const type = kind === "u" ? "u32" : kind === "i" ? "i32" : "f32";
            const at = volume ? "vec3f(in.uv, rect.w)" : "in.uv";
            const code = [
                "struct Rect { dst: vec4f, src: vec4f, level: f32, w: f32 };",
                "@group(0) @binding(0) var<uniform> rect: Rect;",
                "@group(0) @binding(1) var source: texture_" + (volume ? "3d" : "2d") + "<" + type + ">;",
                kind === "f" ? "@group(0) @binding(2) var smp: sampler;" : "",
                "struct Out { @builtin(position) position: vec4f, @location(0) uv: vec2f };",
                "@vertex fn vs(@builtin(vertex_index) i: u32) -> Out {",
                "    let corner = vec2f(f32(i & 1u), f32(i >> 1u));",
                "    var out: Out;",
                "    let xy = mix(rect.dst.xy, rect.dst.zw, corner);",
                "    out.position = vec4f(xy.x * 2.0 - 1.0, 1.0 - xy.y * 2.0, 0.0, 1.0);",
                "    out.uv = mix(rect.src.xy, rect.src.zw, corner);",
                "    return out;",
                "}",
                "@fragment fn fs(in: Out) -> @location(0) vec4<" + type + "> {",
                kind === "f" ? "    return textureSampleLevel(source, smp, " + at + ", rect.level);" :
                    "    let size = " + (volume ? "vec3f" : "vec2f") + "(textureDimensions(source, u32(rect.level)));\n" +
                    "    return textureLoad(source, " + (volume ? "vec3i" : "vec2i") + "(floor(" + at + " * size)), i32(rect.level));",
                "}",
            ].join("\n");
            const module = this.device.createShaderModule({ code });
            p = this.device.createRenderPipeline({
                layout: "auto",
                vertex: { module, entryPoint: "vs" },
                fragment: { module, entryPoint: "fs", targets: [{ format, writeMask: mask }] },
                primitive: { topology: "triangle-strip" },
            });
            this.pipelines.set(key, p);
            return p;
        }

        // Reinterpret a carrier through the Vulkan format before filtering.
        blitCarrier(t, mip, layer, layers, destination) {
            return this.reinterpretTexture(t, mip, layer, layers, this.format(t.vkformat),
                destination ? TEXTURE.RENDER_ATTACHMENT : TEXTURE.TEXTURE_BINDING);
        }

        reinterpretTexture(t, mip, layer, layers, f, usage, selectedLayers = null, preserve = true) {
            const width = Math.max(1, t.width >> mip), height = Math.max(1, t.height >> mip);
            const slices = t.volume ? Math.max(1, t.depth >> mip) : layers;
            const texture = this.device.createTexture({ size: [width, height, slices], dimension: t.volume ? "3d" : "2d",
                format: f.gpu, usage: TEXTURE.COPY_SRC | TEXTURE.COPY_DST | usage });
            this.transient.push(texture);
            const pitch = align(width * f.bytes, 256), rows = Math.min(height, Math.max(1, Math.floor(4194304 / pitch)));
            const staging = { buffer: this.scratch(pitch * rows, BUFFER.COPY_SRC | BUFFER.COPY_DST), bytesPerRow: pitch };
            const transfer = writeBack => {
                const encoder = this.encoder();
                for (let z = 0; z < slices; z++) {
                    if (selectedLayers && !selectedLayers.has(layer + z)) continue;
                    for (let y = 0; y < height; y += rows) {
                        const size = [width, Math.min(rows, height - y), 1];
                        const original = { texture: t.texture, mipLevel: mip, origin: [0, y, (t.volume ? 0 : layer) + z] };
                        const reinterpreted = { texture, origin: [0, y, z] };
                        encoder.copyTextureToBuffer(writeBack ? reinterpreted : original, staging, size);
                        encoder.copyBufferToTexture(staging, writeBack ? original : reinterpreted, size);
                    }
                }
            };
            // Preserve destination bytes outside the blit rectangle.
            if (preserve) transfer(false);
            return { image: { texture, f, width, height, depth: t.volume ? slices : 1, volume: t.volume },
                publish: () => transfer(true) };
        }

        blitImage(b) {
            let [sid, smip, slayer, sx0, sy0, sz0, sx1, sy1, sz1, did, dmip, dlayer, dx0, dy0, dz0, dx1, dy1, dz1, layers, linear] = b;
            let s = this.texture(sid), t = this.texture(did);
            if (!s || !t) return;
            this.touch(t.texture);
            // (Venus offers neither: VK_FORMAT_FEATURE_BLIT_DST_BIT is for the renderable color formats)
            if (t.f.depth || s.f.depth || !t.f.renderable) {
                this.warn("blit-kind", "blits of depth and into formats not renderable are not done");
                return;
            }
            let destination;
            if (s.storageCarrier || s.rawExponent) {
                s = this.blitCarrier(s, smip, slayer, layers, false).image;
                smip = slayer = 0;
            }
            if (t.storageCarrier) {
                destination = this.blitCarrier(t, dmip, dlayer, layers, true);
                t = destination.image;
                dmip = dlayer = 0;
            }
            const kind = s.f.uint ? "u" : s.f.sint ? "i" : "f";
            const pipeline = this.blitPipeline(t.f.gpu, kind, s.volume, alphaMask(t.f));
            const sw = Math.max(1, s.width >> smip), sh = Math.max(1, s.height >> smip);
            const tw = Math.max(1, t.width >> dmip), th = Math.max(1, t.height >> dmip);
            // the destination's corners in order, the source's following them (flips)
            const flipX = dx0 > dx1, flipY = dy0 > dy1;
            const rect = new Float32Array(12);
            rect.set([Math.min(dx0, dx1) / tw, Math.min(dy0, dy1) / th, Math.max(dx0, dx1) / tw, Math.max(dy0, dy1) / th,
                (flipX ? sx1 : sx0) / sw, (flipY ? sy1 : sy0) / sh, (flipX ? sx0 : sx1) / sw, (flipY ? sy0 : sy1) / sh, 0]);
            const uniform = this.staging(new Uint8Array(rect.buffer));
            const rects = this.scratch(48, BUFFER.UNIFORM | BUFFER.COPY_DST);
            const encoder = this.encoder();
            encoder.copyBufferToBuffer(uniform, 0, rects, 0, 48);
            const sampler = kind === "f" ? this.device.createSampler({ magFilter: linear ? "linear" : "nearest", minFilter: linear ? "linear" : "nearest" }) : null;
            // the slices: a 3D destination's of the blit's depths (each from the
            // source's depth its middle maps to, Vulkan's rule), else the layers
            const sd = Math.max(1, s.depth >> smip), td = Math.max(1, t.depth >> dmip);
            const slices = t.volume ? Math.abs(dz1 - dz0) : layers;
            const sourceMip = { baseMipLevel: smip, mipLevelCount: 1, ...(s.f.opaqueAlpha ? { swizzle: "rgb1" } : {}) };
            const volumeSource = s.volume ? s.texture.createView({ dimension: "3d", ...sourceMip }) : null;
            for (let i = 0; i < slices; i++) {
                const z = Math.min(dz0, dz1) + i;
                let ubo = rects;
                if (s.volume) {
                    const w = t.volume ? (sz0 + (z + 0.5 - dz0) * (sz1 - sz0) / (dz1 - dz0)) / sd : (sz0 + sz1) / 2 / sd;
                    rect[9] = w;
                    ubo = this.scratch(48, BUFFER.UNIFORM | BUFFER.COPY_DST);
                    encoder.copyBufferToBuffer(this.staging(new Uint8Array(rect.buffer)), 0, ubo, 0, 48);
                }
                const source = volumeSource || s.texture.createView({ dimension: "2d", ...sourceMip,
                    baseArrayLayer: slayer + (t.volume ? 0 : i), arrayLayerCount: 1 });
                const entries = [{ binding: 0, resource: { buffer: ubo } }, { binding: 1, resource: source }];
                if (sampler) entries.push({ binding: 2, resource: sampler });
                const group = this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries });
                const target = { view: this.attachment(t, dmip, t.volume ? 0 : dlayer + i), loadOp: "load", storeOp: "store" };
                if (t.volume) {
                    if (z < 0 || z >= td) continue;
                    target.depthSlice = z;
                }
                const pass = encoder.beginRenderPass({ colorAttachments: [target] });
                pass.setPipeline(pipeline);
                pass.setBindGroup(0, group);
                pass.draw(4);
                pass.end();
            }
            if (destination) destination.publish();
        }

        // ------------------------------------------------------------------
        // Shaders: SPIR-V to WGSL with naga (vx_naga.wasm)

        async loadNaga() {
            if (this.naga) return this.naga;
            const response = await fetch(this.nagaUrl);
            if (!response.ok) throw new Error("vx_naga.wasm: " + response.status);
            const { instance } = await WebAssembly.instantiate(await response.arrayBuffer(), {});
            this.naga = instance.exports;
            return this.naga;
        }

        /** a shader module's translation for a pipeline layout's push constant group */
        async translate(shader, push, storage = [], flags = 0, colorOutputs = 0, wraps = []) {
            await this.loadNaga();
            return this.translateNow(shader, push, flags, storage, wraps, null, false, [], [], colorOutputs);
        }

        /**
         * The same, naga loaded; `flags` (TRANSLATE): Vulkan's clip space
         * kept (draws with a viewport of a negative height), the fragment
         * depth output dropped (a pipeline with no depth attachment), depth
         * reversed (a viewport's depths reversed): vertexVariant; `storage`:
         * the uniform buffers (group << 16 | binding) that are read-only
         * storage buffers in it (spilledUniforms)
         */
        translateNow(shader, push, flags, storage = [], wraps = [], mapping = null, reflect = false, link = [], clip = [], colorOutputs = 0) {
            if (global.navigator?.gpu?.wgslLanguageFeatures.has("uniform_buffer_standard_layout"))
                flags |= TRANSLATE.STANDARD_UNIFORM_LAYOUT;
            if (this.device.features && !this.device.features.has("shader-f16") &&
                (spirvCapability(shader, 9) || spirvCapability(shader, 4433) || spirvCapability(shader, 4434)))
                flags |= TRANSLATE.SOFTWARE_HALF;
            const bankFlags = Number(!!mapping?.uniformBank) | Number(!!mapping?.rawBank) << 1;
            const key = String(push) + (flags ? ":f" + flags : "") + (storage.length ? ":" + storage.join(",") : "") +
                (wraps.length ? ":w" + wraps.flat().join(",") : "") +
                (mapping ? ":m" + [mapping.entry, mapping.bank, bankFlags, ...mapping.slots].join(",") : "") +
                (reflect ? ":r" : "") + (link.length ? ":l" + link.flat().join(",") : "") + (clip.length ? ":c" + clip.join(",") : "") +
                (colorOutputs ? ":out" + colorOutputs : "") + (shader.colorKinds ? ":k" + shader.colorKinds : "");
            let t = shader.translations.get(key);
            if (t) return t;
            const naga = this.naga;
            const input = naga.vx_alloc(shader.spirv.length);
            new Uint8Array(naga.memory.buffer, input, shader.spirv.length).set(shader.spirv);
            const list = storage.length ? naga.vx_alloc(storage.length * 4) : 0;
            if (list) new Uint32Array(naga.memory.buffer, list, storage.length).set(storage);
            // (integer images' samplers' address modes: pairs of the image's group << 16 | binding, the modes)
            const wrapList = wraps.length ? naga.vx_alloc(wraps.length * 8) : 0;
            if (wrapList) new Uint32Array(naga.memory.buffer, wrapList, wraps.length * 2).set(wraps.flat());
            const slotBytes = mapping ? mapping.slots.length * 4 : 0;
            const slots = slotBytes ? naga.vx_alloc(slotBytes) : 0;
            if (slots) new Uint32Array(naga.memory.buffer, slots, mapping.slots.length).set(mapping.slots);
            const linkBytes = link.length * 12;
            const interfacePtr = linkBytes ? naga.vx_alloc(linkBytes) : 0;
            if (interfacePtr) new Uint32Array(naga.memory.buffer, interfacePtr, link.length * 3).set(link.flat());
            let out;
            try {
                out = mapping ? naga.vx_translate_mapped(input, shader.spirv.length, push, PUSH_BINDING, flags, wrapList, wraps.length,
                    mapping.entry, mapping.bank, bankFlags, slots, mapping.slots.length / 4, interfacePtr, link.length,
                    clip[0], clip[1], clip[2], colorOutputs, shader.colorKinds || 0) :
                    naga.vx_translate(input, shader.spirv.length, push, PUSH_BINDING, flags, list, storage.length, wrapList, wraps.length,
                        interfacePtr, link.length, clip[0], clip[1], clip[2], colorOutputs, shader.colorKinds || 0);
            } catch (error) {
                // (a panic: a fresh instance next time)
                this.naga = null;
                throw error;
            }
            naga.vx_free(input, shader.spirv.length);
            if (list) naga.vx_free(list, storage.length * 4);
            if (wrapList) naga.vx_free(wrapList, wraps.length * 8);
            if (slots) naga.vx_free(slots, slotBytes);
            if (interfacePtr) naga.vx_free(interfacePtr, linkBytes);
            const length = new DataView(naga.memory.buffer).getUint32(out, true);
            const text = new TextDecoder().decode(new Uint8Array(naga.memory.buffer, out + 4, length));
            naga.vx_free(out, length + 4);
            t = JSON.parse(text);
            if (!t.error && (t.halfLayouts || flags & TRANSLATE.SOFTWARE_HALF)) {
                try {
                    t.softwareHalf = t.wgsl.includes("enable f16;");
                    t.wgsl = softwareHalf(t.wgsl, t.halfLayouts, t.entries);
                }
                catch (error) { t = { error: error.message }; }
            }
            // (derivatives in non-uniform control flow: SPIR-V allows them, WGSL by default not)
            if (!t.error) t.wgsl = "diagnostic(off, derivative_uniformity);\n" + t.wgsl;
            if (!t.error && !reflect &&
                !t.entries.some(entry => entry.bindings.some(([, binding]) => binding >= WIDE_ELEMENTS)))
                t.module = this.device.createShaderModule({ code: t.wgsl });
            shader.translations.set(key, t);
            return t;
        }

        // ------------------------------------------------------------------
        // Pipelines

        async specializeShader(shader, constants) {
            shader.needsSpecialization ??= needsSpecialization(shader.spirv);
            if (!shader.needsSpecialization) return shader;
            await this.loadNaga();
            const naga = this.naga;
            const spec = Object.entries(constants || {}).flatMap(([id, value]) => [
                Number(id), ...(Array.isArray(value) ? value : [value, 0]),
            ]);
            const input = naga.vx_alloc(shader.spirv.length);
            const list = spec.length ? naga.vx_alloc(spec.length * 4) : 0;
            try {
                new Uint8Array(naga.memory.buffer, input, shader.spirv.length).set(shader.spirv);
                if (list) new Uint32Array(naga.memory.buffer, list, spec.length).set(spec);
                const out = naga.vx_specialize(input, shader.spirv.length / 4, list, spec.length / 3);
                const header = new DataView(naga.memory.buffer).getUint32(out, true);
                const length = header & 0x7fffffff;
                try {
                    const bytes = new Uint8Array(naga.memory.buffer, out + 4, length);
                    if (header >>> 31) throw new Error("specialization: " + new TextDecoder().decode(bytes));
                    return { spirv: bytes.slice(), translations: new Map(), needsSpecialization: false };
                } finally { naga.vx_free(out, length + 4); }
            } finally {
                if (list) naga.vx_free(list, spec.length * 4);
                naga.vx_free(input, shader.spirv.length);
            }
        }

        stageState(t, stage) {
            if (stage.stage === 16 && t.module && this.fragmentSources) this.fragmentSources.set(t.module, t.wgsl);
            const entry = t.entries[shaderEntryIndex(t, stage)] || t.entries[0];
            const constants = {};
            for (const [id, type] of t.overrides) {
                if (!(id in stage.constants)) continue;
                const v = stage.constants[id];
                constants[id] = type === "bool" ? (v ? 1 : 0) : type === "i32" ? v | 0 : type === "u32" ? v >>> 0 : f32(v);
            }
            return { module: t.module, entryPoint: entry?.entryPoint ?? entry?.name ?? stage.entry, constants, entry };
        }

        pipelineTranslation(p, shader, stage, flags, wraps = []) {
            // Metal can apply stencil operations to masked samples when a
            // depth-only fragment writes FragDepth. Enforce coverage in the shader.
            if (stage.stage === 16 && p.planeSlot > 0) wraps = [...wraps, [0x04000000, p.planeSlot]];
            if (stage.stage === 16 && (p.maskDepthSamples || p.maskInputSamples)) {
                if (p.maskDepthSamples) flags |= TRANSLATE.SAMPLE_SHADING;
                wraps = [...wraps, [0x08000000, p.desc.sample_mask & 15]];
            }
            if (p.wideVaryings) flags |= TRANSLATE.WIDE_VARYINGS;
            if (p.desc.singleton_subgroups && (stage.stage === 16 || stage.stage === 32)) flags |= TRANSLATE.SINGLETON_SUBGROUPS;
            const mapping = this.descriptorMappings.get(p.groups);
            const link = stage.stage === 1 ? p.vertexLink : undefined;
            const clip = p.clipEntries?.get(stage);
            const colorOutputs = stage.stage === 16 ? p.desc.color_outputs : 0;
            return mapping ? this.translateNow(shader, p.desc.set_count, flags, [], wraps, mapping.stages.get(stage), false, link, clip, colorOutputs) :
                this.translateNow(shader, p.push, flags, p.storage, wraps, null, false, link, clip, colorOutputs);
        }

        planClipDistance(p, translations) {
            const entries = new Map();
            p.clipEntries = new Map();
            for (const [t, stage] of translations) {
                if (stage.stage !== 1 && stage.stage !== 16) continue;
                const index = shaderEntryIndex(t, stage);
                if (index < 0) throw new Error("ClipDistance entry point is absent");
                entries.set(stage.stage, t.entries[index]);
                p.clipEntries.set(stage, [index + 1]);
            }
            const fragment = entries.get(16), vertex = entries.get(1);
            if (!fragment?.clipDistances) return;
            if (!this.experimentalFragmentClipDistance || !this.device.features.has("clip-distances"))
                throw new Error("fragment ClipDistance requires experimental vertex clipping support");
            if (translations.length !== 2 || !vertex || p.desc.samples !== 1 || p.desc.view_mask || p.desc.discard)
                throw new Error("fragment ClipDistance requires a single-sample vertex/fragment pipeline");
            if (vertex.clipDistances !== fragment.clipDistances)
                throw new Error("fragment ClipDistance array does not match the vertex output");

            const groups = Math.ceil(fragment.clipDistances / 4);
            const limit = this.device.limits.maxInterStageShaderVariables;
            // The native clip array reserves the top locations as well as counting
            // against the vertex output budget. A point topology needs another slot.
            const vertexLocations = limit - groups;
            const points = p.desc.topology === 0 || p.desc.dynamic?.includes(DYNAMIC.TOPOLOGY) === true;
            const locations = new Set([...vertex.userLocations, ...fragment.userLocations]);
            const slots = [];
            for (let slot = 0; slot < vertexLocations && slots.length < groups; slot++) {
                if (!locations.has(slot)) slots.push(slot);
            }
            if (slots.length !== groups || vertex.userLocations.some(location => location >= vertexLocations) ||
                vertex.userLocations.length + groups + Number(points) > vertexLocations ||
                fragment.userLocations.length + groups + fragment.fragmentVaryingBuiltins > limit)
                throw new Error("fragment ClipDistance exceeds the WebGPU inter-stage shader location limit");
            for (const entry of p.clipEntries.values()) entry.push(...slots.map(slot => slot + 1));
            p.clipLocations = slots;
        }

        /**
         * The uniform buffers a pipeline's stages make read-only storage
         * buffers: WebGPU has 12 uniform buffers a stage, the device reports
         * more (venus_device_info.js); in each stage with more, those after
         * its first 12 (by set and binding), the same in every stage that
         * has them (an automatic layout merges the stages' bindings)
         * @return {!Array<number>} set << 16 | binding, sorted
         */
        spilledUniforms(translations) {
            const spilled = new Set(), storage = new Set(), declared = new Set();
            for (const [t, stage] of translations) {
                const entry = t.entries[shaderEntryIndex(t, stage)] || t.entries[0];
                const uniforms = (entry ? entry.bindings : []).filter(b => b[2] === "uniform").map(([group, binding]) => group << 16 | binding)
                    .sort((a, b) => a - b);
                for (const key of uniforms.slice(MAX_UNIFORMS_PER_STAGE)) spilled.add(key);
                for (const key of uniforms) declared.add(key);
                for (const [group, binding, kind] of entry?.bindings || [])
                    if (kind === "storage") storage.add(group << 16 | binding);
            }
            // A narrow block can require word-backed storage in only one
            // stage. The same descriptor must use that class in both stages.
            for (const key of declared) if (storage.has(key)) spilled.add(key);
            return [...spilled].sort((a, b) => a - b);
        }

        storageBindingLimit(stage) {
            const limits = this.device.limits;
            return (stage === 16 ? limits.maxStorageBuffersInFragmentStage : stage === 1 ?
                limits.maxStorageBuffersInVertexStage : undefined) ?? limits.maxStorageBuffersPerShaderStage;
        }

        spillExceedsStorageLimit(translations, spilled) {
            return translations.some(([t, stage]) => {
                const entry = t.entries[shaderEntryIndex(t, stage)] || t.entries[0];
                const count = entry?.bindings.filter(([group, binding, kind]) =>
                    kind === "storage" || kind === "storage-rw" || spilled.includes(group << 16 | binding)).length ?? 0;
                return count > this.storageBindingLimit(stage.stage);
            });
        }

        /** Assign host bindings and pack overflow or aliased descriptors into banks. */
        planDescriptorMapping(p, translations, ranges, sharedVertexStorage, allowUniform = true, forceRaw = false) {
            const limits = this.device.limits;
            const pushKey = p.desc.set_count << 16 | PUSH_BINDING;
            const bank = p.push << 16 | PUSH_BINDING;
            const bindings = new Map(), packed = new Set();
            const entries = translations.map(([t, stage]) => {
                const index = shaderEntryIndex(t, stage);
                if (index < 0) throw new Error("missing descriptor mapping shader entry");
                const entry = t.entries[index];
                const uniforms = [];
                for (const [set, binding, kind, size, fixedStorage, type] of entry.bindings) {
                    const key = set << 16 | binding;
                    let blockSize = size;
                    if (key === pushKey) {
                        if (p.desc.push_size < size || p.desc.push_size > 256)
                            throw new Error("invalid descriptor bank push constant size");
                        // Byte-addressed shaders reflect only the minimum size of their runtime word array.
                        blockSize = p.desc.push_size;
                        packed.add(key);
                    }
                    else if (set >= p.desc.set_count || binding >= WIDE_END ||
                        binding >= ELEMENTS_END && binding < WIDE_ELEMENTS)
                        throw new Error("shader binding is outside the supported descriptor layout");
                    else if (kind === "uniform") uniforms.push(key);
                    const previous = bindings.get(key);
                    const shared = sharedVertexStorage.has(key);
                    if (previous && previous.kind !== kind && !shared) throw new Error("inconsistent descriptor kind between shader stages");
                    bindings.set(key, { key, kind: shared ? "storage-rw" : kind, type, size: Math.max(blockSize, previous?.size || 0),
                        visibility: stage.stage | (previous?.visibility || 0),
                        fixedStorage: !!fixedStorage && (previous?.fixedStorage ?? true) });
                }
                return { index, entry, stage, uniforms };
            });
            const storage = entry => (entry.kind === "storage" || entry.kind === "storage-rw") && entry.key !== pushKey;
            const buffer = entry => storage(entry) || entry.kind === "uniform";
            const descriptorRange = key => ranges?.get((key >>> 16) + ":" + descriptorKey(key & 0xffff));
            let raw = forceRaw || p.compute && translations.every(([translation]) => translation.lowering === "compute");
            const needsRange = entry => raw && buffer(entry) || storage(entry) && !entry.fixedStorage;
            const bufferEntries = [...bindings.values()].filter(buffer);
            // The WebGPU minimum includes one runtime-array element.
            // Use the actual Vulkan range for a zero-length tail.
            if (p.compute && ranges) {
                for (const entry of bufferEntries) {
                    if (storage(entry) && descriptorRange(entry.key)?.size < entry.size) {
                        raw = true;
                        packed.add(entry.key);
                    }
                }
            }
            if (raw && ranges) {
                for (const entry of bufferEntries) {
                    if (descriptorRange(entry.key)?.size % 4) packed.add(entry.key);
                }
            }
            const resolveAliases = bufferEntries.length > 1 && bufferEntries.some(entry => entry.kind === "storage-rw");
            if (!ranges && resolveAliases) return { deferred: true };
            if (resolveAliases) {
                const groups = new Map();
                for (const entry of bufferEntries) {
                    // An independent vertex read can use the pre-draw value.
                    // It must not connect two otherwise disjoint fragment writes.
                    if (p.snapshotVertexReads && entry.visibility === 1 && entry.kind !== "storage-rw") continue;
                    const view = descriptorRange(entry.key);
                    const group = view?.region;
                    if (!group) continue;
                    if (!groups.has(group)) groups.set(group, []);
                    groups.get(group).push(entry);
                }
                const overlaps = [];
                for (const group of groups.values()) {
                    group.sort((a, b) => descriptorRange(a.key).relative - descriptorRange(b.key).relative);
                    let end = 0, component;
                    for (const entry of group) {
                        const view = descriptorRange(entry.key);
                        if (!component || view.relative >= end) {
                            component = [];
                            overlaps.push(component);
                        }
                        component.push(entry);
                        end = Math.max(end, view.relative + view.size);
                    }
                }
                // A bound descriptor that this pipeline does not use cannot join two alias ranges.
                const affected = overlaps.filter(group => group.length > 1 && group.some(entry => entry.kind === "storage-rw"));
                for (const [first, ...rest] of affected) {
                    if (!p.compute && (first.visibility !== 16 || rest.some(entry => entry.visibility !== 16)))
                        throw new Error("overlapping descriptor reads across shader stages require a shared writable store");
                    const view = descriptorRange(first.key);
                    const mixed = first.kind === "uniform" || rest.some(entry => entry.kind === "uniform" || entry.type !== first.type ||
                        descriptorRange(entry.key).alias !== view.alias);
                    raw ||= mixed;
                }
                for (const group of affected) {
                    group.sort((a, b) => a.key - b.key);
                    const [first] = group;
                    const views = group.map(entry => descriptorRange(entry.key));
                    const start = raw ? Math.min(...views.map(view => view.relative)) : 0;
                    const end = raw ? Math.max(...views.map(view => view.relative + view.size)) : 0;
                    for (const entry of group) {
                        const view = descriptorRange(entry.key);
                        entry.alias = { first, shift: raw ? view.relative - start : 0, unionSize: end - start };
                        packed.add(entry.key);
                    }
                }
            }
            // Retain the largest blocks as direct bindings to minimize
            // both copy traffic and the bytes in the packed bank.
            for (const { uniforms } of entries) {
                uniforms.sort((a, b) => bindings.get(b).size - bindings.get(a).size || a - b);
                for (const key of uniforms.slice(limits.maxUniformBuffersPerShaderStage)) packed.add(key);
            }
            const stageStorage = ({ entry }) => entry.bindings.filter(([set, binding, kind]) =>
                !packed.has(set << 16 | binding) && (kind === "storage" || kind === "storage-rw")).length;
            const hasBank = ({ entry }) => entry.bindings.some(([set, binding]) => packed.has(set << 16 | binding));
            const pressure = entries.find(e => stageStorage(e) + Number(hasBank(e)) > this.storageBindingLimit(e.stage.stage));
            let uniformBank = allowUniform && !!pressure && !bufferEntries.some(entry => packed.has(entry.key) && (storage(entry) || entry.alias)) &&
                entries.every(e => stageStorage(e) <= this.storageBindingLimit(e.stage.stage));
            if (uniformBank) {
                const uniformMembers = new Set(packed);
                for (const { uniforms } of entries) {
                    for (const key of uniforms.slice(limits.maxUniformBuffersPerShaderStage - 1)) uniformMembers.add(key);
                }
                const bytes = [...uniformMembers].reduce((size, key) => size + align(bindings.get(key).size, 16), 0);
                if (p.compute && bytes > Math.min(limits.maxBufferSize, limits.maxUniformBufferBindingSize)) uniformBank = false;
                else for (const key of uniformMembers) packed.add(key);
            }
            if (pressure && !uniformBank) {
                for (const entry of entries) {
                    const candidates = entry.entry.bindings.map(([set, binding]) => bindings.get(set << 16 | binding))
                        .filter(({ kind }) => kind === "storage" ||
                            (p.compute || entry.stage.stage === 16) && kind === "storage-rw")
                        .sort((a, b) => Number(b.fixedStorage) - Number(a.fixedStorage) ||
                            Number(a.kind === "storage-rw") - Number(b.kind === "storage-rw") ||
                            a.size - b.size || a.key - b.key);
                    const limit = this.storageBindingLimit(entry.stage.stage);
                    for (const candidate of candidates) {
                        if (stageStorage(entry) + Number(hasBank(entry)) <= limit) break;
                        packed.add(candidate.key);
                    }
                    if (stageStorage(entry) + Number(hasBank(entry)) > limit)
                        throw new Error("descriptor mapping exceeds the host " + entry.entry.stage + " storage binding limit");
                }
            }
            if (!ranges && bufferEntries.some(entry => packed.has(entry.key) && needsRange(entry))) return { deferred: true };
            if ([...sharedVertexStorage].some(key => packed.has(key)))
                throw new Error("shared vertex and fragment storage requires direct bindings in both stages");
            const writable = [...packed].some(key => bindings.get(key).kind === "storage-rw");
            const stageKeys = stage => new Set(entries.filter(e => e.stage.stage === stage).flatMap(e =>
                e.entry.bindings.map(([group, binding]) => group << 16 | binding)));
            const vertexKeys = stageKeys(1);
            const split = writable && [...vertexKeys].some(key => packed.has(key));
            const fragmentKeys = split ? stageKeys(16) : null;
            if (split && ([...vertexKeys].some(key => packed.has(key) && bindings.get(key).kind === "storage-rw") ||
                VERTEX_DESCRIPTOR_BANK >= limits.maxBindingsPerBindGroup))
                throw new Error("descriptor mapping cannot isolate the writable fragment bank");
            const vertexOffsets = new Map();
            const vertexBank = split ? { binding: VERTEX_DESCRIPTOR_BANK, members: [], size: 0 } : null;
            const hostToLogical = new Map(), vertexStorageSlots = new Map(), members = [], next = new Uint32Array(limits.maxBindGroups);
            const directSlot = key => {
                const group = (key >>> 16) % limits.maxBindGroups;
                const binding = 2 * next[group]++ + (key & 1);
                if (binding >= Math.min(PUSH_BINDING, limits.maxBindingsPerBindGroup))
                    throw new Error("descriptor mapping exceeds the host bind group slot limit");
                const host = group << 16 | binding;
                hostToLogical.set(host, key);
                return host;
            };
            let size = 0;
            for (const [key, entry] of [...bindings].sort(([a], [b]) => a - b)) {
                if (packed.has(key)) {
                    const push = key === pushKey;
                    entry.host = bank;
                    if (raw && push) entry.range = entry.size;
                    else if (needsRange(entry)) {
                        const bytes = descriptorRange(key)?.size;
                        if (!bytes || !raw && bytes % 4) throw new Error("invalid runtime descriptor bank range");
                        entry.range = bytes;
                        entry.size = Math.max(bytes, entry.size);
                    }
                    if (entry.alias && entry.alias.first !== entry) {
                        entry.offset = entry.alias.first.offset - entry.alias.first.alias.shift + entry.alias.shift;
                        continue;
                    }
                    if (!entry.size || push && entry.size > Math.min(256, p.desc.push_size)) throw new Error("invalid descriptor bank block size");
                    // An alias group has one physical range and is copied back once.
                    const kind = entry.alias ? "storage-rw" : entry.kind;
                    const descriptorType = descriptorRange(key)?.type;
                    const uniform = entry.kind === "uniform" || descriptorType === 6 || descriptorType === 8;
                    const member = { key, size: entry.range || entry.size, push, kind, uniform, descriptorType, runtime: !!entry.range };
                    if (!split || fragmentKeys.has(key)) {
                        const offset = align(size, 16);
                        entry.offset = offset + (entry.alias?.shift || 0);
                        size = offset + Math.max(entry.alias?.unionSize || 0, entry.size);
                        if (raw && entry.range) {
                            member.boundSize = entry.range;
                            member.logicalSize = entry.alias?.unionSize || entry.range;
                            member.size = align(member.logicalSize, 4);
                            member.sourceShift = -(entry.alias?.shift || 0);
                        }
                        members.push({ ...member, offset });
                    }
                    if (split && vertexKeys.has(key)) {
                        const offset = align(vertexBank.size, 16);
                        vertexOffsets.set(key, offset);
                        vertexBank.size = offset + entry.size;
                        vertexBank.members.push({ ...member, offset });
                    }
                } else {
                    entry.host = directSlot(key);
                    entry.offset = 0xffffffff;
                    if (sharedVertexStorage.has(key)) vertexStorageSlots.set(key, directSlot(key));
                }
            }
            size = align(size, 16);
            if (vertexBank) vertexBank.size = align(vertexBank.size, 16);
            const byteLimit = Math.min(limits.maxBufferSize,
                uniformBank ? limits.maxUniformBufferBindingSize : limits.maxStorageBufferBindingSize);
            if (size > byteLimit || vertexBank?.size > byteLimit) {
                if (uniformBank)
                    throw new Error("descriptor mapping needs " + (stageStorage(pressure) + 1) + " storage bindings in the " + pressure.entry.stage +
                        " stage (host limit " + this.storageBindingLimit(pressure.stage.stage) + "). Its uniform bank needs " + size +
                        " bytes (host limit " + byteLimit + ")");
                throw new Error("descriptor bank exceeds the host storage binding size");
            }
            const stages = new Map();
            for (const e of entries) {
                const { index, entry, stage } = e;
                const vertex = split && stage.stage === 1;
                const stageBank = vertex ? p.push << 16 | VERTEX_DESCRIPTOR_BANK : bank;
                const slots = [];
                for (const [set, binding] of entry.bindings) {
                    const source = bindings.get(set << 16 | binding);
                    if (vertex && vertexOffsets.has(source.key))
                        slots.push(source.key, stageBank, vertexOffsets.get(source.key), source.key === pushKey ? 0 : source.range || 0);
                    else slots.push(source.key, stage.stage === 1 ? vertexStorageSlots.get(source.key) ?? source.host : source.host,
                        source.offset, source.range || 0);
                }
                if (stageStorage(e) + Number(!uniformBank && hasBank(e)) > this.storageBindingLimit(stage.stage))
                    throw new Error("descriptor mapping exceeds the host " + entry.stage + " storage binding limit");
                stages.set(stage, { entry: index, bank: stageBank, uniformBank, rawBank: raw && stage.stage !== 1, slots });
            }
            return { stages, hostToLogical, members, size, uniformBank, writable, vertexBank };
        }

        async createPipeline(id, d, sources, descriptorRanges = null, packAliases = false, atomicVertex = false, retained = null) {
            if (d.view_mask && d.view_index === undefined) {
                const views = new Map();
                for (const index of activeViews(d.view_mask))
                    views.set(index, await this.createPipeline(null, { ...d, view_index: index }, sources));
                const p = { ...views.values().next().value, views };
                if (id !== null) this.objects.set(id, p);
                return p;
            }
            // Four RGBA32 targets require sixteen multisample planes. Use
            // the output location map to render each target independently.
            if (d.samples === 4 && !d.depth_format && !d.view_mask && d.targets?.length > 1 &&
                d.targets.every(t => [98, 99, 101, 102, 103, 107, 108, 109].includes(t?.format))) {
                const colorPlanes = [];
                for (const [index, target] of d.targets.entries()) {
                    let outputs = 0;
                    for (let location = 0; location < 8; location++) {
                        const slot = d.color_outputs ? (d.color_outputs >>> (4 * location) & 15) - 1 : location;
                        if (slot === index) outputs |= 1 << (4 * location);
                    }
                    const single = { ...d, targets: [target], color_outputs: outputs || 0xffffffff, independentColor: true };
                    colorPlanes.push(await this.createPipeline(null, single, sources, descriptorRanges, packAliases, atomicVertex, retained));
                }
                const p = { ...colorPlanes[0], colorPlanes };
                if (id !== null) this.objects.set(id, p);
                return p;
            }
            let mapped = d.set_count > this.device.limits.maxBindGroups;
            let push = mapped ? this.device.limits.maxBindGroups - 1 : pushGroup(d.set_count);
            const p = { kind: "pipeline", desc: d, compute: d.kind === "compute", gpu: null, groups: new Map(), push,
                bindGroups: new Map(), error: null, storage: [] };
            if (id !== null) this.objects.set(id, p);
            this.stats.pipelines++;
            try {
                if (d.experimental_helper_query && (!this.experimentalHelperQuery || p.compute || mapped ||
                    d.set_count >= this.device.limits.maxBindGroups || d.stages.length !== 2 ||
                    !d.stages.some(stage => stage.stage === 16) || d.samples !== 1 || d.depth_format ||
                    d.topology !== 3 || d.dynamic.includes(DYNAMIC.TOPOLOGY) || d.view_mask ||
                    d.restart || d.dynamic.includes(DYNAMIC.RESTART) || d.discard || d.polygon))
                    throw new Error("helper query requires the isolated single-sample triangle pipeline" +
                        " (topology=" + d.topology + ", samples=" + d.samples + ", depth=" + d.depth_format +
                        ", sets=" + d.set_count + ", dynamic=" + d.dynamic.join(",") + ")");
                const geometryStage = d.stages.find(stage => stage.stage === 8);
                if (d.experimental_viewports !== undefined && (!geometryStage || d.viewport || d.scissor || d.dynamic.length ||
                    d.depth_format || d.depth_clamp || d.discard || d.samples !== 1 || d.alpha_to_coverage || d.sample_shading ||
                    d.targets.length !== 1 || !d.targets[0].format || d.stages.length !== 3 || !d.stages.some(stage => stage.stage === 16)))
                    throw new Error("experimental viewport routing requires static single-sample geometry with a color fragment stage");
                if (geometryStage && (!d.experimental_geometry || mapped || d.view_mask || d.polygon ||
                    d.dynamic.includes(DYNAMIC.TOPOLOGY) ||
                    d.stages.some(stage => ![1, 8, 16].includes(stage.stage))))
                    throw new Error("geometry requires the isolated capture and expansion profile");
                if (!sources && !d.experimental_serial_compute) {
                    const original = retained || d.stages.map(stage => {
                        const shader = this.objects.get(stage.shader);
                        if (!shader) throw new Error("no shader " + stage.shader);
                        return shader;
                    });
                    p.texelBuffers = d.texel_buffers && original.some(usesTexelBuffer);
                    if (d.replay_compute || original.some(shader => imageAtomicBindings(shader).length))
                        p.atomicImages = [...new Map(original.flatMap(shader => imageAtomicBindings(shader, true))
                            .map(binding => [binding.join(","), binding])).values()];
                    if ((d.experimental_stage_ordering || d.bresenham_line) && d.dynamic.includes(DYNAMIC.TOPOLOGY)) {
                        // Keep the sources alive after vkDestroyShaderModule. The
                        // active topology determines both capture and rasterization.
                        p.orderedTopologies = new Map();
                        p.orderedSources = original;
                        return p;
                    }
                    p.queryImages = original.some(requiresImageQuery);
                    p.storageImages = original.some(s => s.storageImages?.length);
                    if (d.null_descriptors || p.texelBuffers || p.atomicImages?.length || p.queryImages || p.storageImages) {
                        p.deferredSources = original;
                        return p;
                    }
                }
                if (d.replay_compute && (!this.experimentalSerialCompute || !p.compute))
                    throw new SerialComputeError("ordered compute requires the serial compute profile");
                if (d.experimental_serial_compute) {
                    await this.createSerialPipeline(p, d.experimental_serial_compute);
                    return p;
                }
                const splitSlot = !p.compute && d.samples === 4 ?
                    d.targets.findIndex(target => splitSampleFormat(this.format(target?.format))) : -1;
                const splitRgba32 = splitSlot >= 0;
                const splitChannels = splitRgba32 ? this.format(d.targets[splitSlot].format).bytes / 4 : 0;
                p.planeSlot = splitSlot;
                const planeWraps = stage => stage.stage === 16 && splitSlot > 0 ? [[0x04000000, splitSlot]] : [];
                if (splitRgba32 && (d.targets[splitSlot].blend || d.alpha_to_coverage ||
                    d.targets.slice(splitSlot + 1).some(t => splitSampleFormat(this.format(t?.format)))))
                    throw new Error("multiple wide targets, blending or alpha coverage require separate color passes");
                const shaders = [];
                for (const [i, stage] of d.stages.entries()) {
                    const source = sources ? sources[i] : retained ? retained[i] : this.objects.get(stage.shader);
                    if (!source) throw new Error("no shader " + stage.shader);
                    let shader = await this.specializeShader(source, stage.constants);
                    if (spirvCapability(shader, 4437)) shader = specializeIndex(shader, 0, true);
                    // A zero Vulkan view mask still permits ViewIndex reads.
                    // Single-view draws always observe zero.
                    if (spirvCapability(shader, 4439)) shader = specializeIndex(shader, d.view_index ?? 0);
                    shaders.push(shader);
                }
                // Vertex storage stores are legal in Vulkan but require compute
                // capture on WebGPU, including non-atomic stores. Reflect the
                // specialized entry so read-only storage stays on the native path.
                if (!p.compute && d.singleton_subgroups && d.set_count && !d.experimental_stage_ordering && !atomicVertex) {
                    const index = d.stages.findIndex(stage => stage.stage === 1);
                    if (index >= 0) {
                        await this.loadNaga();
                        const t = this.translateNow(shaders[index], push, TRANSLATE.SINGLETON_SUBGROUPS, [], [], null, true);
                        if (!t.error && t.entries[shaderEntryIndex(t, d.stages[index])]?.bindings.some(([, , kind]) => kind === "storage-rw"))
                            d = p.desc = { ...d, experimental_stage_ordering: true };
                    }
                }
                // Static use of SampleId or SamplePosition implies sample-frequency execution.
                if (d.samples === 4 && !d.sample_shading && shaders.some((shader, i) =>
                    d.stages[i].stage === 16 && (spirvBuiltin(shader, 18) || spirvBuiltin(shader, 19)))) d = p.desc = { ...d, sample_shading: true };
                p.maskDepthSamples = d.samples === 4 && (d.sample_mask & 15) !== 15 &&
                    !d.targets.some(t => t.format) && shaders.some((shader, i) =>
                        d.stages[i].stage === 16 && spirvBuiltin(shader, 22));
                // Metal may expose raster coverage before the fixed sample
                // mask. Vulkan SampleMaskIn only contains enabled samples.
                p.maskInputSamples = d.samples === 4 && (d.sample_mask & 15) !== 15 &&
                    shaders.some((shader, i) => d.stages[i].stage === 16 && spirvBuiltin(shader, 20));
                // Vulkan consumes location zero's alpha even for VK_ATTACHMENT_UNUSED.
                // WebGPU native coverage requires a bound first color target.
                const emulateAlphaCoverage = d.alpha_to_coverage && (!d.targets?.[0]?.format ||
                    d.samples === 1 || d.sample_shading || d.samples === 4 &&
                    shaders.some((shader, i) => d.stages[i].stage === 16 && spirvBuiltin(shader, 20)));
                const privateGroup = Math.min(3, this.device.limits.maxBindGroups - 1);
                // Alias planning already maps physical-address descriptors
                // from the original guest sets. Compacting them first would
                // turn the private address set into an unrelated guest set.
                if ((d.experimental_stage_ordering || d.address_bindings && !packAliases || d.replay_compute || atomicVertex) &&
                    (d.set_count > privateGroup || d.set_count === privateGroup && d.push_size)) {
                    const compact = await this.compactCapturedSets(d, shaders, privateGroup);
                    this.capturedDescriptors.set(p.groups, compact);
                    d = p.desc = { ...d, set_count: compact.count };
                    push = p.push = d.push_size ? Math.min(d.set_count, privateGroup - 1) : d.set_count;
                    mapped = false;
                }
                if (d.experimental_helper_query && shaders.some(shader => spirvBuiltin(shader, 7) || usesClipDistance(shader)))
                    throw new Error("bounded helper triangle splitting does not preserve PrimitiveId or clip distances");
                if (d.experimental_helper_query && shaders.some(shader =>
                    // GroupNonUniform through GroupNonUniformQuad.
                    [61, 62, 63, 64, 65, 66, 67, 68].some(capability => spirvCapability(shader, capability))))
                    throw new Error("bounded helper triangle splitting does not preserve subgroup participation");
                const target = d.targets?.length === 1 && d.targets[0];
                const normalized = target && /unorm(?:-srgb)?$/.test(this.format(target.format)?.gpu);
                if (target?.blend && target.color_op < 3 && !d.dynamic.includes(4) &&
                    [10, 11, 12, 13].includes(target.src_color) && [10, 11, 12, 13].includes(target.dst_color) &&
                    (target.src_color < 12) !== (target.dst_color < 12) &&
                    (normalized || /float$/.test(this.format(target.format)?.gpu))) {
                    const index = d.stages.findIndex(stage => stage.stage === 16);
                    const factor = [0, 1, 2].map(channel => {
                        const value = d.blend_constants[target.src_color < 12 ? channel : 3];
                        const constant = normalized ? Math.max(0, Math.min(1, value)) : value;
                        return target.src_color & 1 ? 1 - constant : constant;
                    });
                    const scaled = index >= 0 && factor.every(Number.isFinite) && scaleBlendSource(shaders[index], factor, normalized);
                    if (scaled) {
                        shaders[index] = scaled;
                        d = p.desc = { ...d, targets: [{ ...target, src_color: 1 }] };
                    }
                }
                // Two bits per physical target. A shader can be reused with
                // different signedness, so specialize its output interface per pipeline.
                const colorKinds = (d.targets || []).reduce((mask, target, i) => {
                    const format = target && this.format(target.format);
                    return mask | (format?.sint ? 1 : format?.uint ? 2 : 0) << (2 * i);
                }, 0);
                if (colorKinds) for (const [i, stage] of d.stages.entries()) {
                    if (stage.stage === 16) shaders[i] = { ...shaders[i], colorKinds };
                }
                const renderStages = d.stages.map((stage, i) => [shaders[i], stage]).filter(([, stage]) => stage !== geometryStage);
                if (geometryStage && d.experimental_viewports === undefined && spirvBuiltin(shaders[d.stages.indexOf(geometryStage)], 10))
                    throw new Error("geometry ViewportIndex requires experimental viewport routing");
                if (d.experimental_viewports !== undefined && renderStages.some(([shader, stage]) =>
                    spirvBuiltin(shader, 10) || stage.stage === 16 && [61, 62, 63, 64, 65, 66, 67, 68]
                        .some(capability => spirvCapability(shader, capability))))
                    throw new Error("experimental viewport routing requires geometry-only ViewportIndex and independent fragment shading");
                const cullVertex = renderStages.find(([shader, stage]) => stage.stage === 1 && usesCullDistance(shader));
                const polygon = !p.compute && d.polygon;
                const pointFragment = renderStages.find(([shader, stage]) => stage.stage === 16 && spirvBuiltin(shader, 16));
                const largePoints = !p.compute && d.experimental_large_points && !geometryStage &&
                    (polygon === 2 || d.topology === 0 && (pointFragment ||
                        renderStages.some(([shader, stage]) => stage.stage === 1 && !unitPointSize(shader))));
                const line = !p.compute && d.bresenham_line && (d.topology === 1 || d.topology === 2);
                const replaySamples = d.samples === 4 ? TRANSLATE.FOUR_SAMPLES : 0;
                const earlyDepthReplay = !!d.experimental_early_depth_replay;
                const depthReplay = earlyDepthReplay || !!d.experimental_late_depth_replay;
                let colorReplay = false;
                if (d.experimental_fragment_color_replay && !mapped && !d.experimental_helper_query && !splitRgba32) {
                    const [source] = renderStages.find(([, stage]) => stage.stage === 16);
                    await this.loadNaga();
                    const flags = TRANSLATE.REPLAY_FRAGMENT | replaySamples | TRANSLATE.REPLAY_COLOR |
                        (d.sample_shading ? TRANSLATE.SAMPLE_SHADING : 0) | (earlyDepthReplay ? TRANSLATE.REPLAY_EARLY_DEPTH : 0) |
                        (d.singleton_subgroups ? TRANSLATE.SINGLETON_SUBGROUPS : 0);
                    colorReplay = !this.translateNow(source, push, flags, [], [], null, true).error;
                }
                const replayFormat = [124, 126].includes(d.depth_format) ? !d.depth?.stencil :
                    d.depth_format === 127 ? !d.depth?.test : d.depth_format === 129;
                if (depthReplay && (!colorReplay || !replayFormat || !d.depth || d.depth_clamp || d.depth_bias ||
                    d.dynamic.some(state => ![0, 1, 4, 6, 7, 8, DYNAMIC.VIEWPORT_COUNT, DYNAMIC.SCISSOR_COUNT, DYNAMIC.RESTART].includes(state))))
                    throw new Error("unsupported depth/stencil replay pipeline");
                const replay = !p.compute && (colorReplay || d.experimental_fragment_replay);
                const connectedCapture = d.experimental_stage_ordering && [2, 4, 5].includes(d.topology);
                const stageOrdering = !p.compute && d.experimental_stage_ordering && (!replay || colorReplay || connectedCapture || d.experimental_capture_ordered_vertex);
                const captureVertex = stageOrdering || atomicVertex;
                if (replay && (!d.experimental_stage_ordering || mapped || geometryStage || polygon || cullVertex ||
                    largePoints || line || d.view_mask || d.depth_format && !depthReplay || !colorReplay && d.targets.some(t => t.format) || ![1, 4].includes(d.samples) || d.alpha_to_coverage ||
                    d.discard || d.experimental_helper_query || d.dynamic.includes(DYNAMIC.TOPOLOGY) || d.dynamic.includes(DYNAMIC.DISCARD) ||
                    !connectedCapture && (d.restart || d.dynamic.includes(DYNAMIC.RESTART))))
                    throw new Error("ordered fragment replay requires direct bindings and compatible attachments");
                const vertexOnly = captureVertex && d.stages.length === 1 && d.stages[0].stage === 1;
                if (captureVertex && (mapped || geometryStage || cullVertex || polygon || largePoints || line || d.view_mask && d.view_index === undefined ||
                    ![0, 1, 2, 3, 4, 5].includes(d.topology) ||
                    !connectedCapture && d.restart || stageOrdering && ![1, 4].includes(d.samples) ||
                    !vertexOnly && (stageOrdering && d.discard || d.stages.length !== 2 || !renderStages.some(([, stage]) => stage.stage === 16)) ||
                    !renderStages.some(([, stage]) => stage.stage === 1) ||
                    d.dynamic.includes(DYNAMIC.TOPOLOGY) || !connectedCapture && d.dynamic.includes(DYNAMIC.RESTART) || d.experimental_helper_query))
                    throw new Error("vertex capture requires fixed topology without primitive restart or expansion");
                if (d.experimental_reverse_stage_ordering &&
                    (d.provoking_last && !connectedCapture || renderStages.some(([shader]) => spirvBuiltin(shader, 7))))
                    throw new Error("reverse stage ordering does not support this provoking vertex mode or shader PrimitiveId");
                if (cullVertex && d.experimental_helper_query)
                    throw new Error("helper query with vertex CullDistance is unsupported");
                if (renderStages.some(([shader, stage]) => stage.stage === 16 && usesCullDistance(shader)))
                    throw new Error("fragment CullDistance is unsupported");
                if (cullVertex && (!d.experimental_cull_distances || geometryStage || d.view_mask || d.polygon ||
                    mapped ||
                    ![3, 4, 5].includes(d.topology) || d.restart || d.provoking_last || usesClipDistance(cullVertex[0]) ||
                    d.dynamic.includes(DYNAMIC.TOPOLOGY) || d.stages.some(stage => ![1, 16].includes(stage.stage))))
                    throw new Error("CullDistance requires the isolated triangle profile with first-vertex provoking and no primitive restart");
                if (polygon && (!d.experimental_non_solid || ![1, 2].includes(polygon) || ![3, 4, 5].includes(d.topology) ||
                    geometryStage || cullVertex || mapped || d.view_mask || d.depth?.stencil ||
                    d.restart || d.provoking_last || d.depth_clamp || d.depth_bias || d.samples !== 1 ||
                    d.dynamic.some(state => [2, 3, DYNAMIC.CULL, DYNAMIC.FRONT, DYNAMIC.TOPOLOGY, DYNAMIC.RESTART,
                        DYNAMIC.DEPTH_BIAS, DYNAMIC.STENCIL_TEST, DYNAMIC.STENCIL_OP].includes(state)) ||
                    renderStages.some(([shader, stage]) => stage.stage === 1 && usesClipDistance(shader) || stage.stage === 16 && spirvBuiltin(shader, 17))))
                    throw new Error("non-solid mode requires the isolated triangle profile with one-pixel rasterization");
                // Each multiview pipeline already captures its specialized ViewIndex.
                if (largePoints && (mapped || d.view_mask && d.view_index === undefined || cullVertex || d.depth?.stencil || d.depth_bias || d.depth_clamp ||
                    d.dynamic.some(state => [3, DYNAMIC.TOPOLOGY, DYNAMIC.DEPTH_BIAS, DYNAMIC.STENCIL_TEST, DYNAMIC.STENCIL_OP].includes(state)) ||
                    renderStages.some(([shader, stage]) => stage.stage === 1 && usesClipDistance(shader) ||
                        stage.stage === 16 && spirvBuiltin(shader, 17))))
                    throw new Error("expanded points require one viewport without shader clipping, polygon facing, stencil or depth bias");
                if (line && (geometryStage || cullVertex || mapped || polygon ||
                    d.topology !== 2 && d.restart && !d.dynamic.includes(DYNAMIC.RESTART) ||
                    d.view_mask || d.depth_bias ||
                    d.dynamic.some(state => [3, DYNAMIC.TOPOLOGY, DYNAMIC.DEPTH_BIAS].includes(state)) ||
                    renderStages.some(([shader, stage]) => stage.stage === 1 && usesClipDistance(shader))))
                    throw new Error("Bresenham expansion requires a single-view line list or strip without clip distances or depth bias");
                const records = geometryStage || cullVertex || polygon || largePoints || line || captureVertex;
                let cullCapture, viewportCapture, stageCapture;
                if (cullVertex || d.experimental_viewports !== undefined || captureVertex) {
                    await this.loadNaga();
                    if (cullVertex) cullCapture = this.captureVertexRecords(p, cullVertex[0], true);
                    else {
                        const vertexStage = renderStages.find(([, stage]) => stage.stage === 1);
                        if (!vertexStage) throw new Error("experimental viewport routing requires a vertex stage");
                        // The geometry stage may be the first stage that writes Position.
                        if (captureVertex) stageCapture = this.captureVertexRecords(p, vertexStage[0], false, true);
                        else viewportCapture = this.captureVertexRecords(p, vertexStage[0], false);
                    }
                }
                p.pointCoordZero = !!pointFragment && !geometryStage && d.topology !== 0 && polygon !== 2;
                let pointLocation = -1;
                if (largePoints && pointFragment) {
                    await this.loadNaga();
                    // Reflection preserves whole vector/matrix/array location spans.
                    // Location 95 is outside the guest's fragment input limit.
                    const [shader, stage] = pointFragment;
                    const pointPlaceholder = 95;
                    const translated = this.translateNow(shader, push, (pointPlaceholder + 1) << 24, [], [], null, true);
                    if (translated.error) throw new Error(translated.error);
                    const entry = translated.entries.find(entry => entry.name === stage.entry);
                    if (!entry?.varyings.some(([location]) => location === pointPlaceholder))
                        throw new Error("missing PointCoord in reflected fragment interface");
                    const used = new Set(entry.varyings.map(([location]) => location));
                    const limit = this.device.limits.maxInterStageShaderVariables;
                    for (let location = 0; location < limit; location++) {
                        if (!used.has(location)) { pointLocation = location; break; }
                    }
                    if (pointLocation < 0) throw new Error("no fragment input location for PointCoord");
                }
                // (a fragment shader writing depth with no depth attachment: its depth output dropped)
                const hasDepth = this.format(d.depth_format)?.hasDepth;
                const flagsOf = stage => (replay && stage.stage === 16 ? TRANSLATE.REPLAY_FRAGMENT | (colorReplay ? TRANSLATE.REPLAY_COLOR : 0) |
                    (earlyDepthReplay ? TRANSLATE.REPLAY_EARLY_DEPTH : 0) : 0) |
                    (d.replay_compute ? TRANSLATE.SERIAL_WORKGROUP_LANES : 0) |
                    (d.replay_workgroups ? TRANSLATE.SERIAL_WORKGROUP : 0) |
                    (stage.stage === 16 ? replaySamples : 0) |
                    (stage.stage === 16 && !hasDepth ? TRANSLATE.NO_DEPTH : 0) |
                    (stage.stage === 16 && pointLocation >= 0 ? (pointLocation + 1) << 24 : 0) |
                    (stage.stage === 16 && p.pointCoordZero ? TRANSLATE.POINT_COORD_ZERO : 0) |
                    (stage.stage === 16 && d.experimental_helper_query ? TRANSLATE.HELPER_QUERY : 0) |
                    (stage.stage === 16 && splitRgba32 ? (splitChannels === 1 ? TRANSLATE.SPLIT_RG32 | TRANSLATE.SPLIT_RGBA32 :
                        splitChannels === 2 ? TRANSLATE.SPLIT_RG32 : TRANSLATE.SPLIT_RGBA32) : 0) |
                    (stage.stage === 16 && d.sample_shading ? TRANSLATE.SAMPLE_SHADING : 0) |
                    (stage.stage === 16 && emulateAlphaCoverage ? TRANSLATE.SAMPLE_ALPHA_COVERAGE : 0) |
                    ((stage.robust_images ?? d.robust_images) ? TRANSLATE.ROBUST_IMAGES : 0) |
                    (d.robust_fixed_buffers ? TRANSLATE.ROBUST_FIXED_BUFFERS : 0) |
                    (p.wideVaryings ? TRANSLATE.WIDE_VARYINGS : 0) |
                    (d.singleton_subgroups && (stage.stage === 16 || stage.stage === 32) ? TRANSLATE.SINGLETON_SUBGROUPS : 0);
                const clip = renderStages.some(([shader, stage]) => stage.stage === 16 && usesClipDistance(shader));
                if (records && clip) throw new Error("fragment ClipDistance with captured vertices is unsupported");
                if (records && renderStages.some(([shader, stage]) => stage.stage === 16 && spirvBuiltin(shader, 7)))
                    throw new Error("fragment PrimitiveID with captured vertices is unsupported");
                let translations = [];
                const reflect = async (group = d.set_count) => {
                    await this.loadNaga();
                    return renderStages.map(([shader, stage]) => [this.translateNow(shader, group,
                        flagsOf(stage) | (clip ? TRANSLATE.REFLECT_CLIP_DISTANCES : 0), [], planeWraps(stage), null, true,
                        [], [], stage.stage === 16 ? d.color_outputs : 0), stage]);
                };
                if (mapped || clip || d.multiple_entries) {
                    translations = await reflect(mapped ? d.set_count : push);
                    if (d.multiple_entries) {
                        // A different entry may use a resource that is illegal
                        // for its stage on WebGPU. Select each Vulkan stage
                        // independently before creating the shader modules.
                        p.clipEntries = new Map();
                        for (const [t, stage] of translations) {
                            if (t.error || t.entries.length < 2) continue;
                            const index = shaderEntryIndex(t, stage);
                            if (index < 0) throw new Error("pipeline entry point is absent");
                            p.clipEntries.set(stage, [index + 1]);
                        }
                    }
                } else {
                    for (const [shader, stage] of renderStages) {
                        const t = (stage.stage === 1 && (cullCapture || viewportCapture || stageCapture)) ||
                            await this.translate(shader, push, [], flagsOf(stage), stage.stage === 16 ? d.color_outputs : 0, planeWraps(stage));
                        translations.push([t, stage]);
                    }
                }
                for (const [t] of translations) if (t.error) throw new Error("shader: " + t.error);
                if (captureVertex || replay) {
                    for (const pair of translations) {
                        const stage = pair[1].stage;
                        if (stage === 1 && captureVertex) pair[0] = stageCapture = this.packCapturedUniforms(this.compactStageBindings(pair[0]), push);
                        if (stage === 16 && replay) pair[0] = this.packCapturedUniforms(this.compactStageBindings(pair[0]), push);
                    }
                }
                if (clip) this.planClipDistance(p, translations);
                if (!p.compute && !records && !d.discard && d.stages.length === 2) {
                    // maintenance4 permits a consumer to read a prefix of a producer vector.
                    const interfaceOf = kind => {
                        const pair = translations.find(([, stage]) => stage.stage === kind);
                        return pair?.[0].entries[shaderEntryIndex(...pair)]?.varyings || [];
                    };
                    const outputs = new Map(interfaceOf(1).map(entry => [entry[0], entry.slice(1)]));
                    const inputs = interfaceOf(16);
                    p.wideVaryings = inputs.some(([location, components]) => outputs.get(location)?.[0] > components);
                    p.vertexLink = inputs.filter(([location, , mode, sampling]) => {
                        const output = outputs.get(location);
                        return output && (output[1] !== mode || output[2] !== sampling);
                    }).map(([location, , mode, sampling]) => [location, mode, sampling]);
                }
                // (more uniform buffers than a stage has: some are storage, every stage translated so)
                const wideBindings = translations.some(([t, stage]) =>
                    t.entries[shaderEntryIndex(t, stage)]?.bindings.some(([, binding]) => binding >= WIDE_ELEMENTS));
                if (d.independentColor && (records || replay || translations.some(([t, stage]) =>
                    t.entries[shaderEntryIndex(t, stage)]?.bindings.some(([, , kind]) =>
                        kind === "storage-rw" || kind === "storage-texture"))))
                    throw new Error("independent color passes require side-effect-free shaders");
                const spilled = mapped || wideBindings ? [] : this.spilledUniforms(translations);
                const sharedVertexStorage = new Set();
                if (!p.compute && !records && !replay) {
                    const stageBindings = stage => {
                        const pair = translations.find(([, descriptor]) => descriptor.stage === stage);
                        return pair?.[0].entries[shaderEntryIndex(...pair)]?.bindings || [];
                    };
                    const writes = new Set(stageBindings(16).filter(([, , kind]) => kind === "storage-rw")
                        .map(([group, binding]) => group << 16 | binding));
                    const reads = stageBindings(1).filter(([group, binding, kind]) => kind === "storage" && writes.has(group << 16 | binding));
                    const shader = renderStages.find(([, stage]) => stage.stage === 1)?.[0];
                    p.snapshotVertexReads = shader && (shader.snapshotVertexReads ??= canSnapshotVertexReads(shader));
                    if (p.snapshotVertexReads)
                        for (const [group, binding] of reads) sharedVertexStorage.add(group << 16 | binding);
                }
                if (cullVertex && spilled.length) throw new Error("CullDistance with uniform spilling is unsupported");
                if (viewportCapture && spilled.length) throw new Error("experimental viewport routing with uniform spilling is unsupported");
                // Vertex capture runs as compute with its own storage bank.
                // Keep fragment limits independent of that earlier pass.
                const rasterBindings = stageOrdering ? translations.filter(([, stage]) => stage.stage !== 1) : translations;
                if (mapped || wideBindings || sharedVertexStorage.size ||
                    !vertexOnly && (packAliases || this.spillExceedsStorageLimit(rasterBindings, spilled))) {
                    if (captureVertex || replay)
                        throw new Error("captured stages require direct descriptor bindings" +
                            " (mapped=" + mapped + ", wide=" + wideBindings + ", shared=" + sharedVertexStorage.size +
                            ", aliases=" + packAliases + ", storage=" + this.spillExceedsStorageLimit(rasterBindings, spilled) + ")");
                    if (d.discard || d.stages.some(stage => ![1, 16, 32].includes(stage.stage)))
                        throw new Error("descriptor mapping requires a vertex, fragment or compute shader");
                    if (!mapped && push !== d.set_count) {
                        translations = await reflect();
                        for (const [t] of translations) if (t.error) throw new Error("shader: " + t.error);
                    }
                    if (translations.some(([t]) => t.captures)) throw new Error("mapped descriptors with transform feedback");
                    p.push = this.device.limits.maxBindGroups - 1;
                    const reflected = translations;
                    for (const mode of ["uniform", "storage", "raw"]) {
                        const mapping = this.planDescriptorMapping(p, reflected, descriptorRanges, sharedVertexStorage,
                            mode === "uniform", mode === "raw");
                        if (mapping.deferred) {
                            p.deferredSources = shaders;
                            return p;
                        }
                        this.descriptorMappings.set(p.groups, mapping);
                        translations = d.stages.map((stage, i) => [this.pipelineTranslation(p, shaders[i], stage, flagsOf(stage)), stage]);
                        // Push constants may use a four-byte array stride. If
                        // the uniform bank cannot represent the layout, pack
                        // storage bindings instead and retain the byte offsets.
                        if (translations.every(([t]) => !t.error)) break;
                        // Scalar-layout lowering can turn a fixed-size block into
                        // a runtime word array after reflection. Re-plan with
                        // explicit guest byte ranges for these buffers.
                        if (!mapping.uniformBank && !(p.compute && translations.some(([t]) =>
                            t.error?.includes("packing runtime storage requires an explicit range")))) break;
                    }
                    for (const [t] of translations) if (t.error) throw new Error("shader: " + t.error);
                } else if ((p.storage = spilled).length || p.wideVaryings || p.vertexLink?.length || clip || d.multiple_entries || p.maskDepthSamples || p.maskInputSamples) {
                    if (spilled.length) this.stats.spilledUniforms = (this.stats.spilledUniforms || 0) + 1;
                    translations = [];
                    for (const [shader, stage] of renderStages) translations.push([this.pipelineTranslation(p, shader, stage, flagsOf(stage)), stage]);
                    for (const [t] of translations) if (t.error) throw new Error("shader: " + t.error);
                }
                // WebGPU binds storage ranges in whole words. Padding a
                // final partial word is invisible to shaders that do not
                // query the storage array length.
                // Naga adds arrayLength for robust access even when the
                // source shader never observes the length.
                p.padStorage = !shaders.some(queriesArrayLength);
                const stages = translations.map(([t, stage]) => [stage.stage, this.stageState(t, stage)]);
                // (integer images sampled: the draws' samplers' address modes, wrapVariant)
                p.intsamples = [...new Set(translations.flatMap(([t]) => t.intsamples || []))];
                p.mirrorSamplers = [...new Set(translations.flatMap(([t]) => t.mirrorSamplers || []))];
                p.stageSources = renderStages.map(([shader, stage]) => ({ shader, stage, flags: flagsOf(stage) }));
                // the bindings the stages use, by group (and the buffers' least sizes)
                const sizes = new Map();
                const visibility = new Map();
                this.bindingSizes.set(p.groups, sizes);
                for (const [stage, st] of stages) {
                    if (records && stage === 1 || replay && stage === 16) continue;
                    for (const [group, binding, kind, size] of st.entry ? st.entry.bindings : []) {
                        if (!p.groups.has(group)) p.groups.set(group, new Map());
                        p.groups.get(group).set(binding, kind);
                        const key = group << 16 | binding;
                        if (size) sizes.set(key, Math.max(size, sizes.get(key) || 0));
                        visibility.set(key, stage | (visibility.get(key) || 0));
                    }
                }
                const strip = s => ({ module: s.module, entryPoint: s.entryPoint, constants: s.constants });
                if (p.compute) {
                    if (d.replay_compute) {
                        stages[0][1].entryPoint = "vx_serial_main";
                        if (!p.groups.has(push)) p.groups.set(push, new Map());
                        p.groups.get(push).set(PUSH_BINDING + 1, "uniform");
                    }
                    p.byteAddressedStorage = translations[0][0].lowering === "compute";
                    p.gpu = await this.device.createComputePipelineAsync({ layout: "auto", compute: strip(stages[0][1]) });
                    p.workgroup = stages[0][1].entry ? stages[0][1].entry.workgroup : [1, 1, 1];
                    return p;
                }
                const vertex = stages.find(([s]) => s === 1), fragment = stages.find(([s]) => s === 16);
                if (!vertex) throw new Error("no vertex stage");
                // Metal can share derivative lanes between adjacent indexed
                // triangles, even across a change in perspective gradient.
                // A separate draw preserves helper lanes for each primitive.
                // Avoid replaying vertex side effects or resetting PrimitiveId.
                p.implicitMip = !records && !replay &&
                    translations.some(([t, st]) => st.stage === 16 && /\btextureSample(?:Bias|Compare)?\(/.test(t.wgsl)) &&
                    !translations.some(([t]) => /primitive_index|read_write|textureStore|atomic[A-Z]/.test(t.wgsl));
                // (its shader again for the flipped variant)
                const vertex_stage = d.stages.find(stage => stage.stage === 1);
                p.vertexSource = { shader: shaders[d.stages.indexOf(vertex_stage)], stage: vertex_stage };
                const source = p.vertexSource.shader;
                if (!records && visibility.size && (source.snapshotVertexReads ??= canSnapshotVertexReads(source))) {
                    p.vertexReadBindings = new Set([...visibility].filter(([, stages]) => stages === 1).map(([key]) => key));
                }
                p.vertexLayout = this.vertexLayout(d);
                if (records) {
                    // A fragment sampler only needs special translation when
                    // its bound address mode actually requires it. Captured
                    // pre-raster shaders have no such sampler variant.
                    const capturedSamplers = captureVertex ? false : largePoints ? translations.some(([t, stage]) => stage.stage === 1 &&
                        (t.intsamples?.length || t.mirrorSamplers?.length)) : p.intsamples.length || p.mirrorSamplers.length;
                    if (capturedSamplers || translations.some(([t]) => t.captures))
                        throw new Error("captured vertices with transform feedback or sampler lowering are unsupported");
                    if (captureVertex) p.geometry = await this.createOrderedStages(p, stageCapture, fragment?.[1].entry, atomicVertex);
                    else if (cullVertex) p.geometry = await this.createCullGeometry(p, cullCapture, fragment?.[1].entry);
                    else if (polygon) p.geometry = await this.createPolygonGeometry(p, fragment?.[1].entry, largePoints, pointLocation);
                    else if (largePoints) p.geometry = await this.createPointGeometry(p, fragment?.[1].entry, pointLocation);
                    else if (line) p.geometry = await this.createLineGeometry(p, fragment?.[1].entry);
                    else p.geometry = await this.createGeometry(p, shaders[d.stages.indexOf(geometryStage)], fragment?.[1].entry, viewportCapture);
                }
                // (VK_BLEND_FACTOR_CONSTANT_ALPHA: WebGPU's constant is the color's for color; such a
                // pipeline's draws get the constant's alpha in all four, warned when it uses both)
                const colorFactors = d.targets.filter(x => x.blend && x.color_op !== 3 && x.color_op !== 4).flatMap(x => [x.src_color, x.dst_color]);
                p.constantAlpha = colorFactors.some(f => f === 12 || f === 13);
                if (p.constantAlpha && colorFactors.some(f => f === 10 || f === 11)) this.warn("constant-alpha", "a pipeline blends with the constant's color and its alpha (not done)");
                // (flat varyings of a pipeline of GL's provoking vertex: its draws reordered, provokingLast)
                p.flat = !!(vertex[1].entry && vertex[1].entry.flat);
                const buffers = p.geometry ? p.geometry.buffers : p.vertexLayout.native ? p.vertexLayout.buffers : p.vertexLayout.packed;
                // (triangle fans: lists, drawn through fanIndices)
                // Dynamic topology may use an adjacency enum to declare only
                // the topology class. The draw chooses the actual primitive.
                const adjacency = d.topology >= 6 && d.topology <= 9 && d.dynamic.includes(DYNAMIC.TOPOLOGY);
                const primitive = p.geometry?.topology ?? (adjacency ? (d.topology < 8 ? 1 : 3) : d.topology);
                const topology = TOPOLOGY[primitive === 5 ? 3 : primitive];
                if (!topology) this.warn("topology" + d.topology, "topology " + d.topology + " is not done");
                const descriptor = {
                    layout: "auto",
                    vertex: Object.assign(p.geometry ? this.geometryVertex(p.geometry, 0) : strip(vertex[1]), { buffers }),
                    primitive: {
                        topology: topology || "triangle-list",
                        cullMode: polygon || largePoints || line ? "none" : d.cull === 1 ? "front" : d.cull === 2 ? "back" : "none",
                        frontFace: !largePoints && !line && d.front ? "cw" : "ccw",
                    },
                    multisample: { count: d.samples > 1 ? 4 : 1, mask: d.sample_mask >>> 0,
                        alphaToCoverageEnabled: d.alpha_to_coverage && !emulateAlphaCoverage },
                };
                if (d.depth_clamp && !d.discard) {
                    if (!this.device.features.has("depth-clip-control")) throw new Error("depth clamp requires depth-clip-control");
                    descriptor.primitive.unclippedDepth = true;
                }
                if (d.depth_format) {
                    const f = this.format(d.depth_format);
                    const z = d.depth || { test: false, write: false, compare: 7, stencil: false };
                    const face = s => s && z.stencil ? { compare: COMPARE[s.compare], failOp: STENCIL_OP[s.fail], depthFailOp: STENCIL_OP[s.depth_fail], passOp: STENCIL_OP[s.pass] } : {};
                    descriptor.depthStencil = { format: f.gpu };
                    if (f.hasDepth) Object.assign(descriptor.depthStencil, {
                        depthWriteEnabled: !!(z.test && z.write),
                        depthCompare: z.test ? COMPARE[z.compare] : "always",
                    });
                    if (f.hasStencil) Object.assign(descriptor.depthStencil, { stencilFront: face(z.front), stencilBack: face(line ? z.front : z.back),
                        stencilReadMask: z.stencil && z.front ? z.front.read_mask : 0xFFFFFFFF, stencilWriteMask: z.stencil && z.front ? z.front.write_mask : 0 });
                    // (WebGPU biases triangles only)
                    if (d.depth_bias && (p.geometry?.topology ?? d.topology) >= 3) Object.assign(descriptor.depthStencil, { depthBias: depthBiasUnits(d.depth_bias.constant),
                        depthBiasSlopeScale: d.depth_bias.slope, depthBiasClamp: d.depth_bias.clamp });
                }
                let targets = d.targets.map((t, index) => {
                    const f = this.format(t.format);
                    if (!f) return null;
                    if (replay && d.color_outputs && !(fragment?.[1].entry?.colors & (1 << index)))
                        return { format: f.gpu, writeMask: 0 };
                    const target = { format: f.gpu, writeMask: d.discard ? 0 : t.write_mask & alphaMask(f) };
                    // (min and max take no factors in Vulkan; WebGPU wants them one)
                    const component = (src, dst, op) => op === 3 || op === 4 ? { srcFactor: "one", dstFactor: "one", operation: BLEND_OP[op] } :
                        { srcFactor: BLEND_FACTOR[src], dstFactor: BLEND_FACTOR[dst], operation: BLEND_OP[op] };
                    if (t.blend && !f.int && !d.discard) target.blend = {
                        color: component(t.src_color, t.dst_color, t.color_op),
                        alpha: component(t.src_alpha, t.dst_alpha, t.alpha_op),
                    };
                    return target;
                });
                if (splitRgba32) {
                    const mask = targets[splitSlot].writeMask;
                    const integer = this.format(d.targets[splitSlot].format).int;
                    targets.splice(splitSlot, 1, ...Array.from({ length: splitChannels }, (_, channel) => ({
                        format: integer ? "rgba8uint" : "r32float", writeMask: (mask >> channel & 1) * (integer ? 15 : 1) })));
                }
                if (replay) {
                    const [translated, stage] = translations.find(([, st]) => st.stage === 16);
                    if (p.groups.has(3)) throw new Error("fragment replay needs a free coverage binding group");
                    p.fragmentReplay = await this.geometryCompute(p, translated, "vx_replay", stage);
                    p.fragmentReplay.replaySource = { shader: renderStages.find(([, st]) => st === stage)[0],
                        flags: flagsOf(stage), entryPoint: "vx_replay", constants: this.stageState(translated, stage).constants,
                        colorOutputs: d.color_outputs };
                    p.fragmentReplay.stride = translated.fragmentStride;
                    p.fragmentReplay.frequency = translated.fragmentFrequency;
                    if (colorReplay) p.fragmentReplay.targets = targets;
                    p.fragmentReplay.depth = depthReplay;
                    p.fragmentReplay.earlyDepth = earlyDepthReplay;
                    descriptor.fragment = { module: translated.module, entryPoint: earlyDepthReplay ? "vx_present" : "vx_cover",
                        targets: colorReplay && !earlyDepthReplay ? targets.map(t => t && { format: t.format, writeMask: 0 }) : targets };
                }
                else if (fragment && !d.discard) {
                    // Reflection names the final locations, after remapping and
                    // plane expansion. WebGPU requires unwritten targets to have
                    // a zero mask, including shaders with only side effects.
                    const colors = fragment[1].entry?.colors;
                    if (colors !== undefined) targets = targets.map((t, i) =>
                        t && !(colors & (1 << i)) ? { format: t.format, writeMask: 0 } : t);
                    descriptor.fragment = Object.assign(strip(fragment[1]), { targets });
                }
                else if (d.discard) {
                    // rasterizer discard: a fragment stage that writes nothing,
                    // for the pass's attachments, and no depth or stencil writes
                    descriptor.fragment = { module: this.emptyFragment(), entryPoint: "fs", targets };
                    if (descriptor.depthStencil) Object.assign(descriptor.depthStencil, { depthWriteEnabled: false, stencilWriteMask: 0 });
                }
                else {
                    // no fragment shader (a depth-only draw; Vulkan leaves the colors undefined): one that writes
                    // nothing, for the pass's attachments
                    descriptor.fragment = { module: this.emptyFragment(), entryPoint: "fs", targets: targets.map(t => t && { format: t.format, writeMask: 0 }) };
                }
                if (!descriptor.depthStencil && !(descriptor.fragment && descriptor.fragment.targets.some(t => t))) {
                    // A placeholder participates in coverage even for attachmentless draws.
                    descriptor.fragment = descriptor.fragment || { module: this.emptyFragment(), entryPoint: "fs", targets: [] };
                    descriptor.fragment.targets = [{ format: PLACEHOLDER_FORMAT, writeMask: 0 }];
                    if (!replay && !stageOrdering) descriptor.multisample.count = 1;
                }
                p.descriptor = descriptor;
                p.gpu = await this.device.createRenderPipelineAsync(this.fixedDepthBias(descriptor));
            } catch (error) {
                if (d.experimental_serial_compute) throw new SerialComputeError("experimental Vulkan memory model: " + error.message);
                p.error = String(error && error.message || error);
                this.warn("pipeline:" + p.error, "a pipeline failed: " + p.error);
            }
            return p;
        }

        fixedDepthBias(descriptor) {
            const { depthStencil: ds, fragment } = descriptor;
            if (!ds?.depthBias || !ds.format.startsWith("depth24") || !fragment || !appendFragmentOutput)
                return descriptor;
            const source = this.fragmentSources.get(fragment.module);
            if (!source) return descriptor;
            const code = appendFragmentOutput(source, fragment.entryPoint, Infinity, ds);
            if (code === source) return descriptor;
            const module = this.device.createShaderModule({ code });
            this.fragmentSources.set(module, code);
            return { ...descriptor, fragment: { ...fragment, module },
                depthStencil: { ...ds, depthBias: 0, depthBiasSlopeScale: 0, depthBiasClamp: 0 } };
        }

        /** Fit the active guest descriptors into the groups left by capture and replay. */
        // Capture/replay pipelines each have their own layout. Relocate only
        // the wide array elements, preserving the guest set/element lookup
        // and the odd sampler slots. Never mutate a cached translation.
        // A captured vertex and replayed fragment execute in distinct compute
        // passes. Pack their uniforms separately, immediately before each pass.
        packCapturedUniforms(t, push) {
            const bindings = t.entries[0].bindings;
            const uniforms = bindings.filter(b => b[2] === "uniform");
            // Vertex capture also binds its private vx_xfb_p parameters.
            const limit = this.device.limits.maxUniformBuffersPerShaderStage - Number(!!t.xfb);
            if (uniforms.length <= limit) return t;
            const candidates = uniforms.filter(([g, b]) => g !== push || b !== PUSH_BINDING);
            const banks = [], removed = new Set();
            let wgsl = t.wgsl, prefix = "vx_uniform_bank";
            while (wgsl.includes(prefix)) prefix += "x";
            const max = this.device.limits.maxUniformBufferBindingSize;
            for (const [group, binding, , bytes] of candidates.sort((a, b) => b[3] - a[3])) {
                const size = align(bytes, 16);
                if (!size || size > max) throw new Error("invalid captured uniform range");
                let bank = banks.find(b => b.size + size <= max);
                if (!bank) {
                    const name = prefix + "_" + banks.length;
                    bank = { name, group, binding, size: 0, parts: [] };
                    banks.push(bank);
                }
                const declaration = new RegExp(`@group\\(${group}\\)\\s+@binding\\(${binding}\\)\\s+var<uniform> (\\w+): ([^;]+);`);
                const match = declaration.exec(wgsl);
                if (!match) throw new Error("missing captured uniform declaration");
                const field = "part" + bank.parts.length;
                wgsl = wgsl.replace(declaration, "").replace(new RegExp("(?<!\\.)\\b" + match[1] + "\\b", "g"), bank.name + "." + field);
                bank.parts.push({ group, binding, offset: bank.size, bytes, field, type: match[2], size });
                bank.size += size;
                removed.add(group << 16 | binding);
            }
            if (banks.length + uniforms.length - candidates.length > limit)
                throw new Error("captured uniforms exceed the packed binding limit");
            const packed = bindings.filter(([g, b]) => !removed.has(g << 16 | b));
            for (const { name, group, binding, size, parts } of banks) {
                const fields = parts.map(p => `@align(16) @size(${p.size}) ${p.field}: ${p.type},`);
                wgsl += `\nstruct ${name}_type {\n${fields.join("\n")}\n}\n@group(${group}) @binding(${binding}) var<uniform> ${name}: ${name}_type;\n`;
                packed.push([group, binding, "uniform", size]);
            }
            return { ...t, banks, wgsl, module: this.device.createShaderModule({ code: wgsl }),
                entries: [{ ...t.entries[0], bindings: packed }] };
        }

        capturedUniformBuffer(stage, bank) {
            const buffer = this.scratch(bank.size, BUFFER.UNIFORM | BUFFER.COPY_DST);
            for (const part of bank.parts) {
                const descriptor = this.boundDescriptor(stage, 0, part.group, part.binding);
                const memory = descriptor && this.memory(descriptor.rid);
                if (!memory || descriptor.offset % 4) throw new Error("unbound or misaligned captured uniform");
                const bytes = Math.min(align(descriptor.size, 4), part.bytes, memory.buffer.size - descriptor.offset);
                if (bytes > 0) this.encoder().copyBufferToBuffer(memory.buffer, descriptor.offset, buffer, part.offset, bytes);
            }
            return buffer;
        }

        compactStageBindings(t) {
            if (!t.entries.some(entry => entry.bindings.some(([, b]) => b >= WIDE_ELEMENTS))) return t;
            const used = new Set(), slots = new Map(), logical = new Map();
            const declaration = /@group\((\d+)\)\s+@binding\((\d+)\)/g;
            for (const [, group, binding] of t.wgsl.matchAll(declaration))
                used.add(+group << 16 | +binding);
            const limit = Math.min(ELEMENTS_END, this.device.limits.maxBindingsPerBindGroup);
            const wgsl = t.wgsl.replace(declaration, (text, g, b) => {
                const group = +g, binding = +b;
                if (binding < WIDE_ELEMENTS) return text;
                let slot = binding & 1;
                while (slot < limit && used.has(group << 16 | slot)) slot += 2;
                if (slot >= limit) throw new Error("no binding available for captured array element");
                const host = group << 16 | slot;
                used.add(host);
                slots.set(group << 16 | binding, slot);
                logical.set(host, binding);
                return `@group(${group}) @binding(${slot})`;
            });
            const entries = t.entries.map(entry => ({ ...entry, bindings: entry.bindings.map(([g, b, ...rest]) => {
                if (b < WIDE_ELEMENTS) return [g, b, ...rest];
                const slot = slots.get(g << 16 | b);
                if (slot === undefined) throw new Error("missing captured array declaration");
                return [g, slot, ...rest];
            }) }));
            return { ...t, wgsl, entries, logical, module: this.device.createShaderModule({ code: wgsl }) };
        }

        async compactCapturedSets(d, shaders, privateGroup) {
            await this.loadNaga();
            const active = new Map();
            const record = (set, binding, element) => {
                if (set >= d.set_count) return;
                const key = set << 16 | binding;
                active.set(key, Math.max(element, active.get(key) || 0));
            };
            const modules = shaders.map((shader, i) => {
                const stage = d.stages[i];
                const reflected = this.translateNow(shader, d.set_count, 0, [], [], null, true);
                const entry = reflected.entries?.[shaderEntryIndex(reflected, stage)];
                const words = new Uint32Array(shader.spirv.slice().buffer);
                const decorations = new Map();
                for (let at = 5; at < words.length;) {
                    const count = words[at] >>> 16;
                    if (!count || count > words.length - at) throw new Error("invalid descriptor-set instruction");
                    if (words[at] === 0x00040047 && (words[at + 2] === 33 || words[at + 2] === 34)) {
                        const id = words[at + 1];
                        const descriptor = decorations.get(id) || {};
                        if (words[at + 2] === 34) descriptor.set = at + 3;
                        else descriptor.binding = at + 3;
                        decorations.set(id, descriptor);
                    }
                    at += count;
                }
                // Reflecting a fragment that needs replay can fail before the
                // replay wrapper is present. Its declarations bound the sets.
                if (entry) {
                    for (const [set, binding] of entry.bindings) {
                        const descriptor = descriptorKey(binding);
                        record(set, Math.floor(descriptor / 1024), descriptor % 1024);
                    }
                } else {
                    for (const { set, binding } of decorations.values()) {
                        if (set === undefined || binding === undefined) continue;
                        record(words[set], ...spirvDescriptor(words[binding]));
                    }
                }
                return { words, decorations };
            });
            const sets = [...new Set([...active.keys()].map(key => key >>> 16))].sort((a, b) => a - b);
            const compact = new Map();
            const bindings = new Map();
            let count = sets.length;
            const merge = count > privateGroup;
            if (merge) {
                const next = new Uint32Array(privateGroup);
                const limit = Math.min(ELEMENTS / 2, Math.floor(this.device.limits.maxBindingsPerBindGroup / 2));
                // The existing native array slots below the private bindings
                // are available only to the first 20 bases in each group.
                const ordered = [...active].sort(([a, x], [b, y]) => Number(y > 0) - Number(x > 0) || a - b);
                for (const [key, element] of ordered) {
                    const group = next.findIndex(slot => slot < (element ? Math.min(limit, 20) : limit));
                    if (group < 0) throw new Error("captured descriptors exceed the host bind groups");
                    const slot = group << 16 | next[group]++;
                    bindings.set(slot, key);
                    compact.set(key, slot);
                }
                count = next.findLastIndex(size => size !== 0) + 1;
            } else {
                for (const [i, set] of sets.entries()) compact.set(set, i);
            }
            for (const [i, { words, decorations }] of modules.entries()) {
                for (const { set, binding } of decorations.values()) {
                    if (set === undefined) continue;
                    const guest = words[set];
                    let group;
                    if (!merge) group = compact.get(guest);
                    else if (binding !== undefined) {
                        const [base, element, sampler] = spirvDescriptor(words[binding]);
                        const slot = compact.get(guest << 16 | base);
                        if (slot !== undefined) {
                            group = slot >>> 16;
                            words[binding] = spirvElementBinding(slot & 0xffff, element) + sampler;
                        }
                    }
                    words[set] = group ?? guest + privateGroup + 1;
                }
                shaders[i] = { spirv: new Uint8Array(words.buffer), translations: new Map() };
            }
            return merge ? { count, bindings } : { count, sets };
        }

        async createSerialPipeline(p, serial) {
            if (!this.experimentalSerialCompute || !p.compute || p.desc.stages.length !== 1 || p.push !== p.desc.set_count)
                throw new Error("experimental serial compute is disabled or the layout is unsupported");
            await this.loadNaga();
            const shader = { spirv: new Uint8Array(Uint32Array.from(serial.code).buffer), translations: new Map() };
            const flags = TRANSLATE.SERIAL_COMPUTE | (serial.poll ? TRANSLATE.SERIAL_POLL : 0) | (serial.whole_workgroups ? TRANSLATE.SERIAL_WORKGROUP : 0) |
                (serial.serialize_lanes ? TRANSLATE.SERIAL_WORKGROUP_LANES : 0);
            const t = this.translateNow(shader, p.push, flags);
            if (t.error) throw new Error(t.error);
            const [entry] = t.entries;
            if (t.entries.length !== 1 || entry.name !== p.desc.stages[0].entry || t.overrides.length ||
                !entry.workgroup.every((size, axis) => size === serial.workgroup[axis])) throw new Error("unexpected virtual compute entry point");
            const sizes = new Map();
            this.bindingSizes.set(p.groups, sizes);
            for (const [group, binding, kind, size] of entry.bindings) {
                if (group >= p.push || !["storage", "storage-rw"].includes(kind)) throw new Error("non-storage shader binding");
                if (!p.groups.has(group)) p.groups.set(group, new Map());
                p.groups.get(group).set(binding, kind);
                sizes.set(group << 16 | binding, size);
            }
            p.gpu = await this.device.createComputePipelineAsync({ layout: "auto", compute: { module: t.module, entryPoint: "vx_serial_main" } });
            p.workgroup = entry.workgroup;
            p.replaySource = { shader, flags, entryPoint: "vx_serial_main" };
            p.poll = !!serial.poll;
            p.serialLimit = p.poll ? Math.min(256, serial.max_invocations) : serial.max_invocations;
        }

        /** Translate the vertex and geometry stages to GPU compute, keeping the Vulkan position. */
        async createGeometry(p, shader, fragment, vertexCapture) {
            const { desc: d, vertexSource: vertex, push } = p;
            const own = this.device.limits.maxBindGroups - 1;
            const input = { 0: 1, 1: 2, 3: 3, 6: 4, 8: 6 }[d.topology];
            const viewports = d.experimental_viewports === undefined ? null : geometryViewports(d.experimental_viewports);
            if (!input || d.restart || geometryUnsupportedBuiltin(shader, !!viewports) || geometryUnsupportedBuiltin(vertex.shader))
                throw new Error("unsupported geometry input, shader built-in or bind group layout");
            const capture = vertexCapture || this.captureVertexRecords(p, vertex.shader, false);
            const expand = this.translateGeometry(shader, own, push, !d.provoking_last);
            if (capture.error || expand.error) throw new Error(capture.error || expand.error);
            if (capture.entries.length !== 1 || capture.entries[0].name !== vertex.stage.entry || expand.entries.length !== 1)
                throw new Error("geometry requires a single entry point per pre-raster shader module");
            const layout = expand.geometry;
            if (layout.input !== input || layout.layer || !viewports && layout.viewport_index)
                throw new Error("unsupported geometry input topology, layer or viewport output");
            if (viewports && (!layout.viewport_index || layout.output !== 2 || !fragment || fragment.bindings.length))
                throw new Error("experimental viewport routing requires direct geometry ViewportIndex, triangle output and a resource-free fragment stage");
            const [vertexGpu, geometryGpu] = await Promise.all([
                this.geometryCompute(p, capture, "vx_xfb", vertex.stage), this.geometryCompute(p, expand, "vx_geometry"),
            ]);
            return { layout, own, viewports, capture: vertexGpu, expand: geometryGpu, sourceSlots: capture.xfb.slots,
                sourceStride: capture.xfb.strides[0], topology: [0, 1, 3][layout.output], ...this.geometryOutput(layout, fragment) };
        }

        captureVertexRecords(p, shader, cull, captureOnly = false, slots = [], wraps = []) {
            const { desc: d, push } = p;
            const own = this.device.limits.maxBindGroups - 1;
            if (own < d.set_count || d.push_size && own === push || d.buffers.some(b => b.binding > 7))
                throw new Error("unsupported vertex capture binding layout");
            const words = [(own | 0x80000000 | (cull ? 0x40000000 : 0) | (captureOnly ? 0x20000000 : 0)) >>> 0, d.attributes.length];
            for (const a of d.attributes) words.push(a.location, a.binding, a.format, a.offset);
            words.push(d.buffers.length);
            for (const b of d.buffers) words.push(b.binding, b.stride, Number(!!b.rate));
            const vertex = d.stages.find(stage => stage.stage === 1);
            return this.translateXfb(shader, push, p.storage, words, vertex?.robust_images ?? d.robust_images, slots, d.robust_fixed_buffers, wraps);
        }

        async geometryCompute(p, translation, entryPoint, stage) {
            const own = this.device.limits.maxBindGroups - 1;
            const groups = new Map(), sizes = new Map();
            let storageCount = translation.xfb ? translation.xfb.slots.length + translation.xfb.buffers.length : 0;
            for (const [group, binding, kind, size] of translation.entries[0].bindings) {
                if (group === own) throw new Error("captured stage uses its private resource group");
                const push = group === p.push && binding === PUSH_BINDING;
                const packed = translation.banks?.some(b => b.group === group && b.binding === binding);
                if (entryPoint !== "vx_replay" && p.desc.robust_fixed_buffers && !translation.xfb && !push && !packed && ["uniform", "storage", "storage-rw"].includes(kind))
                    throw new Error("primitive expansion does not implement robust uniform/storage buffer access");
                if (entryPoint !== "vx_replay" && (stage?.robust_images ?? p.desc.robust_images) && !translation.xfb?.robustImages &&
                    (kind.startsWith("texture") || kind === "storage-texture"))
                    throw new Error("primitive expansion does not implement robust image access");
                if (!groups.has(group)) groups.set(group, new Map());
                groups.get(group).set(binding, kind);
                if (size) sizes.set(group << 16 | binding, size);
                if (kind === "storage" || kind === "storage-rw") storageCount++;
            }
            this.bindingSizes.set(groups, sizes);
            const descriptors = this.capturedDescriptors.get(p.groups);
            if (translation.logical) this.capturedDescriptors.set(groups, { ...descriptors, logical: translation.logical });
            else if (descriptors) this.capturedDescriptors.set(groups, descriptors);
            const state = { kind: "pipeline", desc: p.desc, groups, banks: translation.banks,
                intsamples: translation.intsamples, mirrorSamplers: translation.mirrorSamplers, push: p.push, padStorage: p.padStorage };
            const canPack = p.desc.experimental_stage_ordering && !!translation.xfb;
            const limit = this.device.limits.maxStorageBuffersPerShaderStage;
            // The index buffer also consumes one storage slot. For an
            // over-limit capture, compile only the packed variant once
            // orderedAliasBank knows the exact offsets and sizes.
            const forceBank = canPack && storageCount > limit;
            const packIndexed = canPack && storageCount >= limit;
            const module = !forceBank && this.device.createShaderModule({ code: "diagnostic(off, derivative_uniformity);\n" + translation.wgsl });
            const constants = stage ? this.stageState(translation, stage).constants : {};
            const build = entryPoint => this.device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint, constants } });
            const [gpu, indexedGpu] = await Promise.all([forceBank ? null : build(entryPoint),
                translation.xfb && storageCount < limit ?
                    build(entryPoint === "vx_serial_vertex" ? "vx_serial_indexed" : "vx_xfb_indexed") : null]);
            const indexed = (indexedGpu || packIndexed) && { ...state, gpu: indexedGpu, forceBank: packIndexed, bindGroups: new Map() };
            return { ...state, gpu, forceBank, indexed, bindGroups: new Map() };
        }

        async createCullGeometry(p, capture, fragment) {
            if (capture.entries.length !== 1 || capture.entries[0].name !== p.vertexSource.stage.entry || !capture.cull)
                throw new Error("CullDistance requires a single matching vertex entry point");
            const own = this.device.limits.maxBindGroups - 1;
            const stride = capture.xfb.strides[0] / 4;
            const { offset, count } = capture.cull;
            const outputs = capture.recordOutputs || capture.cull.outputs;
            const layout = { input: 3, invocations: 1, list: 3, stride, outputs };
            // Convert the input assembly into a triangle list, keeping Vulkan's
            // winding and first vertex for odd strips and fans.
            const triangle = triangleIndices(p.desc.topology);
            const wgsl = `@group(${own}) @binding(960) var<uniform> params: vec4u;
                @group(${own}) @binding(961) var<storage, read> source: array<u32>;
                @group(${own}) @binding(962) var<storage, read_write> records: array<u32>;
                @compute @workgroup_size(64) fn vx_cull(@builtin(global_invocation_id) id: vec3u) {
                    if (id.x >= params.x) { return; }
                    let first_vertex = (id.x / params.z) * params.y;
                    let prim = id.x % params.z;
                    let indices = (${triangle} + vec3u(first_vertex)) * ${stride}u;
                    let first = id.x * ${stride * 3}u;
                    var culled = false;
                    for (var plane = 0u; plane < ${count}u; plane++) {
                        let at = indices + vec3u(${offset}u + plane);
                        if (bitcast<f32>(source[at.x]) < 0.0 && bitcast<f32>(source[at.y]) < 0.0 && bitcast<f32>(source[at.z]) < 0.0) {
                            culled = true;
                            break;
                        }
                    }
                    for (var vertex = 0u; vertex < 3u; vertex++) {
                        let pos = first + vertex * ${stride}u;
                        if (culled) {
                            records[pos] = 0x40000000u;
                            records[pos + 1u] = 0x40000000u;
                            records[pos + 2u] = 0x40000000u;
                            records[pos + 3u] = 0x3f800000u;
                        } else {
                            for (var word = 0u; word < ${stride}u; word++) {
                                records[pos + word] = source[indices[vertex] + word];
                            }
                        }
                    }
                }`;
            const [vertexGpu, cullGpu] = await Promise.all([
                this.geometryCompute(p, capture, "vx_xfb", p.vertexSource.stage),
                this.geometryCompute(p, { entries: [{ bindings: [] }], wgsl }, "vx_cull"),
            ]);
            return { layout, own, capture: vertexGpu, expand: cullGpu, sourceSlots: capture.xfb.slots, sourceStride: stride * 4,
                topology: 3, cull: true, ...this.geometryOutput(layout, fragment) };
        }

        async createOrderedStages(p, translation, fragment, atomicVertex = false) {
            if (translation.entries.length !== 1 || translation.entries[0].name !== p.vertexSource.stage.entry)
                throw new Error("ordered stages require a single matching vertex entry point");
            const own = this.device.limits.maxBindGroups - 1;
            const sourceStride = translation.xfb.strides[0];
            const strip = [2, 4, 5].includes(p.desc.topology);
            // Capture shared strip/fan vertices once. Reuse the same records
            // whether hardware assembles the draw or color replay splits it.
            const vertices = strip ? 1 : [1, 2, 0, 3][p.desc.topology];
            const layout = { input: vertices, invocations: 1, list: vertices, stride: sourceStride / 4, outputs: translation.recordOutputs };
            const entry = p.desc.experimental_serial_graphics_stages & 1 ? "vx_serial_vertex" : "vx_xfb";
            const capture = await this.geometryCompute(p, translation, entry, p.vertexSource.stage);
            const source = { capture: (slots, wraps) => this.captureVertexRecords(p, p.vertexSource.shader, false, true, slots, wraps),
                constants: this.stageState(translation, p.vertexSource.stage).constants, entryPoint: entry };
            capture.replaySource = source;
            if (capture.indexed) capture.indexed.replaySource = { ...source,
                entryPoint: entry === "vx_serial_vertex" ? "vx_serial_indexed" : "vx_xfb_indexed" };
            return { layout, own, sourceStride, capture, sourceSlots: translation.xfb.slots, stageOrdering: true, atomicVertex,
                orderedStrip: strip, reverseStageOrdering: !strip && p.desc.experimental_reverse_stage_ordering, topology: p.desc.topology,
                ...this.geometryOutput(layout, fragment) };
        }

        async createLineGeometry(p, fragment) {
            const { shader, stage } = p.vertexSource;
            const capture = this.captureVertexRecords(p, shader, false);
            if (capture.error) throw new Error(capture.error);
            if (capture.entries.length !== 1 || capture.entries[0].name !== stage.entry)
                throw new Error("Bresenham expansion requires a single matching vertex entry point");
            const own = this.device.limits.maxBindGroups - 1;
            const sourceStride = capture.xfb.strides[0];
            const layout = { input: 2, invocations: 1, list: 6, stride: sourceStride / 4, outputs: capture.recordOutputs };
            const output = this.geometryOutput(layout, fragment);
            const wgsl = global.V86VXLines.lineShader(own, layout.stride, output.varyings, p.desc.topology === 2, p.desc.provoking_last, p.desc.depth_clamp);
            const [vertexGpu, lineGpu] = await Promise.all([
                this.geometryCompute(p, capture, "vx_xfb", stage),
                this.geometryCompute(p, { entries: [{ bindings: [] }], wgsl }, "vx_lines"),
            ]);
            return { layout, own, capture: vertexGpu, expand: lineGpu, sourceSlots: capture.xfb.slots, sourceStride,
                topology: 3, bresenhamLine: true, ...output };
        }

        async createPointGeometry(p, fragment, pointLocation) {
            const { shader, stage } = p.vertexSource;
            const capture = this.captureVertexRecords(p, shader, false);
            if (capture.error) throw new Error(capture.error);
            if (capture.entries.length !== 1 || capture.entries[0].name !== stage.entry)
                throw new Error("expanded points require a single matching vertex entry point");
            const own = this.device.limits.maxBindGroups - 1;
            const sourceStride = capture.xfb.strides[0];
            const pointOffset = sourceStride / 4;
            const outputs = pointLocation >= 0 ? [...capture.recordOutputs, [pointLocation, "f", 2]] : capture.recordOutputs;
            const layout = { input: 1, invocations: 1, list: 6, stride: pointOffset + (pointLocation >= 0 ? 2 : 0),
                outputs, pointOffset, pointLocation };
            const wgsl = global.V86VXPoints.pointShader(own, pointOffset, pointLocation >= 0);
            const [vertexGpu, pointGpu] = await Promise.all([
                this.geometryCompute(p, capture, "vx_xfb", stage),
                this.geometryCompute(p, { entries: [{ bindings: [] }], wgsl }, "vx_points"),
            ]);
            return { layout, own, capture: vertexGpu, expand: pointGpu, sourceSlots: capture.xfb.slots, sourceStride,
                topology: 3, largePoints: true, ...this.geometryOutput(layout, fragment) };
        }

        async createPolygonGeometry(p, fragment, largePoints, pointLocation) {
            const { desc: d, vertexSource: vertex } = p;
            const capture = this.captureVertexRecords(p, vertex.shader, false);
            if (capture.error) throw new Error(capture.error);
            if (capture.entries.length !== 1 || capture.entries[0].name !== vertex.stage.entry)
                throw new Error("non-solid mode requires a single matching vertex entry point");
            if (!global.V86VXPolygon) throw new Error("the VX polygon clipping module is unavailable");
            const own = this.device.limits.maxBindGroups - 1;
            const points = d.polygon === 2;
            const stride = capture.xfb.strides[0] / 4;
            const outputs = pointLocation >= 0 ? [...capture.recordOutputs, [pointLocation, "f", 2]] : capture.recordOutputs;
            const layout = { input: 3, invocations: 1, list: points ? largePoints ? 54 : 9 : 18,
                stride: stride + (pointLocation >= 0 ? 2 : 0), outputs, pointOffset: stride, pointLocation };
            const output = this.geometryOutput(layout, fragment);
            const wgsl = global.V86VXPolygon.polygonShader({ group: own, stride,
                varyings: output.varyings.filter(v => v.location !== pointLocation), triangle: triangleIndices(d.topology),
                points, largePoints, pointCoords: pointLocation >= 0, cull: d.cull || 0, front: d.front });
            const [vertexGpu, polygonGpu] = await Promise.all([
                this.geometryCompute(p, capture, "vx_xfb", vertex.stage),
                this.geometryCompute(p, { entries: [{ bindings: [] }], wgsl }, "vx_polygon"),
            ]);
            return { layout, own, capture: vertexGpu, expand: polygonGpu, sourceSlots: capture.xfb.slots, sourceStride: stride * 4,
                topology: largePoints ? 3 : points ? 0 : 1, polygon: true, largePoints, ...output };
        }

        geometryOutput(layout, fragment) {
            const varyings = (fragment?.varyings || []).map(([location, width, mode, sampling]) => {
                const output = layout.outputs.find(output => output[0] === location);
                if (!output || output[2] < width) throw new Error("unmatched geometry output at location " + location);
                return { location, kind: output[1], width, mode, sampling };
            });
            const formats = { f: "float32", i: "sint32", u: "uint32" };
            const attributes = [{ shaderLocation: 0, offset: 0, format: "float32x4" }];
            for (const [i, v] of varyings.entries()) {
                const offset = v.location === layout.pointLocation ? layout.pointOffset : 8 + 4 * v.location;
                attributes.push({ shaderLocation: i + 1, offset: offset * 4,
                    format: formats[v.kind] + (v.width > 1 ? "x" + v.width : "") });
            }
            if (layout.viewport_index) attributes.push({ shaderLocation: varyings.length + 1, offset: 7 * 4, format: "uint32" });
            const buffers = [{ arrayStride: layout.stride * 4, attributes }];
            return { buffers, varyings, modules: new Map() };
        }

        geometryVertex(geometry, flags) {
            let module = geometry.modules.get(flags);
            if (!module) {
                const scalar = { f: "f32", i: "i32", u: "u32" };
                const type = v => v.width === 1 ? scalar[v.kind] : `vec${v.width}<${scalar[v.kind]}>`;
                const qualifier = v => {
                    const mode = ["", "perspective", "linear", "flat"][v.mode];
                    const sampling = ["", "center", "centroid", "sample", "first", "either"][v.sampling];
                    return mode ? `@interpolate(${mode}${sampling ? ", " + sampling : ""}) ` : "";
                };
                const members = geometry.varyings.map((v, i) => `    @location(${v.location}) ${qualifier(v)}v${i}: ${type(v)},`);
                const params = geometry.varyings.map((v, i) => `, @location(${i + 1}) a${i}: ${type(v)}`);
                const output = geometry.varyings.map((v, i) => `    o.v${i} = a${i};`);
                const y = flags & TRANSLATE.KEEP ? "p.y" : "-p.y";
                const z = flags & TRANSLATE.REVERSE_DEPTH ? "p.w - p.z" : "p.z";
                const route = [];
                if (geometry.viewports) {
                    // The guest's instance ID was used during capture. This pass only reads records.
                    params.push(`, @location(${geometry.varyings.length + 1}) viewport_index: u32`,
                        ", @builtin(instance_index) vx_selected_viewport: u32");
                    // Vulkan requires the same ViewportIndex at every vertex of a primitive.
                    route.push("    if (viewport_index != vx_selected_viewport) { o.position = vec4f(2, 2, 2, 1); }");
                }
                const code = ["struct Output {", "    @builtin(position) position: vec4f,", ...members, "}",
                    `@vertex fn vx_records(@location(0) p: vec4f${params.join("")}) -> Output {`,
                    "    var o: Output;", `    o.position = vec4f(p.x, ${y}, ${z}, p.w);`, ...route, ...output, "    return o;", "}"].join("\n");
                module = this.device.createShaderModule({ code });
                geometry.modules.set(flags, module);
            }
            return { module, entryPoint: "vx_records" };
        }

        translateGeometry(shader, group, push, firstVertex) {
            const naga = this.naga;
            const input = naga.vx_alloc(shader.spirv.length);
            let out;
            try {
                new Uint8Array(naga.memory.buffer, input, shader.spirv.length).set(shader.spirv);
                out = naga.vx_translate_geometry(input, shader.spirv.length, group, 0, 0, Number(firstVertex), push, PUSH_BINDING);
            } finally { naga.vx_free(input, shader.spirv.length); }
            const length = new DataView(naga.memory.buffer).getUint32(out, true);
            try {
                return JSON.parse(new TextDecoder().decode(new Uint8Array(naga.memory.buffer, out + 4, length)));
            } finally { naga.vx_free(out, length + 4); }
        }

        /** a fragment stage that writes nothing */
        emptyFragment() {
            if (!this.emptyFragmentModule) {
                const code = "@fragment fn fs() {}";
                this.emptyFragmentModule = this.device.createShaderModule({ code });
                this.fragmentSources.set(this.emptyFragmentModule, code);
            }
            return this.emptyFragmentModule;
        }

        /** the attachment of a pass without any, by its size */
        placeholder(width, height, sampleCount = 1) {
            const key = Math.max(1, width) + "x" + Math.max(1, height) + ":" + sampleCount;
            if (!this.placeholders) this.placeholders = new Map();
            let view = this.placeholders.get(key);
            if (!view) {
                view = this.device.createTexture({ size: [Math.max(1, width), Math.max(1, height)], sampleCount, format: PLACEHOLDER_FORMAT,
                    usage: TEXTURE.RENDER_ATTACHMENT }).createView();
                this.placeholders.set(key, view);
            }
            return view;
        }

        // ------------------------------------------------------------------
        // Passes

        /** a view of one mip and layer, for an attachment */
        attachmentOf(id, index = 0) {
            const v = this.objects.get(id);
            if (!v || v.kind !== "view") return null;
            if (index) {
                const baseLayer = v.baseLayer + index;
                const attachment = this.attachment(v.texture, v.baseMip, baseLayer, v.f.gpu);
                return { ...v, baseLayer, attachment };
            }
            if (!v.attachment) v.attachment = this.attachment(v.texture, v.baseMip, v.baseLayer, v.f.gpu);
            return v;
        }

        rgba32Attachments(textures, color) {
            return textures.map((texture, channel) => ({
                view: texture.createView(), loadOp: attachmentLoad(color.load), storeOp: "store",
                clearValue: texture.format === "rgba8uint" ? [0, 8, 16, 24].map(shift => color.clear[channel] >>> shift & 255) :
                    { r: attachmentLoad(color.load) === "clear" ? f32(color.clear[channel]) : 0, g: 0, b: 0, a: 1 },
            }));
        }

        resolveRgba32Pass(desc) {
            for (const color of desc.colors) {
                if (!color?.resolve) continue;
                const source = this.objects.get(color.view), layers = source?.texture.rgba32Samples;
                if (!layers) continue;
                const index = desc.view_index || 0, target = this.objects.get(color.resolve);
                if (target?.kind !== "view") throw new Error("missing multisample resolve target");
                const [x, y, w, h] = desc.render_area || [0, 0, desc.width, desc.height];
                this.resolveColorRegion(source.texture, target.texture, [source.baseMip, source.baseLayer + index, x, y],
                    [target.baseMip, target.baseLayer + index, x, y], [w, h, 1], source.f.gpu, target.f.gpu);
            }
        }

        resolveRgba32(textures, target, targetFormat) {
            const integer = textures[0].format === "rgba8uint";
            const format = integer ? targetFormat : textures.length === 2 ? "rg32float" : "rgba32float";
            const key = "resolve-" + format;
            let pipeline = this.pipelines.get(key);
            if (!pipeline) {
                const scalar = format.endsWith("sint") ? "i32" : "u32";
                const words = Array.from({ length: 4 }, (_, i) => i < textures.length ?
                    "pack4xU8(textureLoad(plane" + i + ", p, 0))" : "0u");
                const code = integer ? [
                    ...textures.map((_, i) => "@group(0) @binding(" + i + ") var plane" + i + ": texture_multisampled_2d<u32>;"),
                    "@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {",
                    "    return vec4f(f32(i & 1u) * 4.0 - 1.0, f32(i >> 1u) * 4.0 - 1.0, 0.0, 1.0);",
                    "}",
                    "@fragment fn fs(@builtin(position) position: vec4f) -> @location(0) vec4<" + scalar + "> {",
                    "    let p = vec2i(position.xy);",
                    "    return bitcast<vec4<" + scalar + ">>(vec4u(" + words.join(", ") + "));",
                    "}",
                ].join("\n") : [
                    "@group(0) @binding(0) var red: texture_multisampled_2d<f32>;",
                    "@group(0) @binding(1) var green: texture_multisampled_2d<f32>;",
                    "@group(0) @binding(2) var blue: texture_multisampled_2d<f32>;",
                    "@group(0) @binding(3) var alpha: texture_multisampled_2d<f32>;",
                    "fn average(t: texture_multisampled_2d<f32>, p: vec2i) -> f32 {",
                    "    return 0.25 * textureLoad(t, p, 0).x + 0.25 * textureLoad(t, p, 1).x + 0.25 * textureLoad(t, p, 2).x + 0.25 * textureLoad(t, p, 3).x;",
                    "}",
                    "@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {",
                    "    return vec4f(f32(i & 1u) * 4.0 - 1.0, f32(i >> 1u) * 4.0 - 1.0, 0.0, 1.0);",
                    "}",
                    "@fragment fn fs(@builtin(position) position: vec4f) -> @location(0) vec4f {",
                    "    let p = vec2i(position.xy);",
                    textures.length === 2 ? "    return vec4f(average(red, p), average(green, p), 0.0, 1.0);" :
                        "    return vec4f(average(red, p), average(green, p), average(blue, p), average(alpha, p));",
                    "}",
                ].join("\n");
                const module = this.device.createShaderModule({ code });
                pipeline = this.device.createRenderPipeline({ layout: "auto", vertex: { module, entryPoint: "vs" },
                    fragment: { module, entryPoint: "fs", targets: [{ format }] } });
                this.pipelines.set(key, pipeline);
            }
            const pass = this.encoder().beginRenderPass({ colorAttachments: [{ view: target, loadOp: "load", storeOp: "store" }] });
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0),
                entries: textures.map((texture, binding) => ({ binding, resource: texture.createView() })) }));
            pass.draw(3);
            pass.end();
        }

        // Non-multiview draws target layer zero. Load operations, clears
        // and resolves also apply to the other framebuffer layers. Keep
        // pipeline state changes, queries and draw side effects single-shot.
        async replayLayers(desc, commands) {
            const clears = commands.filter(([op]) => op === VX.CLEAR_ATTACHMENTS).map(([, body]) => this.json(body, 0));
            for (let index = 1; index < desc.layers; index++) {
                this.beginPass({ ...desc, view_index: index, occlusion: 0, precise_occlusion: false });
                for (const clear of clears) this.clearAttachments(clear);
                this.command(VX.END_PASS, []);
            }
            this.beginPass(desc);
            for (const [op, body] of commands) {
                const result = this.command(op, body);
                if (result && result.then) await result;
            }
            this.command(VX.END_PASS, []);
        }

        async replayViewsOrColors(desc, commands) {
            const initial = this.state;
            let groupVersion = initial.groupVersion, finalState;
            try {
                const indices = desc.splitPlanes ? desc.colors.map(() => 0) : activeViews(desc.view_mask);
                for (const [ordinal, index] of indices.entries()) {
                    const prior = 1 << index;
                    const colors = desc.splitPlanes ? [desc.colors[ordinal]] : desc.colors.map(color => color && { ...color, load: color.prior_views & prior ? 0 : color.load, store: 0 });
                    const depth = desc.depth && { ...desc.depth, store: 0, stencil_store: 0 };
                    if (depth && depth.prior_views & prior) depth.load = depth.stencil_load = 0;
                    this.state = { ...initial, groupVersion, graphics: initial.graphics?.colorPlanes?.[ordinal] || initial.graphics?.views?.get(index) || initial.graphics,
                        groups: initial.groups.map(group => new Map(group)), vertex: initial.vertex.slice(), push: initial.push.slice(),
                        nullGroups: initial.nullGroups?.map(group => new Map(group)),
                        raster: new Map(initial.raster), stencilOps: initial.stencilOps.slice(), vertexStrides: initial.vertexStrides.slice(),
                        stencilMasks: initial.stencilMasks.slice(), stencilBack: initial.stencilBack.slice(),
                        xfb: { ...initial.xfb, buffers: initial.xfb.buffers.slice(), written: initial.xfb.written.slice() } };
                    this.beginPass({ ...desc, colors, depth, view_index: index, colorIndex: desc.splitPlanes ? ordinal : undefined });
                    for (const [op, original] of commands) {
                        let body = original;
                        if (desc.splitPlanes && op === VX.CLEAR_ATTACHMENTS) {
                            const clear = this.json(body, 0);
                            const attachments = clear.attachments.filter(a => a.index === ordinal).map(a => ({ ...a, index: 0 }));
                            if (attachments.length) this.clearAttachments({ ...clear, attachments });
                            continue;
                        }
                        if (desc.splitPlanes && ordinal && (op === VX.WRITE_TIMESTAMP || op === VX.BEGIN_QUERY || op === VX.END_QUERY))
                            continue;
                        if (op === VX.WRITE_TIMESTAMP) {
                            body = new Uint32Array([body[0], body[1] + ordinal, 1]);
                        } else if (ordinal && (op === VX.BEGIN_QUERY || op === VX.END_QUERY)) {
                            body = body.slice();
                            body[1] += ordinal;
                        }
                        const result = this.command(op, body);
                        if (result && result.then) await result;
                    }
                    this.command(VX.END_PASS, []);
                    groupVersion = this.state.groupVersion;
                }
                // Physical color passes replay one logical command stream.
                // Preserve its final bindings and dynamic state for the next
                // subpass, but never carry over a per-plane pipeline variant.
                if (desc.splitPlanes) {
                    finalState = this.state;
                    finalState.graphics = initial.graphics;
                    for (const [op, body] of commands) {
                        if (op !== VX.BIND_PIPELINE) continue;
                        const pipeline = this.objects.get(body[0]);
                        if (pipeline?.kind === "pipeline" && !pipeline.compute) finalState.graphics = pipeline;
                    }
                    finalState.pipelineApplied = false;
                }
            } finally {
                this.endPass();
                this.passDesc = null;
                this.state = finalState || initial;
                this.state.groupVersion = groupVersion;
            }
        }

        /** Find draws that need their attachments stored before the first physical pass starts. */
        passNeedsDrawSplits(words, first, end) {
            let pipeline = this.state.graphics, querying = false;
            for (let at = first; at + 2 <= end; at += 2 + words[at + 1]) {
                const op = words[at];
                if (op === VX.END_PASS || op === VX.BEGIN_PASS || op === VX.END) break;
                if (op === VX.BEGIN_QUERY) querying = true;
                if (op === VX.END_QUERY) querying = false;
                if (querying && op === VX.CLEAR_ATTACHMENTS) return true;
                if (op === VX.BIND_PIPELINE) {
                    const next = this.objects.get(words[at + 2]);
                    if (next?.kind === "pipeline" && !next.compute) pipeline = next;
                } else if ((op === VX.DRAW || op === VX.DRAW_INDEXED || op === VX.DRAW_INDIRECT) &&
                    (pipeline?.atomicImages?.length || pipeline?.desc.experimental_stage_ordering || pipeline?.geometry?.largePoints)) {
                    return true;
                }
            }
            return false;
        }

        // WebGPU requires equal physical attachment extents. Stage just
        // the framebuffer rectangle, preserving every sample outside it.
        framebufferColor(v, width, height) {
            const t = v.texture;
            const ms = t.samples === 4;
            const texture = this.device.createTexture({ size: [width, height], format: v.f.gpu, sampleCount: ms ? 4 : 1,
                usage: TEXTURE.RENDER_ATTACHMENT | TEXTURE.TEXTURE_BINDING | TEXTURE.COPY_SRC | TEXTURE.COPY_DST });
            this.transient.push(texture);
            const attachment = texture.createView();
            const transfer = publish => {
                if (ms) {
                    this.transferColorSamples(publish ? attachment : v.attachment, publish ? v.attachment : attachment,
                        v.f, [0, 0, width, height], 0, 0, true);
                } else {
                    const original = { texture: t.texture, mipLevel: v.baseMip, origin: [0, 0, v.baseLayer] };
                    this.encoder().copyTextureToTexture(publish ? { texture } : original, publish ? original : { texture }, [width, height]);
                }
            };
            transfer(false);
            this.passMirrors.push({ publish: () => transfer(true) });
            return attachment;
        }

        beginPass(d, counter = null) {
            this.endPasses();
            // (a capture's compute pass ends it, and it begins again: resumePass)
            this.passDesc = d;
            const [x, y, width, height] = d.render_area || [0, 0, d.width, d.height];
            const fullArea = v => !x && !y && width === Math.max(1, v.texture.width >> v.baseMip) &&
                height === Math.max(1, v.texture.height >> v.baseMip);
            const canDiscard = v => !d.split_attachments && fullArea(v);
            const colorFormats = [];
            const shaderClears = [];
            this.passMirrors = [];
            const rgba32Color = d.colors.find(color => color && this.objects.get(color.view)?.texture.rgba32Samples);
            const planeSlot = d.colors.indexOf(rgba32Color);
            const rgba32View = rgba32Color && this.objects.get(rgba32Color.view);
            const rgba32Layer = rgba32View && rgba32View.texture.rgba32Samples[rgba32View.baseLayer + (d.view_index || 0)];
            const dimensions = new Set(d.colors.filter(Boolean).map(c => {
                const v = this.objects.get(c.view);
                return v && [Math.max(1, v.texture.width >> v.baseMip), Math.max(1, v.texture.height >> v.baseMip)].join("x");
            }));
            const stageColors = dimensions.size > 1 && !d.depth && !d.colors.some(c => c?.resolve);
            const colorAttachments = d.colors.map((c, i) => {
                if (!c || i === planeSlot) return null;
                const original = this.objects.get(c.view);
                let v;
                if (original?.reinterpreted && !original.texture.volume) {
                    // A mutable view may render with a different channel order.
                    // Preserve the subresource bytes across each physical pass.
                    const layer = original.baseLayer + (d.view_index || 0);
                    const mirror = this.reinterpretTexture(original.texture, original.baseMip, layer, 1,
                        original.f, TEXTURE.RENDER_ATTACHMENT);
                    this.passMirrors.push(mirror);
                    v = { ...original, attachment: mirror.image.texture.createView() };
                } else v = this.attachmentOf(c.view, d.view_index);
                if (!v) return null;
                const f = v.f;
                colorFormats[i] = f.gpu;
                // Vulkan ignores clear values unless loadOp is CLEAR. Unused
                // union words may be NaNs, which WebIDL rejects even for a load.
                const value = attachmentLoad(c.load) === "load" ? [0, 0, 0, 0] : f.uint ? c.clear.map(x => x >>> 0) : f.sint ? c.clear.map(x => x | 0) : floatClear(f.gpu, c.clear);
                if (f.packed === R5G6B5) value[3] = 1;
                const staged = stageColors && !v.reinterpreted && !v.texture.volume &&
                    (Math.max(1, v.texture.width >> v.baseMip) !== d.width || Math.max(1, v.texture.height >> v.baseMip) !== d.height);
                const view = staged ? this.framebufferColor(v, d.width, d.height) : v.attachment;
                const a = { view, loadOp: attachmentLoad(c.load), storeOp: c.store === 1 && canDiscard(v) ? "discard" : "store",
                    clearValue: { r: value[0], g: value[1], b: value[2], a: value[3] } };
                // Metal can clamp a packed 10-bit UINT load clear to 255.
                // A typed fragment output retains all ten bits per channel.
                if (a.loadOp === "clear" && (!fullArea(v) || f.gpu === "rgb10a2uint")) {
                    a.loadOp = "load";
                    shaderClears.push({ aspect: ASPECT.COLOR, index: i, clear: c.clear });
                }
                const resolve = c.resolve && !d.split_attachments ? this.attachmentOf(c.resolve, d.view_index) : null;
                if (resolve && (f.int || f.gpu === "r32float")) a.storeOp = "store";
                else if (resolve) a.resolveTarget = resolve.attachment;
                // (a slice of a 3D image: Vulkan's 2D view of it)
                if (v.texture.volume) a.depthSlice = v.baseLayer;
                return a;
            });
            if (rgba32Layer) {
                const planes = this.rgba32Attachments(rgba32Layer, rgba32Color);
                colorAttachments.splice(planeSlot, 1, ...planes);
                // Preserve unused slots before a trailing split attachment.
                // Array.splice would clamp the insertion point to the last populated slot.
                colorFormats.length = Math.max(colorFormats.length, planeSlot);
                colorFormats.splice(planeSlot, 1, ...rgba32Layer.map(texture => texture.format));
                if (!fullArea(rgba32View) && planes[0].loadOp === "clear") {
                    for (const attachment of planes) attachment.loadOp = "load";
                    shaderClears.push({ aspect: ASPECT.COLOR, index: planeSlot, clear: rgba32Color.clear });
                }
            }
            const descriptor = { colorAttachments };
            if (!colorAttachments.some(a => a) && !(d.depth && this.attachmentOf(d.depth.view, d.view_index))) {
                // no attachments: the pipelines' placeholder (see createPipeline)
                colorAttachments.splice(0, colorAttachments.length, { view: this.placeholder(d.width, d.height, d.placeholderSamples), loadOp: "clear", storeOp: "discard" });
                colorFormats.splice(0, colorFormats.length, PLACEHOLDER_FORMAT);
            }
            let depthFormat = "";
            if (d.depth) {
                const v = this.attachmentOf(d.depth.view, d.view_index);
                if (v) {
                    depthFormat = v.texture.f.gpu;
                    const ds = { view: v.attachment };
                    if (v.texture.f.hasDepth) {
                        if (d.depth.depth_read_only) ds.depthReadOnly = true;
                        else Object.assign(ds, { depthLoadOp: attachmentLoad(d.depth.load), depthClearValue: d.depth.clear_depth,
                            depthStoreOp: d.depth.store === 1 && canDiscard(v) && !d.depth.resolve ? "discard" : "store" });
                    }
                    if (v.texture.f.hasStencil) {
                        if (d.depth.stencil_read_only) ds.stencilReadOnly = true;
                        else Object.assign(ds, { stencilLoadOp: attachmentLoad(d.depth.stencil_load),
                            stencilClearValue: d.depth.clear_stencil,
                            stencilStoreOp: d.depth.stencil_store === 1 && canDiscard(v) && !d.depth.resolve ? "discard" : "store" });
                    }
                    // WebGPU load clears affect the whole attachment. For a
                    // subrectangle, load first and draw only inside renderArea.
                    if (!fullArea(v)) {
                        let aspect = 0;
                        if (ds.depthLoadOp === "clear") { ds.depthLoadOp = "load"; aspect |= ASPECT.DEPTH; }
                        if (ds.stencilLoadOp === "clear") { ds.stencilLoadOp = "load"; aspect |= ASPECT.STENCIL; }
                        if (aspect) shaderClears.push({ aspect, clear: [
                            new Uint32Array(new Float32Array([d.depth.clear_depth]).buffer)[0], d.depth.clear_stencil, 0, 0] });
                    }
                    descriptor.depthStencilAttachment = ds;
                }
            }
            const queries = d.occlusion ? this.objects.get(d.occlusion) : null;
            const first = d.colors.find(c => c) || d.depth;
            const firstView = first && this.objects.get(first.view);
            this.passInfo = { colors: d.colors, depth: d.depth, samples: firstView && firstView.texture ? firstView.texture.samples : d.placeholderSamples || 1,
                occlusion: queries && queries.querySet ? d.occlusion : 0 };
            const samples = this.passInfo.samples > 1 ? 4 : 1;
            this.preciseOcclusion = null;
            if (d.precise_occlusion) {
                if (!this.experimentalPreciseOcclusion || !PreciseOcclusionCounter || !this.passInfo.occlusion || rgba32Color)
                    throw new PreciseOcclusionError("precise occlusion pass is disabled or unsupported");
                const occupied = Array.from(colorAttachments, (_, i) => colorFormats[i] || null);
                const width = firstView ? Math.max(1, firstView.texture.width >> firstView.baseMip) : d.width;
                const height = firstView ? Math.max(1, firstView.texture.height >> firstView.baseMip) : d.height;
                this.preciseOcclusion = counter || new PreciseOcclusionCounter(this, occupied, width, height, samples);
                // The query can split a physical pass. Keep all application
                // attachments live so its continuation loads the same values.
                for (const color of colorAttachments) if (color) color.storeOp = "store";
                const depth = descriptor.depthStencilAttachment;
                if (depth?.depthStoreOp) depth.depthStoreOp = "store";
                if (depth?.stencilStoreOp) depth.stencilStoreOp = "store";
                colorAttachments.push(this.preciseOcclusion.attachment());
            } else if (queries?.querySet) descriptor.occlusionQuerySet = queries.querySet;
            this.pass = this.encoder().beginRenderPass(descriptor);
            this.passBufferUses = new Map();
            this.activeQuery = -1;
            this.passAttachments = attachmentState(Array.from(colorFormats, f => f || null), depthFormat, samples);
            // (the textures attached: a draw that samples one reads a copy, attachmentCopies)
            this.passTextures = new Set([...d.colors.flatMap(c => c ? [c.view, d.split_attachments ? 0 : c.resolve] : []), d.depth && d.depth.view]
                .map(id => id && this.objects.get(id)).filter(v => v && v.kind === "view")
                .flatMap(v => {
                    const layer = v.baseLayer + (d.view_index || 0);
                    return v.texture.rgba32Samples?.[layer] || [v.texture.layerTextures?.[layer] || v.texture.texture];
                }));
            this.state.passWidth = d.width;
            this.state.passHeight = d.height;
            this.state.pipelineApplied = false;
            this.state.vertexDirty = this.state.indexDirty = this.state.dynamicDirty = true;
            this.state.applied = new Map();
            if (shaderClears.length) this.clearAttachments({ attachments: shaderClears, rects: [{ x, y, width, height }] });
        }

        endPass() {
            if (this.pass) {
                this.pass.end();
                this.pass = null;
                for (const mirror of this.passMirrors) mirror.publish();
                this.passMirrors = [];
                const updates = this.passUpdates.splice(0);
                for (const update of updates) this.updateBuffer(update);
                this.resolveQueries();
                this.preciseOcclusion?.reduce();
                for (const timestamp of this.passTimestamps.splice(0)) this.writeTimestamp(timestamp);
                // (what it drew into: written)
                if (this.passTextures) for (const texture of this.passTextures) this.touch(texture);
            }
        }

        // ------------------------------------------------------------------
        // Descriptors

        setBindGroup(b) {
            const group = b[0] & 0xFFFF, point = b[0] >>> 16, count = b[1];
            const descriptors = new Map();
            for (let i = 0; i < count; i++) {
                const w = b.subarray(2 + i * 8, 10 + i * 8);
                descriptors.set(w[0] * 1024 + w[1], { type: w[2], rid: w[3], sampler: w[4], offset: w[5] + w[6] * 0x100000000, size: w[7] });
            }
            const nullResources = [];
            for (const [key, d] of descriptors) {
                if (!d.rid && (d.type >= 6 && d.type <= 9 || [1, 2, 3, 10].includes(d.type))) nullResources.push(Math.floor(key / 1024));
            }
            this.state.nullGroups ??= [new Map(), new Map()];
            if (nullResources.length) this.state.nullGroups[point].set(group, nullResources);
            else this.state.nullGroups[point].delete(group);
            this.state.groups[point].set(group, { version: ++this.state.groupVersion, descriptors });
        }

        specializeResourceShader(shader, words, fields, transform) {
            const naga = this.naga;
            const input = naga.vx_alloc(shader.spirv.length);
            const list = words.length ? naga.vx_alloc(words.length * 4) : 0;
            try {
                new Uint8Array(naga.memory.buffer, input, shader.spirv.length).set(shader.spirv);
                if (list) new Uint32Array(naga.memory.buffer, list, words.length).set(words);
                const out = transform(input, shader.spirv.length / 4, list, words.length / fields);
                if (!out) return shader;
                const header = new DataView(naga.memory.buffer).getUint32(out, true), size = header & 0x7fffffff;
                try {
                    const bytes = new Uint8Array(naga.memory.buffer, out + 4, size);
                    if (header >>> 31) throw new Error(new TextDecoder().decode(bytes));
                    return { spirv: bytes.slice(), translations: new Map() };
                } finally { naga.vx_free(out, size + 4); }
            } finally {
                if (list) naga.vx_free(list, words.length * 4);
                naga.vx_free(input, shader.spirv.length);
            }
        }

        atomicImageLayout(bindings, point = 1) {
            const arena = { size: 0, copies: [] };
            const images = new Map(), views = [];
            const elements = bindings.flatMap(([group, binding, format, count]) =>
                Array.from({ length: Math.min(count, WIDE_STRIDE) }, (_, element) => ({ group, binding, format, element })));
            for (const { group, binding, format, element } of elements) {
                const d = this.state.groups[point].get(group)?.descriptors.get(binding * 1024 + element);
                const v = d?.type === 3 && this.objects.get(d.rid);
                if (!v || v.kind !== "view" || v.f.gpu !== (format === 98 ? "r32uint" : "r32sint")) continue;
                const t = v.texture;
                if (t.samples !== 1 || v.aspect !== ASPECT.COLOR || v.swizzle || t.vkformat !== format && !v.atomicFormatAlias)
                    throw new Error("unsupported single-sample R32 atomic image view");
                const mip = v.baseMip, width = Math.max(1, t.width >>> mip), height = Math.max(1, t.height >>> mip);
                const first = t.volume ? 0 : v.baseLayer;
                const layers = t.volume ? Math.max(1, t.depth >>> mip) : v.layers;
                if (!images.has(t.texture)) images.set(t.texture, new Map());
                const mips = images.get(t.texture);
                if (!mips.has(mip)) {
                    const copy = { t, mip, width, height, first, end: first + layers, pitch: align(width * 4, 256) };
                    mips.set(mip, copy);
                    arena.copies.push(copy);
                }
                const copy = mips.get(mip);
                copy.first = Math.min(first, copy.first);
                copy.end = Math.max(first + layers, copy.end);
                views.push({ group, binding: spirvElementBinding(binding, element), format,
                    rid: d.rid, width, height, layers, first, arena, copy });
            }
            for (const copy of arena.copies) {
                copy.offset = arena.size;
                arena.size += copy.pitch * copy.height * (copy.end - copy.first);
            }
            if (arena.size + 4 > this.device.limits.maxStorageBufferBindingSize)
                throw new Error("R32 atomic images exceed the host storage binding size");
            return { arena, views, slots: views.flatMap(v => [
                v.group, v.binding, v.format, v.width, v.height, v.layers, v.copy.pitch / 4,
                (v.copy.offset + (v.first - v.copy.first) * v.copy.pitch * v.copy.height) / 4, v.arena.size / 4,
            ]) };
        }

        copyAtomicImages(layout, toImage) {
            const arena = layout.arena;
            if (!toImage) arena.buffer = this.scratch(arena.size + 4, BUFFER.STORAGE | BUFFER.COPY_SRC | BUFFER.COPY_DST);
            for (const { t, mip, width, height, first, end, offset, pitch } of arena.copies) {
                const image = { texture: t.texture, mipLevel: mip, origin: [0, 0, first] };
                const buffer = { buffer: arena.buffer, offset, bytesPerRow: pitch, rowsPerImage: height };
                const extent = [width, height, end - first];
                const encoder = this.encoder();
                if (toImage) {
                    encoder.copyBufferToTexture(buffer, image, extent);
                    this.touch(t.texture);
                } else encoder.copyTextureToBuffer(image, buffer, extent);
            }
        }

        *storageMirrorBindings(p, point) {
            if (p.geometry?.stageOrdering) yield* this.storageMirrorBindings(p.geometry.capture, point);
            for (const [group, used] of p.groups)
                for (const [binding, kind] of used) {
                    if (kind !== "storage-texture") continue;
                    const d = this.boundDescriptor(p, point, group, binding);
                    const view = d && this.objects.get(d.rid);
                    if (view?.storageMirror) yield view;
                }
        }

        storageMirrors(bindings) {
            const textures = new Map(), views = new Map(), publish = [];
            for (const view of bindings) {
                const texture = view.texture;
                if (!textures.has(texture)) textures.set(texture, new Map());
                const mips = textures.get(texture), key = view.baseMip + ":" + view.storageMirror.gpu;
                if (!mips.has(key)) mips.set(key, { mip: view.baseMip, format: view.storageMirror, used: new Set() });
                mips.get(key).used.add(view);
            }
            for (const [texture, mips] of textures) for (const { mip, format, used } of mips.values()) {
                const layers = new Set();
                for (const view of used)
                    for (let layer = view.baseLayer; layer < view.baseLayer + view.layers; layer++) layers.add(layer);
                const first = texture.volume ? 0 : Math.min(...layers), end = texture.volume ? 1 : Math.max(...layers) + 1;
                const mirror = this.reinterpretTexture(texture, mip, first, end - first, format,
                    TEXTURE.STORAGE_BINDING, texture.volume ? null : layers);
                for (const view of used) {
                    const dimension = /^cube/.test(view.dimension) ? "2d-array" : view.dimension;
                    const descriptor = { dimension, baseMipLevel: 0, mipLevelCount: 1 };
                    if (!texture.volume) Object.assign(descriptor, { baseArrayLayer: view.baseLayer - first, arrayLayerCount: view.layers });
                    views.set(view, mirror.image.texture.createView(descriptor));
                }
                publish.push(() => { mirror.publish(); this.touch(texture.texture); });
            }
            return { views, publish };
        }

        hasQueryBorder(point) {
            for (const { descriptors } of this.state.groups[point].values()) {
                for (const d of descriptors.values())
                    if (d.type <= 1 && this.objects.get(d.sampler || d.rid)?.queryBorder) return true;
            }
            return false;
        }

        // Resolve descriptor-dependent shader types before compiling the draw or dispatch.
        async withResourcePipeline(p, point, run, packAliases = false) {
            const groups = this.state.nullGroups?.[point] || [];
            const pairs = [...groups].sort(([a], [b]) => a - b)
                .flatMap(([group, slots]) => [...new Set(slots)].sort((a,b) => a-b).flatMap(binding => [group, binding]));
            const texels = [];
            if (p.texelBuffers) {
                for (const [group, { descriptors }] of this.state.groups[point]) {
                    for (const [key, descriptor] of descriptors) {
                        if (descriptor.type !== 4 && descriptor.type !== 5) continue;
                        const binding = Math.floor(key / 1024), element = key % 1024;
                        // Match blockarrays.rs's standalone SPIR-V bindings.
                        if (!element || element < WIDE_STRIDE && binding < 150)
                            texels.push(group, spirvElementBinding(binding, element), descriptor.sampler, descriptor.type === 4 ? descriptor.size : 0);
                    }
                }
            }
            const ranges = new Map(), physicalViews = new Map();
            if (p.deferredSources || packAliases) {
                for (const [group, contents] of this.state.groups[point]) {
                    for (const [key, { type, rid, offset, size }] of contents.descriptors) {
                        if (type < 4 || type > 9) continue;
                        const logical = group + ":" + key;
                        const buffer = this.memory(rid)?.buffer;
                        const view = { logical, size, offset, type };
                        if (buffer) {
                            if (!physicalViews.has(buffer)) physicalViews.set(buffer, []);
                            physicalViews.get(buffer).push(view);
                        }
                        ranges.set(logical, view);
                    }
                }
            }
            for (const views of physicalViews.values()) {
                views.sort((a, b) => a.offset - b.offset || a.size - b.size || a.logical.localeCompare(b.logical));
                let first = views[0], identical = first, end = 0, writeEnd = 0;
                for (const view of views) {
                    if (view.offset >= end) first = view;
                    if (view.offset !== identical.offset || view.size !== identical.size) identical = view;
                    view.alias = identical.logical;
                    view.region = first.logical;
                    view.relative = view.offset - first.offset;
                    const writable = view.type === 5 || view.type === 7 || view.type === 9;
                    // Descriptor-dependent shaders have no compiled bindings yet.
                    // Use the bound ranges to request alias planning after specialization.
                    packAliases ||= view.size > 0 && (view.offset < writeEnd || writable && view.offset < end);
                    end = Math.max(end, view.offset + view.size);
                    if (writable) writeEnd = Math.max(writeEnd, view.offset + view.size);
                }
            }
            const queries = [];
            const queryBorder = this.hasQueryBorder(point);
            if (p.queryImages || queryBorder) {
                for (const [group, { descriptors }] of this.state.groups[point]) {
                    for (const [key, d] of descriptors) {
                        if (d.type > 3 && d.type !== 10 || key % 1024) continue;
                        const v = this.objects.get(d.rid);
                        const t = v?.texture, mip = v?.baseMip || 0;
                        const sampler = this.objects.get(d.sampler || d.rid);
                        queries.push(group, key / 1024, Math.max(1, t?.width >>> mip), Math.max(1, t?.height >>> mip),
                            t?.volume ? Math.max(1, t.depth >>> mip) : v?.layers || 1, v?.mips || 1, t?.samples || 1,
                            ...(sampler?.lodQuery || [0, 0x7f800000, 0, 1, 7, 0, 0]));
                        if (queryBorder && t) {
                            // Store the low and high source bits in two free nibbles
                            // of the view word, independent of the sampler binding.
                            queries[queries.length - 1] |= 1 << 27;
                            borderChannels(v).forEach((source, channel) => {
                                queries[queries.length - 1] |= (source & 1) << (12 + channel) | (source >> 1) << (20 + channel);
                            });
                        }
                        if (t?.rgba32Samples) queries[queries.length - 1] |= 0x80000000;
                    }
                }
            }
            const rangeKey = [...ranges].sort().flatMap(([key, { size, region, relative, type }]) => [key, size, region, relative, type]).join(",");
            const imageLayout = p.atomicImages?.length ? this.atomicImageLayout(p.atomicImages, point) : null;
            const formats = p.storageImages && p.deferredSources.map(source => {
                const substitutions = new Map();
                for (const [set, binding, offset, declared] of source.storageImages || []) {
                    const descriptor = this.state.groups[point].get(set)?.descriptors.get(binding * 1024);
                    const view = descriptor && this.objects.get(descriptor.rid);
                    if (!view) continue;
                    // Specialize loads and stores to the logical view before
                    // lowering packed storage to its WebGPU carrier.
                    const actual = storageImageFormats[this.format(view.vkformat)?.gpu];
                    if (!actual || (actual >= 30) !== (declared >= 30) || (actual >= 21) !== (declared >= 21)) continue;
                    if (substitutions.has(offset) && substitutions.get(offset) !== actual)
                        throw new Error("shared storage image type has conflicting view formats");
                    substitutions.set(offset, actual);
                }
                return [...substitutions].filter(([offset, actual]) => source.storageImages.some(r => r[2] === offset && r[3] !== actual));
            });
            const key = (formats ? JSON.stringify(formats) : "") + ":" + queries.join(",") + ":" + pairs.join(",") + ":" + texels.join(",") + ":" + rangeKey + ":" + (imageLayout?.slots.join(",") || "");
            const variants = p.nullVariants ??= new Map();
            let q = variants.get(key);
            if (!q) {
                if (p.serialLimit) throw new Error("null resources in serial compute");
                const sources = p.deferredSources || p.stageSources.map(s => s.shader);
                if (pairs.length || p.texelBuffers || imageLayout || p.queryImages || queryBorder) await this.loadNaga();
                let atomicVertex = false;
                const stages = sources.map((source, i) => {
                    let shader = source;
                    if (formats?.[i]?.length) {
                        const spirv = source.spirv.slice();
                        const words = new Uint32Array(spirv.buffer, spirv.byteOffset, spirv.length >>> 2);
                        for (const [offset, value] of formats[i]) words[offset] = value;
                        shader = { spirv, translations: new Map() };
                    }
                    if (pairs.length) shader = this.specializeResourceShader(shader, pairs, 2, this.naga.vx_null_resources);
                    if (queryBorder || p.queryImages && requiresImageQuery(shader))
                        shader = this.specializeResourceShader(shader, queries, 14, this.naga.vx_image_queries);
                    if (p.texelBuffers && usesTexelBuffer(shader)) {
                        try {
                            shader = this.specializeResourceShader(shader, texels, 4, this.naga.vx_texel_buffers);
                        } catch (error) {
                            const bindings = [...this.state.groups[point]].flatMap(([group, contents]) =>
                                [...contents.descriptors].map(([key, d]) => [group, key, d.type, d.sampler]));
                            throw new Error(error.message + " stage=" + p.desc.stages[i].shader + " bindings=" + JSON.stringify(bindings.slice(0, 12)));
                        }
                    }
                    if (imageLayout) {
                        const lowered = this.specializeResourceShader(shader, imageLayout.slots, 9, this.naga.vx_storage_image_atomics);
                        if (p.desc.stages[i].stage === 1) atomicVertex = lowered !== shader;
                        shader = lowered;
                    }
                    return shader;
                });
                if (!point && p.desc.experimental_helper_query && stages.some((shader, i) => shader !== sources[i]))
                    throw new Error("helper query does not implement descriptor-dependent shader translation");
                if (!point && stages.some((shader, i) => shader !== sources[i] && p.desc.stages[i].stage !== 16) &&
                    (p.desc.experimental_large_points && p.desc.topology === 0 && p.desc.stages.some((stage, i) =>
                        stage.stage === 1 && !unitPointSize(stages[i]) || stage.stage === 16 && spirvBuiltin(stages[i], 16)) ||
                     p.desc.polygon || p.desc.stages.some((stage, i) => stage.stage === 8 ||
                        stage.stage === 1 && usesCullDistance(sources[i]))))
                    throw new Error("primitive expansion does not implement descriptor-dependent pre-raster shader translation");
                q = p.gpu && !packAliases && stages.every((shader, i) => shader === sources[i]) ? p :
                    await this.createPipeline(null, p.desc, stages, ranges, packAliases, atomicVertex);
                if (!q.gpu) throw new Error("resource pipeline: " + q.error);
                // This is a performance cache. Eviction does not discard guest state.
                if (variants.size >= 32) variants.delete(variants.keys().next().value);
                variants.set(key, q);
            }
            const field = point ? "compute" : "graphics";
            this.state[field] = q;
            if (!point) this.state.pipelineApplied = false;
            const previousAtomicImages = this.atomicImageBuffers;
            const previousMirrors = this.storageMirrorViews;
            try {
                const bindings = [...this.storageMirrorBindings(q, point)];
                if (!imageLayout && !bindings.length) return await run();
                if (!point && !this.pass) return;
                if (!point && !this.canSplitDescriptorPass())
                    throw new Error("cannot stage storage images in the current render pass");
                const query = this.endDescriptorPass();
                if (imageLayout) {
                    this.copyAtomicImages(imageLayout, false);
                    this.atomicImageBuffers = new Map(imageLayout.views.map(v => [v.rid, v.arena.buffer]));
                }
                const mirrors = bindings.length ? this.storageMirrors(bindings) : null;
                if (mirrors) this.storageMirrorViews = mirrors.views;
                const publish = () => {
                    if (imageLayout) this.copyAtomicImages(imageLayout, true);
                    if (mirrors) for (const copy of mirrors.publish) copy();
                };
                if (!point) {
                    this.resumeDescriptorPass(query);
                    // Ordered draws can submit several command buffers while
                    // these mirrors and image atomic bindings are still live.
                    try { return await this.withDrawScratch(run); }
                    finally {
                        const continuation = this.endDescriptorPass();
                        publish();
                        this.resumeDescriptorPass(continuation);
                    }
                }
                if (run()) {
                    this.endPasses();
                    publish();
                }
            }
            finally {
                if (imageLayout) this.atomicImageBuffers = previousAtomicImages;
                this.storageMirrorViews = previousMirrors;
                this.state[field] = p;
                if (!point) this.state.pipelineApplied = false;
            }
        }

        logicalDescriptor(point, key) {
            return this.state.groups[point].get(key >>> 16)?.descriptors.get(descriptorKey(key & 0xffff));
        }

        boundDescriptor(p, point, group, binding) {
            const mapping = this.descriptorMappings.get(p.groups);
            const key = group << 16 | binding;
            const descriptors = this.capturedDescriptors.get(p.groups);
            binding = descriptors?.logical?.get(key) ?? binding;
            if (descriptors?.bindings) {
                const descriptor = descriptorKey(binding);
                const guest = descriptors.bindings.get(group << 16 | Math.floor(descriptor / 1024));
                if (guest === undefined) return undefined;
                return this.state.groups[point].get(guest >>> 16)?.descriptors.get((guest & 0xffff) * 1024 + descriptor % 1024);
            }
            const logical = mapping ? mapping.hostToLogical.get(key) : (descriptors?.sets?.[group] ?? group) << 16 | binding;
            return logical === undefined ? undefined : this.logicalDescriptor(point, logical);
        }

        needsDescriptorBank(p, point) {
            const views = new Map();
            for (const [group, bindings] of p.groups) {
                for (const [binding, kind] of bindings) {
                    if (kind !== "uniform" && kind !== "storage" && kind !== "storage-rw") continue;
                    if (!point && kind !== "storage-rw" && p.vertexReadBindings?.has(group << 16 | binding)) continue;
                    const d = this.boundDescriptor(p, point, group, binding);
                    if (!d || d.type < 4 || d.type > 9) continue;
                    if (point && p.byteAddressedStorage && d.size % 4) return true;
                    if (point && (d.type === 7 || d.type === 9) &&
                        d.size < this.bindingSizes.get(p.groups)?.get(group << 16 | binding)) return true;
                    const buffer = this.memory(d.rid)?.buffer;
                    if (!buffer) continue;
                    const write = kind === "storage-rw", end = d.offset + d.size;
                    if (!views.has(buffer)) views.set(buffer, []);
                    const ranges = views.get(buffer);
                    if (ranges.some(range => (write || range.write) && d.offset < range.end && range.offset < end)) return true;
                    ranges.push({ offset: d.offset, end, write });
                }
            }
            return false;
        }

        canSplitDescriptorPass() {
            const d = this.passDesc;
            if (d.split_attachments) return true;
            if (this.activeQuery >= 0 || this.preciseOcclusion?.query) return false;
            return !d.colors.some(c => c && (c.store === 1 || c.resolve)) &&
                !(d.depth && (d.depth.store === 1 || d.depth.stencil_store === 1 || d.depth.resolve));
        }

        endDescriptorPass() {
            const query = this.pass ? this.activeQuery : -1;
            if (query >= 0) this.finishNativeQuerySegment();
            else this.endPasses();
            return query;
        }

        resumeDescriptorPass(query) {
            this.resumePass(true);
            this.beginNativeQuery(query);
        }

        beginNativeQuery(query) {
            if (query >= 0) {
                this.pass.beginOcclusionQuery(query);
                this.activeQuery = query;
            }
        }

        /** Populate the descriptor bank in encoder order for this draw or dispatch. */
        prepareDescriptorBank(p, point, readsIndexBuffer = false) {
            const mapping = this.descriptorMappings.get(p.groups);
            if (!mapping) return true;
            const reject = reason => {
                this.warn("descriptor-bank:" + reason, "descriptor mapping: " + reason);
                return false;
            };
            const writes = new Map(), directReads = new Map();
            for (const [group, slots] of p.groups) {
                for (const [binding, kind] of slots) {
                    const d = this.boundDescriptor(p, point, group, binding);
                    const m = d && this.memory(d.rid);
                    if (!m) continue;
                    if (!point && (kind === "storage" || kind === "uniform") && p.vertexReadBindings?.has(group << 16 | binding)) continue;
                    const accesses = kind === "storage-rw" ? writes : kind === "uniform" || kind === "storage" ? directReads : null;
                    if (!accesses) continue;
                    if (!accesses.has(m.buffer)) accesses.set(m.buffer, []);
                    accesses.get(m.buffer).push([d.offset, d.offset + d.size]);
                }
            }
            for (const [buffer, ranges] of writes) {
                ranges.sort(([a], [b]) => a - b);
                if (ranges.some(([offset], i) => i > 0 && offset < ranges[i - 1][1]))
                    return reject("overlapping writable storage ranges");
                const reads = directReads.get(buffer);
                if (reads?.some(([a, b]) => ranges.some(([start, end]) => a < end && start < b)))
                    return reject("a direct read-only binding overlaps writable storage");
            }
            if (!mapping.size) return true;
            if (this.pass && !this.canSplitDescriptorPass())
                return reject("the current render pass cannot be suspended to populate the descriptor bank");
            const copies = [], packedReads = new Map();
            const banks = mapping.vertexBank ? [mapping, mapping.vertexBank] : [mapping];
            for (const bank of banks) {
                for (const member of bank.members) {
                    if (member.push) {
                        copies.push({ bank, member });
                        continue;
                    }
                    const d = this.logicalDescriptor(point, member.key);
                    const m = d && this.memory(d.rid);
                    const storage = !member.uniform;
                    const staticType = storage ? 7 : 6;
                    const write = member.kind === "storage-rw";
                    const validType = member.descriptorType === undefined ? d?.type === staticType || d?.type === staticType + 2 :
                        d?.type === member.descriptorType;
                    const texel = d?.type === 4;
                    const range = texel && !member.runtime ? align(d.size, 4) : d?.size;
                    if (!m || !validType ||
                        d.offset % 4 || member.size % 4 ||
                        (member.boundSize || member.size) > range || member.runtime && (member.boundSize || member.size) !== d.size)
                        return reject("invalid packed buffer range");
                    const offset = d.offset + (member.sourceShift || 0), end = offset + member.size;
                    const logicalSize = member.logicalSize || (texel ? Math.min(d.size, member.size) : member.size);
                    if (offset < 0 || offset + logicalSize > m.size || end > m.buffer.size)
                        return reject("invalid packed buffer range");
                    const overlaps = ranges => ranges?.some(([first, last]) => offset < last && first < end);
                    const overlapsInput = input => input && this.memory(input.memory)?.buffer === m.buffer &&
                        input.offset < end && offset < input.offset + input.size;
                    if (!point && write && (p.desc.buffers.some(({ binding }) => overlapsInput(this.state.vertex[binding])) ||
                        readsIndexBuffer && overlapsInput(this.state.index)))
                        return reject("a packed write overlaps a vertex or index range");
                    const overlapsWrite = overlaps(writes.get(m.buffer));
                    if (!write && overlapsWrite && !(bank === mapping.vertexBank && p.snapshotVertexReads))
                        return reject(storage ? "a packed read-only buffer overlaps writable storage" : "a packed uniform overlaps writable storage");
                    if (write && (overlapsWrite || overlaps(directReads.get(m.buffer)) || overlaps(packedReads.get(m.buffer))))
                        return reject("overlapping descriptor bank ranges with writes");
                    const accesses = write ? writes : packedReads;
                    if (!accesses.has(m.buffer)) accesses.set(m.buffer, []);
                    accesses.get(m.buffer).push([offset, end]);
                    copies.push({ bank, member, source: m.buffer, offset });
                }
            }
            const resume = !!this.pass;
            const query = this.endDescriptorPass();
            const encoder = this.encoder();
            for (const bank of banks) {
                const usage = bank.uniformBank ? BUFFER.UNIFORM : BUFFER.STORAGE;
                bank.buffer = this.scratch(bank.size, usage | BUFFER.COPY_DST | (bank.writable ? BUFFER.COPY_SRC : 0));
            }
            for (const { bank, member, source, offset } of copies) {
                const input = source || this.staging(this.pushBytes(p).subarray(0, member.size));
                encoder.copyBufferToBuffer(input, offset || 0, bank.buffer, member.offset, member.size);
            }
            if (mapping.writable) mapping.writebacks = copies.filter(({ member }) => member.kind === "storage-rw");
            if (resume) this.resumeDescriptorPass(query);
            return true;
        }

        writeDescriptorBank(mapping) {
            if (!mapping?.writable) return;
            const resume = !!this.pass;
            const query = this.endDescriptorPass();
            const encoder = this.encoder();
            for (const { member, source, offset } of mapping.writebacks)
                encoder.copyBufferToBuffer(mapping.buffer, member.offset, source, offset, member.size);
            if (resume) this.resumeDescriptorPass(query);
        }

        /** The buffers a compute pipeline's bind groups bind as writable storage */
        writableBuffers(p, point = 1) {
            const writable = new Set();
            for (const [group, used] of p.groups) {
                for (const [binding, kind] of used) {
                    const d = kind === "storage-rw" && this.boundDescriptor(p, point, group, binding);
                    const m = d && this.memory(d.rid);
                    if (m) writable.add(m.buffer);
                }
            }
            return writable;
        }

        /**
         * the bind group of a pipeline's group from what is bound there;
         * `writable`: buffers a dispatch writes, whose other bindings in it
         * become copies (WebGPU allows no other use of a buffer a dispatch
         * writes; Vulkan's bindings of one memory's other ranges may)
         */
        bindGroup(p, point, group, writable, helperScratch, bufferShadows) {
            const used = p.groups.get(group);
            if (!used) return null;
            const isPush = group === p.push;
            const mapping = this.descriptorMappings.get(p.groups);
            const descriptors = this.capturedDescriptors.get(p.groups);
            const contents = this.state.groups[point].get(descriptors?.sets?.[group] ?? group);
            const sizes = this.bindingSizes.get(p.groups);
            const aliased = writable && [...used].some(([binding, kind]) => {
                const d = (kind === "uniform" || kind === "storage") && this.boundDescriptor(p, point, group, binding);
                const m = d && this.memory(d.rid);
                return m && writable.has(m.buffer);
            });
            // WebGPU requires the entire typed uniform binding. A compute
            // dispatch can copy a short Vulkan range into a zeroed block.
            // Refresh it each time because the source may have GPU writes.
            const robustBuffers = p.desc?.robust_fixed_buffers;
            const isUniform = (kind, d) => kind === "uniform" ||
                robustBuffers && kind === "storage" && (d?.type === 6 || d?.type === 8);
            const shortUniform = (point === 1 || robustBuffers && !this.pass) && !p.serialLimit && [...used].some(([binding, kind]) => {
                const least = sizes?.get(group << 16 | binding) || 0;
                const d = this.boundDescriptor(p, point, group, binding);
                return d && isUniform(kind, d) && d.size < least;
            });
            const key = (mapping || descriptors?.bindings ? this.state.groupVersion : contents ? contents.version : 0) +
                (isPush ? ":" + this.state.pushOffset : "") + ":" + (this.swizzleEpoch || 0);
            let bg = p.bindGroups.get(group);
            const useHelperScratch = helperScratch && isPush && used.has(HELPER_QUERY_BINDING);
            const substituted = !!p.banks || shortUniform || !!this.substitutes || !!(mapping && isPush && mapping.size) ||
                useHelperScratch || !!bufferShadows || !!this.atomicImageBuffers || !!this.storageMirrorViews;
            if (bg && bg.key === key && !aliased && !substituted) return bg.group;
            const entries = [];
            for (const [binding, kind] of used) {
                const packed = p.banks?.find(b => b.group === group && b.binding === binding);
                if (packed) {
                    entries.push({ binding, resource: { buffer: this.capturedUniformBuffer(p, packed) } });
                    continue;
                }
                const shadow = bufferShadows?.get(group << 16 | binding);
                if (shadow) {
                    entries.push({ binding, resource: { buffer: shadow } });
                    continue;
                }
                if (useHelperScratch && binding === HELPER_QUERY_BINDING) {
                    entries.push({ binding, resource: { buffer: helperScratch } });
                    continue;
                }
                const bank = isPush && (binding === mapping?.vertexBank?.binding ? mapping.vertexBank :
                    binding === PUSH_BINDING ? mapping : null);
                if (bank || isPush && binding === PUSH_BINDING) {
                    const resource = bank ? { buffer: bank.buffer, size: bank.size } :
                        { buffer: this.pushBuffer, offset: this.state.pushOffset, size: 256 };
                    entries.push({ binding, resource });
                    continue;
                }
                const d = this.boundDescriptor(p, point, group, binding);
                if (!d) { this.warn("unbound" + group + ":" + binding, "group " + group + " binding " + binding + " has nothing bound"); return null; }
                if (samplerBinding(binding) || kind === "sampler" || kind === "sampler-comparison") {
                    const s = this.objects.get(samplerBinding(binding) ? d.sampler : d.sampler || d.rid);
                    if (!s || !s.sampler) return null;
                    const sampler = kind === "sampler" && s.depthRead ?
                        (s.nonComparison ??= this.device.createSampler(s.depthRead)) : s.sampler;
                    entries.push({ binding, resource: sampler });
                    continue;
                }
                if (kind === "uniform" || kind === "storage" || kind === "storage-rw") {
                    const atomicImage = d.type === 3 && this.atomicImageBuffers?.get(d.rid);
                    if (atomicImage) {
                        entries.push({ binding, resource: { buffer: atomicImage } });
                        continue;
                    }
                    const m = this.memory(d.rid);
                    if (!m) return null;
                    const range = d.type === 4 || !robustBuffers && isUniform(kind, d) ? align(d.size, 4) : robustBuffers ? align(d.size, isUniform(kind, d) ? 16 : 4) :
                        p.padStorage && kind !== "uniform" ? align(d.size, 4) : d.size;
                    let size = Math.min(range, m.buffer.size - d.offset);
                    // (a range smaller than the shader's block, as std140's padding at its end may leave it:
                    // Vulkan reads what the shader reads, WebGPU wants the whole block; the memory after it)
                    const least = sizes && sizes.get(group << 16 | binding) || 0;
                    if (shortUniform && isUniform(kind, d) && size >= 0 && size < least && size % 4 === 0 && d.offset % 4 === 0) {
                        const buffer = this.scratch(least, (kind === "uniform" ? BUFFER.UNIFORM : BUFFER.STORAGE) | BUFFER.COPY_DST);
                        if (size) this.encoder().copyBufferToBuffer(m.buffer, d.offset, buffer, 0, size);
                        entries.push({ binding, resource: { buffer, size: least } });
                        continue;
                    }
                    if (size < least) {
                        if (m.buffer.size - d.offset >= least) size = least;
                        else this.warn("binding-size", "a buffer bound smaller than the shader's block, at the end of its memory (not done)");
                    }
                    if (aliased && kind !== "storage-rw" && writable.has(m.buffer)) {
                        // (what it binds as it is before the dispatch)
                        const copy = this.scratch(size, BUFFER.COPY_DST | BUFFER.UNIFORM | BUFFER.STORAGE);
                        this.encoder().copyBufferToBuffer(m.buffer, d.offset, copy, 0, align(size, 4));
                        entries.push({ binding, resource: { buffer: copy, offset: 0, size } });
                        continue;
                    }
                    entries.push({ binding, resource: { buffer: m.buffer, offset: d.offset, size } });
                    continue;
                }
                const v = this.objects.get(d.rid);
                if (!v || v.kind !== "view") return null;
                const mirror = kind === "storage-texture" && this.storageMirrorViews?.get(v);
                if (mirror) {
                    entries.push({ binding, resource: mirror });
                    continue;
                }
                const copy = this.substitutes && this.substitutes.get(v);
                if (kind === "storage-texture") this.touch(v.texture.texture);
                const mode = copyMode(v, kind), swizzled = mode && v[mode] ? v[mode].view : null;
                // (a texture of the render pass this binds into, not copied: WebGPU would drop the batch)
                if (point === 0 && this.pass && !copy && !swizzled && this.attachmentConflict(v)) {
                    this.warn("feedback:" + group + ":" + binding + ":" + kind, "a draw samples a texture of its own pass, not copied (group " + group +
                        " binding " + binding + " " + kind + ", " + v.f.gpu + " " + v.texture.width + "x" + v.texture.height + ")");
                }
                let view = swizzled || v.view;
                const viewIndex = this.passDesc?.view_index;
                if (d.type === 10 && (viewIndex !== undefined || v.dimension === "2d-array") && !copy && !swizzled && !v.texture.rgba32Samples) {
                    // An input attachment in a multiview shader reads the subpass's current view layer.
                    const layer = v.baseLayer + (viewIndex || 0);
                    const texture = v.texture.layerTextures?.[layer] || v.texture.texture;
                    view = this.view(texture, { ...v.descriptor, dimension: "2d", arrayLayerCount: 1,
                        baseArrayLayer: v.texture.layerTextures ? 0 : layer });
                }
                entries.push({ binding, resource: copy || (kind === "storage-texture" ? this.singleMip(v) : /-faces$/.test(kind) ? this.facesView(v, swizzled && v[mode]) : view) });
            }
            const created = this.device.createBindGroup({ layout: p.gpu.getBindGroupLayout(group), entries });
            if (!aliased && !substituted) p.bindGroups.set(group, { key, group: created });
            return created;
        }

        /** Preserve disjoint read ranges of writable buffers and short uniform blocks. */
        graphicsBufferShadows(p, vertex, index, indirect) {
            if (!this.pass || !p?.gpu) return null;
            const sizes = this.bindingSizes.get(p.groups);
            if (!sizes) return null;
            const writes = new Map(), uses = new Map();
            for (const [group, bindings] of p.groups) {
                for (const [binding, kind] of bindings) {
                    if (kind !== "storage-rw") continue;
                    const d = this.boundDescriptor(p, 0, group, binding);
                    const memory = d && this.memory(d.rid);
                    if (!memory) continue;
                    uses.set(memory.buffer, true);
                    if (!writes.has(memory.buffer)) writes.set(memory.buffer, []);
                    const ranges = writes.get(memory.buffer);
                    const end = d.offset + d.size;
                    if (ranges.some(([first, last]) => d.offset < last && first < end))
                        throw new Error("overlapping writable graphics descriptors require a shared binding");
                    ranges.push([d.offset, end]);
                }
            }
            const copies = [];
            for (const [group, bindings] of p.groups) {
                for (const [binding, kind] of bindings) {
                    const key = group << 16 | binding, least = sizes.get(key) || 0;
                    if (kind !== "uniform" && kind !== "storage") continue;
                    const d = this.boundDescriptor(p, 0, group, binding);
                    const memory = d && this.memory(d.rid);
                    if (!memory) continue;
                    const ranges = writes.get(memory.buffer);
                    const uniform = d.type === 6 || d.type === 8;
                    const range = d.type === 4 || !p.desc.robust_fixed_buffers && uniform ? align(d.size, 4) : p.desc.robust_fixed_buffers ? align(d.size, uniform ? 16 : 4) : d.size;
                    const size = Math.min(range, memory.buffer.size - d.offset);
                    if (!ranges && !((uniform || p.desc.robust_fixed_buffers) && size < least)) {
                        uses.set(memory.buffer, false);
                        continue;
                    }
                    if (size < 0 || size % 4 || d.offset % 4)
                        throw new Error("graphics buffer shadow range is not word aligned");
                    if (!p.vertexReadBindings?.has(key) && ranges?.some(([first, last]) => d.offset < last && first < d.offset + size))
                        throw new Error("overlapping graphics reads and writes require a shared binding");
                    copies.push({ key, kind, bytes: Math.max(size, least), size, memory, offset: d.offset });
                }
            }
            // WebGPU validates buffer usage over the entire render pass.
            // Vulkan allows a later draw to bind the same allocation read-only
            // after a writable binding, even for disjoint ranges.
            const read = buffer => {
                if (buffer && !uses.has(buffer)) uses.set(buffer, false);
            };
            if (vertex) for (const { binding } of p.desc.buffers || []) {
                const v = vertex[binding];
                if (v) read(this.memory(v.memory)?.buffer);
            }
            if (index) read(index.buffer || this.memory(index.memory)?.buffer);
            if (indirect) read(this.memory(indirect)?.buffer);
            const previous = this.passBufferUses ??= new Map();
            const conflict = [...uses].some(([buffer, write]) =>
                previous.has(buffer) && previous.get(buffer) !== write);
            if (!copies.length && !conflict) {
                for (const [buffer, write] of uses) previous.set(buffer, write);
                return null;
            }
            if (!this.canSplitDescriptorPass())
                throw new Error("cannot split the render pass for graphics buffer bindings");
            const query = this.endDescriptorPass();
            const encoder = this.encoder(), shadows = new Map();
            for (const { key, kind, bytes, size, memory, offset } of copies) {
                const buffer = this.scratch(bytes, (kind === "uniform" ? BUFFER.UNIFORM : BUFFER.STORAGE) | BUFFER.COPY_DST);
                if (size) encoder.copyBufferToBuffer(memory.buffer, offset, buffer, 0, size);
                shadows.set(key, buffer);
            }
            this.resumeDescriptorPass(query);
            this.passBufferUses = uses;
            return shadows;
        }

        /** A cube view's faces as a 2D array (integer cubes, which vx_naga's cubes.rs loads from) */
        facesView(v, copy) {
            // Swizzle and reinterpretation copies already start at the
            // selected mip and layer and may use a wider texel format.
            if (copy) return copy.faces ??= copy.texture.createView({ dimension: "2d-array" });
            if (v.dimension !== "cube" && v.dimension !== "cube-array") return v.view;
            // A stencil8 view of a combined texture must keep stencil-only.
            if (!v.faces) v.faces = v.texture.texture.createView({ format: v.descriptor.format, aspect: v.descriptor.aspect,
                dimension: "2d-array", baseMipLevel: v.baseMip, mipLevelCount: v.mips,
                baseArrayLayer: v.baseLayer, arrayLayerCount: v.layers });
            return v.faces;
        }

        singleMip(v) {
            const dimension = /^cube/.test(v.dimension) ? "2d-array" : v.dimension;
            if (v.mips === 1 && dimension === v.dimension) return v.view;
            if (!v.storage) v.storage = v.texture.texture.createView({ format: v.f.gpu, dimension, baseMipLevel: v.baseMip, mipLevelCount: 1,
                baseArrayLayer: v.baseLayer, arrayLayerCount: v.layers });
            return v.storage;
        }

        /**
         * A render pipeline whose vertex shader is another translation
         * (`flags`, TRANSLATE): for draws with a viewport of a negative height
         * (Vulkan flips y with it, ANGLE draws GL's frames so; WebGPU's
         * viewports cannot, so the vertex stage keeps Vulkan's clip space
         * instead of flipping into WebGPU's), and for a viewport whose depths
         * are reversed (z made w - z, the viewport's depths swapped). Made at
         * the first such draw; its own (automatic) layout, so its own bind
         * groups: WebGPU does not let another pipeline use an automatic
         * layout's bind group layouts.
         */
        vertexVariant(p, flags) {
            if (p.geometry) return this.variant(p, "geometry-position:" + flags, d => ({ ...d,
                vertex: { ...d.vertex, ...this.geometryVertex(p.geometry, flags) } }));
            p.vertexVariants = p.vertexVariants || new Map();
            if (p.vertexVariants.has(flags)) return p.vertexVariants.get(flags);
            let v = null;
            try {
                const t = this.pipelineTranslation(p, p.vertexSource.shader, p.vertexSource.stage, flags);
                if (t.error) throw new Error("shader: " + t.error);
                const st = this.stageState(t, p.vertexSource.stage);
                const descriptor = Object.assign({}, p.descriptor, {
                    vertex: Object.assign({}, p.descriptor.vertex, { module: st.module, entryPoint: st.entryPoint, constants: st.constants }),
                });
                v = { kind: "pipeline", desc: p.desc, groups: p.groups, push: p.push, gpu: this.device.createRenderPipeline(this.fixedDepthBias(descriptor)), bindGroups: new Map(),
                    error: null, descriptor };
            } catch (error) {
                this.warn("vertex-variant:" + flags + ":" + error.message, "a pipeline's variant for flipped or reversed viewports failed: " + error.message);
            }
            p.vertexVariants.set(flags, v);
            return v;
        }

        /** Bound sampler state used when specializing sampling instructions. */
        samplerWraps(p, point) {
            const wraps = [];
            const compact = this.capturedDescriptors.has(p.groups);
            const descriptor = key => compact ? this.boundDescriptor(p, point, key >>> 16, key & 0xffff) : this.logicalDescriptor(point, key);
            const border = (key, sampler, descriptor) => {
                wraps.push([key, sampler.wrap]);
                const view = descriptor && this.objects.get(descriptor.rid);
                const one = 0x3f800000;
                const values = [0, one, sampler.border >= 4 ? one : 0, sampler.border >= 2 ? one : 0];
                borderChannels(view).forEach((source, channel) => {
                    wraps.push([(key | BORDER_COLOR | channel << 24) >>> 0, values[source]]);
                });
            };
            for (const key of p.intsamples || []) {
                const d = descriptor(key);
                const s = d && this.objects.get(d.sampler || d.rid);
                if (s?.kind !== "sampler") continue;
                if (s.unnormalized) wraps.push([key | UNNORMALIZED_SAMPLER, 1]);
                if (s.border !== undefined) border(key, s, d);
                else if (s.mirrorClamp || [0, 4, 8].some(shift => (s.wrap >> shift & 15) < 2)) wraps.push([key, s.wrap]);
                const [min, max] = s.lodQuery;
                if (f32(min) > 0 || f32(max) < 32)
                    wraps.push([key | INTEGER_MIN_LOD, min], [key | INTEGER_MAX_LOD, max]);
                // Integer 2D loads lower in SPIR-V. Cube sampling retains
                // its sampler until the later Naga LOD pass.
                if (s.lodBias) wraps.push([key | INTEGER_BIAS, s.lodBias], [key | LOD_BIAS_SAMPLER, s.lodBias]);
            }
            for (const key of p.mirrorSamplers || []) {
                const d = descriptor(key);
                const s = d && this.objects.get(d.sampler || d.rid);
                if (s?.mirrorClamp && [0, 4, 8].some(shift => (s.wrap >> shift & 15) === 4))
                    wraps.push([key | MIRROR_SAMPLER, s.wrap]);
            }
            const mapping = this.descriptorMappings.get(p.groups);
            for (const [group, bindings] of p.groups) {
                for (const [binding, kind] of bindings) {
                    if (kind !== "sampler") continue;
                    const d = this.boundDescriptor(p, point, group, binding);
                    const s = d && this.objects.get(d.sampler || d.rid);
                    if (!s?.unnormalized && s?.border === undefined && s?.lodBias === undefined) continue;
                    const host = group << 16 | binding;
                    const key = mapping ? mapping.hostToLogical.get(host) : host;
                    if (key === undefined) continue;
                    if (s.unnormalized) wraps.push([key | UNNORMALIZED_SAMPLER, 1]);
                    if (s.lodBias !== undefined) wraps.push([key | LOD_BIAS_SAMPLER, s.lodBias]);
                    if (s.border !== undefined) border(key, s, d);
                }
            }
            return wraps;
        }

        /**
         * A render pipeline whose stages are translated again with its
         * sampler address modes (`wraps`, samplerWraps) and the vertex shader's
         * `flags` (vertexVariant's): made at the first draw with them, its own
         * bind groups (an automatic layout)
         */
        wrapVariant(p, flags, wraps) {
            p.wrapVariants = p.wrapVariants || new Map();
            const key = flags + ":" + wraps.flat().join(",");
            if (p.wrapVariants.has(key)) return p.wrapVariants.get(key);
            let v = null;
            try {
                const descriptor = Object.assign({}, p.descriptor);
                for (const { shader, stage, flags: own } of p.stageSources) {
                    // The capture already applied its sampler state. Keep
                    // the record reader as the raster vertex shader.
                    if (stage.stage === 1 && p.geometry?.stageOrdering) continue;
                    const t = this.pipelineTranslation(p, shader, stage, own | (stage.stage === 1 ? flags : 0), wraps);
                    if (t.error) throw new Error("shader: " + t.error);
                    const st = this.stageState(t, stage);
                    const replaced = { module: st.module, entryPoint: st.entryPoint, constants: st.constants };
                    if (stage.stage === 1) descriptor.vertex = Object.assign({}, p.descriptor.vertex, replaced);
                    else if (stage.stage === 16 && p.descriptor.fragment && !p.desc.discard) descriptor.fragment = Object.assign({}, p.descriptor.fragment, replaced);
                }
                v = { kind: "pipeline", desc: p.desc, groups: p.groups, push: p.push, gpu: this.device.createRenderPipeline(this.fixedDepthBias(descriptor)), bindGroups: new Map(),
                    error: null, descriptor };
            } catch (error) {
                this.warn("wrap-variant:" + error.message, "a pipeline's variant for its sampler address modes failed: " + error.message);
            }
            p.wrapVariants.set(key, v);
            return v;
        }

        /** wrapVariant's for a compute pipeline */
        wrapComputeVariant(p, wraps, base) {
            p.wrapVariants = p.wrapVariants || new Map();
            const key = wraps.flat().join(",") + ":" + (base ? base.join(",") : "");
            if (p.wrapVariants.has(key)) return p.wrapVariants.get(key);
            let v = null;
            try {
                const { shader, stage, flags } = p.serialLimit ? p.replaySource : p.stageSources[0];
                const source = base ? dispatchBaseShader(shader, base, p.workgroup) : shader;
                const t = p.serialLimit ? this.translateNow(source, p.push, flags) :
                    this.pipelineTranslation(p, source, stage, flags, wraps);
                if (t.error) throw new Error("shader: " + t.error);
                const st = p.serialLimit ? { module: t.module, entryPoint: p.replaySource.entryPoint } : this.stageState(t, stage);
                v = { ...p, bindGroups: new Map(), aliasVariants: undefined,
                    gpu: this.device.createComputePipeline({ layout: "auto", compute: { module: st.module, entryPoint: st.entryPoint, constants: st.constants } }) };
                if (p.serialLimit) v.replaySource = { ...p.replaySource, shader: source };
            } catch (error) {
                this.warn("wrap-variant:" + error.message, "a pipeline's variant for its sampler address modes failed: " + error.message);
            }
            if (p.wrapVariants.size >= 64) p.wrapVariants.delete(p.wrapVariants.keys().next().value);
            p.wrapVariants.set(key, v);
            return v;
        }

        /**
         * A render pipeline with other stencil masks: the dynamic ones
         * (VK_DYNAMIC_STATE_STENCIL_COMPARE_MASK, _WRITE_MASK) of a draw, as
         * WebGPU's are the pipeline's. Made at the first draw with them; its
         * own bind groups (an automatic layout, as vertexVariant's)
         */
        maskedPipeline(q, read, write) {
            const ds = q.descriptor.depthStencil;
            if ((ds.stencilReadMask & 0xFF) === read && (ds.stencilWriteMask & 0xFF) === write) return q;
            return this.variant(q, "masks:" + read + ":" + write,
                d => Object.assign(d, { depthStencil: Object.assign({}, ds, { stencilReadMask: read, stencilWriteMask: write }) }));
        }

        /**
         * A render pipeline's variant by `key`, its descriptor as `change`
         * makes it of a copy of the pipeline's: made at the first draw that
         * needs it, with its own bind groups (an automatic layout)
         */
        variant(q, key, change) {
            q.variants = q.variants || new Map();
            if (q.variants.has(key)) return q.variants.get(key);
            let v = null;
            try {
                const descriptor = change(Object.assign({}, q.descriptor));
                v = { kind: "pipeline", desc: q.desc, groups: q.groups, push: q.push, descriptor, gpu: this.device.createRenderPipeline(this.fixedDepthBias(descriptor)),
                    bindGroups: new Map(), error: null };
            } catch (error) {
                this.warn("variant:" + error.message, "a pipeline's variant (" + key + ") failed: " + error.message);
            }
            q.variants.set(key, v);
            return v;
        }

        /** WebGPU bakes these Vulkan dynamic states into the render pipeline. */
        rasterVariant(q, p, topology, cull, front, stencil) {
            const s = this.state, d = p.desc, z = d.depth;
            const dynamic = (state, fixed) => d.dynamic.includes(state) ? s.raster.get(state) ?? fixed : fixed;
            const primitive = Object.assign({}, q.descriptor.primitive, {
                topology: topology === 5 ? "triangle-list" : TOPOLOGY[topology],
                cullMode: cull === 1 ? "front" : cull === 2 ? "back" : "none",
                frontFace: front ? "cw" : "ccw",
            });
            if (!primitive.topology) {
                this.warn("topology" + topology, "topology " + topology + " is not done");
                primitive.topology = q.descriptor.primitive.topology;
            }
            let depthStencil = q.descriptor.depthStencil;
            if (depthStencil && z && !d.discard) {
                depthStencil = Object.assign({}, depthStencil);
                if (depthStencil.depthCompare !== undefined) {
                    const test = dynamic(DYNAMIC.DEPTH_TEST, z.test);
                    depthStencil.depthWriteEnabled = !!(test && dynamic(DYNAMIC.DEPTH_WRITE, z.write));
                    depthStencil.depthCompare = test ? COMPARE[dynamic(DYNAMIC.DEPTH_COMPARE, z.compare)] : "always";
                }
                if (depthStencil.stencilFront) {
                    const face = (fixed, i) => {
                        if (!stencil || !fixed) return {};
                        const ops = d.dynamic.includes(DYNAMIC.STENCIL_OP) && s.stencilOps[i];
                        return ops || { compare: COMPARE[fixed.compare], failOp: STENCIL_OP[fixed.fail],
                            depthFailOp: STENCIL_OP[fixed.depth_fail], passOp: STENCIL_OP[fixed.pass] };
                    };
                    depthStencil.stencilFront = face(z.front, 0);
                    depthStencil.stencilBack = p.geometry?.bresenhamLine ? depthStencil.stencilFront : face(z.back, 1);
                    depthStencil.stencilReadMask = stencil && z.front ? z.front.read_mask : 0xFFFFFFFF;
                    depthStencil.stencilWriteMask = stencil && z.front ? z.front.write_mask : 0;
                }
                if (topology >= 3 && dynamic(DYNAMIC.DEPTH_BIAS, !!d.depth_bias)) {
                    const fixed = d.depth_bias_values || d.depth_bias;
                    const [constant, clamp, slope] = d.dynamic.includes(3) && s.depthBias ||
                        [fixed?.constant || 0, fixed?.clamp || 0, fixed?.slope || 0];
                    Object.assign(depthStencil, { depthBias: depthBiasUnits(constant), depthBiasSlopeScale: slope, depthBiasClamp: clamp });
                } else {
                    delete depthStencil.depthBias;
                    delete depthStencil.depthBiasSlopeScale;
                    delete depthStencil.depthBiasClamp;
                }
            }
            const key = JSON.stringify([primitive, depthStencil]);
            if (key === JSON.stringify([q.descriptor.primitive, q.descriptor.depthStencil])) return q;
            return this.variant(q, key, desc => Object.assign(desc, { primitive, depthStencil }));
        }

        drawVertexLayout(p) {
            if (!p.desc.dynamic.includes(DYNAMIC.STRIDE)) return p.vertexLayout;
            const strides = p.desc.buffers.map(b => this.state.vertexStrides[b.binding] ?? b.stride);
            if (strides.every((stride, i) => stride === p.desc.buffers[i].stride)) return p.vertexLayout;
            const key = strides.join(",");
            p.dynamicVertexLayouts = p.dynamicVertexLayouts || new Map();
            if (!p.dynamicVertexLayouts.has(key)) {
                const buffers = p.desc.buffers.map((b, i) => Object.assign({}, b, { stride: strides[i] }));
                p.dynamicVertexLayouts.set(key, this.vertexLayout(Object.assign({}, p.desc, { buffers })));
            }
            return p.dynamicVertexLayouts.get(key);
        }

        /**
         * A pipeline's vertex input as WebGPU's buffers: Vulkan's bindings at
         * their slots (`buffers`, `native`), and packed (`packed`, `fields`,
         * `strides`: each attribute a field of slot 0 (bindings of stride 0),
         * 1 (per vertex) or 2 (per instance), which draws repack into, for
         * what WebGPU cannot take: more than 8 bindings (ANGLE gives each
         * attribute one), strides not in dwords or above 2048, attributes not
         * aligned to their size, buffers bound at offsets not in dwords)
         */
        vertexLayout(d) {
            const buffers = [], attributes = [];
            let native = true;
            for (const b of d.buffers) {
                if (b.divisor !== undefined && b.divisor !== 1) native = false;
                if (b.binding >= 8 || b.stride % 4 || b.stride > 2048) { native = false; continue; }
                // (slots of no binding: none, which WebGPU wants no buffer for)
                while (buffers.length <= b.binding) buffers.push(null);
                buffers[b.binding] = { arrayStride: b.stride, stepMode: b.rate ? "instance" : "vertex", attributes: [] };
            }
            for (const a of d.attributes) {
                const f = this.formats[a.format], b = d.buffers.find(x => x.binding === a.binding);
                if (!f || !f[2]) { this.warn("vertex-format" + a.format, "vertex format " + a.format + " is not done"); continue; }
                if (!b) continue;
                const bytes = vertexFormatBytes(f[2]);
                const scaledBits = f[5] || 0;
                if (scaledBits || a.offset % Math.min(4, bytes) || b.stride && a.offset + bytes > b.stride) native = false;
                attributes.push({ a, b, format: f[2], bytes, scaledBits, sourceBytes: scaledBits ? f[3] : bytes });
                if (buffers[a.binding]) buffers[a.binding].attributes.push({ format: f[2], offset: a.offset, shaderLocation: a.location });
            }
            const slots = [[], [], []], strides = [0, 0, 0], fields = [];
            for (const { a, b, format, bytes, scaledBits, sourceBytes } of attributes) {
                const slot = b.stride === 0 || b.divisor === 0 ? 0 : b.rate ? 2 : 1;
                slots[slot].push({ format, offset: strides[slot], shaderLocation: a.location });
                fields.push({ slot, offset: strides[slot], binding: a.binding, from: a.offset, stride: b.stride,
                    divisor: b.divisor ?? 1, bytes, scaledBits, sourceBytes });
                strides[slot] += align(bytes, 4);
            }
            const packed = slots.map((list, slot) => list.length ? { arrayStride: slot ? strides[slot] : 0, stepMode: slot === 2 ? "instance" : "vertex",
                attributes: list } : null);
            if (!native) this.stats.packedPipelines = (this.stats.packedPipelines || 0) + 1;
            return { native, buffers, packed, fields, strides };
        }

        /**
         * A draw's vertex input repacked into scratch buffers (vertexLayout's
         * `packed`), between two halves of its pass: { buffers (by slot),
         * variant (a pipeline of native input bound at an offset WebGPU
         * refuses: its packed variant) }, or null when the draw needs none.
         * The rows are a draw's vertices and instances from 0 (the shader's
         * vertex and instance indices are kept); for indexed and indirect
         * draws, as many as the bound buffers have (up to PACKED_ROWS)
         */
        packVertices(p, kind, b, layout) {
            const s = this.state;
            if (!layout || layout.native && !p.desc.robust_vertex_inputs &&
                !p.desc.buffers.some(x => s.vertex[x.binding] && s.vertex[x.binding].offset % 4)) return null;
            const bound = f => {
                const v = s.vertex[f.binding], m = v && this.memory(v.memory);
                return m ? { v, m, size: Math.min(v.size, m.buffer.size - v.offset) } : null;
            };
            const available = f => {
                const x = bound(f);
                if (!x || x.size < f.from + f.sourceBytes) return 0;
                return f.stride ? Math.floor((x.size - f.from - f.sourceBytes) / f.stride) + 1 : 1;
            };
            const rows = [1, kind === 0 ? b[2] + b[0] : 0, kind === 0 ? b[3] + b[1] : kind === 1 ? b[4] + b[1] : 0];
            const firstInstance = kind === 0 ? b[3] : kind === 1 ? b[4] : 0;
            const divided = layout.fields.some(f => f.divisor !== 1);
            if (divided && firstInstance) throw new Error("vertex attribute divisors require firstInstance = 0");
            const instanceCapacity = divided && layout.strides[2] ?
                Math.floor(this.device.limits.maxStorageBufferBindingSize / layout.strides[2]) : Infinity;
            for (const f of layout.fields) {
                if (f.slot === 1 && kind !== 0) rows[1] = Math.max(rows[1], available(f));
                if (f.slot === 2 && kind === 2)
                    rows[2] = Math.max(rows[2], Math.min(instanceCapacity, available(f) * f.divisor));
            }
            if (rows[2] > instanceCapacity) throw new Error("divided instance input exceeds the WebGPU storage range");
            if (rows[1] > PACKED_ROWS) { this.warn("packed-rows", "a draw's vertices repacked: the first " + PACKED_ROWS + " only"); rows[1] = PACKED_ROWS; }
            // (a slot of the pipeline's always gets a buffer, of one row at least: WebGPU wants each set)
            const buffers = layout.packed.map((l, slot) => l ?
                this.scratch(Math.max(1, rows[slot]) * (layout.strides[slot] || 4), BUFFER.VERTEX | BUFFER.STORAGE | BUFFER.COPY_DST) : null);
            const resume = !!this.pass;
            this.endPass();
            for (const f of layout.fields) {
                const divisor = f.divisor || 1;
                const x = bound(f), dst = buffers[f.slot], n = Math.min(rows[f.slot], available(f) * divisor);
                if (!x || !dst || !n) continue;
                const from = f.stride || f.sourceBytes, to = layout.strides[f.slot] || 4;
                const source = { offset: x.v.offset + f.from, pitch: from, image: from * Math.ceil(n / divisor) };
                if (f.scaledBits) this.packScaledVertices(x.m.buffer, source, dst, f, to, n);
                else this.repack(x.m.buffer, source, dst, { offset: f.offset, pitch: to, image: to * n }, f.bytes, n, 1, divisor);
            }
            this.stats.packedDraws = (this.stats.packedDraws || 0) + 1;
            if (resume) this.resumePass();
            return { buffers, variant: layout.native };
        }

        /** Scale integer components to their numeric float values, without normalizing. */
        packScaledVertices(source, from, destination, field, to, rows) {
            const alignment = this.device.limits.minStorageBufferOffsetAlignment;
            const start = Math.floor(from.offset / alignment) * alignment;
            const divisor = field.divisor || 1;
            const sourceBytes = align(from.offset - start + (Math.ceil(rows / divisor) - 1) * from.pitch + field.sourceBytes, 4);
            const limit = this.device.limits.maxStorageBufferBindingSize;
            if (sourceBytes > limit || destination.size > limit)
                throw new Error("scaled vertex repack exceeds the WebGPU storage range");
            if (!this.scaledVertexPacker) {
                const code = `struct Params {
                    start: u32, stride: u32, out_start: u32, out_stride: u32,
                    rows: u32, components: u32, bytes: u32, is_signed: u32, divisor: u32, grid: u32,
                }
                @group(0) @binding(0) var<uniform> p: Params;
                @group(0) @binding(1) var<storage, read> src_data: array<u32>;
                @group(0) @binding(2) var<storage, read_write> dst_data: array<f32>;
                fn read_byte(a: u32) -> u32 { return (src_data[a / 4u] >> (8u * (a % 4u))) & 255u; }
                @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
                    let row = id.x + id.y * p.grid;
                    if (row >= p.rows) { return; }
                    for (var c = 0u; c < p.components; c++) {
                        let at = p.start + (row / p.divisor) * p.stride + c * p.bytes;
                        var value = read_byte(at);
                        if (p.bytes == 2u) { value |= read_byte(at + 1u) << 8u; }
                        let shift = 32u - 8u * p.bytes;
                        dst_data[p.out_start + row * p.out_stride + c] =
                            select(f32(value), f32(bitcast<i32>(value << shift) >> shift), p.is_signed != 0u);
                    }
                }`;
                const module = this.device.createShaderModule({ code });
                this.scaledVertexPacker = this.device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "main" } });
            }
            const pipeline = this.scaledVertexPacker;
            const groups = Math.ceil(rows / 64);
            const grid = Math.min(groups, this.device.limits.maxComputeWorkgroupsPerDimension);
            const params = this.scratch(48, BUFFER.UNIFORM | BUFFER.COPY_DST);
            this.device.queue.writeBuffer(params, 0, Uint32Array.of(from.offset - start, from.pitch, field.offset / 4, to / 4,
                rows, field.bytes / 4, Math.abs(field.scaledBits) / 8, Number(field.scaledBits < 0), divisor, grid * 64));
            const group = this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
                { binding: 0, resource: { buffer: params } },
                { binding: 1, resource: { buffer: source, offset: start, size: sourceBytes } },
                { binding: 2, resource: { buffer: destination } },
            ] });
            const pass = this.encoder().beginComputePass();
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, group);
            pass.dispatchWorkgroups(grid, Math.ceil(groups / grid));
            pass.end();
        }

        /**
         * GL's provoking vertex (VK_EXT_provoking_vertex's last vertex,
         * which ANGLE asks of every pipeline) is the last of a primitive,
         * WebGPU's the first: a draw of such a pipeline whose vertex shader
         * has flat outputs is drawn as a list of its primitives with their
         * vertices rotated, the last first (so triangles keep their winding);
         * indexed triangle fans so too, either way. Without indices the order
         * is made here once per count; with indices a compute pass (between
         * two halves of the render pass) rewrites them, restarts included, and
         * the draw is indirect (the count is the pass's). Indirect draws are
         * drawn as they are (warned).
         * @return {?Object} { topology, buffer, count | args }, or null: drawn as it is
         */
        provokingLast(p, kind, b, topology, restart, ib) {
            const d = p.desc, fan = topology === 5;
            const last = !!d.provoking_last && p.flat;
            // (and primitive restart in lists, GL ES 3.0's, which WebGPU does in strips only: the
            // restart index dropped, the primitive it cuts short too)
            const listRestart = kind === 1 && restart && (topology === 0 || topology === 1 || topology === 3);
            // Indexed WebGPU strips always consume the cut index. With
            // Vulkan restart disabled, that value is an ordinary vertex.
            const stripWithoutRestart = kind === 1 && !restart && (topology === 2 || topology === 4);
            if (!last && !(fan && kind === 1) && !listRestart && !stripWithoutRestart) return null;
            if (kind === 2) {
                if (last) this.warn("provoking-indirect", "indirect draws of flat varyings keep WebGPU's first vertex");
                return null;
            }
            // (VkPrimitiveTopology as GX's kinds: triangle list 1, strip 2, line list 3, strip 4, triangle fan 5; and point list 6)
            const order = { 0: 6, 1: 3, 2: 4, 3: 1, 4: 2, 5: 5 }[topology];
            if (!order || !b[0] || order === 6 && kind === 0) return null;
            const list = order <= 2 || order === 5 ? "triangle-list" : order === 6 ? "point-list" : "line-list";
            if (kind === 0) {
                const key = order + ":" + b[0] + ":" + last;
                this.provokingIndices = this.provokingIndices || new Map();
                let entry = this.provokingIndices.get(key);
                if (!entry) {
                    const n = b[0], out = [];
                    if (order === 1) for (let k = 0; k + 2 < n; k += 3) out.push(k + 2, k, k + 1);
                    else if (order === 2) for (let k = 0; k + 2 < n; k++) out.push(...(k & 1 ? [k + 2, k + 1, k] : [k + 2, k, k + 1]));
                    else if (order === 3) for (let k = 0; k + 1 < n; k += 2) out.push(k + 1, k);
                    else if (order === 4) for (let k = 0; k + 1 < n; k++) out.push(k + 1, k);
                    else for (let k = 1; k + 1 < n; k++) out.push(...(last ? [k + 1, 0, k] : [k, k + 1, 0]));
                    if (!out.length) return null;
                    const data = Uint32Array.from(out);
                    const buffer = this.device.createBuffer({ size: align(data.byteLength, 4), usage: BUFFER.INDEX | BUFFER.COPY_DST });
                    this.device.queue.writeBuffer(buffer, 0, data);
                    if (this.provokingIndices.size >= 64) {
                        for (const old of this.provokingIndices.values()) old.buffer.destroy();
                        this.provokingIndices.clear();
                    }
                    entry = { buffer, count: out.length };
                    this.provokingIndices.set(key, entry);
                }
                return { topology: list, buffer: entry.buffer, count: entry.count };
            }
            const source = ib?.buffer || this.memory(ib?.memory)?.buffer;
            if (!source) return null;
            const wide = ib.type === 1;
            if (!this.provokingPipeline) {
                const code = [
                    "struct P { count: u32, offset: u32, wide: u32, kind: u32, base: u32, instances: u32, first_instance: u32, last: u32, restart: u32, available: u32 }",
                    "@group(0) @binding(0) var<storage, read> src: array<u32>;",
                    "@group(0) @binding(1) var<uniform> p: P;",
                    "@group(0) @binding(2) var<storage, read_write> dst: array<u32>;",
                    "@group(0) @binding(3) var<storage, read_write> args: array<u32, 5>;",
                    "fn index(i: u32) -> u32 {",
                    "    if (i >= p.available) { return 0u; }",
                    "    let at = p.offset + i;",
                    "    if (p.wide == 1u) { return src[at]; }",
                    "    let w = src[at >> 1u];",
                    "    return select(w & 0xFFFFu, w >> 16u, (at & 1u) == 1u);",
                    "}",
                    "@compute @workgroup_size(1) fn main() {",
                    "    let cut = select(0xFFFFu, 0xFFFFFFFFu, p.wide == 1u);",
                    "    var n = 0u;",
                    "    var start = 0u;",
                    "    var i = 0u;",
                    "    // lists: a primitive's indices gathered (a restart drops the one it cuts short), then the last first or as they were",
                    "    if (p.kind == 1u || p.kind == 3u || p.kind == 6u) {",
                    "        let per = select(select(1u, 2u, p.kind == 3u), 3u, p.kind == 1u);",
                    "        var k = 0u; var a = 0u; var b = 0u; var c = 0u;",
                    "        for (var j = 0u; j < p.count; j++) {",
                    "            let v = index(j);",
                    "            if (p.restart == 1u && v == cut) { k = 0u; continue; }",
                    "            if (k == 0u) { a = v; } else if (k == 1u) { b = v; } else { c = v; }",
                    "            k++;",
                    "            if (k < per) { continue; }",
                    "            if (per == 1u) { dst[n] = a; }",
                    "            else if (per == 2u) { dst[n] = select(a, b, p.last == 1u); dst[n + 1u] = select(b, a, p.last == 1u); }",
                    "            else if (p.last == 1u) { dst[n] = c; dst[n + 1u] = a; dst[n + 2u] = b; }",
                    "            else { dst[n] = a; dst[n + 1u] = b; dst[n + 2u] = c; }",
                    "            n += per; k = 0u;",
                    "        }",
                    "        args[0] = n; args[1] = p.instances; args[2] = 0u; args[3] = p.base; args[4] = p.first_instance;",
                    "        return;",
                    "    }",
                    "    loop {",
                    "        if (i >= p.count) { break; }",
                    "        // strips and fans: a restart starts another",
                    "        if (p.restart == 1u && index(i) == cut) { start = i + 1u; i++; continue; }",
                    "        let k = i - start;",
                    "        if (p.kind == 2u && k >= 2u) {",
                    "            let a = select(index(i - 2u), index(i - 1u), (k & 1u) == 1u);",
                    "            let b = select(index(i - 1u), index(i - 2u), (k & 1u) == 1u);",
                    "            if (p.last == 1u) { dst[n] = index(i); dst[n + 1u] = a; dst[n + 2u] = b; }",
                    "            else { dst[n] = a; dst[n + 1u] = b; dst[n + 2u] = index(i); }",
                    "            n += 3u;",
                    "        }",
                    "        if (p.kind == 4u && k >= 1u) {",
                    "            dst[n] = index(select(i - 1u, i, p.last == 1u));",
                    "            dst[n + 1u] = index(select(i, i - 1u, p.last == 1u)); n += 2u;",
                    "        }",
                    "        if (p.kind == 5u && k >= 2u) {",
                    "            let first = index(start);",
                    "            if (p.last == 1u) { dst[n] = index(i); dst[n + 1u] = first; dst[n + 2u] = index(i - 1u); }",
                    "            else { dst[n] = index(i - 1u); dst[n + 1u] = index(i); dst[n + 2u] = first; }",
                    "            n += 3u;",
                    "        }",
                    "        i++;",
                    "    }",
                    "    args[0] = n; args[1] = p.instances; args[2] = 0u; args[3] = p.base; args[4] = p.first_instance;",
                    "}",
                ].join("\n");
                this.provokingPipeline = this.device.createComputePipeline({ layout: "auto", compute: { module: this.device.createShaderModule({ code }), entryPoint: "main" } });
            }
            // b: indexCount, instanceCount, firstIndex, vertexOffset, firstInstance
            const width = wide ? 4 : 2;
            const offset = Math.floor(ib.offset / width) + b[2];
            const available = Math.max(0, Math.floor(Math.min(ib.size, source.size - ib.offset) / width) - b[2]);
            const dst = this.scratch(Math.max(16, b[0] * 3 * 4), BUFFER.STORAGE | BUFFER.INDEX);
            const args = this.scratch(32, BUFFER.STORAGE | BUFFER.INDIRECT);
            const params = this.device.createBuffer({ size: 48, usage: BUFFER.UNIFORM | BUFFER.COPY_DST });
            this.device.queue.writeBuffer(params, 0, Uint32Array.from([b[0], offset, wide ? 1 : 0, order, b[3] >>> 0, b[1], b[4], last ? 1 : 0,
                restart ? 1 : 0, Math.min(b[0], available), 0, 0]));
            this.transient.push(params);
            const group = this.device.createBindGroup({ layout: this.provokingPipeline.getBindGroupLayout(0), entries: [
                { binding: 0, resource: { buffer: source } }, { binding: 1, resource: { buffer: params } },
                { binding: 2, resource: { buffer: dst } }, { binding: 3, resource: { buffer: args } }] });
            const resume = !!this.pass;
            this.endPass();
            const compute = this.encoder().beginComputePass();
            compute.setPipeline(this.provokingPipeline);
            compute.setBindGroup(0, group);
            compute.dispatchWorkgroups(1);
            compute.end();
            this.stats.provokingDraws = (this.stats.provokingDraws || 0) + 1;
            if (resume) this.resumePass();
            return { topology: list, buffer: dst, args };
        }

        // Robust indexed draws may read beyond the bound range. WebGPU validates
        // the whole draw, so preserve the readable prefix and zero-fill the rest.
        robustIndices(index, first, count) {
            const source = index.buffer || this.memory(index.memory)?.buffer;
            if (!source) return index;
            const width = index.type === 1 ? 4 : 2;
            const available = Math.floor(Math.min(index.size, source.size - index.offset) / width);
            if (first + count <= available) return index;
            const size = count * width;
            if (align(size, 4) > this.device.limits.maxBufferSize) throw new Error("robust index range exceeds the adapter's buffer size");
            const buffer = this.scratch(size, BUFFER.STORAGE | BUFFER.INDEX | BUFFER.COPY_DST);
            // Subtract before computing the byte offset to avoid wrapping firstIndex.
            const bytes = (available - first) * width;
            if (bytes > 0) {
                const offset = index.offset + first * width;
                this.endPass();
                if ((offset | bytes) & 3) this.copyBytes(source, offset, buffer, 0, bytes);
                else this.encoder().copyBufferToBuffer(source, offset, buffer, 0, bytes);
                this.resumePass();
            }
            return { buffer, offset: 0, size, type: index.type };
        }

        /** WebGPU has no byte index format. Widen actual GPU buffer contents before the draw. */
        widenUint8Indices(index, first, count, restart) {
            const memory = this.memory(index.memory);
            if (!memory) return null;
            const size = align(count * 2, 4);
            const limits = this.device.limits;
            if (size > limits.maxBufferSize) throw new Error("widened index range exceeds the adapter's buffer size");
            if (!this.uint8IndicesPipeline) {
                const module = this.device.createShaderModule({ code: `
                    struct Range { first: u32, count: u32, restart: u32 }
                    @group(0) @binding(0) var<storage, read> source: array<u32>;
                    @group(0) @binding(1) var<storage, read_write> indices: array<u32>;
                    @group(0) @binding(2) var<uniform> range: Range;
                    fn at(i: u32) -> u32 {
                        if (i >= range.count) { return 0u; }
                        let byte = range.first + i;
                        let value = (source[byte >> 2u] >> (8u * (byte & 3u))) & 255u;
                        return select(value, 65535u, range.restart != 0u && value == 255u);
                    }
                    @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
                        let i = id.x * 2u;
                        if (i < range.count) { indices[id.x] = at(i) | (at(i + 1u) << 16u); }
                    }` });
                this.uint8IndicesPipeline = this.device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "main" } });
            }
            const pipeline = this.uint8IndicesPipeline;
            const output = this.scratch(Math.max(size, 4), BUFFER.STORAGE | BUFFER.INDEX);
            // Only widen bytes within the binding. A fresh WebGPU buffer supplies
            // zero indices for the unread tail, including the odd final halfword.
            const readable = Math.min(count, Math.min(index.size, memory.size - index.offset) - first);
            if (readable <= 0) return { buffer: output, offset: 0, size, type: 0 };
            const alignment = limits.minStorageBufferOffsetAlignment;
            const maxChunk = Math.floor(Math.min(limits.maxComputeWorkgroupsPerDimension * 128,
                limits.maxStorageBufferBindingSize / 2 - alignment) / alignment) * alignment;
            this.endPass();
            const compute = this.encoder().beginComputePass();
            compute.setPipeline(pipeline);
            for (let start = 0; start < readable; start += maxChunk) {
                const length = Math.min(readable - start, maxChunk);
                const offset = index.offset + first + start;
                const base = Math.floor(offset / alignment) * alignment;
                const params = this.scratch(16, BUFFER.UNIFORM | BUFFER.COPY_DST);
                this.device.queue.writeBuffer(params, 0, Uint32Array.of(offset - base, length, Number(restart), 0));
                const group = this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
                    { binding: 0, resource: { buffer: memory.buffer, offset: base, size: align(offset + length - base, 4) } },
                    { binding: 1, resource: { buffer: output, offset: start * 2, size: align(length * 2, 4) } },
                    { binding: 2, resource: { buffer: params } },
                ] });
                compute.setBindGroup(0, group);
                compute.dispatchWorkgroups(Math.ceil(length / 128));
            }
            compute.end();
            this.resumePass();
            return { buffer: output, offset: 0, size, type: 0 };
        }

        /** An index buffer of triangle fans as lists for fans of up to `n` vertices: Vulkan's (i + 1, i + 2, 0), its provoking vertex first */
        fanIndices(n) {
            if (this.fans && this.fans.vertices >= n) return this.fans.buffer;
            const vertices = Math.max(64, 1 << Math.ceil(Math.log2(n)));
            const indices = new Uint32Array(3 * (vertices - 2));
            for (let i = 0; i < vertices - 2; i++) indices.set([i + 1, i + 2, 0], 3 * i);
            if (this.fans) this.transient.push(this.fans.buffer);
            const buffer = this.device.createBuffer({ size: indices.byteLength, usage: BUFFER.INDEX | BUFFER.COPY_DST });
            this.device.queue.writeBuffer(buffer, 0, indices);
            this.fans = { vertices, buffer };
            return buffer;
        }

        // ------------------------------------------------------------------
        // Draws and dispatches

        async drawOrderedIndirect(b, stat = "stageOrderedIndirectCommands") {
            const [rid, lo, hi, draws, stride, indexed] = b;
            if (!draws) return;
            const memory = this.memory(rid), offset = lo + hi * 0x100000000;
            const commandBytes = indexed ? 20 : 16;
            const size = (draws - 1) * stride + commandBytes;
            if (!this.pass || this.preciseOcclusion || this.state.xfb.active || !this.canSplitDescriptorPass())
                throw new Error("ordered indirect draws require a splittable render pass without precise queries or transform feedback");
            if (!memory || offset % 4 || draws > 1 && (stride < commandBytes || stride % 4) ||
                !Number.isSafeInteger(offset + size) || offset + size > memory.size)
                throw new Error("invalid or oversized ordered indirect command range");

            // Retire temporary draw resources between batches. Large strides
            // need only a single command read, even across a padded buffer.
            const batch = stride ? Math.min(256, 1 + Math.floor((65536 - commandBytes) / stride)) : 1;
            for (let base = 0; base < draws; base += batch) {
                const count = Math.min(batch, draws - base);
                const length = (count - 1) * stride + commandBytes;
                const commands = new Uint32Array(await this.readOrderedDrawBytes(memory.buffer, offset + base * stride, length));
                for (let draw = 0; draw < count; draw++) {
                    const first = draw * stride / 4;
                    const args = Array.from(commands.subarray(first, first + commandBytes / 4));
                    if (indexed) args[3] |= 0; // VkDrawIndexedIndirectCommand.vertexOffset is signed.
                    if (args[0] && args[1]) await this.draw(args, indexed ? 1 : 0);
                }
            }
            this.stats[stat] = (this.stats[stat] || 0) + draws;
        }

        async readOrderedDrawBytes(buffer, offset, size) {
            const readback = this.device.createBuffer({ size, usage: BUFFER.COPY_DST | BUFFER.MAP_READ });
            const query = this.endDescriptorPass();
            try {
                this.encoder().copyBufferToBuffer(buffer, offset, readback, 0, size);
                this.flushEncoder();
                await readback.mapAsync(1);
                return readback.getMappedRange().slice(0);
            } finally {
                readback.destroy();
                this.resumeDescriptorPass(query);
            }
        }

        async indexSegments(count, first, enabled) {
            const index = this.state.index, memory = index && this.memory(index.memory);
            const width = index && (index.type === INDEX_TYPE_UINT8 ? 1 : [2, 4][index.type]);
            if (!memory || !width || index.offset % width)
                throw new Error("primitive restart requires an aligned index buffer of supported width");
            // Out-of-range indices read as zero and cannot start a new segment.
            const readable = Math.max(0, Math.min(count, Math.floor(Math.min(index.size, memory.size - index.offset) / width) - first));
            const start = index.offset + first * width, offset = Math.floor(start / 4) * 4;
            const size = align(start - offset + readable * width, 4);
            const bytes = readable ? await this.readOrderedDrawBytes(memory.buffer, offset, size) : null;
            const ArrayType = width === 1 ? Uint8Array : width === 2 ? Uint16Array : Uint32Array;
            const indices = readable ? new ArrayType(bytes, start - offset, readable) : [];
            const restart = 2 ** (width * 8) - 1, segments = [];
            let begin = 0;
            for (let i = 0; enabled && i < readable; i++) {
                if (indices[i] !== restart) continue;
                if (i > begin) segments.push([begin, i - begin]);
                begin = i + 1;
            }
            if (count > begin) segments.push([begin, count - begin]);
            return { indices, segments };
        }

        async drawOrderedRestart(p, b) {
            const [count, instances, first, base, firstInstance] = b;
            if (!count || !instances) return;
            if (!this.canSplitDescriptorPass() || this.preciseOcclusion || this.state.xfb.active)
                throw new Error("ordered primitive restart requires a splittable pass without precise queries or transform feedback");
            const { segments } = await this.indexSegments(count, first, true);
            const [, , w, h] = this.drawScissor(p);
            const batch = p.fragmentReplay ? this.orderedColorBatch(p, w, h) : 256;
            const shared = p.geometry.topology === 2 ? 1 : 2;
            let pending = 0;
            for (let instance = 0; instance < instances; instance++) {
                for (const [begin, vertices] of segments) {
                    const work = Math.max(1, vertices - shared);
                    if (pending && pending + work > batch) {
                        await this.flushOrderedDraw();
                        pending = 0;
                    }
                    // Start winding parity and the fan's hub at the next index.
                    const records = this.emitGeometry(p, [vertices, 1, first + begin, base, firstInstance + instance], 1);
                    if (records) await this.drawOrderedConnected(p, records);
                    pending += work;
                }
            }
        }

        // Keep the pass and guest bindings live while retiring temporary
        // capture buffers between segments of a large device-ordered draw.
        async withDrawScratch(run) {
            const retained = this.transient;
            this.transient = [];
            try { return await run(); }
            finally { this.transient = retained.concat(this.transient); }
        }

        async drawOrderedSegments(b, kind, size) {
            const [vertices, instances, first, fourth, fifth] = b;
            const p = this.state.graphics, [, , w, h] = this.drawScissor(p);
            const batch = p.fragmentReplay?.targets ? this.orderedColorBatch(p, w, h) : 256;
            let pending = 0;
            for (let instance = 0; instance < instances; instance++) {
                for (let i = 0; i < vertices; i += size) {
                    if (pending === batch) {
                        await this.flushOrderedDraw();
                        pending = 0;
                    }
                    await this.draw(kind === 1 ? [size, 1, first + i, fourth, fifth + instance] :
                        [size, 1, first + i, fourth + instance], kind, true);
                    pending++;
                }
            }
        }

        async flushOrderedDraw() {
            const query = this.endDescriptorPass();
            this.flushEncoder();
            await this.device.queue.onSubmittedWorkDone();
            this.resumeDescriptorPass(query);
        }

        orderedColorBatch(p, width, height) {
            const limit = Math.min(this.device.limits.maxBufferSize, this.device.limits.maxStorageBufferBindingSize);
            const bytes = 20 + width * height * p.fragmentReplay.frequency * p.fragmentReplay.stride;
            return Math.max(1, Math.min(256, Math.floor(limit / bytes)));
        }

        // Rasterize disjoint scissors from the same captured vertices. Each
        // tile completes its stores, blending and attachment tests before its
        // scratch can be retired. Shared edges keep the guest rasterization.
        async drawOrderedTiles(b, kind, records, area, maxSamples, nativeFragments) {
            const [left, top, width, height] = area;
            const columns = Math.min(width, maxSamples), rows = Math.floor(maxSamples / columns);
            await this.withDrawScratch(async () => {
                let pending = 0;
                for (let y = top; y < top + height; y += rows) {
                    for (let x = left; x < left + width; x += columns) {
                        if (pending >= (nativeFragments ? 256 : 1)) {
                            await this.flushOrderedDraw();
                            pending = 0;
                        }
                        const tile = [x, y, Math.min(columns, left + width - x), Math.min(rows, top + height - y)];
                        await this.draw(b, kind, true, records, tile);
                        if (nativeFragments) this.resumeDescriptorPass(this.endDescriptorPass());
                        pending++;
                    }
                }
            });
        }

        async drawOrderedConnected(p, records) {
            const topology = p.geometry.topology, last = p.desc.provoking_last;
            const line = topology === 2, width = line ? 2 : 3;
            const count = records.count - width + 1;
            const [, , w, h] = this.drawScissor(p);
            if (count <= 0 || !w || !h) return;
            const batch = p.fragmentReplay ? this.orderedColorBatch(p, w, h) : 256;

            // Convert captured record indices to one list primitive at a time.
            // Vulkan selects the leading strip vertex or the first rim vertex
            // of a fan by default. Cyclic triangle rotations preserve winding.
            const buffer = this.device.createBuffer({ size: count * width * 4, usage: BUFFER.INDEX, mappedAtCreation: true });
            const indices = new Uint32Array(buffer.getMappedRange());
            for (let i = 0; i < count; i++) {
                if (line) indices.set(last ? [i + 1, i] : [i, i + 1], i * width);
                else if (topology === 5) indices.set(last ? [i + 2, 0, i + 1] : [i + 1, i + 2, 0], i * width);
                else if (i & 1) indices.set(last ? [i + 2, i + 1, i] : [i, i + 2, i + 1], i * width);
                else indices.set(last ? [i + 2, i, i + 1] : [i, i + 1, i + 2], i * width);
            }
            buffer.unmap();
            const reorder = { buffer, topology: line ? "line-list" : "triangle-list", count: width, first: 0 };
            const primitive = { buffer: records.buffer, count: width, topology: line ? 1 : 3, reorder };
            // Retire each batch's coverage while retaining the captured
            // vertices and index buffer for the remaining primitives.
            this.transient = this.transient.filter(buffer => buffer !== records.buffer);
            try {
                for (let i = 0; i < count; i++) {
                    if (i && i % batch === 0) {
                        await this.flushOrderedDraw();
                    }
                    reorder.first = i * width;
                    await this.draw([width, 1, 0, 0], 0, true, primitive);
                }
            } finally {
                this.transient.push(records.buffer, buffer);
            }
        }

        drawScissor(p) {
            const s = this.state, fixed = p.desc.scissor;
            const dynamic = p.desc.dynamic.includes(1) || p.desc.dynamic.includes(DYNAMIC.SCISSOR_COUNT);
            const [x, y, w, h] = dynamic && s.scissor ? s.scissor : fixed ?
                [fixed.offset.x, fixed.offset.y, fixed.extent.width, fixed.extent.height] : [0, 0, s.passWidth, s.passHeight];
            const left = Math.min(s.passWidth, Math.max(0, x)), top = Math.min(s.passHeight, Math.max(0, y));
            return [left, top, Math.max(0, Math.min(s.passWidth, x + w) - left),
                Math.max(0, Math.min(s.passHeight, y + h) - top)];
        }

        beginEarlyDepthCoverage() {
            const depth = this.passInfo.depth;
            const v = this.attachmentOf(depth.view, this.passDesc.view_index);
            const width = Math.max(1, v.texture.width >> v.baseMip), height = Math.max(1, v.texture.height >> v.baseMip);
            const sampleCount = this.passInfo.samples;
            let mask = this.depthVisibilityMask;
            if (!mask || mask.sampleCount !== sampleCount || mask.width !== width || mask.height !== height) {
                const texture = this.device.createTexture({ size: [width, height], sampleCount, format: "r8uint",
                    usage: TEXTURE.RENDER_ATTACHMENT | TEXTURE.TEXTURE_BINDING });
                if (mask) this.transient.push(mask.texture);
                this.depthVisibilityMask = mask = { sampleCount, width, height, texture, view: texture.createView() };
            }
            const query = this.endDescriptorPass();
            // The real tests control the integer color mask. Coverage writes
            // to scratch may still run before the tests.
            const depthStencilAttachment = { view: v.attachment };
            if (v.texture.f.hasDepth) Object.assign(depthStencilAttachment, depth.depth_read_only ? { depthReadOnly: true } :
                { depthLoadOp: "load", depthStoreOp: "store" });
            if (v.texture.f.hasStencil) Object.assign(depthStencilAttachment, depth.stencil_read_only ? { stencilReadOnly: true } :
                { stencilLoadOp: "load", stencilStoreOp: "store" });
            const descriptor = { colorAttachments: [{ view: mask.view, loadOp: "clear", storeOp: "store" }], depthStencilAttachment };
            if (query >= 0) descriptor.occlusionQuerySet = this.objects.get(this.passInfo.occlusion).querySet;
            this.pass = this.encoder().beginRenderPass(descriptor);
            this.passBufferUses = new Map();
            this.beginNativeQuery(query);
            return mask.view;
        }

        fragmentReplayBinding(gpu, coverage, visibility) {
            const entries = [{ binding: 0, resource: { buffer: coverage.buffer } }];
            if (visibility) entries.push({ binding: 1, resource: visibility });
            return this.device.createBindGroup({ layout: gpu.getBindGroupLayout(3), entries });
        }

        replayWithoutAttachmentTests(depthStencil) {
            const state = { ...depthStencil };
            if (state.depthCompare !== undefined) Object.assign(state, { depthCompare: "always", depthWriteEnabled: false });
            if (state.stencilFront) Object.assign(state, { stencilFront: {}, stencilBack: {}, stencilWriteMask: 0 });
            return state;
        }

        async drawOrderedTopology(p, b, kind) {
            const topology = this.state.raster.get(DYNAMIC.TOPOLOGY) ?? p.desc.topology;
            let pipeline = p.orderedTopologies.get(topology);
            if (!pipeline) {
                const dynamic = p.desc.dynamic.filter(state => state !== DYNAMIC.TOPOLOGY);
                pipeline = await this.createPipeline(null, { ...p.desc, dynamic, topology }, null, null, false, false, p.orderedSources);
                if (pipeline.error) throw new Error(pipeline.error);
                p.orderedTopologies.set(topology, pipeline);
            }
            this.state.graphics = pipeline;
            this.state.pipelineApplied = false;
            try {
                return await this.draw(b, kind);
            } finally {
                this.state.graphics = p;
                this.state.pipelineApplied = false;
            }
        }

        draw(b, kind, specialized = false, captured = null, pixel = null, presented = null, feedbackCaptured = false) {
            const s = this.state, pipeline = s.graphics;
            const dynamic = (state, fixed) => pipeline?.desc.dynamic.includes(state) ? s.raster.get(state) ?? fixed : fixed;
            if (pipeline?.orderedTopologies) return this.drawOrderedTopology(pipeline, b, kind);
            if (kind === 2 && pipeline?.geometry?.bresenhamLine) return this.drawOrderedIndirect(b, "bresenhamIndirectCommands");
            if (kind === 2 && (pipeline?.geometry?.stageOrdering || pipeline?.fragmentReplay)) return this.drawOrderedIndirect(b);
            if (kind === 2 && pipeline) {
                const topology = pipeline.desc.dynamic.includes(DYNAMIC.TOPOLOGY) ?
                    s.raster.get(DYNAMIC.TOPOLOGY) ?? pipeline.desc.topology : pipeline.desc.topology;
                // WebGPU cannot assemble fans. Resolve the actual command
                // range in submission order, then reuse direct fan expansion.
                if (topology === 5) return this.drawOrderedIndirect(b, "fanIndirectCommands");
            }
            let helperExtent;
            if (pipeline?.desc.experimental_helper_query) {
                if (kind > 1 || b[0] % 3 !== 0 || b[0] > 3 * 256 || b[1] !== 1 ||
                    this.passInfo?.samples !== 1 || this.passInfo.depth || this.activeQuery >= 0 || this.preciseOcclusion || s.xfb.active)
                    throw new Error("bounded helper query requires a direct triangle list without depth, MSAA, or active queries");
                if (!b[0]) return;
                const color = this.passInfo.colors.find(attachment => attachment);
                const view = color && this.objects.get(color.view);
                const width = view ? Math.max(1, view.texture.width >> view.baseMip) : s.passWidth;
                const height = view ? Math.max(1, view.texture.height >> view.baseMip) : s.passHeight;
                const size = 16 + width * height * 4;
                if (size > this.device.limits.maxStorageBufferBindingSize ||
                    size * (b[0] / 3) > this.device.limits.maxBufferSize)
                    throw new Error("bounded helper draw exceeds the scratch buffer budget");
                helperExtent = { width, height, size };
                if (b[0] > 3) {
                    // Preserve original vertex and instance IDs and primitive
                    // order. Each triangle receives fresh helper scratch.
                    for (let first = b[2]; first < b[2] + b[0]; first += 3)
                        this.draw(kind === 1 ? [3, 1, first, b[3], b[4]] : [3, 1, first, b[3]], kind, specialized);
                    return;
                }
            }
            if (!specialized && pipeline) {
                const packAliases = !pipeline.deferredSources && pipeline.gpu && this.needsDescriptorBank(pipeline, 0);
                if (packAliases || pipeline.deferredSources || pipeline.gpu &&
                    (s.nullGroups?.[0].size || this.hasQueryBorder(0) || !this.storageMirrorBindings(pipeline, 0).next().done))
                    return this.withResourcePipeline(pipeline, 0, () => this.draw(b, kind, true), packAliases);
            }
            if (kind === 1 && this.pass && pipeline?.gpu && pipeline.geometry?.orderedStrip && pipeline.desc.experimental_stage_ordering) {
                const { dynamic, restart } = pipeline.desc;
                if (dynamic.includes(DYNAMIC.RESTART) ? s.raster.get(DYNAMIC.RESTART) ?? restart : restart)
                    return this.drawOrderedRestart(pipeline, b);
            }
            if (pipeline?.geometry?.orderedStrip && b[1] > 1) {
                // Each instance starts a new strip. Finish its fragments
                // before capturing the next instance's vertex side effects.
                return this.drawOrderedSegments(b, kind, b[0]);
            }
            if (pipeline?.geometry?.reverseStageOrdering) {
                const [vertices, instances, first, fourth, fifth] = b;
                const size = pipeline.geometry.layout.input;
                if (kind > 1 || vertices % size)
                    throw new Error("reverse stage ordering requires a direct draw of complete primitives");
                if (!vertices || !instances) return;
                if (vertices > size || instances > 1)
                    return this.drawOrderedSegments(b, kind, size);
            }
            let records;
            if (pipeline?.geometry && pipeline.gpu && this.pass) {
                if (pipeline.geometry.largePoints && this.samplerWraps(pipeline, 0).length)
                    throw new Error("expanded points do not implement fragment sampler address-mode lowering");
                const viewports = pipeline.geometry.viewports;
                if (viewports) {
                    if (kind !== 0) throw new Error("experimental geometry viewport routing requires direct non-indexed draws");
                    const { colors, depth, samples } = this.passInfo;
                    const view = this.objects.get(colors[0]?.view);
                    if (colors.length !== 1 || !view?.texture || depth || samples !== 1 ||
                        s.passWidth !== Math.max(1, view.texture.width >> view.baseMip) ||
                        s.passHeight !== Math.max(1, view.texture.height >> view.baseMip) ||
                        viewports.some(({ viewport: [x, y, w, h] }) => x + w > s.passWidth || y + h > s.passHeight))
                        throw new Error("experimental geometry viewports require one color attachment and must fit the render target");
                }
                records = captured || this.emitGeometry(pipeline, b, kind);
                if (!records) return;
                // Discard affects rasterization only. Capture vertex writes first.
                if (pipeline.geometry.stageOrdering && dynamic(DYNAMIC.DISCARD, pipeline.desc.discard)) return;
                if (!captured && pipeline.geometry.orderedStrip && pipeline.desc.experimental_stage_ordering)
                    return this.drawOrderedConnected(pipeline, records);
                const replay = pipeline.fragmentReplay;
                const nativeFragments = !replay && (pipeline.desc.experimental_serial_graphics_stages & 16);
                if (!pixel && !presented && (replay?.targets || nativeFragments)) {
                    const area = this.drawScissor(pipeline);
                    if (!area[2] || !area[3]) return;
                    if (replay?.targets) {
                        const limit = Math.min(this.device.limits.maxBufferSize, this.device.limits.maxStorageBufferBindingSize);
                        // Bound a tile to 32 serialized compute passes per submission.
                        const maxSamples = Math.floor(Math.min(32 * 64, (limit - 20) / replay.stride) / replay.frequency);
                        if (area[2] * area[3] > maxSamples)
                            return this.drawOrderedTiles(b, kind, records, area, maxSamples, false);
                    } else {
                        return this.drawOrderedTiles(b, kind, records, area, 1, true);
                    }
                }
                b = [records.count, 1, 0, 0];
                kind = 0;
            }
            const topology = records?.topology ?? pipeline?.geometry?.topology ?? dynamic(DYNAMIC.TOPOLOGY, pipeline?.desc.topology);
            if (topology === 0 && pipeline?.pointCoordZero)
                throw new Error("dynamic topology selected points after the fragment PointCoord was lowered for polygons");
            const restart = dynamic(DYNAMIC.RESTART, pipeline?.desc.restart);
            const precise = this.pass && this.preciseOcclusion;
            if (precise && (!pipeline?.gpu || s.xfb.active))
                throw new PreciseOcclusionError("precise occlusion requires a working graphics pipeline without transform feedback");
            if (precise?.query && !records && precise.splitLargeDraw(kind, b, topology,
                () => pipeline.stageSources.every(({ shader }) => !spirvBuiltin(shader, 7)),
                segment => this.draw(segment, kind, specialized))) return;
            const countBound = precise ? precise.reserveDraw(kind, b) : 0;
            const mapped = pipeline && this.descriptorMappings.has(pipeline.groups);
            if (this.pass && pipeline?.gpu && mapped && !this.prepareDescriptorBank(pipeline, 0, kind === 1 || kind === 2 && !!b[5])) return;
            // (transform feedback: what the draw's vertices capture, before the draw: a pass of its own)
            if (s.xfb.active && pipeline?.gpu && !mapped && !feedbackCaptured) {
                if (kind === 0) this.capture(pipeline, b, topology);
                else if (kind === 1) {
                    return this.captureIndexed(pipeline, b, topology, restart).then(() => {
                        if (!dynamic(DYNAMIC.DISCARD, pipeline.desc.discard))
                            return this.draw(b, kind, specialized, captured, pixel, presented, true);
                    });
                } else this.warn("xfb-indirect", "indirect transform feedback is unsupported");
            }
            if (this.pass && this.state.graphics && this.state.graphics.gpu) {
                this.attachmentCopies(this.state.graphics);
                // (swizzled views: their copies, drawn again where their textures were written)
                this.swizzleCopies(this.state.graphics, 0);
            }
            // (vertex input WebGPU cannot take: repacked, between two halves of the pass)
            const vertexLayout = this.pass && pipeline?.gpu ? records ? pipeline.vertexLayout : this.drawVertexLayout(pipeline) : null;
            const packed = vertexLayout && !records ? this.packVertices(pipeline, kind, b, vertexLayout) : null;
            // (GL's provoking vertex with flat varyings, and indexed fans: the vertices reordered)
            let index = s.index;
            if (this.pass && pipeline?.gpu && index?.type === INDEX_TYPE_UINT8 && (kind === 1 || kind === 2 && b[5])) {
                const first = kind === 1 ? b[2] : 0;
                const count = kind === 1 ? b[0] : index.size;
                if (!count) return;
                index = this.widenUint8Indices(index, first, count, restart);
                if (!index) return;
                if (kind === 1) b = [b[0], b[1], 0, b[3], b[4]];
            }
            const reorder = records?.reorder || (this.pass && pipeline?.gpu && !records ?
                this.provokingLast(pipeline, kind, b, topology, restart, index) : null);
            if (this.pass && pipeline?.gpu && !reorder && kind === 1 && index) {
                const bounded = this.robustIndices(index, b[2], b[0]);
                if (bounded !== index) {
                    index = bounded;
                    b = [b[0], b[1], 0, b[3], b[4]];
                }
            }
            const bufferShadows = this.graphicsBufferShadows(pipeline, !records && !packed && s.vertex,
                !reorder && (kind === 1 || kind === 2 && b[5]) && index, kind === 2 && b[0]);
            const p = this.state.graphics;
            let pass = this.pass;
            if (!pass || !p || !p.gpu) {
                if (p && p.error) this.warn("draw-pipeline", "draws with a failed pipeline are skipped");
                return;
            }
            let helperScratch;
            if (helperExtent) {
                const { width, height, size } = helperExtent;
                // A fresh word per pixel for this one primitive. Keep the
                // scratch private to the instrumented shader, including its
                // zero read offset used to prevent store forwarding.
                helperScratch = this.device.createBuffer({ size, usage: BUFFER.STORAGE, mappedAtCreation: true });
                new Uint32Array(helperScratch.getMappedRange(), 0, 2).set([width, height]);
                helperScratch.unmap();
                this.transient.push(helperScratch);
            }
            this.stats.draws++;
            const windowRaster = p.geometry?.largePoints || p.geometry?.bresenhamLine;
            const cull = windowRaster ? 0 : dynamic(DYNAMIC.CULL, p.desc.cull);
            const frontFace = windowRaster ? 0 : dynamic(DYNAMIC.FRONT, p.desc.front);
            const dyn = state => p.desc.dynamic.includes(state);
            // Only the scissor is constrained by the attachment extent.
            let viewport = this.drawViewport(p);
            if (windowRaster && viewport) viewport = [0, 0, s.passWidth, s.passHeight, viewport[4], viewport[5]];
            // An empty intersection cannot be expressed by omitting
            // setViewport: that reuses the previous draw's viewport.
            // A zero scissor preserves vertex side effects and emits no fragments.
            const outside = viewport && !p.geometry?.viewports && (viewport[0] >= s.passWidth ||
                viewport[0] + viewport[2] <= 0 || Math.min(viewport[1], viewport[1] + viewport[3]) >= s.passHeight ||
                Math.max(viewport[1], viewport[1] + viewport[3]) <= 0 || viewport[3] === 0);
            const discard = outside || dynamic(DYNAMIC.DISCARD, p.desc.discard) || cull === 3 && topology >= 3;
            // (a viewport flipped, or with its depths reversed: a variant of the vertex shader)
            const reversed = viewport && viewport[4] > viewport[5];
            const variant = (viewport && viewport[3] < 0 ? TRANSLATE.KEEP : 0) | (reversed ? TRANSLATE.REVERSE_DEPTH : 0);
            // (integer images sampled with samplers that repeat: their address modes in the shaders)
            const wraps = this.samplerWraps(p, 0);
            let q = wraps.length ? this.wrapVariant(p, variant, wraps) : variant ? this.vertexVariant(p, variant) : p;
            if (!q) return;
            // the stencil masks and reference of each face (the dynamic ones, or
            // the pipeline's): WebGPU's are one for both faces, so a draw whose
            // faces differ is drawn twice, a face each, the other culled
            const z = p.desc.depth;
            const stencil = !p.desc.discard && q.descriptor?.depthStencil?.stencilFront && dynamic(DYNAMIC.STENCIL_TEST, z?.stencil) && z;
            if (q.descriptor && p.desc.dynamic.some(state => DYNAMIC_RASTER.has(state))) {
                q = this.rasterVariant(q, p, topology, cull, frontFace, stencil);
                if (!q) return;
            }
            const depthAttachment = this.passInfo.depth, ds = q.descriptor?.depthStencil;
            if (ds && (depthAttachment?.depth_read_only && ds.depthWriteEnabled || depthAttachment?.stencil_read_only && ds.stencilWriteMask)) {
                q = this.variant(q, "read-only:" + depthAttachment.depth_read_only + ":" + depthAttachment.stencil_read_only, d =>
                    Object.assign(d, { depthStencil: Object.assign({}, ds, {
                        depthWriteEnabled: depthAttachment.depth_read_only ? false : ds.depthWriteEnabled,
                        stencilWriteMask: depthAttachment.stencil_read_only ? 0 : ds.stencilWriteMask,
                    }) }));
                if (!q) return;
            }
            const faceOf = back => {
                const fixed = back ? z.back : z.front;
                return { read: (dyn(6) ? back ? s.stencilBack[0] : s.stencilMasks[0] : fixed.read_mask) & 0xFF,
                    write: depthAttachment?.stencil_read_only ? 0 : (dyn(7) ? back ? s.stencilBack[1] : s.stencilMasks[1] : fixed.write_mask) & 0xFF,
                    reference: dyn(8) ? back ? s.stencilBack[2] : s.stencilReference : fixed.reference };
            };
            let faces = [{ face: null, cull: null }];
            const testStencil = !p.fragmentReplay?.depth || !!presented !== p.fragmentReplay.earlyDepth;
            if (stencil && testStencil) {
                const front = faceOf(false), back = faceOf(true);
                const same = front.read === back.read && front.write === back.write && front.reference === back.reference;
                // (lines and points are front faces; a pipeline culling one face draws the other)
                if (windowRaster || topology < 3 || cull === 2 || same) faces = [{ face: front, cull: null }];
                else if (cull === 1) faces = [{ face: back, cull: null }];
                else faces = [{ face: front, cull: "back" }, { face: back, cull: "front" }];
            }
            // (indexed strips: WebGPU wants the index format in the pipeline)
            const indexed = kind === 1 || kind === 2 && b[5];
            if (reorder && q.descriptor) {
                q = this.variant(q, "list:" + reorder.topology, d => Object.assign(d, { primitive: Object.assign({}, d.primitive,
                    { topology: reorder.topology, stripIndexFormat: undefined }) }));
                if (!q) return;
            }
            else if (indexed && (topology === 2 || topology === 4) && q.descriptor) {
                const format = index?.type === 1 ? "uint32" : "uint16";
                q = this.variant(q, "strip:" + format, d => Object.assign(d, { primitive: Object.assign({}, d.primitive, { stripIndexFormat: format }) }));
                if (!q) return;
            }
            if (q.descriptor && (vertexLayout !== p.vertexLayout || packed?.variant)) {
                const buffers = packed ? vertexLayout.packed : vertexLayout.buffers;
                q = this.variant(q, "vertex:" + JSON.stringify(buffers), d => Object.assign(d, { vertex: Object.assign({}, d.vertex, { buffers }) }));
                if (!q) return;
            }
            const fan = topology === 5;
            if (fan && kind !== 0 && !reorder) {
                this.warn("fan-indexed", "triangle fan has no usable index buffer");
                return;
            }
            // (a pipeline for other attachments: WebGPU would drop the whole batch for it)
            const attachments = q.attachments || (q.attachments = attachmentState(q.descriptor && q.descriptor.fragment ?
                q.descriptor.fragment.targets.map(t => t ? t.format : null) : [], q.descriptor && q.descriptor.depthStencil ? q.descriptor.depthStencil.format : "",
                q.descriptor && q.descriptor.multisample ? q.descriptor.multisample.count || 1 : 1));
            const rasterSamples = q.descriptor?.multisample?.count || 1;
            if (!this.passInfo.depth && !this.passInfo.colors.some(Boolean) && rasterSamples !== this.passInfo.samples) {
                if (precise || !this.canSplitDescriptorPass()) throw new Error("cannot switch attachmentless sample count");
                const query = this.endDescriptorPass();
                this.passDesc = { ...this.passDesc, placeholderSamples: rasterSamples };
                this.resumeDescriptorPass(query);
                pass = this.pass;
            }
            if (attachments !== this.passAttachments) {
                this.warn("attachments:" + attachments + ":" + this.passAttachments, "a draw's pipeline is for other attachments: " + attachments +
                    ", the pass's " + this.passAttachments + " (skipped)");
                return;
            }
            if (!mapped && p.desc.push_size && p.groups.has(p.push)) this.pushWrite(p);
            let coverage = presented;
            if (p.fragmentReplay && !presented) {
                if (precise || !this.canSplitDescriptorPass() || s.xfb.active || !!this.passInfo.depth !== p.fragmentReplay.depth ||
                    !p.fragmentReplay.targets && this.passInfo.colors.some(Boolean))
                    throw new Error("incompatible attachments or queries during ordered fragment replay");
                const [left, top, width, height] = pixel || this.drawScissor(p);
                const vertices = b[0];
                const primitives = [vertices, Math.floor(vertices / 2), vertices - 1, Math.floor(vertices / 3),
                    vertices - 2, vertices - 2][topology];
                const capacity = Math.max(0, primitives) * b[1] * width * height * p.fragmentReplay.frequency;
                if (!capacity) return;
                if (p.fragmentReplay.targets && primitives * b[1] !== 1)
                    throw new Error("color replay requires one captured primitive");
                const bytes = 20 + capacity * p.fragmentReplay.stride;
                if (!Number.isSafeInteger(bytes) || bytes > Math.min(this.device.limits.maxBufferSize,
                    this.device.limits.maxStorageBufferBindingSize)) throw new Error("fragment coverage exceeds the storage buffer limit");
                coverage = { buffer: this.scratch(bytes, BUFFER.STORAGE | BUFFER.COPY_DST), groups: Math.ceil(capacity / 64) };
                if (p.fragmentReplay.targets) this.device.queue.writeBuffer(coverage.buffer, 0, Uint32Array.of(capacity, 0, left, top, width));
            }
            // each face's pipeline (its masks, and the other face culled) and bind groups
            const draws = [];
            for (const { face, cull } of faces) {
                let f = q;
                if (presented) f = this.variant(q, "ordered-color", d => ({ ...d,
                    fragment: { ...d.fragment, entryPoint: "vx_present", targets: p.fragmentReplay.targets },
                    depthStencil: p.fragmentReplay.earlyDepth ? this.replayWithoutAttachmentTests(d.depthStencil) : d.depthStencil }));
                else if (p.fragmentReplay?.earlyDepth) f = this.variant(q, "early-depth-coverage", d => ({ ...d,
                    fragment: { ...d.fragment, entryPoint: "vx_cover", targets: [{ format: "r8uint" }] } }));
                else if (p.fragmentReplay?.depth) f = this.variant(q, "late-depth-coverage", d => ({ ...d,
                    depthStencil: this.replayWithoutAttachmentTests(d.depthStencil) }));
                if (face) f = this.maskedPipeline(f, face.read, face.write);
                if (f && cull) f = this.variant(f, "cull:" + cull, d => Object.assign(d, { primitive: Object.assign({}, d.primitive, { cullMode: cull }) }));
                if (f && precise) {
                    const counting = !!precise.query && !discard;
                    f = this.variant(f, "precise-occlusion:" + precise.slot + ":" + counting, d => precise.descriptor(d, counting));
                    if (!f) throw new PreciseOcclusionError("cannot instrument this fragment pipeline for precise occlusion");
                }
                if (!f) return;
                const groups = [];
                for (const group of p.groups.keys()) {
                    const bg = this.bindGroup(f, 0, group, undefined, helperScratch, bufferShadows);
                    if (!bg) return;
                    groups.push([group, bg]);
                }
                if (coverage) groups.push([3, this.fragmentReplayBinding(f.gpu, coverage, presented?.visibility)]);
                draws.push({ f, groups, reference: face ? face.reference : z && z.front ? z.front.reference : 0 });
            }
            let suspendedQuery = -1;
            if (!presented && coverage) {
                if (p.fragmentReplay.earlyDepth) {
                    coverage.visibility = this.beginEarlyDepthCoverage();
                    pass = this.pass;
                } else if (p.fragmentReplay.targets && this.activeQuery >= 0) {
                    // Late tests run when the replay colors reach the attachments.
                    suspendedQuery = this.endDescriptorPass();
                    this.resumePass(true);
                    pass = this.pass;
                }
            }
            if (records) pass.setVertexBuffer(0, records.buffer);
            else if (packed) packed.buffers.forEach((buffer, slot) => { if (buffer) pass.setVertexBuffer(slot, buffer); });
            else {
                // (the pipeline's bindings only: others may be bound where WebGPU refuses; one with
                // nothing bound reads zeros, as WebGPU would drop the whole batch for it)
                for (const { binding: slot } of p.desc.buffers) {
                    const v = s.vertex[slot], m = v && this.memory(v.memory);
                    if (slot >= 8) continue;
                    if (m) pass.setVertexBuffer(slot, m.buffer, v.offset, Math.min(v.size, m.buffer.size - v.offset));
                    else {
                        this.warn("vertex-unbound" + slot, "vertex binding " + slot + " has nothing bound (zeros)");
                        if (!this.zeroVertices) this.zeroVertices = this.device.createBuffer({ size: 1 << 16, usage: BUFFER.VERTEX });
                        pass.setVertexBuffer(slot, this.zeroVertices);
                    }
                }
            }
            if (viewport) {
                let [x, y, w, h, near, far] = viewport;
                // (flipped by the pipeline's variant: the rows it covers)
                if (h < 0) { y += h; h = -h; }
                // Preserve the NDC transform when only part of the viewport is visible.
                if (reversed) [near, far] = [far, near];
                if (!outside) pass.setViewport(x, y, w, h, Math.max(0, Math.min(1, near)), Math.max(0, Math.min(1, far)));
            }
            pass.setScissorRect(...(discard ? [0, 0, 0, 0] : pixel || this.drawScissor(p)));
            const blend = p.desc.dynamic.includes(4) && s.blend ? s.blend : p.desc.blend_constants;
            if (p.constantAlpha) pass.setBlendConstant({ r: blend[3], g: blend[3], b: blend[3], a: blend[3] });
            else pass.setBlendConstant({ r: blend[0], g: blend[1], b: blend[2], a: blend[3] });
            if ((kind === 1 || kind === 2 && b[5]) && !reorder) {
                const buffer = index?.buffer || this.memory(index?.memory)?.buffer;
                if (!buffer) return;
                pass.setIndexBuffer(buffer, index.type === 1 ? "uint32" : "uint16", index.offset,
                    Math.min(index.size, buffer.size - index.offset));
            }
            this.substitutes = null;
            const viewports = p.geometry?.viewports;
            if (viewports) {
                pass.setPipeline(p.gpu);
                for (const [index, { viewport, scissor }] of viewports.entries()) {
                    pass.setViewport(...viewport);
                    pass.setScissorRect(...scissor);
                    pass.draw(records.count, 1, 0, index);
                }
                pass.setViewport(0, 0, s.passWidth, s.passHeight, 0, 1);
                pass.setScissorRect(0, 0, s.passWidth, s.passHeight);
            } else for (const { f, groups, reference } of draws) {
                pass.setPipeline(f.gpu);
                for (const [group, bg] of groups) pass.setBindGroup(group, bg);
                pass.setStencilReference(reference);
                if (!this.issueDraw(pass, b, kind, reorder, fan,
                    p.implicitMip && topology === 3 && !s.xfb.active)) return;
            }
            if (coverage && !presented) {
                const query = this.endDescriptorPass();
                const aliases = this.orderedAliasBank(p.fragmentReplay, 0);
                const stage = aliases?.variant || p.fragmentReplay;
                if (p.desc.push_size && stage.groups.has(p.push)) this.pushWrite(p);
                const writable = aliases ? undefined : this.writableBuffers(stage, 0);
                const groups = Array.from(stage.groups.keys(), group => [group, this.bindGroup(stage, 0, group, writable, undefined, aliases?.shadows)]);
                if (groups.some(([, bg]) => !bg)) throw new Error("unbound fragment replay descriptor");
                groups.push([3, this.fragmentReplayBinding(stage.gpu, coverage, coverage.visibility)]);
                const encoder = this.encoder();
                for (let i = 0; i < coverage.groups; i++) {
                    const work = encoder.beginComputePass();
                    work.setPipeline(stage.gpu);
                    for (const [group, bg] of groups) work.setBindGroup(group, bg);
                    work.dispatchWorkgroups(1);
                    work.end();
                }
                // Vertex capture already counted this draw, even when replay spans multiple tiles.
                if (!p.geometry?.stageOrdering) this.stats.stageOrderedDraws = (this.stats.stageOrderedDraws || 0) + 1;
                aliases?.publish();
                const lateQuery = suspendedQuery >= 0 ? suspendedQuery : query;
                this.resumeDescriptorPass(stage.earlyDepth ? -1 : lateQuery);
                if (stage.targets) {
                    this.draw(b, kind, true, records, pixel, coverage);
                    this.stats.orderedColorDraws = (this.stats.orderedColorDraws || 0) + 1;
                }
                // The early tests already counted in the visibility pass.
                if (stage.earlyDepth) this.beginNativeQuery(query);
            }
            if (helperScratch) this.stats.helperQueryDraws++;
            // Writeback ends this segment and reduces its occlusion attachment.
            if (precise) precise.bound += countBound;
            if (mapped) this.writeDescriptorBank(this.descriptorMappings.get(p.groups));
        }

        /** A draw's call, its pipeline and state set: false when it cannot be drawn */
        issueDraw(pass, b, kind, reorder, fan, implicitMip) {
            if (reorder) {
                pass.setIndexBuffer(reorder.buffer, "uint32");
                if (reorder.args) pass.drawIndexedIndirect(reorder.args, 0);
                // (the vertices from the draw's first: its vertex index kept)
                else pass.drawIndexed(reorder.count, b[1], reorder.first ?? 0, b[2], b[3]);
            }
            else if (kind === 0 && fan) {
                if (b[0] < 3) return false;
                pass.setIndexBuffer(this.fanIndices(b[0]), "uint32");
                pass.drawIndexed(3 * (b[0] - 2), b[1], 0, b[2], b[3]);
            }
            else if (kind === 0) pass.draw(b[0], b[1], b[2], b[3]);
            // Bound command expansion on large meshes. Leave non-mipped
            // views on the single-draw path.
            else if (kind === 1 && implicitMip && b[1] === 1 && b[0] > 3 && b[0] <= 3 * 4096 &&
                Array.from(this.state.groups[0].values()).some(({ descriptors }) =>
                    Array.from(descriptors.values()).some(d => d.type <= 2 && this.objects.get(d.rid)?.mips > 1))) {
                for (let i = 0; i + 2 < b[0]; i += 3) pass.drawIndexed(3, 1, b[2] + i, b[3] | 0, b[4]);
            }
            else if (kind === 1) pass.drawIndexed(b[0], b[1], b[2], b[3] | 0, b[4]);
            else {
                const m = this.memory(b[0]);
                if (!m) return false;
                const offset = b[1] + b[2] * 0x100000000;
                for (let i = 0; i < b[3]; i++) {
                    if (b[5]) pass.drawIndexedIndirect(m.buffer, offset + i * b[4]);
                    else pass.drawIndirect(m.buffer, offset + i * b[4]);
                }
            }
            return true;
        }

        drawViewport(p) {
            const { dynamic, viewport } = p.desc;
            if ((dynamic.includes(0) || dynamic.includes(DYNAMIC.VIEWPORT_COUNT)) && this.state.viewport) return this.state.viewport;
            return viewport ? [viewport.x, viewport.y, viewport.width, viewport.height, viewport.minDepth, viewport.maxDepth] : null;
        }

        capturedSamplerVariant(stage, wraps) {
            const variants = stage.samplerVariants ??= new Map();
            const key = wraps.flat().join(",");
            if (variants.has(key)) return variants.get(key);
            const { capture, entryPoint, constants } = stage.replaySource;
            const translate = slots => capture(slots, wraps);
            const t = translate([]);
            if (t.error) throw new Error(t.error);
            const packed = this.packCapturedUniforms(this.compactStageBindings(t), stage.push);
            const module = this.device.createShaderModule({ code: "diagnostic(off, derivative_uniformity);\n" + packed.wgsl });
            const gpu = stage.forceBank ? null : this.device.createComputePipeline({ layout: "auto", compute: { module, entryPoint, constants } });
            const variant = { ...stage, gpu, bindGroups: new Map(), aliasVariants: new Map(), unpacked: null,
                replaySource: { ...stage.replaySource, capture: translate } };
            if (variants.size >= 32) variants.delete(variants.keys().next().value);
            variants.set(key, variant);
            return variant;
        }

        /** GPU capture and expansion between the two halves of a render pass. */
        emitGeometry(p, b, kind) {
            const d = this.passDesc;
            const g = p.geometry, layout = g.layout;
            if (g.stageOrdering && b[0] % layout.input !== 0)
                throw new Error("ordered stages require a draw of complete primitives");
            const preserveQueries = g.atomicVertex || g.stageOrdering || (g.bresenhamLine || g.largePoints) && d.split_attachments;
            const canSplit = preserveQueries ? this.canSplitDescriptorPass() && (g.atomicVertex || !this.preciseOcclusion) : !d.occlusion && !this.preciseOcclusion &&
                !d.colors.some(color => color?.store === 1 || color?.resolve && !g.bresenhamLine) &&
                !(d.depth && (d.depth.store === 1 || d.depth.stencil_store === 1 || d.depth.resolve));
            if (kind > 1 || this.state.xfb.active || !canSplit)
                throw new Error("experimental geometry requires a direct draw and persistent attachments without queries or resolves");
            const [vertices, instances, first, fourth, fifth] = b;
            const indexed = kind === 1;
            const firstVertex = indexed ? fourth : first;
            const firstInstance = indexed ? fifth : fourth;
            let capture = indexed ? g.capture.indexed : g.capture;
            if (g.stageOrdering && capture) {
                this.swizzleCopies(capture, 0);
                const wraps = this.samplerWraps(capture, 0);
                if (wraps.length) capture = this.capturedSamplerVariant(capture, wraps);
            }
            const expanded = g.cull || g.polygon || g.largePoints || g.bresenhamLine || g.stageOrdering;
            const overlapping = (g.cull || g.polygon) && p.desc.topology !== 3 || g.bresenhamLine && p.desc.topology === 2;
            const prims = overlapping ? Math.max(0, vertices - layout.input + 1) : Math.floor(vertices / layout.input);
            const perInstance = overlapping ? vertices : prims * layout.input;
            const inputs = perInstance * instances, invocations = prims * instances * layout.invocations;
            const { passWidth, passHeight } = this.state;
            const columns = Math.max(passWidth, passHeight);
            const count = invocations * layout.list * (g.bresenhamLine ? columns : 1);
            if (!invocations) return null;
            const sourceBytes = inputs * g.sourceStride, recordBytes = count * layout.stride * 4;
            const extraBytes = expanded ? [] : [inputs * 4, invocations * layout.max_vertices * layout.stride * 4];
            const bytes = g.stageOrdering ? [sourceBytes] : [sourceBytes, recordBytes, ...extraBytes];
            const limit = Math.min(this.device.limits.maxStorageBufferBindingSize, this.device.limits.maxBufferSize);
            const workgroups = [inputs, g.bresenhamLine ? columns : invocations].map(size => Math.ceil(size / 64));
            const maxGroups = this.device.limits.maxComputeWorkgroupsPerDimension;
            if (bytes.some(size => size > limit) || workgroups.some(size => size > maxGroups) || g.bresenhamLine && invocations > maxGroups)
                throw new Error("geometry draw exceeds the WebGPU scratch or dispatch limit");
            const parameters = new Uint32Array(28);
            parameters.set([firstVertex, perInstance, firstInstance, instances, 0, inputs]);
            const indexResources = [];
            if (indexed) {
                if (!capture) throw new Error("indexed vertex capture exceeds the available storage bindings");
                const index = this.state.index, memory = index && this.memory(index.memory);
                const indexSize = index && (index.type === INDEX_TYPE_UINT8 ? 1 : [2, 4][index.type]);
                if (!memory || !indexSize || index.offset % indexSize)
                    throw new Error("vertex capture requires an aligned index buffer of supported width");
                const available = Math.floor(Math.min(index.size, memory.size - index.offset) / indexSize) - first;
                const readable = Math.max(0, Math.min(available, perInstance));
                parameters[10] = perInstance - readable;
                const alignment = this.device.limits.minStorageBufferOffsetAlignment;
                const start = readable ? index.offset + first * indexSize : 0;
                const offset = Math.floor(start / alignment) * alignment;
                const size = Math.max(4, align(start - offset + readable * indexSize, 4));
                if (size > limit) throw new Error("vertex capture index range exceeds the WebGPU storage limit");
                parameters.set([start - offset, indexSize], 6);
                if (g.bresenhamLine && p.desc.topology === 2) {
                    const restart = p.desc.dynamic.includes(DYNAMIC.RESTART) ?
                        this.state.raster.get(DYNAMIC.RESTART) ?? p.desc.restart : p.desc.restart;
                    if (restart) parameters[11] = 2 ** (indexSize * 8) - 1;
                }
                indexResources.push([969, memory.buffer, { offset, size }]);
            }
            const [captured, records, ids, emitted] = bytes.map((size, i) => this.scratch(size,
                BUFFER.STORAGE | (i === 1 || g.stageOrdering ? BUFFER.VERTEX : i === 2 ? BUFFER.COPY_DST : 0)));
            if (ids) {
                const indices = new Uint32Array(inputs);
                for (let i = 0; i < inputs; i++) indices[i] = i;
                this.device.queue.writeBuffer(ids, 0, indices);
            }
            const uniform = words => {
                const buffer = this.scratch(words.byteLength, BUFFER.UNIFORM | BUFFER.COPY_DST);
                this.device.queue.writeBuffer(buffer, 0, words);
                return buffer;
            };
            const verticesBound = g.sourceSlots.map(slot => {
                const v = this.state.vertex[slot], m = v && this.memory(v.memory);
                if (!m || m.buffer.size > limit || v.offset > 0xffffffff) throw new Error("geometry capture has an unavailable vertex buffer");
                if (this.state.vertexStrides[slot] !== undefined && this.state.vertexStrides[slot] !== p.desc.buffers.find(b => b.binding === slot)?.stride)
                    throw new Error("geometry capture requires the pipeline's vertex stride");
                parameters[12 + slot] = v.offset;
                parameters[20 + slot] = Math.max(0, Math.min(v.size ?? m.size, m.size - v.offset));
                return [961 + slot, m.buffer];
            });
            const viewport = this.drawViewport(p) || [0, 0, passWidth, passHeight];
            const geometryParameters = new Uint32Array(g.largePoints || g.bresenhamLine ? 12 : 4);
            geometryParameters.set([prims * instances, expanded ? perInstance : g.sourceStride / 4, prims, Number(viewport[3] < 0)]);
            if (g.largePoints || g.bresenhamLine)
                new Float32Array(geometryParameters.buffer).set([...viewport.slice(0, 4), passWidth, passHeight, columns,
                    g.largePoints ? p.desc.max_point_size || 64 : 0], 4);
            const serialVertex = !!(p.desc.experimental_serial_graphics_stages & 1);
            const captureParams = serialVertex ? Array.from({ length: Math.ceil(inputs / 64) }, (_, group) => {
                const words = parameters.slice();
                words[9] = group * 64;
                return words;
            }) : [parameters];
            const steps = captureParams.map(words =>
                [capture, [[960, uniform(words)], ...verticesBound, ...indexResources, [970, captured]]]);
            if (g.expand) {
                const expansion = [[960, uniform(geometryParameters)], [961, captured]];
                if (expanded) expansion.push([962, records]);
                else expansion.push([962, ids], [963, emitted], [964, records]);
                steps.push([g.expand, expansion]);
            }
            if (p.desc.push_size && (capture.groups.has(p.push) || g.expand?.groups.has(p.push))) this.pushWrite(p);
            const query = this.endDescriptorPass();
            const aliases = g.stageOrdering && this.orderedAliasBank(capture, 0);
            if (aliases) for (const step of steps) if (step[0] === capture) step[0] = aliases.variant;
            const groups = steps.map(([stage, internal]) => {
                const shadows = aliases && stage === aliases.variant ? aliases.shadows : undefined;
                const writable = g.stageOrdering && !shadows ? this.writableBuffers(stage, 0) : undefined;
                const result = [...stage.groups.keys()].map(index => [index, this.bindGroup(stage, 0, index, writable, undefined, shadows)]);
                if (result.some(([, group]) => !group)) throw new Error("geometry capture has an unbound descriptor");
                result.push([g.own, this.device.createBindGroup({ layout: stage.gpu.getBindGroupLayout(g.own),
                    entries: internal.map(([binding, buffer, range]) => ({ binding, resource: { buffer, ...range } })) })]);
                return result;
            });
            let pass = this.encoder().beginComputePass();
            for (const [i, [stage]] of steps.entries()) {
                if (serialVertex && i > 0) {
                    pass.end();
                    pass = this.encoder().beginComputePass();
                }
                pass.setPipeline(stage.gpu);
                for (const [binding, group] of groups[i]) pass.setBindGroup(binding, group);
                pass.dispatchWorkgroups(serialVertex ? 1 : workgroups[i], i === 1 && g.bresenhamLine ? invocations : 1);
            }
            pass.end();
            if (aliases) aliases.publish();
            if (preserveQueries) this.resumeDescriptorPass(query);
            else this.resumePass();
            const stat = g.stageOrdering ? "stageOrderedDraws" : g.bresenhamLine ? "bresenhamDraws" :
                g.polygon ? "nonSolidDraws" : g.cull ? "cullDistanceDraws" : "geometryDraws";
            if (g.polygon || !g.largePoints) this.stats[stat] = (this.stats[stat] || 0) + 1;
            if (g.reverseStageOrdering) this.stats.reverseStagePrimitives = (this.stats.reverseStagePrimitives || 0) + 1;
            if (g.largePoints) this.stats.largePointDraws = (this.stats.largePointDraws || 0) + 1;
            if (indexed) this.stats.indexedCaptureDraws = (this.stats.indexedCaptureDraws || 0) + 1;
            return { count, buffer: g.stageOrdering ? captured : records };
        }

        // ------------------------------------------------------------------
        // Transform feedback (VK_EXT_transform_feedback): WebGPU's vertex
        // stage cannot write storage buffers, so a draw that captures runs
        // its vertex shader as a compute shader first (vx/naga/src/xfb.rs),
        // in a compute pass between two halves of the render pass, into
        // scratch buffers copied where the transform feedback buffers are
        // (a vertex buffer and a capture buffer may be one memory, which a
        // dispatch cannot have as storage both read and written). The
        // primitives that fit are counted here, as are counters and queries.
        // Indexed draws assemble complete primitives between restart markers.

        /** XFB_BEGIN (`begin`) or XFB_END: the bytes captured from each counter (End: into it) */
        xfbBegin(b, begin) {
            const x = this.state.xfb, first = b[0], count = b[1];
            if (begin) { x.active = true; x.written = [0, 0, 0, 0]; }
            for (let i = 0; i < count; i++) {
                const rid = b[2 + 3 * i], offset = b[3 + 3 * i] + b[4 + 3 * i] * 0x100000000, slot = first + i;
                if (!rid || slot > 3) continue;
                const key = rid + ":" + offset;
                if (begin) { x.written[slot] = this.xfbCounters.get(key) || 0; continue; }
                this.xfbCounters.set(key, x.written[slot]);
                const m = this.memory(rid);
                if (m && offset + 4 <= m.buffer.size) this.device.queue.writeBuffer(m.buffer, offset, new Uint32Array([x.written[slot]]));
            }
            if (!begin) x.active = false;
        }

        /** a capturing draw's compute pipeline (made at its first draw), or null */
        xfbPipeline(p, indexed) {
            const key = indexed ? "xfbIndexed" : "xfb";
            if (p[key] !== undefined) return p[key];
            p[key] = null;
            try {
                const vs = p.vertexSource, d = p.desc;
                // (its own resources in a group the vertex shader does not use)
                const group = [0, 1, 2, 3].find(g => !p.groups.has(g));
                if (group === undefined) throw new Error("the vertex shader uses every bind group");
                const words = [group, d.attributes.length];
                for (const a of d.attributes) words.push(a.location, a.binding, a.format, a.offset);
                words.push(d.buffers.length);
                for (const v of d.buffers) words.push(v.binding, v.stride, v.rate ? 1 : 0);
                const t = this.translateXfb(vs.shader, p.push, p.storage, words, vs.stage.robust_images ?? d.robust_images);
                if (t.error) throw new Error(t.error);
                const st = this.stageState(t, vs.stage);
                const module = this.device.createShaderModule({ code: "diagnostic(off, derivative_uniformity);\n" + t.wgsl });
                const gpu = this.device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: indexed ? "vx_xfb_indexed" : "vx_xfb", constants: st.constants } });
                const groups = new Map();
                for (const [g, binding, kind] of st.entry ? st.entry.bindings : []) {
                    if (!groups.has(g)) groups.set(g, new Map());
                    groups.get(g).set(binding, kind);
                }
                p[key] = { kind: "pipeline", gpu, groups, push: p.push, bindGroups: new Map(), group, strides: t.xfb.strides, buffers: t.xfb.buffers,
                    slots: t.xfb.slots };
            } catch (error) {
                this.warn("xfb:" + error.message, "a capturing draw's compute shader failed: " + error.message);
            }
            return p[key];
        }

        async captureIndexed(p, b, topology, restart) {
            const [count, instances, first, base, firstInstance] = b;
            if (!count || !instances) return;
            if (!this.canSplitDescriptorPass()) throw new Error("indexed feedback requires a splittable pass");
            const width = LIST_VERTICES[topology] || (topology === 2 ? 2 : 3);
            if (topology > 5) throw new Error("unsupported indexed feedback topology " + topology);
            const { indices, segments } = await this.indexSegments(count, first, restart);
            const step = LIST_VERTICES[topology] || 1;
            const length = n => Math.max(0, Math.floor((n - width) / step) + 1) * width;
            const total = segments.reduce((sum, [, n]) => sum + length(n), 0);
            if (!total) return;
            if (total * 4 > this.device.limits.maxStorageBufferBindingSize)
                throw new Error("indexed feedback exceeds the storage binding limit");
            const assembled = new Uint32Array(total);
            let at = 0;
            for (const [start, n] of segments) {
                for (let i = 0; i + width <= n; i += step) {
                    // Match vx_xfb_at winding and the fan's provoking vertex.
                    // Typed array writes convert missing (robust) indices to zero.
                    const j = start + i;
                    if (topology === 5) {
                        assembled[at++] = indices[j + 1];
                        assembled[at++] = indices[j + 2];
                        assembled[at++] = indices[start];
                    } else if (topology === 4 && (i & 1)) {
                        assembled[at++] = indices[j];
                        assembled[at++] = indices[j + 2];
                        assembled[at++] = indices[j + 1];
                    } else {
                        for (let k = 0; k < width; k++) assembled[at++] = indices[j + k];
                    }
                }
            }
            this.capture(p, [total, instances, base, firstInstance], [0, 0, 1, 3][width], assembled);
        }

        /** The vertices of draw `b` (vertices, instances, first vertex, first instance) captured */
        capture(p, b, topology = p.desc.topology, indices = null) {
            const x = this.state.xfb;
            const vertices = LIST_VERTICES[topology] || (topology === 2 ? 2 : topology === 4 || topology === 5 ? 3 : 0);
            if (!vertices) { this.warn("xfb-topology", "unsupported capture topology " + topology); return; }
            const c = this.xfbPipeline(p, !!indices);
            if (!c) return;
            const [count, instances, firstVertex, firstInstance] = b;
            // Transform feedback emits complete primitives, duplicating shared
            // vertices in strips and fans. Buffer limits and queries count primitives.
            const primitives = LIST_VERTICES[topology] ? Math.floor(count / vertices) : Math.max(0, count - vertices + 1);
            const needed = primitives * instances;
            // the primitives that fit in every buffer the shader captures into
            let fit = needed;
            for (const buffer of c.buffers) {
                const bound = x.buffers[buffer], stride = c.strides[buffer];
                if (!bound || !stride) { fit = 0; break; }
                fit = Math.min(fit, Math.max(0, Math.floor((bound.size - x.written[buffer]) / (stride * vertices))));
            }
            if (this.xfbQuery) { this.xfbQuery.written += fit; this.xfbQuery.needed += needed; }
            const limit = fit * vertices;
            if (!limit) return;
            this.stats.captures = (this.stats.captures || 0) + 1;
            if (p.desc.push_size && p.groups.has(p.push)) this.pushWrite(p);
            const groups = [];
            for (const group of c.groups.keys()) {
                const bg = this.bindGroup(c, 0, group);
                if (!bg) return;
                groups.push([group, bg]);
            }
            // the parameters (VxXfbParams), the vertex buffers' memories, the scratch buffers
            const params = new Uint32Array(20);
            params.set([firstVertex, primitives * vertices, firstInstance, instances, 0, limit, topology]);
            const entries = [];
            for (const slot of c.slots) {
                const v = this.state.vertex[slot], m = v && this.memory(v.memory);
                if (!m) { this.warn("xfb-vertex", "a capture without its vertex buffer"); return; }
                params[12 + slot] = v.offset;
                entries.push({ binding: 961 + slot, resource: { buffer: m.buffer } });
            }
            const uniform = this.device.createBuffer({ size: params.byteLength, usage: BUFFER.UNIFORM | BUFFER.COPY_DST });
            this.transient.push(uniform);
            this.device.queue.writeBuffer(uniform, 0, params);
            entries.push({ binding: 960, resource: { buffer: uniform } });
            if (indices) {
                const buffer = this.scratch(indices.byteLength, BUFFER.STORAGE | BUFFER.COPY_DST);
                this.device.queue.writeBuffer(buffer, 0, indices);
                entries.push({ binding: 969, resource: { buffer } });
            }
            const scratch = [];
            for (const buffer of c.buffers) {
                const bytes = limit * c.strides[buffer];
                const s = this.scratch(bytes, BUFFER.STORAGE | BUFFER.COPY_SRC);
                scratch.push([buffer, s, bytes]);
                entries.push({ binding: 970 + buffer, resource: { buffer: s } });
            }
            groups.push([c.group, this.device.createBindGroup({ layout: c.gpu.getBindGroupLayout(c.group), entries })]);
            // between the halves of the render pass
            const resume = !!this.pass;
            this.endPasses();
            const encoder = this.encoder();
            const pass = encoder.beginComputePass();
            pass.setPipeline(c.gpu);
            for (const [group, bg] of groups) pass.setBindGroup(group, bg);
            pass.dispatchWorkgroups(Math.ceil(limit / 64));
            pass.end();
            for (const [buffer, s, bytes] of scratch) {
                const bound = x.buffers[buffer], m = this.memory(bound.memory);
                if (m) encoder.copyBufferToBuffer(s, 0, m.buffer, bound.offset + x.written[buffer], Math.min(bytes, m.buffer.size - bound.offset - x.written[buffer]));
                x.written[buffer] += bytes;
            }
            if (resume) this.resumePass();
        }

        /** The render pass again after a capture's compute pass: as it was begun, its attachments loaded */
        resumePass(keepOcclusion = false) {
            const d = JSON.parse(JSON.stringify(this.passDesc));
            for (const c of d.colors) if (c) {
                if (c.store === 1 && !this.preciseOcclusion && !d.split_attachments)
                    this.warn("resume-discard", "a pass ended in its middle (a capture, a copy of an attachment it samples) whose attachments it discards");
                c.load = 0;
            }
            if (d.depth) { d.depth.load = 0; d.depth.stencil_load = 0; }
            // (its occlusion queries go on in no pass: an occlusion query across a capture counts its first half)
            if (!this.preciseOcclusion && !keepOcclusion) d.occlusion = 0;
            const pipeline = this.state.graphics;
            this.beginPass(d, this.preciseOcclusion);
            this.state.graphics = pipeline;
        }

        /** A sampled depth or stencil aspect can share its read-only attachment. */
        attachmentConflict(v) {
            if (!this.passTextures?.has(v.texture.texture)) return false;
            const d = this.passInfo.depth, view = d && this.objects.get(d.view);
            if (view?.texture !== v.texture) return true;
            const aspects = v.aspect & (ASPECT.DEPTH | ASPECT.STENCIL);
            return !aspects || !!((aspects & ASPECT.DEPTH && !d.depth_read_only) || (aspects & ASPECT.STENCIL && !d.stencil_read_only));
        }

        /**
         * A draw that samples a texture attached to its pass (an input
         * attachment of its own subpass: framebuffer fetch, ANGLE's advanced
         * blending): WebGPU samples no attachment of the pass it is in, so
         * the pass ends, each such texture is copied, the pass goes on and
         * the draw samples the copies (what the attachments held before it,
         * the non-coherent behaviour). Copy multisampled colors sample by sample.
         */
        attachmentCopies(p) {
            this.substitutes = null;
            if (!this.passTextures || !this.passTextures.size) return;
            const views = new Map();
            for (const [group, used] of p.groups) {
                for (const [binding, kind] of used) {
                    // (push constants share a group with the last set when there are 4)
                    if (group === p.push && binding === PUSH_BINDING || samplerBinding(binding) || !/^texture/.test(kind)) continue;
                    const d = this.boundDescriptor(p, 0, group, binding);
                    const v = d && this.objects.get(d.rid);
                    if (v && v.kind === "view" && copyMode(v, kind) !== "sampleLayers" && this.attachmentConflict(v)) views.set(v, d.type === 10);
                }
            }
            if (!views.size) return;
            const query = this.endDescriptorPass();
            const substitutes = new Map();
            for (const [v, input] of views) {
                const t = v.texture;
                const layer = v.baseLayer + (this.passDesc?.view_index || 0);
                if (t.samples === 4 && !v.f.depth && !t.rgba32Samples) {
                    const copy = this.device.createTexture({ size: [t.width, t.height], format: v.f.gpu, sampleCount: 4,
                        usage: TEXTURE.TEXTURE_BINDING | TEXTURE.RENDER_ATTACHMENT });
                    this.transient.push(copy);
                    const target = copy.createView();
                    this.transferColorSamples(this.attachment(t, v.baseMip, layer, v.f.gpu), target, v.f,
                        [0, 0, t.width, t.height], 0, 0, true);
                    substitutes.set(v, target);
                    continue;
                }
                if (t.samples > 1) {
                    this.warn("fetch-ms", "a draw reading its multisampled attachment reads it as it is (not done)");
                    continue;
                }
                const copy = this.device.createTexture({ size: [t.width, Math.max(1, t.height), t.volume ? t.depth : t.layers], dimension: t.volume ? "3d" : "2d",
                    format: t.texture.format, mipLevelCount: t.mips, usage: TEXTURE.TEXTURE_BINDING | TEXTURE.COPY_DST });
                this.transient.push(copy);
                for (let mip = v.baseMip; mip < v.baseMip + v.mips; mip++) {
                    const width = Math.max(1, t.width >> mip), height = Math.max(1, Math.max(1, t.height) >> mip);
                    this.encoder().copyTextureToTexture({ texture: t.texture, mipLevel: mip, origin: [0, 0, t.volume ? 0 : v.baseLayer] },
                        { texture: copy, mipLevel: mip, origin: [0, 0, t.volume ? 0 : v.baseLayer] },
                        [width, height, t.volume ? Math.max(1, t.depth >> mip) : v.layers]);
                }
                substitutes.set(v, copy.createView(input ? { ...v.descriptor, dimension: "2d",
                    baseArrayLayer: layer, arrayLayerCount: 1 } : v.descriptor));
            }
            this.resumeDescriptorPass(query);
            this.substitutes = substitutes;
        }

        /** The compute shader of a capturing draw (vx_translate_xfb), naga loaded */
        translateXfb(shader, push, storage, words, robustImages, slots = [], robustBuffers = false, wraps = []) {
            const software = this.device.features && !this.device.features.has("shader-f16") &&
                (spirvCapability(shader, 9) || spirvCapability(shader, 4433) || spirvCapability(shader, 4434));
            words.push((robustImages ? TRANSLATE.ROBUST_IMAGES : 0) | (robustBuffers ? TRANSLATE.ROBUST_FIXED_BUFFERS : 0) | (software ? TRANSLATE.SOFTWARE_HALF : 0) |
                (wraps.length ? 1 << 22 : 0));
            if (wraps.length) words.push(wraps.length, ...wraps.flat());
            words.push(...slots);
            const naga = this.naga;
            const input = naga.vx_alloc(shader.spirv.length);
            new Uint8Array(naga.memory.buffer, input, shader.spirv.length).set(shader.spirv);
            const list = storage.length ? naga.vx_alloc(storage.length * 4) : 0;
            if (list) new Uint32Array(naga.memory.buffer, list, storage.length).set(storage);
            const desc = naga.vx_alloc(words.length * 4);
            new Uint32Array(naga.memory.buffer, desc, words.length).set(words);
            let out;
            try {
                out = naga.vx_translate_xfb(input, shader.spirv.length, push, PUSH_BINDING, list, storage.length, desc, words.length);
            } catch (error) {
                this.naga = null;
                throw error;
            }
            naga.vx_free(input, shader.spirv.length);
            if (list) naga.vx_free(list, storage.length * 4);
            naga.vx_free(desc, words.length * 4);
            const length = new DataView(naga.memory.buffer).getUint32(out, true);
            const text = new TextDecoder().decode(new Uint8Array(naga.memory.buffer, out + 4, length));
            naga.vx_free(out, length + 4);
            const translated = JSON.parse(text);
            if ((software || translated.halfLayouts) && !translated.error) {
                translated.softwareHalf = translated.wgsl.includes("enable f16;");
                translated.wgsl = softwareHalf(translated.wgsl, translated.halfLayouts, translated.entries);
            }
            return translated;
        }

        pushBytes(p) {
            if (!p.desc.push_ranges) return this.state.push;
            const active = p.desc.stages.reduce((mask, stage) => mask | stage.stage, 0);
            const bytes = new Uint8Array(256);
            for (const [offset, size, stages] of p.desc.push_ranges) {
                const available = active & stages;
                const values = this.state.stagedPush.get(available & -available);
                // Vulkan updates all stages of the layout's overlapping ranges together.
                if (values) bytes.set(values.subarray(offset, offset + size), offset);
            }
            return bytes;
        }

        /** Push constants into the push buffer before the pass that uses them. */
        pushWrite(p) {
            const s = this.state;
            if (s.pushWritten === s.pushVersion && s.pushRanges === p.desc.push_ranges && this.pushBuffer) return;
            if (!this.pushBuffer || this.pushUsed + 256 > this.pushBuffer.size) {
                this.pushBuffer = this.device.createBuffer({ size: 256 * 256, usage: BUFFER.STORAGE | BUFFER.COPY_DST });
                this.pushUsed = 0;
            }
            s.pushOffset = this.pushUsed;
            this.pushUsed += 256;
            // (queue writes go before the encoder's work: each place is written once, before the submit that reads it)
            this.device.queue.writeBuffer(this.pushBuffer, s.pushOffset, this.pushBytes(p));
            s.pushWritten = s.pushVersion;
            s.pushRanges = p.desc.push_ranges;
        }

        dispatch(b, indirect, specialized = false) {
            const p = this.state.compute;
            if (!specialized && p) {
                const packAliases = !p.deferredSources && p.gpu && !p.serialLimit && this.needsDescriptorBank(p, 1);
                if (packAliases || p.deferredSources || p.gpu &&
                    (this.state.nullGroups?.[1].size || !p.serialLimit && this.hasQueryBorder(1) || !this.storageMirrorBindings(p, 1).next().done))
                    return this.withResourcePipeline(p, 1, () => this.dispatch(b, indirect, true), packAliases);
            }
            if (!p?.gpu) return;
            this.stats.dispatches++;
            const base = !indirect && b.length === 6 && (b[3] || b[4] || b[5]) ? b.slice(3) : null;
            if (p.serialLimit) {
                const variant = base ? this.wrapComputeVariant(p, [], base) : p;
                if (variant) return this.dispatchSerial(variant, b.slice(0, 3), indirect);
                return;
            }
            const mapped = this.descriptorMappings.has(p.groups);
            if (!mapped && p.desc.push_size && p.groups.has(p.push)) this.pushWrite(p);
            this.endPass();
            if (mapped && !this.prepareDescriptorBank(p, 1)) return;
            this.swizzleCopies(p, 1);
            // (integer images sampled with samplers that repeat: a variant of the shader)
            const wraps = this.samplerWraps(p, 1);
            const q = wraps.length || base ? this.wrapComputeVariant(p, wraps, base) : p;
            if (!q) return;
            // (the bind groups first: their copies are outside the compute pass)
            const writable = this.writableBuffers(p);
            let replayGroups;
            if (p.desc.replay_compute) {
                const turns = b[0] * b[1] * b[2] * (p.desc.replay_workgroups ? 1 : p.workgroup.reduce((a, b) => a * b));
                if (indirect || base || wraps.length || turns > 0xffff8000)
                    throw new SerialComputeError("unsupported ordered compute dispatch");
                if (!turns) return true;
                this.endPasses();
                replayGroups = [];
                // Match serial_compute.rs. Each dispatch has a bounded loop and
                // observes the preceding dispatch's writes in the compute pass.
                for (let first = 0; first < turns; first += 32768) {
                    const counts = this.scratch(16, BUFFER.UNIFORM | BUFFER.COPY_DST);
                    const dimensions = new Uint32Array([b[0], b[1], b[2], first]);
                    this.encoder().copyBufferToBuffer(this.staging(new Uint8Array(dimensions.buffer)), 0, counts, 0, 16);
                    const bindings = new Map([[p.push << 16 | (PUSH_BINDING + 1), counts]]);
                    const bg = this.bindGroup(q, 1, p.push, writable, undefined, bindings);
                    if (!bg) return;
                    replayGroups.push(bg);
                }
            }
            const groups = [];
            for (const group of p.groups.keys()) {
                if (replayGroups && group === p.push) continue;
                const bg = this.bindGroup(q, 1, group, writable);
                if (!bg) return;
                groups.push([group, bg]);
            }
            if (!this.computePass) {
                const encoder = this.encoder();
                this.computePass = encoder.beginComputePass();
            }
            const pass = this.computePass;
            pass.setPipeline(q.gpu);
            for (const [group, bg] of groups) pass.setBindGroup(group, bg);
            if (indirect) {
                const m = this.memory(b[0]);
                if (!m) return;
                pass.dispatchWorkgroupsIndirect(m.buffer, b[1] + b[2] * 0x100000000);
            } else if (replayGroups) {
                for (const bg of replayGroups) {
                    pass.setBindGroup(p.push, bg);
                    pass.dispatchWorkgroups(1);
                }
                this.stats.serialDispatches++;
            } else pass.dispatchWorkgroups(b[0], b[1], b[2]);
            if (mapped) this.writeDescriptorBank(this.descriptorMappings.get(p.groups));
            return true;
        }

        // A serial invocation can access the same bytes through different
        // descriptor types. Preserve each view's bounds, but copy each
        // connected byte range once and publish it only after the last lane.
        orderedAliasBank(stage, point) {
            // Expand packed UBO descriptors for alias detection. The ordinary
            // packed bindings still serve draws with no overlapping writes.
            if (stage.banks && !stage.unpacked) {
                const groups = new Map([...stage.groups].map(([g, slots]) => [g, new Map(slots)]));
                for (const bank of stage.banks) for (const { group, binding } of bank.parts) {
                    if (!groups.has(group)) groups.set(group, new Map());
                    groups.get(group).set(binding, "uniform");
                }
                const compact = this.capturedDescriptors.get(stage.groups);
                if (compact) this.capturedDescriptors.set(groups, compact);
                stage.unpacked = { ...stage, groups, banks: null };
            }
            stage = stage.unpacked || stage;
            if (!stage.forceBank && !this.needsDescriptorBank(stage, point)) return null;
            const { shader, flags, entryPoint, constants, colorOutputs, capture } = stage.replaySource;
            const byBuffer = new Map(), slots = [], views = [];
            const logical = this.capturedDescriptors.get(stage.groups)?.logical;
            for (const [group, bindings] of stage.groups) {
                for (const [binding, kind] of bindings) {
                    const host = group << 16 | binding;
                    const key = group << 16 | (logical?.get(host) ?? binding);
                    if (group === stage.push && binding === PUSH_BINDING || !["uniform", "storage", "storage-rw"].includes(kind)) {
                        slots.push(key, host, 0xffffffff, 0);
                        continue;
                    }
                    const d = this.boundDescriptor(stage, point, group, binding);
                    const m = d && this.memory(d.rid);
                    if (!m || !d.size || d.offset % 4 || d.size % 4 || d.offset + d.size > m.size)
                        throw new SerialComputeError("invalid ordered descriptor range");
                    const view = { key, host, offset: d.offset, end: d.offset + d.size, write: kind === "storage-rw" };
                    views.push(view);
                    if (!byBuffer.has(m.buffer)) byBuffer.set(m.buffer, []);
                    byBuffer.get(m.buffer).push(view);
                }
            }
            const regions = [];
            for (const [buffer, list] of byBuffer) {
                let region;
                for (const v of list.sort((a, b) => a.offset - b.offset)) {
                    if (!region || v.offset >= region.end) {
                        region = { buffer, start: v.offset, end: v.end, writes: [] };
                        regions.push(region);
                    }
                    region.end = Math.max(region.end, v.end);
                    v.region = region;
                    // Read-only tails must not become writes just because a
                    // partially overlapping descriptor is writable.
                    if (v.write) {
                        const prev = region.writes.at(-1);
                        if (prev && v.offset <= prev.end) prev.end = Math.max(prev.end, v.end);
                        else region.writes.push({ start: v.offset, end: v.end });
                    }
                }
            }
            let size = 0;
            for (const r of regions) {
                r.base = size;
                size += r.end - r.start;
            }
            if (!size || size > Math.min(this.device.limits.maxBufferSize, this.device.limits.maxStorageBufferBindingSize))
                throw new SerialComputeError("ordered descriptor bank exceeds the device limit");
            const bank = views[0].host;
            for (const v of views) slots.push(v.key, bank, v.region.base + v.offset - v.region.start, v.end - v.offset);
            const key = slots.join(",");
            const variants = stage.aliasVariants ??= new Map();
            let variant = variants.get(key);
            if (!variant) {
                const mapping = { entry: 0, bank, rawBank: true, slots };
                const t = capture ? capture(slots) : this.translateNow(shader, stage.push, flags, [], [], mapping, false, [], [], colorOutputs);
                if (t.error) throw new SerialComputeError("ordered storage aliases: " + t.error);
                const groups = new Map(), sizes = new Map();
                for (const [g, b, kind, bytes] of t.entries[0].bindings) {
                    if (!groups.has(g)) groups.set(g, new Map());
                    groups.get(g).set(b, kind);
                    if (bytes) sizes.set(g << 16 | b, bytes);
                }
                if (!groups.get(bank >>> 16)?.has(bank & 65535)) throw new SerialComputeError("missing ordered descriptor bank");
                this.bindingSizes.set(groups, sizes);
                const compact = this.capturedDescriptors.get(stage.groups);
                if (compact) this.capturedDescriptors.set(groups, compact);
                const module = t.module || this.device.createShaderModule({ code: t.wgsl });
                const gpu = this.device.createComputePipeline({ layout: "auto", compute: { module, entryPoint, constants } });
                variant = { ...stage, gpu, groups, bindGroups: new Map() };
                variants.set(key, variant);
            }
            const buffer = this.scratch(size, BUFFER.STORAGE | BUFFER.COPY_SRC | BUFFER.COPY_DST);
            const encoder = this.encoder();
            for (const r of regions) encoder.copyBufferToBuffer(r.buffer, r.start, buffer, r.base, r.end - r.start);
            return { variant, shadows: new Map([[bank, buffer]]), publish() {
                for (const r of regions) for (const { start, end } of r.writes)
                    encoder.copyBufferToBuffer(buffer, r.base + start - r.start, r.buffer, start, end - start);
            } };
        }

        dispatchSerial(p, b, indirect) {
            const reject = detail => { throw new SerialComputeError("experimental Vulkan memory model: " + detail); };
            if (indirect || b.length !== 3) reject("only direct dispatch is supported");
            if (b.some(size => size === 0)) return;
            if (b[0] * b[1] * b[2] * p.workgroup.reduce((a, b) => a * b) > p.serialLimit) reject("virtual invocation budget exceeded");
            this.endPasses();
            const sizes = this.bindingSizes.get(p.groups);
            for (const [group, used] of p.groups) {
                const contents = this.state.groups[1].get(group);
                for (const binding of used.keys()) {
                    const d = contents?.descriptors.get(descriptorKey(binding));
                    const m = d && this.memory(d.rid);
                    if (!m || (d.type !== 7 && d.type !== 9) || d.offset % 4 || d.size % 4 ||
                        d.size < sizes.get(group << 16 | binding) || d.offset + d.size > m.size) reject("invalid storage buffer binding");
                }
            }
            const aliases = this.orderedAliasBank(p, 1);
            if (aliases) p = aliases.variant;
            const writable = aliases ? undefined : this.writableBuffers(p);
            const groups = [];
            for (const group of p.groups.keys()) {
                const bg = this.bindGroup(p, 1, group, writable, undefined, aliases?.shadows);
                if (!bg) reject("missing storage buffer binding");
                groups.push([group, bg]);
            }
            const encoder = this.encoder();
            const counts = this.scratch(16, BUFFER.UNIFORM | BUFFER.COPY_DST);
            const dimensions = new Uint32Array([b[0], b[1], b[2], 0]);
            encoder.copyBufferToBuffer(this.staging(new Uint8Array(dimensions.buffer)), 0, counts, 0, 16);
            const entries = [{ binding: PUSH_BINDING, resource: { buffer: counts } }];
            const pending = p.poll && this.scratch(4, BUFFER.STORAGE | BUFFER.COPY_SRC | BUFFER.COPY_DST);
            if (pending) {
                // A failed or skipped dispatch must not look like completion.
                encoder.copyBufferToBuffer(this.staging(new Uint8Array(Uint32Array.of(0xffffffff).buffer)), 0, pending, 0, 4);
                entries.push({ binding: PUSH_BINDING + 1, resource: { buffer: pending } });
            }
            const countsGroup = this.device.createBindGroup({ layout: p.gpu.getBindGroupLayout(p.push), entries });
            const pass = encoder.beginComputePass();
            pass.setPipeline(p.gpu);
            for (const [group, bg] of groups) pass.setBindGroup(group, bg);
            pass.setBindGroup(p.push, countsGroup);
            pass.dispatchWorkgroups(1);
            pass.end();
            aliases?.publish();
            this.stats.serialDispatches++;
            if (pending) return this.checkSerialProgress(pending);
        }

        async checkSerialProgress(pending) {
            const readback = this.device.createBuffer({ size: 4, usage: BUFFER.COPY_DST | BUFFER.MAP_READ });
            try {
                this.encoder().copyBufferToBuffer(pending, 0, readback, 0, 4);
                this.flushEncoder();
                await readback.mapAsync(1);
                const left = new Uint32Array(readback.getMappedRange())[0];
                if (left) throw new SerialComputeError(left === 0xffffffff ? "serial polling dispatch did not run" :
                    "serial polling made no progress with " + left + " pending invocations");
            } finally {
                readback.destroy();
            }
        }

        /**
         * vkCmdClearAttachments: in the render pass, a draw over each rectangle
         * writing the value into the one attachment (the others masked)
         */
        clearAttachments(d) {
            if (!this.pass || !this.passInfo) return;
            // Vulkan clears do not contribute samples to an occlusion query.
            // The clear is a draw on WebGPU, so suspend the native query.
            const query = this.activeQuery;
            if (query >= 0) {
                this.finishNativeQuerySegment();
                this.resumePass(true);
            }
            const layer = this.passDesc.view_mask ? 0 : this.passDesc.view_index || 0;
            this.drawClears(d, this.pass, this.passInfo, this.preciseOcclusion, this.state.passWidth, this.state.passHeight, layer);
            this.beginNativeQuery(query);
        }

        drawClears(d, pass, info, precise, width, height, layer) {
            const logical = info.colors.map(c => c && this.format(c.format));
            const split = info.samples === 4 ? logical.findIndex(splitSampleFormat) : -1;
            const count = split >= 0 ? logical[split].bytes / 4 : 1;
            const colors = logical.slice();
            if (split >= 0) colors.splice(split, 1, ...Array(count).fill(this.format(logical[split].int ? 41 : 100)));
            const depthFormat = info.depth ? this.format(info.depth.format) : null;
            for (const a of d.attachments) {
                const color = a.aspect & ASPECT.COLOR;
                // Clearing an unused Vulkan attachment has no effect. In
                // particular the pass may have only a WebGPU placeholder.
                if (color ? !logical[a.index] : !depthFormat) continue;
                const first = split >= 0 && a.index > split ? a.index + count - 1 : a.index;
                const selected = i => i >= first && i < first + (a.index === split ? count : 1);
                // RGB565 and RGBA8 share a physical format but only RGBA8
                // clears may overwrite alpha. Keep their pipelines distinct.
                const key = ("clear:" + split + "/" + count + ":") + colors.map(f => f ? f.gpu + "/" + alphaMask(f) : "-").join(",") + ":" + (depthFormat ? depthFormat.gpu : "") + ":" +
                    info.samples + ":" + (color ? "c" + a.index : "d" + (a.aspect & (ASPECT.DEPTH | ASPECT.STENCIL))) +
                    (precise ? ":occlusion" : "");
                let p = this.pipelines.get(key);
                if (!p) {
                    const type = f => f.uint ? "u32" : f.sint ? "i32" : "f32";
                    const outputs = colors.map((f, i) => f ? "@location(" + i + ") c" + i + ": vec4<" + type(f) + ">" : null).filter(x => x);
                    const values = colors.map((f, i) => {
                        if (!f) return null;
                        let value = "vec4<" + type(f) + ">()";
                        if (selected(i)) {
                            if (a.index === split) {
                                const bits = "value.bits[" + (i - first) + "]";
                                value = f.uint ? "unpack4xU8(" + bits + ")" : "vec4f(bitcast<f32>(" + bits + "))";
                            } else value = f.uint ? "value.bits" : f.sint ? "bitcast<vec4<i32>>(value.bits)" : "bitcast<vec4<f32>>(value.bits)";
                        }
                        return "c" + i + " = " + value + ";";
                    }).filter(Boolean);
                    // (depth written only where there is depth: a stencil8 attachment has none; nothing to
                    // return when nothing is written, the value still used, for the bind group)
                    const writesDepth = !color && depthFormat && depthFormat.hasDepth;
                    if (writesDepth) outputs.push("@builtin(frag_depth) depth: f32");
                    const code = [
                        "struct Value { bits: vec4<u32>, depth: f32 };",
                        "@group(0) @binding(0) var<uniform> value: Value;",
                        outputs.length ? "struct Out { " + outputs.join(", ") + " };" : "",
                        "@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {",
                        "    let corner = vec2f(f32(i & 1u), f32(i >> 1u));",
                        "    return vec4f(corner * 2.0 - 1.0, 0.0, 1.0);",
                        "}",
                        outputs.length ? "@fragment fn fs() -> Out {" : "@fragment fn fs() {",
                        "    _ = value;",
                        outputs.length ? "    var out: Out;" : "",
                        ...values.map(v => "    out." + v),
                        writesDepth ? "    out.depth = value.depth;" : "",
                        outputs.length ? "    return out;" : "",
                        "}",
                    ].join("\n");
                    const module = this.device.createShaderModule({ code });
                    const descriptor = {
                        layout: "auto",
                        vertex: { module, entryPoint: "vs" },
                        fragment: { module, entryPoint: "fs", targets: colors.map((f, i) => f ? { format: f.gpu, writeMask: color && selected(i) ? alphaMask(f) : 0 } : null) },
                        primitive: { topology: "triangle-strip" },
                        multisample: { count: info.samples > 1 ? 4 : 1 },
                    };
                    if (precise) descriptor.fragment.targets.push(precise.target(false));
                    if (depthFormat) {
                        const depthToo = !color && a.aspect & ASPECT.DEPTH, stencilToo = !color && a.aspect & ASPECT.STENCIL;
                        descriptor.depthStencil = { format: depthFormat.gpu, depthWriteEnabled: !!depthToo && depthFormat.hasDepth, depthCompare: "always" };
                        if (depthFormat.hasStencil) {
                            const face = { compare: "always", passOp: stencilToo ? "replace" : "keep", failOp: "keep", depthFailOp: "keep" };
                            Object.assign(descriptor.depthStencil, { stencilFront: face, stencilBack: face, stencilWriteMask: stencilToo ? 0xFF : 0 });
                        }
                    }
                    p = this.device.createRenderPipeline(this.fixedDepthBias(descriptor));
                    this.pipelines.set(key, p);
                }
                const bytes = new Uint32Array(8);
                bytes.set(a.clear.slice(0, 4));
                if (!color) {
                    new Float32Array(bytes.buffer, 16, 1)[0] = f32(a.clear[0]);
                }
                const ubo = this.device.createBuffer({ size: 32, usage: BUFFER.UNIFORM | BUFFER.COPY_DST });
                this.device.queue.writeBuffer(ubo, 0, bytes);
                this.transient.push(ubo);
                const group = this.device.createBindGroup({ layout: p.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: ubo } }] });
                pass.setPipeline(p);
                pass.setBindGroup(0, group);
                if (!color && a.aspect & ASPECT.STENCIL) pass.setStencilReference(a.clear[1]);
                for (const r of d.rects) {
                    if (r.layers && (layer < r.first || layer >= r.first + r.layers)) continue;
                    const x0 = Math.max(0, r.x), y0 = Math.max(0, r.y);
                    const x1 = Math.min(width, r.x + r.width), y1 = Math.min(height, r.y + r.height);
                    if (x1 <= x0 || y1 <= y0) continue;
                    pass.setViewport(x0, y0, x1 - x0, y1 - y0, 0, 1);
                    pass.setScissorRect(x0, y0, x1 - x0, y1 - y0);
                    pass.draw(4);
                }
            }
        }
    }

    const api = { VXExecutor, VX, VX_MAGIC };
    if (typeof module === "object" && module.exports) module.exports = api;
    else global.V86VXExecutor = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
