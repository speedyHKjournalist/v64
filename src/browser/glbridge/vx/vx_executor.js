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
        SET_DEPTH_BIAS: 49, COMPUTE_BARRIER: 50, SET_DYNAMIC_STATE: 51,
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
    /** vx_naga's translation flags */
    const TRANSLATE = { KEEP: 1, NO_DEPTH: 2, REVERSE_DEPTH: 4, SERIAL_COMPUTE: 16, WIDE_VARYINGS: 32, STANDARD_UNIFORM_LAYOUT: 64,
        SINGLETON_SUBGROUPS: 128, SPLIT_RGBA32: 256, SAMPLE_SHADING: 512, SAMPLE_ALPHA_COVERAGE: 1024,
        REFLECT_CLIP_DISTANCES: 2048, ROBUST_IMAGES: 4096, ROBUST_FIXED_BUFFERS: 8192, HELPER_QUERY: 16384, POINT_COORD_ZERO: 32768 };
    /** The descriptor (binding * 1024 + element) a WGSL binding is of */
    const descriptorKey = binding => binding >= ELEMENTS && binding < ELEMENTS_END ?
        ((binding - ELEMENTS) >> 5) * 1024 + ((binding - ELEMENTS) >> 1 & 15) : (binding >> 1) * 1024;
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
    const PUSH_BINDING = 998;
    const HELPER_QUERY_BINDING = 996;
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
    // VkImageAspectFlagBits
    const ASPECT = { COLOR: 1, DEPTH: 2, STENCIL: 4 };

    const align = (value, to) => Math.ceil(value / to) * to;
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
        if (v.f.block > 1 && v.texture.decodeBc) return "bcRead";
        if (kind === "texture" && v.f.hasDepth && v.descriptor.aspect !== "stencil-only" && v.texture.samples <= 1) return "depthRead";
        if (v.swizzle && !v.f.depth && v.texture.samples <= 1 && kind !== "storage-texture") return "swizzled";
        return null;
    };
    /** VK_FORMAT_R5G6B5_UNORM_PACK16: an rgba8unorm texture whose alpha stays 1 (draws and clears leave it) */
    const R5G6B5 = 4;
    /** The color write mask a format's target takes: no alpha into R5G6B5 */
    const alphaMask = f => f && f.packed === R5G6B5 ? 0x7 : 0xF;
    /** The most vertices a draw's packed vertex input has (VX.packVertices) */
    const PACKED_ROWS = 1 << 20;
    const f32 = bits => new Float32Array(new Uint32Array([bits]).buffer)[0];
    const SRGB_TWIN = { "rgba8unorm": "rgba8unorm-srgb", "rgba8unorm-srgb": "rgba8unorm", "bgra8unorm": "bgra8unorm-srgb", "bgra8unorm-srgb": "bgra8unorm" };
    const VIEW_DIMENSION = ["2d", "2d", "3d", "cube", "2d-array", "2d-array", "cube-array"];
    const ADDRESS = ["repeat", "mirror-repeat", "clamp-to-edge", "clamp-to-edge", "mirror-repeat"];
    const MIRROR_SAMPLER = 0x40000000;
    const BORDER_COLOR = 0x80000000;
    const COMPARE = ["never", "less", "equal", "less-equal", "greater", "not-equal", "greater-equal", "always"];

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

    const usesClipDistance = shader => shader.clipDistance ??= spirvCapability(shader, 32);
    const usesCullDistance = shader => shader.cullDistance ??= spirvCapability(shader, 33);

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

    /** Replace a scalar SPIR-V ViewIndex input with the selected replay layer. */
    function specializeViewIndex(shader, index) {
        const words = new Uint32Array(shader.spirv.buffer, shader.spirv.byteOffset, shader.spirv.byteLength >>> 2);
        const instructions = [], inputs = new Set();
        let multiview = false;
        for (let at = 5; at < words.length;) {
            const length = words[at] >>> 16;
            if (!length || length > words.length - at) throw new Error("invalid SPIR-V in multiview pipeline");
            const inst = words.subarray(at, at + length);
            at += length;
            instructions.push(inst);
            if ((inst[0] & 0xffff) === 17 && inst[1] === 4439) multiview = true;
            if ((inst[0] & 0xffff) === 71 && inst[2] === 11 && inst[3] === 4440) inputs.add(inst[1]); // OpDecorate BuiltIn ViewIndex
        }
        if (!inputs.size && !multiview) return shader;
        const output = Array.from(words.subarray(0, 5)), pointers = new Map(), constants = new Map(), definitions = [];
        const emit = (opcode, args) => output.push((1 + args.length) << 16 | opcode, ...args);
        let globals = true;
        for (const inst of instructions) {
            const op = inst[0] & 0xffff;
            if (op === 32) pointers.set(inst[1], inst[3]); // OpTypePointer
            if (op === 59 && inputs.has(inst[2])) { // OpVariable
                const type = pointers.get(inst[1]);
                if (!type || inst[3] !== 1) throw new Error("unsupported SPIR-V ViewIndex input");
                const id = output[3]++;
                definitions.push([type, id, index]);
                constants.set(inst[2], id);
                continue;
            }
            if (op === 17 && inst[1] === 4439 || (op === 71 || op === 5) && inputs.has(inst[1])) continue; // MultiView capability; decorations and name
            if (op === 10) { // OpExtension
                const name = new Uint8Array(inst.buffer, inst.byteOffset + 4, inst.byteLength - 4);
                if (new TextDecoder().decode(name).split("\0", 1)[0] === "SPV_KHR_multiview") continue;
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

    class SerialComputeError extends Error {}
    const { PreciseOcclusionCounter, PreciseOcclusionError = Error } = global.V86VXPreciseOcclusion || {};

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
            this.activeQuery = -1;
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
                push: new Uint8Array(256), pushVersion: 0,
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
            this.flushEncoder();
            for (const object of this.objects.values()) this.release(object);
            this.objects.clear();
        }

        release(object) {
            if (object.buffer) object.buffer.destroy();
            if (object.querySet) object.querySet.destroy();
            object.bcRead?.texture.destroy();
            // (an imported image's texture is its GX surface's)
            if (object.texture && object.kind === "texture" && !object.borrowed) {
                for (const texture of object.rgba32Samples?.flat() || object.layerTextures || [object.texture]) texture.destroy();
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
                            await this.replayMultiview(desc, commands);
                        } else multiview.commands.push([op, body]);
                        continue;
                    }
                    if (op === VX.BEGIN_PASS) {
                        const desc = this.json(body, 0);
                        if (desc.view_mask && desc.precise_occlusion)
                            throw new PreciseOcclusionError("precise occlusion with multiview is unsupported");
                        if (desc.view_mask) multiview = { desc, commands: [] };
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
                        // (after the work that uses it)
                        this.flushEncoder();
                        this.release(object);
                    }
                    this.objects.delete(b[0]);
                    return;
                }
                case VX.MEMORY_WRITE: return this.writeMemory(b);
                case VX.MEMORY_READ: return this.readMemory(b);
                case VX.TEXTURE_CREATE: return this.createTexture(b);
                case VX.VIEW_CREATE: return this.createView(b);
                case VX.SAMPLER_CREATE: return this.createSampler(b);
                case VX.BEGIN:
                    this.state.raster.clear();
                    this.state.stencilOps.fill(null);
                    this.state.vertexStrides.length = 0;
                    return;
                case VX.END:
                    if (this.preciseOcclusion) throw new PreciseOcclusionError("precise occlusion render pass has no end");
                    this.stats.submits++;
                    return this.flushEncoder();
                case VX.COMPUTE_BARRIER: return this.endComputePass();
                case VX.COPY_BUFFER: return this.copyBuffer(b);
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
                    if (this.passDesc) this.resolveRgba32Pass(this.passDesc);
                    // (the depth and stencil resolved, VK_KHR_depth_stencil_resolve's sample zero)
                    const depth = this.passDesc && this.passDesc.depth;
                    if (depth && depth.resolve) this.resolveDepthStencil(depth, this.passDesc.view_index);
                    return;
                }
                case VX.BIND_PIPELINE: {
                    const p = this.objects.get(b[0]);
                    if (p && p.kind === "pipeline") {
                        if (p.compute) this.state.compute = p;
                        else { this.state.graphics = p.views?.get(this.passDesc?.view_index) || p; this.state.pipelineApplied = false; }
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
                    if (this.pass && this.passInfo.occlusion === b[0]) { this.pass.beginOcclusionQuery(b[1]); this.activeQuery = b[1]; }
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
                    if (this.preciseOcclusion) return this.preciseOcclusion.end(b[0], b[1], this.memory(b[2]));
                    if (!this.pass || this.activeQuery !== b[1]) return;
                    this.pass.endOcclusionQuery();
                    this.activeQuery = -1;
                    const pool = this.objects.get(b[0]), memory = this.memory(b[2]);
                    if (pool && memory) this.queryResolves.push([pool.querySet, b[1], memory]);
                    return;
                }
                case VX.COPY_QUERY_RESULTS: return this.copyQueryResults(b);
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
            this.queryResolves.length = 0;
            this.passUpdates.length = 0;
            for (const resource of this.transient.splice(0)) resource.destroy();
        }

        /** the occlusion queries a pass ended: their results into their pools' memory (through 256-aligned places) */
        resolveQueries() {
            const list = this.queryResolves;
            if (!list.length) return;
            this.queryResolves = [];
            const scratch = this.scratch(list.length * 256, BUFFER.QUERY_RESOLVE | BUFFER.COPY_SRC);
            const encoder = this.encoder();
            list.forEach(([set, index, memory], i) => {
                encoder.resolveQuerySet(set, index, 1, scratch, i * 256);
                encoder.copyBufferToBuffer(scratch, i * 256, memory.buffer, index * 8, 8);
            });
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
            for (const buffer of this.transient.splice(0)) buffer.destroy();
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
            const buffer = this.device.createBuffer({ size: align(Math.max(4, size), 4), usage, mappedAtCreation: !!initial });
            if (initial) {
                new Uint32Array(buffer.getMappedRange()).set(initial);
                buffer.unmap();
            }
            this.objects.set(id, { kind: "memory", buffer, size });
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

        /**
         * Rows of bytes from one buffer layout to another, neither in whole
         * dwords: a compute shader writes each destination dword, the
         * source's bytes merged into it (the bytes between the rows kept).
         * Layouts: { offset, pitch (a row's), image (a slice's) }; a repack
         * within one buffer goes through a scratch buffer first
         */
        repack(src, from, dst, to, rowBytes, rows, slices) {
            const last = (l) => l.offset + (slices - 1) * l.image + (rows - 1) * l.pitch + rowBytes;
            if (src === dst) {
                const start = from.offset & ~3, length = align(last(from) - start, 4);
                const between = this.scratch(length, BUFFER.COPY_SRC | BUFFER.COPY_DST | BUFFER.STORAGE);
                this.encoder().copyBufferToBuffer(src, start, between, 0, length);
                src = between;
                from = Object.assign({}, from, { offset: from.offset - start });
            }
            if (!this.repacker) {
                const code = [
                    "struct P { src: u32, src_pitch: u32, src_image: u32, dst: u32, dst_pitch: u32, dst_image: u32, row: u32, rows: u32, slices: u32, end: u32 };",
                    "@group(0) @binding(0) var<uniform> p: P;",
                    "@group(0) @binding(1) var<storage, read> s: array<u32>;",
                    "@group(0) @binding(2) var<storage, read_write> d: array<u32>;",
                    "@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3<u32>) {",
                    "    let w = (p.dst >> 2u) + id.x;",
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
                    "        let i = p.src + slice * p.src_image + row * p.src_pitch + column;",
                    "        let b = (s[i >> 2u] >> ((i & 3u) * 8u)) & 0xFFu;",
                    "        word = (word & ~(0xFFu << (k * 8u))) | (b << (k * 8u));",
                    "    }",
                    "    d[w] = word;",
                    "}",
                ].join("\n");
                this.repacker = this.device.createComputePipeline({ layout: "auto", compute: { module: this.device.createShaderModule({ code }), entryPoint: "main" } });
            }
            const end = last(to);
            const params = this.device.createBuffer({ size: 48, usage: BUFFER.UNIFORM | BUFFER.COPY_DST });
            this.device.queue.writeBuffer(params, 0, Uint32Array.from([from.offset, from.pitch, from.image, to.offset, to.pitch, to.image, rowBytes, rows, slices, end, 0, 0]));
            this.transient.push(params);
            const group = this.device.createBindGroup({ layout: this.repacker.getBindGroupLayout(0), entries: [
                { binding: 0, resource: { buffer: params } }, { binding: 1, resource: { buffer: src } }, { binding: 2, resource: { buffer: dst } }] });
            const pass = this.encoder().beginComputePass();
            pass.setPipeline(this.repacker);
            pass.setBindGroup(0, group);
            pass.dispatchWorkgroups(Math.ceil((((end + 3) >> 2) - (to.offset >> 2)) / 64));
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
                renderable: caps.includes("r") || caps.includes("d"),
                uint: /uint$/.test(gpu), sint: /sint$/.test(gpu), opaqueAlpha: vk === 131 || vk === 132,
                hasDepth: /^depth/.test(gpu), hasStencil: /stencil/.test(gpu) };
        }

        createTexture(b) {
            const [id, vkformat, type, width, height, depth, mips, layers, samples, usage, flags] = b;
            const f = this.format(vkformat);
            if (!f) {
                this.warn("format" + vkformat, "images of VkFormat " + vkformat + " are not done");
                return;
            }
            const supported = this.device.features;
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
            if (usage & USAGE.STORAGE && f.caps.includes("s")) gpu_usage |= TEXTURE.STORAGE_BINDING;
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
            if (!volume && samples === 4 && f.gpu === "rgba32float") {
                // Four renderable native R32Float attachments preserve the four
                // 32-bit components and the device's native sample coverage.
                descriptor.size[2] = 1;
                descriptor.format = "r32float";
                rgba32Samples = Array.from({ length: layers }, () => Array.from({ length: 4 }, () => this.device.createTexture(descriptor)));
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
            this.objects.set(id, { kind: "texture", texture, layerTextures, rgba32Samples, vkformat, f, volume, width, height, depth, mips, layers, samples, decodeBc });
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

        texture(id) {
            const t = this.objects.get(id);
            return t && t.kind === "texture" ? t : null;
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
            const t = this.texture(tid);
            if (!t) return;
            const f = this.format(vkformat) || t.f;
            const dimension = t.volume ? "3d" : VIEW_DIMENSION[type] || "2d";
            const only = aspect === ASPECT.DEPTH && t.f.hasStencil ? "depth-only" : aspect === ASPECT.STENCIL && t.f.hasDepth ? "stencil-only" : "all";
            const descriptor = {
                // (a view of one aspect has that aspect's format: depth24plus of depth24plus-stencil8, stencil8)
                format: only === "depth-only" ? f.gpu.replace(/-stencil8$/, "") : only === "stencil-only" ? "stencil8" : f.gpu, dimension,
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
            const view = t.rgba32Samples ? null : t.layerTextures ? this.view(t.layerTextures[baseLayer],
                { ...descriptor, dimension: "2d", baseArrayLayer: 0, arrayLayerCount: 1 }) : this.view(t.texture, { ...descriptor });
            const swizzle = descriptor.swizzle || codes.join() === "2,3,4,5" ? null : codes;
            this.objects.set(id, { kind: "view", view, descriptor, texture: t, f, aspect, baseMip, mips, baseLayer, layers, dimension, swizzle });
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
                    const generation = v.texture.borrowed ? NaN : v.texture.texture.vxGeneration || 0;
                    if (!v[mode] || v[mode].generation !== generation) stale.push([v, generation, mode]);
                }
            }
            if (!stale.length) return false;
            const resume = !!this.pass;
            this.endPass();
            for (const [v, generation, mode] of stale) this.swizzleCopy(v, generation, mode);
            if (resume) this.resumePass();
            return true;
        }

        /** a view's copy (`mode`: copyMode's), drawn again: v[mode].view is the one bound */
        swizzleCopy(v, generation, mode) {
            if (mode === "bcRead") return this.bcCopy(v, generation);
            const t = v.texture, f = v.f, depth = mode === "depthRead";
            const type = f.uint ? "u32" : f.sint ? "i32" : "f32";
            // (a copy of four components, of the view's kind and at least its precision; depth's in its
            // red, 32-bit where the device filters them)
            const view = v.descriptor.format, wide = this.device.features.has("float32-filterable");
            const format = depth ? (v.swizzle ? "rgba" : "r") + (wide ? "32float" : "16float") : f.uint ? "rgba32uint" : f.sint ? "rgba32sint" :
                /^(r|rg|rgba|bgra)8unorm-srgb$/.test(view) ? "rgba8unorm-srgb" : /^(r|rg|rgba|bgra)8unorm$/.test(view) ? "rgba8unorm" :
                /32float/.test(view) ? "rgba32float" : "rgba16float";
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
            const source = depth ? t.texture.createView({ dimension: "2d-array", aspect: "depth-only", format: v.descriptor.format }) :
                t.texture.createView({ dimension: volume ? "3d" : "2d-array", format: v.descriptor.format });
            const encoder = this.encoder();
            for (let m = 0; m < v.mips; m++) {
                for (let l = 0; l < slices(m); l++) {
                    const ubo = this.device.createBuffer({ size: 32, usage: BUFFER.UNIFORM | BUFFER.COPY_DST });
                    this.device.queue.writeBuffer(ubo, 0, Uint32Array.from([...v.swizzle || [2, 3, 4, 5], v.baseMip + m, volume ? l : v.baseLayer + l, 0, 0]));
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
            const [id, mag, min, mipmap, u, v, w, bias, anisotropy, compare, compareOp, minLod, maxLod, mirrorClamp, border] = b;
            const linear = mag === 1 && min === 1 && mipmap === 1;
            const addressMode = mode => mirrorClamp && mode === 4 ? "clamp-to-edge" : ADDRESS[mode] || "repeat";
            const descriptor = {
                magFilter: mag === 1 ? "linear" : "nearest", minFilter: min === 1 ? "linear" : "nearest",
                mipmapFilter: mipmap === 1 ? "linear" : "nearest",
                addressModeU: addressMode(u), addressModeV: addressMode(v), addressModeW: addressMode(w),
                lodMinClamp: Math.max(0, f32(minLod)), lodMaxClamp: Math.max(Math.max(0, f32(minLod)), Math.min(32, f32(maxLod))),
                maxAnisotropy: linear ? Math.max(1, Math.min(16, Math.floor(f32(anisotropy)))) : 1,
            };
            if (compare) descriptor.compare = COMPARE[compareOp] || "always";
            if (f32(bias)) this.warn("lod-bias", "samplers' LOD bias is not done");
            const borderMode = u === 3 || v === 3 || w === 3;
            const nearestBorder = borderMode && border !== undefined && !compare && mag === 0 && min === 0 && border <= 5;
            if (borderMode && !nearestBorder) this.warn("border", "this clamp-to-border sampler uses clamp to edge");
            // (its address modes, for integer images' samples: vx_naga's int_wraps)
            this.objects.set(id, { kind: "sampler", sampler: this.device.createSampler(descriptor),
                wrap: (u & 15) | (v & 15) << 4 | (w & 15) << 8, mirrorClamp: !!mirrorClamp,
                border: nearestBorder ? border : undefined });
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
                    "    return select(bitcast<f32>(word), f32(word & 0xFFFFFFu) / 16777215.0, p.d24 == 1u);",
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
            const sourceTexture = v.texture.layerTextures?.[v.baseLayer] || v.texture.texture;
            const f = r.f, layer = { dimension: "2d", baseMipLevel: v.baseMip, mipLevelCount: 1,
                baseArrayLayer: v.texture.volume || v.texture.layerTextures ? 0 : v.baseLayer, arrayLayerCount: 1 };
            const encoder = this.encoder();
            const vs = "@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {\n" +
                "    return vec4f(f32(i & 1u) * 4.0 - 1.0, f32(i >> 1u) * 4.0 - 1.0, 0.0, 1.0);\n}\n";
            const ds = { view: r.attachment };
            if (f.hasDepth) Object.assign(ds, { depthLoadOp: "load", depthStoreOp: "store" });
            if (f.hasStencil) Object.assign(ds, { stencilLoadOp: "load", stencilStoreOp: "store" });
            if (desc.resolve_depth && f.hasDepth && v.f.hasDepth) {
                const key = "resolve-depth:" + f.gpu;
                let pipeline = this.pipelines.get(key);
                if (!pipeline) {
                    const module = this.device.createShaderModule({ code: vs + "@group(0) @binding(0) var source: texture_depth_multisampled_2d;\n" +
                        "@fragment fn fs(@builtin(position) at: vec4f) -> @builtin(frag_depth) f32 { return textureLoad(source, vec2i(at.xy), 0); }\n" });
                    pipeline = this.device.createRenderPipeline({ layout: "auto", vertex: { module, entryPoint: "vs" },
                        fragment: { module, entryPoint: "fs", targets: [] }, primitive: { topology: "triangle-list" },
                        depthStencil: { format: f.gpu, depthWriteEnabled: true, depthCompare: "always" } });
                    this.pipelines.set(key, pipeline);
                }
                const source = sourceTexture.createView(Object.assign({ aspect: "depth-only", format: v.f.gpu.replace(/-stencil8$/, "") }, layer));
                const pass = encoder.beginRenderPass({ colorAttachments: [], depthStencilAttachment: ds });
                pass.setPipeline(pipeline);
                pass.setBindGroup(0, this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: source }] }));
                pass.draw(3);
                pass.end();
            }
            if (desc.resolve_stencil && f.hasStencil && v.f.hasStencil) {
                const source = sourceTexture.createView(Object.assign({ aspect: "stencil-only", format: "stencil8" }, layer));
                const pass = encoder.beginRenderPass({ colorAttachments: [], depthStencilAttachment: Object.assign({}, ds,
                    { stencilLoadOp: "clear", stencilClearValue: 0 }) });
                pass.setStencilReference(0xFF);
                for (let bit = 0; bit < 8; bit++) {
                    const key = "resolve-stencil:" + f.gpu + ":" + bit;
                    let pipeline = this.pipelines.get(key);
                    if (!pipeline) {
                        const module = this.device.createShaderModule({ code: vs + "@group(0) @binding(0) var source: texture_multisampled_2d<u32>;\n" +
                            "@fragment fn fs(@builtin(position) at: vec4f) {\n" +
                            "    if ((textureLoad(source, vec2i(at.xy), 0).x & " + (1 << bit) + "u) == 0u) { discard; }\n}\n" });
                        const face = { compare: "always", passOp: "replace", failOp: "keep", depthFailOp: "keep" };
                        pipeline = this.device.createRenderPipeline({ layout: "auto", vertex: { module, entryPoint: "vs" },
                            fragment: { module, entryPoint: "fs", targets: [] }, primitive: { topology: "triangle-list" },
                            depthStencil: { format: f.gpu, depthWriteEnabled: false, depthCompare: "always", stencilFront: face, stencilBack: face,
                                stencilWriteMask: 1 << bit } });
                        this.pipelines.set(key, pipeline);
                    }
                    pass.setPipeline(pipeline);
                    pass.setBindGroup(0, this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: source }] }));
                    pass.draw(3);
                }
                pass.end();
            }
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
         * (R5G6B5, R5G5B5A1, A1R5G5B5: textures of rgba8unorm here): through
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
                    "// (VkFormat 4 R5G6B5, 6 R5G5B5A1, 8 A1R5G5B5; rgba8 with red in the low byte)",
                    "fn unpack(v: u32) -> u32 {",
                    "    var c = vec4u(to8(bits(v, 10u, 5u), 31u), to8(bits(v, 5u, 5u), 31u), to8(bits(v, 0u, 5u), 31u), bits(v, 15u, 1u) * 255u);",
                    "    if (p.format == 4u) { c = vec4u(to8(bits(v, 11u, 5u), 31u), to8(bits(v, 5u, 6u), 63u), to8(bits(v, 0u, 5u), 31u), 255u); }",
                    "    if (p.format == 6u) { c = vec4u(to8(bits(v, 11u, 5u), 31u), to8(bits(v, 6u, 5u), 31u), to8(bits(v, 1u, 5u), 31u), bits(v, 0u, 1u) * 255u); }",
                    "    return c.x | (c.y << 8u) | (c.z << 16u) | (c.w << 24u);",
                    "}",
                    "fn pack(t: u32) -> u32 {",
                    "    let c = vec4u(bits(t, 0u, 8u), bits(t, 8u, 8u), bits(t, 16u, 8u), bits(t, 24u, 8u));",
                    "    let a = select(0u, 1u, c.w >= 128u);",
                    "    if (p.format == 4u) { return (from8(c.x, 31u) << 11u) | (from8(c.y, 63u) << 5u) | from8(c.z, 31u); }",
                    "    if (p.format == 6u) { return (from8(c.x, 31u) << 11u) | (from8(c.y, 31u) << 6u) | (from8(c.z, 31u) << 1u) | a; }",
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
        readTexture(b) {
            const [id, aspectMask, mip, layer, request] = b;
            const t = this.texture(id);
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
            const a = t && t.samples <= 1 ? this.copyAspect(t, aspectMask) : null;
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
            const t = this.texture(id);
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
            const a = this.copyAspect(t, aspectMask);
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
            const m = this.memory(mid), t = this.texture(tid);
            if (!m || !t || !w || !h || !d) return;
            if (toImage) this.touch(t.texture);
            // (depth WebGPU copies no buffer into, or 24-bit depth out of: by a draw, a dispatch)
            if (aspectMask === ASPECT.DEPTH && t.f.hasDepth && t.f.gpu !== "depth16unorm" && t.samples <= 1 && (toImage || /^depth24/.test(t.f.gpu))) {
                const offset = low + high * 0x100000000, pitch = (rowLength || w) * 4, rows = imageHeight || h;
                return this.depthByShader(toImage, m, { offset, pitch, image: pitch * rows }, t, mip, layer, layers, x, y, w, h);
            }
            const a = this.copyAspect(t, aspectMask);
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
            const [sid, sa, smip, slayer, sx, sy, sz, did, da, dmip, dlayer, dx, dy, dz, w, h, d, layers] = b;
            const s = this.texture(sid), t = this.texture(did);
            if (!s || !t) return;
            this.touch(t.texture);
            // (depth and stencil: WebGPU copies whole subresources of all their aspects only)
            if (s.f.depth || t.f.depth) {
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
            if (!s.f.packed !== !t.f.packed) {
                this.warn("copy-packed", "copies between 16-bit packed images and others are not done");
                return;
            }
            if (base(s.f) === base(t.f) && s.volume === t.volume) {
                this.encoder().copyTextureToTexture(from, to, size);
                return;
            }
            // formats of the same size: through a buffer
            const aligned = align(columns * as.bytes, 256);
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
                    if (!t.f.renderable) {
                        this.warn("clear-format" + t.vkformat, "clearing VkFormat " + t.vkformat + " (not renderable) is not done");
                        return;
                    }
                    const values = [v0, v1, v2, v3];
                    const clearValue = t.f.uint ? values.map(v => v >>> 0) : t.f.sint ? values.map(v => v | 0) : values.map(f32);
                    if (t.f.packed === R5G6B5) clearValue[3] = 1;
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
            this.touch(t.texture);
            const sw = Math.max(1, s.width >> smip), sh = Math.max(1, s.height >> smip);
            const tw = Math.max(1, t.width >> dmip), th = Math.max(1, t.height >> dmip);
            // (a render pass resolves all of an attachment into one of its
            // size: a region, or an image of another size, is resolved whole
            // into a single-sample copy, and the region copied from there)
            const whole = !sx && !sy && !dx && !dy && w === sw && h === sh && tw === sw && th === sh;
            if (s.rgba32Samples) {
                if (!whole) throw new Error("partial RGBA32Float multisample resolve is unsupported");
                for (let i = 0; i < layers; i++) this.resolveRgba32(s.rgba32Samples[slayer + i], this.attachment(t, dmip, dlayer + i));
                return;
            }
            let single = null;
            if (!whole) {
                single = this.device.createTexture({ size: [sw, sh, 1], format: s.f.gpu, usage: TEXTURE.RENDER_ATTACHMENT | TEXTURE.COPY_SRC });
                this.transient.push(single);
            }
            for (let i = 0; i < layers; i++) {
                const resolveTarget = whole ? this.attachment(t, dmip, dlayer + i) : this.view(single, { dimension: "2d" });
                this.encoder().beginRenderPass({ colorAttachments: [{
                    view: this.attachment(s, smip, slayer + i), resolveTarget, loadOp: "load", storeOp: "store",
                }] }).end();
                if (!whole) {
                    this.encoder().copyTextureToTexture({ texture: single, mipLevel: 0, origin: [sx, sy, 0] },
                        { texture: t.texture, mipLevel: dmip, origin: [dx, dy, dlayer + i] }, [w, h, 1]);
                }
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

        blitImage(b) {
            const [sid, smip, slayer, sx0, sy0, sz0, sx1, sy1, sz1, did, dmip, dlayer, dx0, dy0, dz0, dx1, dy1, dz1, layers, linear] = b;
            const s = this.texture(sid), t = this.texture(did);
            if (!s || !t) return;
            this.touch(t.texture);
            // (Venus offers neither: VK_FORMAT_FEATURE_BLIT_DST_BIT is for the renderable color formats)
            if (t.f.depth || s.f.depth || !t.f.renderable) {
                this.warn("blit-kind", "blits of depth and into formats not renderable are not done");
                return;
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
        async translate(shader, push, storage = [], flags = 0) {
            await this.loadNaga();
            return this.translateNow(shader, push, flags, storage);
        }

        /**
         * The same, naga loaded; `flags` (TRANSLATE): Vulkan's clip space
         * kept (draws with a viewport of a negative height), the fragment
         * depth output dropped (a pipeline with no depth attachment), depth
         * reversed (a viewport's depths reversed): vertexVariant; `storage`:
         * the uniform buffers (group << 16 | binding) that are read-only
         * storage buffers in it (spilledUniforms)
         */
        translateNow(shader, push, flags, storage = [], wraps = [], mapping = null, reflect = false, link = [], clip = []) {
            if (global.navigator?.gpu?.wgslLanguageFeatures.has("uniform_buffer_standard_layout"))
                flags |= TRANSLATE.STANDARD_UNIFORM_LAYOUT;
            const key = String(push) + (flags ? ":f" + flags : "") + (storage.length ? ":" + storage.join(",") : "") +
                (wraps.length ? ":w" + wraps.flat().join(",") : "") +
                (mapping ? ":m" + [mapping.entry, mapping.bank, mapping.uniformBank, ...mapping.slots].join(",") : "") +
                (reflect ? ":r" : "") + (link.length ? ":l" + link.flat().join(",") : "") + (clip.length ? ":c" + clip.join(",") : "");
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
                    mapping.entry, mapping.bank, mapping.uniformBank ? 1 : 0, slots, mapping.slots.length / 3, interfacePtr, link.length, ...clip) :
                    naga.vx_translate(input, shader.spirv.length, push, PUSH_BINDING, flags, list, storage.length, wrapList, wraps.length,
                        interfacePtr, link.length, ...clip);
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
            // (derivatives in non-uniform control flow: SPIR-V allows them, WGSL by default not)
            if (!t.error) t.wgsl = "diagnostic(off, derivative_uniformity);\n" + t.wgsl;
            if (!t.error && !reflect) t.module = this.device.createShaderModule({ code: t.wgsl });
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
            if (this.experimentalPreciseOcclusion && stage.stage === 16 && t.module) this.fragmentSources.set(t.module, t.wgsl);
            const entry = t.entries[shaderEntryIndex(t, stage)] || t.entries[0];
            const constants = {};
            for (const [id, type] of t.overrides) {
                if (!(id in stage.constants)) continue;
                const v = stage.constants[id];
                constants[id] = type === "bool" ? (v ? 1 : 0) : type === "i32" ? v | 0 : type === "u32" ? v >>> 0 : f32(v);
            }
            return { module: t.module, entryPoint: entry ? entry.name : stage.entry, constants, entry };
        }

        pipelineTranslation(p, shader, stage, flags, wraps = []) {
            if (p.wideVaryings) flags |= TRANSLATE.WIDE_VARYINGS;
            if (p.desc.singleton_subgroups) flags |= TRANSLATE.SINGLETON_SUBGROUPS;
            const mapping = this.descriptorMappings.get(p.groups);
            const link = stage.stage === 1 ? p.vertexLink : undefined;
            const clip = p.clipEntries?.get(stage);
            return mapping ? this.translateNow(shader, p.desc.set_count, flags, [], wraps, mapping.stages.get(stage), false, link, clip) :
                this.translateNow(shader, p.push, flags, p.storage, wraps, null, false, link, clip);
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
            const spilled = new Set();
            for (const [t, stage] of translations) {
                const entry = t.entries[shaderEntryIndex(t, stage)] || t.entries[0];
                const uniforms = (entry ? entry.bindings : []).filter(b => b[2] === "uniform").map(([group, binding]) => group << 16 | binding)
                    .sort((a, b) => a - b);
                for (const key of uniforms.slice(MAX_UNIFORMS_PER_STAGE)) spilled.add(key);
            }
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

        /** Assign one host slot per live descriptor, plus one read-only bank for push and overflow. */
        planDescriptorMapping(p, translations) {
            const limits = this.device.limits;
            const pushKey = p.desc.set_count << 16 | PUSH_BINDING;
            const bank = p.push << 16 | PUSH_BINDING;
            const bindings = new Map(), packed = new Set();
            const entries = translations.map(([t, stage]) => {
                const index = shaderEntryIndex(t, stage);
                if (index < 0) throw new Error("missing descriptor mapping shader entry");
                const entry = t.entries[index];
                const uniforms = [];
                for (const [set, binding, kind, size] of entry.bindings) {
                    const key = set << 16 | binding;
                    if (key === pushKey) packed.add(key);
                    else if (set >= p.desc.set_count || binding >= ELEMENTS_END) throw new Error("shader binding is outside the supported descriptor layout");
                    else if (kind === "uniform") uniforms.push(key);
                    const previous = bindings.get(key);
                    if (previous && previous.kind !== kind) throw new Error("inconsistent descriptor kind between shader stages");
                    bindings.set(key, { key, kind, size: Math.max(size, previous?.size || 0) });
                }
                return { index, entry, stage, uniforms };
            });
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
            const uniformBank = !!pressure && stageStorage(pressure) === this.storageBindingLimit(pressure.stage.stage) && hasBank(pressure);
            if (pressure && !uniformBank)
                throw new Error("descriptor mapping exceeds the host " + pressure.entry.stage + " storage binding limit");
            if (uniformBank) {
                for (const { uniforms } of entries) {
                    for (const key of uniforms.slice(limits.maxUniformBuffersPerShaderStage - 1)) packed.add(key);
                }
            }
            const hostToLogical = new Map(), members = [], next = new Uint32Array(limits.maxBindGroups);
            let size = 0;
            for (const [key, entry] of [...bindings].sort(([a], [b]) => a - b)) {
                if (packed.has(key)) {
                    const push = key === pushKey;
                    if (!entry.size || push && entry.size > Math.min(256, p.desc.push_size)) throw new Error("invalid descriptor bank block size");
                    entry.offset = align(size, 16);
                    entry.host = bank;
                    size = entry.offset + entry.size;
                    members.push({ set: key >>> 16, binding: key & 0xffff, offset: entry.offset, size: entry.size, push });
                } else {
                    const group = (key >>> 16) % limits.maxBindGroups;
                    const binding = 2 * next[group]++ + (key & 1);
                    if (binding >= Math.min(PUSH_BINDING, limits.maxBindingsPerBindGroup))
                        throw new Error("descriptor mapping exceeds the host bind group slot limit");
                    entry.host = group << 16 | binding;
                    entry.offset = 0xffffffff;
                    hostToLogical.set(entry.host, key);
                }
            }
            size = align(size, 16);
            const byteLimit = Math.min(limits.maxBufferSize,
                uniformBank ? limits.maxUniformBufferBindingSize : limits.maxStorageBufferBindingSize);
            if (size > byteLimit) {
                if (uniformBank)
                    throw new Error("descriptor mapping needs " + (stageStorage(pressure) + 1) + " storage bindings in the " + pressure.entry.stage +
                        " stage (host limit " + this.storageBindingLimit(pressure.stage.stage) + "). Its uniform bank needs " + size +
                        " bytes (host limit " + byteLimit + ")");
                throw new Error("descriptor bank exceeds the host storage binding size");
            }
            const stages = new Map();
            for (const e of entries) {
                const { index, entry, stage } = e;
                const slots = [];
                for (const [set, binding] of entry.bindings) {
                    const source = bindings.get(set << 16 | binding);
                    slots.push(source.key, source.host, source.offset);
                }
                if (stageStorage(e) + Number(!uniformBank && hasBank(e)) > this.storageBindingLimit(stage.stage))
                    throw new Error("descriptor mapping exceeds the host " + entry.stage + " storage binding limit");
                stages.set(stage, { entry: index, bank, uniformBank, slots });
            }
            return { stages, hostToLogical, members, size, uniformBank };
        }

        async createPipeline(id, d, sources) {
            if (d.view_mask && d.view_index === undefined) {
                const views = new Map();
                for (const index of activeViews(d.view_mask))
                    views.set(index, await this.createPipeline(null, { ...d, view_index: index }, sources));
                const p = { ...views.values().next().value, views };
                if (id !== null) this.objects.set(id, p);
                return p;
            }
            const mapped = d.set_count > this.device.limits.maxBindGroups;
            const push = mapped ? this.device.limits.maxBindGroups - 1 : pushGroup(d.set_count);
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
                    throw new Error("helper query requires the isolated single-sample triangle pipeline");
                const geometryStage = d.stages.find(stage => stage.stage === 8);
                if (d.experimental_viewports !== undefined && (!geometryStage || d.viewport || d.scissor || d.dynamic.length ||
                    d.depth_format || d.depth_clamp || d.discard || d.samples !== 1 || d.alpha_to_coverage || d.sample_shading ||
                    d.targets.length !== 1 || !d.targets[0].format || d.stages.length !== 3 || !d.stages.some(stage => stage.stage === 16)))
                    throw new Error("experimental viewport routing requires static single-sample geometry with a color fragment stage");
                if (geometryStage && (!d.experimental_geometry || mapped || d.view_mask || d.polygon ||
                    d.dynamic.includes(DYNAMIC.TOPOLOGY) ||
                    d.stages.some(stage => ![1, 8, 16].includes(stage.stage))))
                    throw new Error("geometry requires the isolated capture and expansion profile");
                if (d.null_descriptors && !sources && !d.experimental_serial_compute) {
                    p.deferredSources = d.stages.map(stage => {
                        const shader = this.objects.get(stage.shader);
                        if (!shader) throw new Error("no shader " + stage.shader);
                        return shader;
                    });
                    return p;
                }
                if (d.experimental_serial_compute) {
                    await this.createSerialPipeline(p, d.experimental_serial_compute);
                    return p;
                }
                const splitRgba32 = !p.compute && d.samples === 4 && d.targets.some(target => target.format === 109);
                const emulateAlphaCoverage = d.sample_shading && d.alpha_to_coverage;
                if (splitRgba32 && (d.targets.length !== 1 || d.targets[0].blend || d.alpha_to_coverage))
                    throw new Error("RGBA32Float multisampling requires one color target without blending or alpha-to-coverage");
                const shaders = [];
                for (const [i, stage] of d.stages.entries()) {
                    const source = sources ? sources[i] : this.objects.get(stage.shader);
                    if (!source) throw new Error("no shader " + stage.shader);
                    const shader = await this.specializeShader(source, stage.constants);
                    shaders.push(d.view_index === undefined ? shader : specializeViewIndex(shader, d.view_index));
                }
                if (d.experimental_helper_query && shaders.some(shader => spirvBuiltin(shader, 7) || usesClipDistance(shader)))
                    throw new Error("bounded helper triangle splitting does not preserve PrimitiveId or clip distances");
                if (d.experimental_helper_query && shaders.some(shader =>
                    // GroupNonUniform through GroupNonUniformQuad.
                    [61, 62, 63, 64, 65, 66, 67, 68].some(capability => spirvCapability(shader, capability))))
                    throw new Error("bounded helper triangle splitting does not preserve subgroup participation");
                const renderStages = d.stages.map((stage, i) => [shaders[i], stage]).filter(([, stage]) => stage !== geometryStage);
                if (geometryStage && d.experimental_viewports === undefined && spirvBuiltin(shaders[d.stages.indexOf(geometryStage)], 10))
                    throw new Error("geometry ViewportIndex requires experimental viewport routing");
                if (d.experimental_viewports !== undefined && renderStages.some(([shader, stage]) =>
                    spirvBuiltin(shader, 10) || stage.stage === 16 && [61, 62, 63, 64, 65, 66, 67, 68]
                        .some(capability => spirvCapability(shader, capability))))
                    throw new Error("experimental viewport routing requires geometry-only ViewportIndex and independent fragment shading");
                const cullVertex = renderStages.find(([shader, stage]) => stage.stage === 1 && usesCullDistance(shader));
                const polygon = !p.compute && d.polygon;
                const largePoints = !p.compute && d.experimental_large_points && !geometryStage && (d.topology === 0 || polygon === 2);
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
                if (largePoints && (mapped || d.view_mask || cullVertex || d.depth?.stencil || d.depth_bias || d.depth_clamp ||
                    d.dynamic.some(state => [3, DYNAMIC.TOPOLOGY, DYNAMIC.DEPTH_BIAS, DYNAMIC.STENCIL_TEST, DYNAMIC.STENCIL_OP].includes(state)) ||
                    renderStages.some(([shader, stage]) => stage.stage === 1 && usesClipDistance(shader) ||
                        stage.stage === 16 && spirvBuiltin(shader, 17))))
                    throw new Error("expanded points require one viewport without shader clipping, polygon facing, stencil or depth bias");
                const records = geometryStage || cullVertex || polygon || largePoints;
                let cullCapture, viewportCapture;
                if (cullVertex || d.experimental_viewports !== undefined) {
                    await this.loadNaga();
                    if (cullVertex) cullCapture = this.captureVertexRecords(p, cullVertex[0], true);
                    else {
                        const vertexStage = renderStages.find(([, stage]) => stage.stage === 1);
                        if (!vertexStage) throw new Error("experimental viewport routing requires a vertex stage");
                        // The geometry stage may be the first stage that writes Position.
                        viewportCapture = this.captureVertexRecords(p, vertexStage[0], false);
                    }
                }
                const pointFragment = renderStages.find(([shader, stage]) => stage.stage === 16 && spirvBuiltin(shader, 16));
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
                const flagsOf = stage => (stage.stage === 16 && !d.depth_format ? TRANSLATE.NO_DEPTH : 0) |
                    (stage.stage === 16 && pointLocation >= 0 ? (pointLocation + 1) << 24 : 0) |
                    (stage.stage === 16 && p.pointCoordZero ? TRANSLATE.POINT_COORD_ZERO : 0) |
                    (stage.stage === 16 && d.experimental_helper_query ? TRANSLATE.HELPER_QUERY : 0) |
                    (stage.stage === 16 && splitRgba32 ? TRANSLATE.SPLIT_RGBA32 : 0) |
                    (stage.stage === 16 && d.sample_shading ? TRANSLATE.SAMPLE_SHADING : 0) |
                    (stage.stage === 16 && emulateAlphaCoverage ? TRANSLATE.SAMPLE_ALPHA_COVERAGE : 0) |
                    (d.robust_images ? TRANSLATE.ROBUST_IMAGES : 0) |
                    (d.robust_fixed_buffers ? TRANSLATE.ROBUST_FIXED_BUFFERS : 0) |
                    (p.wideVaryings ? TRANSLATE.WIDE_VARYINGS : 0) | (d.singleton_subgroups ? TRANSLATE.SINGLETON_SUBGROUPS : 0);
                const clip = renderStages.some(([shader, stage]) => stage.stage === 16 && usesClipDistance(shader));
                if (records && clip) throw new Error("fragment ClipDistance with captured vertices is unsupported");
                if (records && renderStages.some(([shader, stage]) => stage.stage === 16 && spirvBuiltin(shader, 7)))
                    throw new Error("fragment PrimitiveID with captured vertices is unsupported");
                let translations = [];
                const reflect = async (group = d.set_count) => {
                    await this.loadNaga();
                    return renderStages.map(([shader, stage]) => [this.translateNow(shader, group,
                        flagsOf(stage) | (clip ? TRANSLATE.REFLECT_CLIP_DISTANCES : 0), [], [], null, true), stage]);
                };
                if (mapped || clip) {
                    translations = await reflect(mapped ? d.set_count : push);
                } else {
                    for (const [shader, stage] of renderStages) {
                        const t = (stage.stage === 1 && (cullCapture || viewportCapture)) ||
                            await this.translate(shader, push, [], flagsOf(stage));
                        translations.push([t, stage]);
                    }
                }
                for (const [t] of translations) if (t.error) throw new Error("shader: " + t.error);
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
                const spilled = mapped ? [] : this.spilledUniforms(translations);
                if (cullVertex && spilled.length) throw new Error("CullDistance with uniform spilling is unsupported");
                if (viewportCapture && spilled.length) throw new Error("experimental viewport routing with uniform spilling is unsupported");
                if (mapped || spilled.length && this.spillExceedsStorageLimit(translations, spilled)) {
                    if (d.discard || d.stages.some(stage => ![1, 16, 32].includes(stage.stage)))
                        throw new Error("descriptor mapping requires a vertex, fragment or compute shader");
                    if (!mapped && push !== d.set_count) {
                        translations = await reflect();
                        for (const [t] of translations) if (t.error) throw new Error("shader: " + t.error);
                    }
                    if (translations.some(([t]) => t.captures)) throw new Error("mapped descriptors with transform feedback");
                    p.push = this.device.limits.maxBindGroups - 1;
                    const mapping = this.planDescriptorMapping(p, translations);
                    this.descriptorMappings.set(p.groups, mapping);
                    translations = d.stages.map((stage, i) => [this.pipelineTranslation(p, shaders[i], stage, flagsOf(stage)), stage]);
                    for (const [t] of translations) if (t.error) throw new Error("shader: " + t.error);
                } else if ((p.storage = spilled).length || p.wideVaryings || p.vertexLink?.length || clip) {
                    if (spilled.length) this.stats.spilledUniforms = (this.stats.spilledUniforms || 0) + 1;
                    translations = [];
                    for (const [shader, stage] of renderStages) translations.push([this.pipelineTranslation(p, shader, stage, flagsOf(stage)), stage]);
                    for (const [t] of translations) if (t.error) throw new Error("shader: " + t.error);
                }
                const stages = translations.map(([t, stage]) => [stage.stage, this.stageState(t, stage)]);
                // (integer images sampled: the draws' samplers' address modes, wrapVariant)
                p.intsamples = [...new Set(translations.flatMap(([t]) => t.intsamples || []))];
                p.mirrorSamplers = [...new Set(translations.flatMap(([t]) => t.mirrorSamplers || []))];
                p.stageSources = renderStages.map(([shader, stage]) => ({ shader, stage, flags: flagsOf(stage) }));
                // the bindings the stages use, by group (and the buffers' least sizes)
                const sizes = new Map();
                this.bindingSizes.set(p.groups, sizes);
                for (const [stage, st] of stages) {
                    if (records && stage === 1) continue;
                    for (const [group, binding, kind, size] of st.entry ? st.entry.bindings : []) {
                        if (!p.groups.has(group)) p.groups.set(group, new Map());
                        p.groups.get(group).set(binding, kind);
                        if (size) sizes.set(group << 16 | binding, Math.max(size, sizes.get(group << 16 | binding) || 0));
                    }
                }
                const strip = s => ({ module: s.module, entryPoint: s.entryPoint, constants: s.constants });
                if (p.compute) {
                    p.gpu = await this.device.createComputePipelineAsync({ layout: "auto", compute: strip(stages[0][1]) });
                    p.workgroup = stages[0][1].entry ? stages[0][1].entry.workgroup : [1, 1, 1];
                    return p;
                }
                const vertex = stages.find(([s]) => s === 1), fragment = stages.find(([s]) => s === 16);
                if (!vertex) throw new Error("no vertex stage");
                // (its shader again for the flipped variant)
                const vertex_stage = d.stages.find(stage => stage.stage === 1);
                p.vertexSource = { shader: shaders[d.stages.indexOf(vertex_stage)], stage: vertex_stage };
                p.vertexLayout = this.vertexLayout(d);
                if (records) {
                    // A fragment sampler only needs special translation when
                    // its bound address mode actually requires it. Captured
                    // pre-raster shaders have no such sampler variant.
                    const capturedSamplers = largePoints ? translations.some(([t, stage]) => stage.stage === 1 &&
                        (t.intsamples?.length || t.mirrorSamplers?.length)) : p.intsamples.length || p.mirrorSamplers.length;
                    if (capturedSamplers || translations.some(([t]) => t.captures))
                        throw new Error("captured vertices with transform feedback or sampler lowering are unsupported");
                    if (cullVertex) p.geometry = await this.createCullGeometry(p, cullCapture, fragment?.[1].entry);
                    else if (polygon) p.geometry = await this.createPolygonGeometry(p, fragment?.[1].entry, largePoints, pointLocation);
                    else if (largePoints) p.geometry = await this.createPointGeometry(p, fragment?.[1].entry, pointLocation);
                    else p.geometry = await this.createGeometry(p, shaders[d.stages.indexOf(geometryStage)], fragment?.[1].entry, viewportCapture);
                }
                // (VK_BLEND_FACTOR_CONSTANT_ALPHA: WebGPU's constant is the color's for color; such a
                // pipeline's draws get the constant's alpha in all four, warned when it uses both)
                const colorFactors = d.targets.filter(x => x.blend).flatMap(x => [x.src_color, x.dst_color]);
                p.constantAlpha = colorFactors.some(f => f === 12 || f === 13);
                if (p.constantAlpha && colorFactors.some(f => f === 10 || f === 11)) this.warn("constant-alpha", "a pipeline blends with the constant's color and its alpha (not done)");
                // (flat varyings of a pipeline of GL's provoking vertex: its draws reordered, provokingLast)
                p.flat = !!(vertex[1].entry && vertex[1].entry.flat);
                const buffers = p.geometry ? p.geometry.buffers : p.vertexLayout.native ? p.vertexLayout.buffers : p.vertexLayout.packed;
                // (triangle fans: lists, drawn through fanIndices)
                const topology = TOPOLOGY[p.geometry?.topology ?? (d.topology === 5 ? 3 : d.topology)];
                if (!topology) this.warn("topology" + d.topology, "topology " + d.topology + " is not done");
                const descriptor = {
                    layout: "auto",
                    vertex: Object.assign(p.geometry ? this.geometryVertex(p.geometry, 0) : strip(vertex[1]), { buffers }),
                    primitive: {
                        topology: topology || "triangle-list",
                        cullMode: polygon || largePoints ? "none" : d.cull === 1 ? "front" : d.cull === 2 ? "back" : "none",
                        frontFace: !largePoints && d.front ? "cw" : "ccw",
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
                    descriptor.depthStencil = {
                        format: f.gpu,
                        depthWriteEnabled: !!(z.test && z.write),
                        depthCompare: z.test ? COMPARE[z.compare] : "always",
                    };
                    if (f.hasStencil) Object.assign(descriptor.depthStencil, { stencilFront: face(z.front), stencilBack: face(z.back),
                        stencilReadMask: z.stencil && z.front ? z.front.read_mask : 0xFFFFFFFF, stencilWriteMask: z.stencil && z.front ? z.front.write_mask : 0 });
                    // (WebGPU biases triangles only)
                    if (d.depth_bias && (p.geometry?.topology ?? d.topology) >= 3) Object.assign(descriptor.depthStencil, { depthBias: Math.round(d.depth_bias.constant),
                        depthBiasSlopeScale: d.depth_bias.slope, depthBiasClamp: d.depth_bias.clamp });
                }
                let targets = d.targets.map(t => {
                    const f = this.format(t.format);
                    if (!f) return null;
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
                    const mask = targets[0].writeMask;
                    targets = Array.from({ length: 4 }, (_, channel) => ({ format: "r32float", writeMask: mask >> channel & 1 }));
                }
                if (fragment && !d.discard) descriptor.fragment = Object.assign(strip(fragment[1]), { targets });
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
                    // no attachments (WebGPU needs one): the placeholder the pass gets too, single-sampled
                    descriptor.fragment = descriptor.fragment || { module: this.emptyFragment(), entryPoint: "fs", targets: [] };
                    descriptor.fragment.targets = [{ format: PLACEHOLDER_FORMAT, writeMask: 0 }];
                    descriptor.multisample.count = 1;
                }
                p.descriptor = descriptor;
                p.gpu = await this.device.createRenderPipelineAsync(descriptor);
            } catch (error) {
                if (d.experimental_serial_compute) throw new SerialComputeError("experimental Vulkan memory model: " + error.message);
                p.error = String(error && error.message || error);
                this.warn("pipeline:" + p.error, "a pipeline failed: " + p.error);
            }
            return p;
        }

        async createSerialPipeline(p, serial) {
            if (!this.experimentalSerialCompute || !p.compute || p.desc.stages.length !== 1 || p.push !== p.desc.set_count)
                throw new Error("experimental serial compute is disabled or the layout is unsupported");
            await this.loadNaga();
            const shader = { spirv: new Uint8Array(Uint32Array.from(serial.code).buffer), translations: new Map() };
            const t = this.translateNow(shader, p.push, TRANSLATE.SERIAL_COMPUTE);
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
            p.serialLimit = serial.max_invocations;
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

        captureVertexRecords(p, shader, cull) {
            const { desc: d, push } = p;
            const own = this.device.limits.maxBindGroups - 1;
            if (own < d.set_count || d.push_size && own === push || d.buffers.some(b => b.binding > 7))
                throw new Error("unsupported vertex capture binding layout");
            const words = [(own | 0x80000000 | (cull ? 0x40000000 : 0)) >>> 0, d.attributes.length];
            for (const a of d.attributes) words.push(a.location, a.binding, a.format, a.offset);
            words.push(d.buffers.length);
            for (const b of d.buffers) words.push(b.binding, b.stride, Number(!!b.rate));
            return this.translateXfb(shader, push, p.storage, words);
        }

        async geometryCompute(p, translation, entryPoint, stage) {
            const own = this.device.limits.maxBindGroups - 1;
            const groups = new Map(), sizes = new Map();
            let storageCount = translation.xfb ? translation.xfb.slots.length + translation.xfb.buffers.length : 0;
            if (p.desc.robust_fixed_buffers && translation.xfb?.slots.length)
                throw new Error("vertex capture does not implement robust vertex-buffer access");
            for (const [group, binding, kind, size] of translation.entries[0].bindings) {
                if (group === own) throw new Error("captured stage uses its private resource group");
                const push = group === p.push && binding === PUSH_BINDING;
                if (p.desc.robust_fixed_buffers && !push && ["uniform", "storage", "storage-rw"].includes(kind))
                    throw new Error("primitive expansion does not implement robust uniform/storage buffer access");
                if (p.desc.robust_images && (kind.startsWith("texture") || kind === "storage-texture"))
                    throw new Error("primitive expansion does not implement robust image access");
                if (!groups.has(group)) groups.set(group, new Map());
                groups.get(group).set(binding, kind);
                if (size) sizes.set(group << 16 | binding, size);
                if (kind === "storage" || kind === "storage-rw") storageCount++;
            }
            this.bindingSizes.set(groups, sizes);
            const module = this.device.createShaderModule({ code: "diagnostic(off, derivative_uniformity);\n" + translation.wgsl });
            const constants = stage ? this.stageState(translation, stage).constants : {};
            const build = entryPoint => this.device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint, constants } });
            const [gpu, indexedGpu] = await Promise.all([build(entryPoint),
                translation.xfb && storageCount < this.device.limits.maxStorageBuffersPerShaderStage ? build("vx_xfb_indexed") : null]);
            const state = { kind: "pipeline", groups, push: p.push };
            const indexed = indexedGpu && { ...state, gpu: indexedGpu, bindGroups: new Map() };
            return { ...state, gpu, indexed, bindGroups: new Map() };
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
                if (this.experimentalPreciseOcclusion) this.fragmentSources.set(this.emptyFragmentModule, code);
            }
            return this.emptyFragmentModule;
        }

        /** the attachment of a pass without any, by its size */
        placeholder(width, height) {
            const key = Math.max(1, width) + "x" + Math.max(1, height);
            if (!this.placeholders) this.placeholders = new Map();
            let view = this.placeholders.get(key);
            if (!view) {
                view = this.device.createTexture({ size: [Math.max(1, width), Math.max(1, height)], format: PLACEHOLDER_FORMAT,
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
                view: texture.createView(), loadOp: color.load === 0 ? "load" : "clear", storeOp: "store",
                clearValue: { r: f32(color.clear[channel]), g: 0, b: 0, a: 1 },
            }));
        }

        resolveRgba32Pass(desc) {
            for (const color of desc.colors) {
                if (!color?.resolve) continue;
                const source = this.objects.get(color.view), layers = source?.texture.rgba32Samples;
                if (!layers) continue;
                const index = desc.view_index || 0, target = this.attachmentOf(color.resolve, index);
                if (!target || target.texture.width !== source.texture.width || target.texture.height !== source.texture.height)
                    throw new Error("RGBA32Float multisample resolve requires matching image extents");
                this.resolveRgba32(layers[source.baseLayer + index], target.attachment);
            }
        }

        resolveRgba32(textures, target) {
            let pipeline = this.pipelines.get("resolve-rgba32float");
            if (!pipeline) {
                const code = [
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
                    "    return vec4f(average(red, p), average(green, p), average(blue, p), average(alpha, p));",
                    "}",
                ].join("\n");
                const module = this.device.createShaderModule({ code });
                pipeline = this.device.createRenderPipeline({ layout: "auto", vertex: { module, entryPoint: "vs" },
                    fragment: { module, entryPoint: "fs", targets: [{ format: "rgba32float" }] } });
                this.pipelines.set("resolve-rgba32float", pipeline);
            }
            const pass = this.encoder().beginRenderPass({ colorAttachments: [{ view: target, loadOp: "load", storeOp: "store" }] });
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0),
                entries: textures.map((texture, binding) => ({ binding, resource: texture.createView() })) }));
            pass.draw(3);
            pass.end();
        }

        async replayMultiview(desc, commands) {
            const initial = this.state;
            let groupVersion = initial.groupVersion;
            try {
                for (const [ordinal, index] of activeViews(desc.view_mask).entries()) {
                    const prior = 1 << index;
                    const colors = desc.colors.map(color => color && { ...color, load: color.prior_views & prior ? 0 : color.load, store: 0 });
                    const depth = desc.depth && { ...desc.depth, store: 0, stencil_store: 0 };
                    if (depth && depth.prior_views & prior) depth.load = depth.stencil_load = 0;
                    this.state = { ...initial, groupVersion, graphics: initial.graphics?.views?.get(index) || initial.graphics,
                        groups: initial.groups.map(group => new Map(group)), vertex: initial.vertex.slice(), push: initial.push.slice(),
                        nullGroups: initial.nullGroups?.map(group => new Map(group)),
                        raster: new Map(initial.raster), stencilOps: initial.stencilOps.slice(), vertexStrides: initial.vertexStrides.slice(),
                        stencilMasks: initial.stencilMasks.slice(), stencilBack: initial.stencilBack.slice(),
                        xfb: { ...initial.xfb, buffers: initial.xfb.buffers.slice(), written: initial.xfb.written.slice() } };
                    this.beginPass({ ...desc, colors, depth, view_index: index });
                    for (const [op, original] of commands) {
                        let body = original;
                        if (ordinal && (op === VX.BEGIN_QUERY || op === VX.END_QUERY)) {
                            body = body.slice();
                            body[1] += ordinal;
                        }
                        const result = this.command(op, body);
                        if (result && result.then) await result;
                    }
                    this.command(VX.END_PASS, []);
                    groupVersion = this.state.groupVersion;
                }
            } finally {
                this.endPass();
                this.passDesc = null;
                this.state = initial;
                initial.groupVersion = groupVersion;
            }
        }

        beginPass(d, counter = null) {
            this.endPasses();
            // (a capture's compute pass ends it, and it begins again: resumePass)
            this.passDesc = d;
            const colorFormats = [];
            const rgba32Color = d.colors.find(color => color && this.objects.get(color.view)?.texture.rgba32Samples);
            if (rgba32Color && d.colors.length !== 1) throw new Error("RGBA32Float multisampling requires one color attachment");
            const rgba32View = rgba32Color && this.objects.get(rgba32Color.view);
            const rgba32Layer = rgba32View && rgba32View.texture.rgba32Samples[rgba32View.baseLayer + (d.view_index || 0)];
            const colorAttachments = rgba32Layer ? this.rgba32Attachments(rgba32Layer, rgba32Color) : d.colors.map((c, i) => {
                if (!c) return null;
                const v = this.attachmentOf(c.view, d.view_index);
                if (!v) return null;
                const f = v.f;
                colorFormats[i] = f.gpu;
                const value = f.uint ? c.clear.map(x => x >>> 0) : f.sint ? c.clear.map(x => x | 0) : c.clear.map(f32);
                if (f.packed === R5G6B5) value[3] = 1;
                const a = { view: v.attachment, loadOp: c.load === 0 ? "load" : "clear", storeOp: c.store === 1 ? "discard" : "store",
                    clearValue: { r: value[0], g: value[1], b: value[2], a: value[3] } };
                const resolve = c.resolve ? this.attachmentOf(c.resolve, d.view_index) : null;
                if (resolve) a.resolveTarget = resolve.attachment;
                // (a slice of a 3D image: Vulkan's 2D view of it)
                if (v.texture.volume) a.depthSlice = v.baseLayer;
                return a;
            });
            if (rgba32Color) colorFormats.push("r32float", "r32float", "r32float", "r32float");
            const descriptor = { colorAttachments };
            if (!colorAttachments.some(a => a) && !(d.depth && this.attachmentOf(d.depth.view, d.view_index))) {
                // no attachments: the pipelines' placeholder (see createPipeline)
                colorAttachments.splice(0, colorAttachments.length, { view: this.placeholder(d.width, d.height), loadOp: "clear", storeOp: "discard" });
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
                        else Object.assign(ds, { depthLoadOp: d.depth.load === 0 ? "load" : "clear", depthClearValue: d.depth.clear_depth,
                            depthStoreOp: d.depth.store === 1 && !d.depth.resolve ? "discard" : "store" });
                    }
                    if (v.texture.f.hasStencil) {
                        if (d.depth.stencil_read_only) ds.stencilReadOnly = true;
                        else Object.assign(ds, { stencilLoadOp: d.depth.stencil_load === 0 ? "load" : "clear",
                            stencilClearValue: d.depth.clear_stencil, stencilStoreOp: d.depth.stencil_store === 1 && !d.depth.resolve ? "discard" : "store" });
                    }
                    descriptor.depthStencilAttachment = ds;
                }
            }
            const queries = d.occlusion ? this.objects.get(d.occlusion) : null;
            const first = d.colors.find(c => c) || d.depth;
            const firstView = first && this.objects.get(first.view);
            this.passInfo = { colors: d.colors, depth: d.depth, samples: firstView && firstView.texture ? firstView.texture.samples : 1,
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
            this.activeQuery = -1;
            this.passAttachments = attachmentState(Array.from(colorFormats, f => f || null), depthFormat, samples);
            // (the textures attached: a draw that samples one reads a copy, attachmentCopies)
            this.passTextures = new Set([...d.colors.flatMap(c => c ? [c.view, c.resolve] : []), d.depth && d.depth.view]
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
        }

        endPass() {
            if (this.pass) {
                this.pass.end();
                this.pass = null;
                const updates = this.passUpdates.splice(0);
                for (const update of updates) this.updateBuffer(update);
                this.resolveQueries();
                this.preciseOcclusion?.reduce();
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

        nullResourceShader(shader, pairs) {
            const naga = this.naga;
            const input = naga.vx_alloc(shader.spirv.length);
            const list = naga.vx_alloc(pairs.length * 4);
            try {
                new Uint8Array(naga.memory.buffer, input, shader.spirv.length).set(shader.spirv);
                new Uint32Array(naga.memory.buffer, list, pairs.length).set(pairs);
                const out = naga.vx_null_resources(input, shader.spirv.length / 4, list, pairs.length / 2);
                if (!out) return shader;
                const header = new DataView(naga.memory.buffer).getUint32(out, true), size = header & 0x7fffffff;
                try {
                    const bytes = new Uint8Array(naga.memory.buffer, out + 4, size);
                    if (header >>> 31) throw new Error("null descriptor: " + new TextDecoder().decode(bytes));
                    return { spirv: bytes.slice(), translations: new Map() };
                } finally { naga.vx_free(out, size + 4); }
            } finally { naga.vx_free(list, pairs.length * 4); naga.vx_free(input, shader.spirv.length); }
        }

        // Select the shader before compiling the first draw or dispatch on
        // a device that allows null descriptors. This removes null resource
        // operations before Naga or WebGPU sees them.
        async withResourcePipeline(p, point, run) {
            const groups = this.state.nullGroups?.[point] || [];
            const pairs = [...groups].sort(([a], [b]) => a - b)
                .flatMap(([group, slots]) => [...new Set(slots)].sort((a,b) => a-b).flatMap(binding => [group, binding]));
            const key = pairs.join(",");
            const variants = p.nullVariants ??= new Map();
            let q = variants.get(key);
            if (!q) {
                if (p.serialLimit) throw new Error("null resources in serial compute");
                const sources = p.deferredSources || p.stageSources.map(s => s.shader);
                if (pairs.length) await this.loadNaga();
                const stages = pairs.length ? sources.map(shader => this.nullResourceShader(shader, pairs)) : sources;
                if (!point && p.desc.experimental_helper_query && stages.some((shader, i) => shader !== sources[i]))
                    throw new Error("helper query does not implement null shader descriptors");
                if (!point && stages.some((shader, i) => shader !== sources[i] && p.desc.stages[i].stage !== 16) &&
                    (p.desc.experimental_large_points || p.desc.polygon || p.desc.stages.some((stage, i) => stage.stage === 8 ||
                        stage.stage === 1 && usesCullDistance(sources[i]))))
                    throw new Error("primitive expansion does not implement null pre-raster descriptors");
                q = p.gpu && stages.every((shader, i) => shader === sources[i]) ? p :
                    await this.createPipeline(null, p.desc, stages);
                if (!q.gpu) throw new Error("resource pipeline: " + q.error);
                // This is a performance cache. Eviction does not discard guest state.
                if (variants.size >= 32) variants.delete(variants.keys().next().value);
                variants.set(key, q);
            }
            const field = point ? "compute" : "graphics";
            this.state[field] = q;
            if (!point) this.state.pipelineApplied = false;
            try { return run(); }
            finally {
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
            const logical = mapping ? mapping.hostToLogical.get(key) : key;
            return logical === undefined ? undefined : this.logicalDescriptor(point, logical);
        }

        /** Snapshot active read-only ranges in encoder order for this draw or dispatch. */
        prepareDescriptorBank(p, point) {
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
                if (point === 0 && reads)
                    return reject("a direct read-only binding shares a writable render buffer");
                if (reads?.some(([a, b]) => ranges.some(([start, end]) => a < end && start < b)))
                    return reject("a direct read-only binding overlaps writable storage");
            }
            if (!mapping.size) return true;
            if (this.pass && (this.passInfo.occlusion || this.passDesc.colors.some(c => c && (c.store === 1 || c.resolve)) ||
                this.passDesc.depth && (this.passDesc.depth.store === 1 || this.passDesc.depth.stencil_store === 1 || this.passDesc.depth.resolve)))
                return reject("the current render pass cannot be suspended to populate the descriptor bank");
            const copies = [];
            for (const member of mapping.members) {
                if (member.push) {
                    copies.push({ member });
                    continue;
                }
                const d = this.logicalDescriptor(point, member.set << 16 | member.binding);
                const m = d && this.memory(d.rid);
                if (!m || (d.type !== 6 && d.type !== 8) || d.offset % 4 || member.size % 4 ||
                    member.size > d.size || d.offset + member.size > m.size)
                    return reject("invalid packed uniform range");
                if (writes.get(m.buffer)?.some(([start, end]) => d.offset < end && start < d.offset + member.size))
                    return reject("a packed uniform overlaps writable storage");
                copies.push({ member, source: m.buffer, offset: d.offset });
            }
            const resume = !!this.pass;
            this.endPass();
            const encoder = this.encoder();
            const usage = mapping.uniformBank ? BUFFER.UNIFORM : BUFFER.STORAGE;
            const bank = this.scratch(mapping.size, usage | BUFFER.COPY_DST);
            for (const { member, source, offset } of copies) {
                const input = source || this.staging(this.state.push.subarray(0, member.size));
                encoder.copyBufferToBuffer(input, offset || 0, bank, member.offset, member.size);
            }
            mapping.buffer = bank;
            if (resume) this.resumePass();
            return true;
        }

        /** The buffers a compute pipeline's bind groups bind as writable storage */
        writableBuffers(p) {
            const writable = new Set();
            for (const [group, used] of p.groups) {
                for (const [binding, kind] of used) {
                    const d = kind === "storage-rw" && this.boundDescriptor(p, 1, group, binding);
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
        bindGroup(p, point, group, writable, helperScratch, uniformShadows) {
            const used = p.groups.get(group);
            if (!used) return null;
            const isPush = group === p.push;
            const mapping = this.descriptorMappings.get(p.groups);
            const contents = this.state.groups[point].get(group);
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
            const shortUniform = point === 1 && !p.serialLimit && [...used].some(([binding, kind]) => {
                const least = sizes?.get(group << 16 | binding) || 0;
                const d = this.boundDescriptor(p, point, group, binding);
                return d && isUniform(kind, d) && d.size < least;
            });
            const key = (mapping ? this.state.groupVersion : contents ? contents.version : 0) +
                (isPush ? ":" + this.state.pushOffset : "") + ":" + (this.swizzleEpoch || 0);
            let bg = p.bindGroups.get(group);
            const useHelperScratch = helperScratch && isPush && used.has(HELPER_QUERY_BINDING);
            const substituted = shortUniform || !!this.substitutes || !!(mapping && isPush && mapping.size) ||
                useHelperScratch || !!uniformShadows;
            if (bg && bg.key === key && !aliased && !substituted) return bg.group;
            const entries = [];
            for (const [binding, kind] of used) {
                const shadow = uniformShadows?.get(group << 16 | binding);
                if (shadow) {
                    entries.push({ binding, resource: { buffer: shadow } });
                    continue;
                }
                if (useHelperScratch && binding === HELPER_QUERY_BINDING) {
                    entries.push({ binding, resource: { buffer: helperScratch } });
                    continue;
                }
                if (isPush && binding === PUSH_BINDING) {
                    const resource = mapping ? { buffer: mapping.buffer, size: mapping.size } :
                        { buffer: this.pushBuffer, offset: this.state.pushOffset, size: 256 };
                    entries.push({ binding, resource });
                    continue;
                }
                const d = this.boundDescriptor(p, point, group, binding);
                if (!d) { this.warn("unbound" + group + ":" + binding, "group " + group + " binding " + binding + " has nothing bound"); return null; }
                if (samplerBinding(binding) || kind === "sampler" || kind === "sampler-comparison") {
                    const s = this.objects.get(samplerBinding(binding) ? d.sampler : d.sampler || d.rid);
                    if (!s || !s.sampler) return null;
                    entries.push({ binding, resource: s.sampler });
                    continue;
                }
                if (kind === "uniform" || kind === "storage" || kind === "storage-rw") {
                    const m = this.memory(d.rid);
                    if (!m) return null;
                    const range = robustBuffers ? align(d.size, isUniform(kind, d) ? 16 : 4) : d.size;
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
                if (d.type === 10 && viewIndex !== undefined && !copy && !swizzled && !v.texture.rgba32Samples) {
                    // An input attachment in a multiview shader reads the subpass's current view layer.
                    const layer = v.baseLayer + viewIndex;
                    const texture = v.texture.layerTextures?.[layer] || v.texture.texture;
                    view = this.view(texture, { ...v.descriptor, dimension: "2d", arrayLayerCount: 1,
                        baseArrayLayer: v.texture.layerTextures ? 0 : layer });
                }
                entries.push({ binding, resource: copy || (kind === "storage-texture" ? this.singleMip(v) : /-faces$/.test(kind) ? this.facesView(v) : view) });
            }
            const created = this.device.createBindGroup({ layout: p.gpu.getBindGroupLayout(group), entries });
            if (!aliased && !substituted) p.bindGroups.set(group, { key, group: created });
            return created;
        }

        /**
         * A Vulkan uniform range can end inside a typed WebGPU block. Copy
         * the allowed bytes before the draw and bind a zero-padded block.
         */
        graphicsUniformShadows(p) {
            if (!this.pass || !p?.gpu || !p.desc.robust_fixed_buffers) return null;
            const sizes = this.bindingSizes.get(p.groups);
            if (!sizes) return null;
            const copies = [];
            for (const [group, bindings] of p.groups) {
                for (const [binding, kind] of bindings) {
                    const key = group << 16 | binding, least = sizes.get(key) || 0;
                    if (!least || kind !== "uniform" && kind !== "storage") continue;
                    const d = this.boundDescriptor(p, 0, group, binding);
                    if (!d || d.type !== 6 && d.type !== 8) continue;
                    const memory = this.memory(d.rid);
                    if (!memory) continue;
                    const size = Math.min(align(d.size, 16), memory.buffer.size - d.offset);
                    if (size >= least) continue;
                    if (size < 0 || size % 4 || d.offset % 4)
                        throw new Error("short graphics uniform range is not word aligned");
                    copies.push({ key, kind, least, size, memory, offset: d.offset });
                }
            }
            if (!copies.length) return null;
            const { colors, depth } = this.passDesc;
            if (this.activeQuery >= 0 || colors.some(c => c && (c.store === 1 || c.resolve)) ||
                depth && (depth.store === 1 || depth.stencil_store === 1 || depth.resolve))
                throw new Error("short graphics uniform range requires preserved attachments without active native queries");
            this.endPass();
            const encoder = this.encoder(), shadows = new Map();
            for (const { key, kind, least, size, memory, offset } of copies) {
                const buffer = this.scratch(least, (kind === "uniform" ? BUFFER.UNIFORM : BUFFER.STORAGE) | BUFFER.COPY_DST);
                if (size) encoder.copyBufferToBuffer(memory.buffer, offset, buffer, 0, size);
                shadows.set(key, buffer);
            }
            this.resumePass();
            return shadows;
        }

        /** A cube view's faces as a 2D array (integer cubes, which vx_naga's cubes.rs loads from) */
        facesView(v) {
            if (v.dimension !== "cube") return v.view;
            if (!v.faces) v.faces = v.texture.texture.createView({ format: v.descriptor.format, dimension: "2d-array", baseMipLevel: v.baseMip, mipLevelCount: v.mips,
                baseArrayLayer: v.baseLayer, arrayLayerCount: 6 });
            return v.faces;
        }

        singleMip(v) {
            if (v.mips === 1) return v.view;
            if (!v.storage) v.storage = v.texture.texture.createView({ format: v.f.gpu, dimension: v.dimension, baseMipLevel: v.baseMip, mipLevelCount: 1,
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
                v = { kind: "pipeline", desc: p.desc, groups: p.groups, push: p.push, gpu: this.device.createRenderPipeline(descriptor), bindGroups: new Map(),
                    error: null, descriptor };
            } catch (error) {
                this.warn("vertex-variant:" + flags + ":" + error.message, "a pipeline's variant for flipped or reversed viewports failed: " + error.message);
            }
            p.vertexVariants.set(flags, v);
            return v;
        }

        /** The modes needed by integer texture loads or experimental mirror-clamp sampling. */
        samplerWraps(p, point) {
            const wraps = [];
            for (const key of p.intsamples || []) {
                const d = this.logicalDescriptor(point, key);
                const s = d && this.objects.get(d.sampler);
                if (s && s.kind === "sampler" && [0, 4, 8].some(shift => (s.wrap >> shift & 15) < 2)) wraps.push([key, s.wrap]);
            }
            for (const key of p.mirrorSamplers || []) {
                const d = this.logicalDescriptor(point, key);
                const s = d && this.objects.get(d.sampler || d.rid);
                if (s?.mirrorClamp && [0, 4, 8].some(shift => (s.wrap >> shift & 15) === 4))
                    wraps.push([key | MIRROR_SAMPLER, s.wrap]);
            }
            const mapping = this.descriptorMappings.get(p.groups);
            for (const [group, bindings] of p.groups) {
                for (const [binding, kind] of bindings) {
                    if (kind !== "texture" && kind !== "texture-unfilterable") continue;
                    const d = this.boundDescriptor(p, point, group, binding);
                    const s = d?.type === 1 && this.objects.get(d.sampler);
                    if (s?.border === undefined) continue;
                    const host = group << 16 | binding;
                    const key = mapping ? mapping.hostToLogical.get(host) : host;
                    if (key === undefined) continue;
                    wraps.push([key, s.wrap]);
                    const rgb = s.border >= 4 ? 0x3f800000 : 0;
                    const alpha = s.border >= 2 ? 0x3f800000 : 0;
                    for (let channel = 0; channel < 4; channel++)
                        wraps.push([(key | BORDER_COLOR | channel << 24) >>> 0, channel === 3 ? alpha : rgb]);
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
                    const t = this.pipelineTranslation(p, shader, stage, own | (stage.stage === 1 ? flags : 0), wraps);
                    if (t.error) throw new Error("shader: " + t.error);
                    const st = this.stageState(t, stage);
                    const replaced = { module: st.module, entryPoint: st.entryPoint, constants: st.constants };
                    if (stage.stage === 1) descriptor.vertex = Object.assign({}, p.descriptor.vertex, replaced);
                    else if (stage.stage === 16 && p.descriptor.fragment && !p.desc.discard) descriptor.fragment = Object.assign({}, p.descriptor.fragment, replaced);
                }
                v = { kind: "pipeline", desc: p.desc, groups: p.groups, push: p.push, gpu: this.device.createRenderPipeline(descriptor), bindGroups: new Map(),
                    error: null, descriptor };
            } catch (error) {
                this.warn("wrap-variant:" + error.message, "a pipeline's variant for its sampler address modes failed: " + error.message);
            }
            p.wrapVariants.set(key, v);
            return v;
        }

        /** wrapVariant's for a compute pipeline */
        wrapComputeVariant(p, wraps) {
            p.wrapVariants = p.wrapVariants || new Map();
            const key = wraps.flat().join(",");
            if (p.wrapVariants.has(key)) return p.wrapVariants.get(key);
            let v = null;
            try {
                const { shader, stage, flags } = p.stageSources[0];
                const t = this.pipelineTranslation(p, shader, stage, flags, wraps);
                if (t.error) throw new Error("shader: " + t.error);
                const st = this.stageState(t, stage);
                v = { kind: "pipeline", desc: p.desc, groups: p.groups, push: p.push, bindGroups: new Map(), error: null,
                    gpu: this.device.createComputePipeline({ layout: "auto", compute: { module: st.module, entryPoint: st.entryPoint, constants: st.constants } }) };
            } catch (error) {
                this.warn("wrap-variant:" + error.message, "a pipeline's variant for its sampler address modes failed: " + error.message);
            }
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
                v = { kind: "pipeline", desc: q.desc, groups: q.groups, push: q.push, descriptor, gpu: this.device.createRenderPipeline(descriptor),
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
            if (!primitive.topology) primitive.topology = q.descriptor.primitive.topology;
            let depthStencil = q.descriptor.depthStencil;
            if (depthStencil && z && !d.discard) {
                depthStencil = Object.assign({}, depthStencil);
                const test = dynamic(DYNAMIC.DEPTH_TEST, z.test);
                depthStencil.depthWriteEnabled = !!(test && dynamic(DYNAMIC.DEPTH_WRITE, z.write));
                depthStencil.depthCompare = test ? COMPARE[dynamic(DYNAMIC.DEPTH_COMPARE, z.compare)] : "always";
                if (depthStencil.stencilFront) {
                    const face = (fixed, i) => {
                        if (!stencil || !fixed) return {};
                        const ops = d.dynamic.includes(DYNAMIC.STENCIL_OP) && s.stencilOps[i];
                        return ops || { compare: COMPARE[fixed.compare], failOp: STENCIL_OP[fixed.fail],
                            depthFailOp: STENCIL_OP[fixed.depth_fail], passOp: STENCIL_OP[fixed.pass] };
                    };
                    depthStencil.stencilFront = face(z.front, 0);
                    depthStencil.stencilBack = face(z.back, 1);
                    depthStencil.stencilReadMask = stencil && z.front ? z.front.read_mask : 0xFFFFFFFF;
                    depthStencil.stencilWriteMask = stencil && z.front ? z.front.write_mask : 0;
                }
                if (topology >= 3 && dynamic(DYNAMIC.DEPTH_BIAS, !!d.depth_bias)) {
                    const fixed = d.depth_bias_values || d.depth_bias;
                    const [constant, clamp, slope] = d.dynamic.includes(3) && s.depthBias ||
                        [fixed?.constant || 0, fixed?.clamp || 0, fixed?.slope || 0];
                    Object.assign(depthStencil, { depthBias: Math.round(constant), depthBiasSlopeScale: slope, depthBiasClamp: clamp });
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
                const slot = b.stride === 0 ? 0 : b.rate ? 2 : 1;
                slots[slot].push({ format, offset: strides[slot], shaderLocation: a.location });
                fields.push({ slot, offset: strides[slot], binding: a.binding, from: a.offset, stride: b.stride, bytes, scaledBits, sourceBytes });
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
            if (!layout || layout.native && !p.desc.buffers.some(x => s.vertex[x.binding] && s.vertex[x.binding].offset % 4)) return null;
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
            for (const f of layout.fields) {
                if (f.slot === 1 && kind !== 0 || f.slot === 2 && kind === 2) rows[f.slot] = Math.max(rows[f.slot], available(f));
            }
            if (rows[1] > PACKED_ROWS) { this.warn("packed-rows", "a draw's vertices repacked: the first " + PACKED_ROWS + " only"); rows[1] = PACKED_ROWS; }
            // (a slot of the pipeline's always gets a buffer, of one row at least: WebGPU wants each set)
            const buffers = layout.packed.map((l, slot) => l ?
                this.scratch(Math.max(1, rows[slot]) * (layout.strides[slot] || 4), BUFFER.VERTEX | BUFFER.STORAGE | BUFFER.COPY_DST) : null);
            const resume = !!this.pass;
            this.endPass();
            for (const f of layout.fields) {
                const x = bound(f), dst = buffers[f.slot], n = Math.min(rows[f.slot], available(f));
                if (!x || !dst || !n) continue;
                const from = f.stride || f.sourceBytes, to = layout.strides[f.slot] || 4;
                const source = { offset: x.v.offset + f.from, pitch: from, image: from * n };
                if (f.scaledBits) this.packScaledVertices(x.m.buffer, source, dst, f, to, n);
                else this.repack(x.m.buffer, source, dst, { offset: f.offset, pitch: to, image: to * n }, f.bytes, n, 1);
            }
            this.stats.packedDraws = (this.stats.packedDraws || 0) + 1;
            if (resume) this.resumePass();
            return { buffers, variant: layout.native };
        }

        /** Scale integer components to their numeric float values, without normalizing. */
        packScaledVertices(source, from, destination, field, to, rows) {
            const alignment = this.device.limits.minStorageBufferOffsetAlignment;
            const start = Math.floor(from.offset / alignment) * alignment;
            const sourceBytes = align(from.offset - start + (rows - 1) * from.pitch + field.sourceBytes, 4);
            const limit = this.device.limits.maxStorageBufferBindingSize;
            if (sourceBytes > limit || destination.size > limit)
                throw new Error("scaled vertex repack exceeds the WebGPU storage range");
            if (!this.scaledVertexPacker) {
                const code = `struct Params {
                    start: u32, stride: u32, out_start: u32, out_stride: u32,
                    rows: u32, components: u32, bytes: u32, is_signed: u32,
                }
                @group(0) @binding(0) var<uniform> p: Params;
                @group(0) @binding(1) var<storage, read> src_data: array<u32>;
                @group(0) @binding(2) var<storage, read_write> dst_data: array<f32>;
                fn read_byte(a: u32) -> u32 { return (src_data[a / 4u] >> (8u * (a % 4u))) & 255u; }
                @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
                    if (id.x >= p.rows) { return; }
                    for (var c = 0u; c < p.components; c++) {
                        let at = p.start + id.x * p.stride + c * p.bytes;
                        var value = read_byte(at);
                        if (p.bytes == 2u) { value |= read_byte(at + 1u) << 8u; }
                        let shift = 32u - 8u * p.bytes;
                        dst_data[p.out_start + id.x * p.out_stride + c] =
                            select(f32(value), f32(bitcast<i32>(value << shift) >> shift), p.is_signed != 0u);
                    }
                }`;
                const module = this.device.createShaderModule({ code });
                this.scaledVertexPacker = this.device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "main" } });
            }
            const pipeline = this.scaledVertexPacker;
            const params = this.scratch(32, BUFFER.UNIFORM | BUFFER.COPY_DST);
            this.device.queue.writeBuffer(params, 0, Uint32Array.of(from.offset - start, from.pitch, field.offset / 4, to / 4,
                rows, field.bytes / 4, Math.abs(field.scaledBits) / 8, Number(field.scaledBits < 0)));
            const group = this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
                { binding: 0, resource: { buffer: params } },
                { binding: 1, resource: { buffer: source, offset: start, size: sourceBytes } },
                { binding: 2, resource: { buffer: destination } },
            ] });
            const pass = this.encoder().beginComputePass();
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, group);
            pass.dispatchWorkgroups(Math.ceil(rows / 64));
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
        provokingLast(p, kind, b, topology, restart) {
            const s = this.state, d = p.desc, fan = topology === 5;
            const last = !!d.provoking_last && p.flat;
            // (and primitive restart in lists, GL ES 3.0's, which WebGPU does in strips only: the
            // restart index dropped, the primitive it cuts short too)
            const listRestart = kind === 1 && restart && (topology === 0 || topology === 1 || topology === 3);
            const stripWithoutRestart = kind === 1 && !restart && (topology === 2 || topology === 4) &&
                p.desc.dynamic.includes(DYNAMIC.RESTART);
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
            const ib = s.index, m = ib && this.memory(ib.memory);
            if (!m) return null;
            const wide = ib.type === 1;
            if (!this.provokingPipeline) {
                const code = [
                    "struct P { count: u32, offset: u32, wide: u32, kind: u32, base: u32, instances: u32, first_instance: u32, last: u32, restart: u32 }",
                    "@group(0) @binding(0) var<storage, read> src: array<u32>;",
                    "@group(0) @binding(1) var<uniform> p: P;",
                    "@group(0) @binding(2) var<storage, read_write> dst: array<u32>;",
                    "@group(0) @binding(3) var<storage, read_write> args: array<u32, 5>;",
                    "fn index(i: u32) -> u32 {",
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
            const offset = Math.floor(ib.offset / (wide ? 4 : 2)) + b[2];
            const dst = this.scratch(Math.max(16, b[0] * 3 * 4), BUFFER.STORAGE | BUFFER.INDEX);
            const args = this.scratch(32, BUFFER.STORAGE | BUFFER.INDIRECT);
            const params = this.device.createBuffer({ size: 48, usage: BUFFER.UNIFORM | BUFFER.COPY_DST });
            this.device.queue.writeBuffer(params, 0, Uint32Array.from([b[0], offset, wide ? 1 : 0, order, b[3] >>> 0, b[1], b[4], last ? 1 : 0,
                restart ? 1 : 0, 0, 0, 0]));
            this.transient.push(params);
            const group = this.device.createBindGroup({ layout: this.provokingPipeline.getBindGroupLayout(0), entries: [
                { binding: 0, resource: { buffer: m.buffer } }, { binding: 1, resource: { buffer: params } },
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

        draw(b, kind, specialized = false) {
            const s = this.state, pipeline = s.graphics;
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
            if (!specialized && (pipeline?.deferredSources || pipeline?.gpu && s.nullGroups?.[0].size))
                return this.withResourcePipeline(pipeline, 0, () => this.draw(b, kind, true));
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
                records = this.emitGeometry(pipeline, b, kind);
                if (!records) return;
                b = [records.count, 1, 0, 0];
                kind = 0;
            }
            const dynamic = (state, fixed) => pipeline?.desc.dynamic.includes(state) ? s.raster.get(state) ?? fixed : fixed;
            const topology = pipeline?.geometry?.topology ?? dynamic(DYNAMIC.TOPOLOGY, pipeline?.desc.topology);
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
            if (this.pass && pipeline?.gpu && mapped && !this.prepareDescriptorBank(pipeline, 0)) return;
            // (transform feedback: what the draw's vertices capture, before the draw: a pass of its own)
            if (this.state.xfb.active && pipeline?.gpu && !mapped) {
                if (kind === 0) this.capture(this.state.graphics, b);
                else this.warn("xfb-indexed", "indexed and indirect draws capture nothing (GL ES 3.0 has none)");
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
            const reorder = this.pass && pipeline?.gpu && !records ? this.provokingLast(pipeline, kind, b, topology, restart) : null;
            const uniformShadows = this.graphicsUniformShadows(pipeline);
            const p = this.state.graphics, pass = this.pass;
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
            const cull = p.geometry?.largePoints ? 0 : dynamic(DYNAMIC.CULL, p.desc.cull);
            const frontFace = p.geometry?.largePoints ? 0 : dynamic(DYNAMIC.FRONT, p.desc.front);
            const discard = dynamic(DYNAMIC.DISCARD, p.desc.discard) || cull === 3 && topology >= 3;
            const dyn = state => p.desc.dynamic.includes(state);
            // viewport and scissor: the dynamic ones, or the pipeline's; within the target (WebGPU's rule)
            let viewport = this.drawViewport(p);
            if (p.geometry?.largePoints && viewport) viewport = [0, 0, s.passWidth, s.passHeight, viewport[4], viewport[5]];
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
            if (stencil) {
                const front = faceOf(false), back = faceOf(true);
                const same = front.read === back.read && front.write === back.write && front.reference === back.reference;
                // (lines and points are front faces; a pipeline culling one face draws the other)
                if (topology < 3 || cull === 2 || same) faces = [{ face: front, cull: null }];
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
                const format = s.index && s.index.type === 1 ? "uint32" : "uint16";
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
                this.warn("fan-indexed", "indexed and indirect triangle fans are not done");
                return;
            }
            // (a pipeline for other attachments: WebGPU would drop the whole batch for it)
            const attachments = q.attachments || (q.attachments = attachmentState(q.descriptor && q.descriptor.fragment ?
                q.descriptor.fragment.targets.map(t => t ? t.format : null) : [], q.descriptor && q.descriptor.depthStencil ? q.descriptor.depthStencil.format : "",
                q.descriptor && q.descriptor.multisample ? q.descriptor.multisample.count || 1 : 1));
            if (attachments !== this.passAttachments) {
                this.warn("attachments:" + attachments + ":" + this.passAttachments, "a draw's pipeline is for other attachments: " + attachments +
                    ", the pass's " + this.passAttachments + " (skipped)");
                return;
            }
            if (!mapped && p.desc.push_size && p.groups.has(p.push)) this.pushWrite();
            // each face's pipeline (its masks, and the other face culled) and bind groups
            const draws = [];
            for (const { face, cull } of faces) {
                let f = q;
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
                    const bg = this.bindGroup(f, 0, group, undefined, helperScratch, uniformShadows);
                    if (!bg) return;
                    groups.push([group, bg]);
                }
                draws.push({ f, groups, reference: face ? face.reference : z && z.front ? z.front.reference : 0 });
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
                const x0 = Math.max(0, x), y0 = Math.max(0, y);
                const x1 = Math.min(s.passWidth, x + w), y1 = Math.min(s.passHeight, y + h);
                if (reversed) [near, far] = [far, near];
                if (x1 > x0 && y1 > y0) pass.setViewport(x0, y0, x1 - x0, y1 - y0, Math.max(0, Math.min(1, near)), Math.max(0, Math.min(1, far)));
            }
            const scissor = (dyn(1) || dyn(DYNAMIC.SCISSOR_COUNT)) && s.scissor ? s.scissor :
                p.desc.scissor ? [p.desc.scissor.offset.x, p.desc.scissor.offset.y, p.desc.scissor.extent.width, p.desc.scissor.extent.height] : null;
            if (discard) pass.setScissorRect(0, 0, 0, 0);
            else if (scissor) {
                const x0 = Math.max(0, scissor[0]), y0 = Math.max(0, scissor[1]);
                const x1 = Math.min(s.passWidth, scissor[0] + scissor[2]), y1 = Math.min(s.passHeight, scissor[1] + scissor[3]);
                pass.setScissorRect(x0, y0, Math.max(0, x1 - x0), Math.max(0, y1 - y0));
            }
            const blend = p.desc.dynamic.includes(4) && s.blend ? s.blend : p.desc.blend_constants;
            if (p.constantAlpha) pass.setBlendConstant({ r: blend[3], g: blend[3], b: blend[3], a: blend[3] });
            else pass.setBlendConstant({ r: blend[0], g: blend[1], b: blend[2], a: blend[3] });
            if ((kind === 1 || kind === 2 && b[5]) && !reorder) {
                const ib = s.index, m = ib && this.memory(ib.memory);
                if (!m) return;
                pass.setIndexBuffer(m.buffer, ib.type === 1 ? "uint32" : "uint16", ib.offset, Math.min(ib.size, m.buffer.size - ib.offset));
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
                if (!this.issueDraw(pass, b, kind, reorder, fan)) return;
            }
            if (helperScratch) this.stats.helperQueryDraws++;
            if (precise) precise.bound += countBound;
        }

        /** A draw's call, its pipeline and state set: false when it cannot be drawn */
        issueDraw(pass, b, kind, reorder, fan) {
            if (reorder) {
                pass.setIndexBuffer(reorder.buffer, "uint32");
                if (reorder.args) pass.drawIndexedIndirect(reorder.args, 0);
                // (the vertices from the draw's first: its vertex index kept)
                else pass.drawIndexed(reorder.count, b[1], 0, b[2], b[3]);
            }
            else if (kind === 0 && fan) {
                if (b[0] < 3) return false;
                pass.setIndexBuffer(this.fanIndices(b[0]), "uint32");
                pass.drawIndexed(3 * (b[0] - 2), b[1], 0, b[2], b[3]);
            }
            else if (kind === 0) pass.draw(b[0], b[1], b[2], b[3]);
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

        /** GPU capture and expansion between the two halves of a render pass. */
        emitGeometry(p, b, kind) {
            const d = this.passDesc;
            if (kind > 1 || this.state.xfb.active || d.occlusion || this.preciseOcclusion ||
                d.colors.some(color => color?.store === 1 || color?.resolve) ||
                d.depth && (d.depth.store === 1 || d.depth.stencil_store === 1 || d.depth.resolve))
                throw new Error("experimental geometry requires a direct draw and persistent attachments without queries or resolves");
            const g = p.geometry, layout = g.layout;
            const [vertices, instances, first, fourth, fifth] = b;
            const indexed = kind === 1;
            const firstVertex = indexed ? fourth : first;
            const firstInstance = indexed ? fifth : fourth;
            const capture = indexed ? g.capture.indexed : g.capture;
            const expanded = g.cull || g.polygon || g.largePoints;
            const overlapping = (g.cull || g.polygon) && p.desc.topology !== 3;
            const prims = overlapping ? Math.max(0, vertices - 2) : Math.floor(vertices / layout.input);
            const perInstance = overlapping ? vertices : prims * layout.input;
            const inputs = perInstance * instances, invocations = prims * instances * layout.invocations;
            const count = invocations * layout.list;
            if (!invocations) return null;
            const sourceBytes = inputs * g.sourceStride, recordBytes = count * layout.stride * 4;
            const extraBytes = expanded ? [] : [inputs * 4, invocations * layout.max_vertices * layout.stride * 4];
            const bytes = [sourceBytes, recordBytes, ...extraBytes];
            const limit = Math.min(this.device.limits.maxStorageBufferBindingSize, this.device.limits.maxBufferSize);
            const workgroups = [inputs, invocations].map(size => Math.ceil(size / 64));
            if (bytes.some(size => size > limit) || workgroups.some(size => size > this.device.limits.maxComputeWorkgroupsPerDimension))
                throw new Error("geometry draw exceeds the WebGPU scratch or dispatch limit");
            const parameters = new Uint32Array(20);
            parameters.set([firstVertex, perInstance, firstInstance, instances, 0, inputs]);
            const indexResources = [];
            if (indexed) {
                if (!capture) throw new Error("indexed vertex capture exceeds the available storage bindings");
                const index = this.state.index, memory = index && this.memory(index.memory);
                const indexSize = index && [2, 4][index.type];
                const needed = (first + vertices) * indexSize;
                if (!memory || !indexSize || index.offset % indexSize || needed > Math.min(index.size, memory.size - index.offset))
                    throw new Error("vertex capture requires an in-range 16- or 32-bit index buffer");
                const alignment = this.device.limits.minStorageBufferOffsetAlignment;
                const start = index.offset + first * indexSize;
                const offset = Math.floor(start / alignment) * alignment;
                const size = align(start - offset + vertices * indexSize, 4);
                if (size > limit) throw new Error("vertex capture index range exceeds the WebGPU storage limit");
                parameters.set([start - offset, indexSize], 6);
                indexResources.push([969, memory.buffer, { offset, size }]);
            }
            const [captured, records, ids, emitted] = bytes.map((size, i) => this.scratch(size,
                BUFFER.STORAGE | (i === 1 ? BUFFER.VERTEX : i === 2 ? BUFFER.COPY_DST : 0)));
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
                return [961 + slot, m.buffer];
            });
            const { passWidth, passHeight } = this.state;
            const viewport = this.drawViewport(p) || [0, 0, passWidth, passHeight];
            const geometryParameters = new Uint32Array(g.largePoints ? 12 : 4);
            geometryParameters.set([prims * instances, expanded ? perInstance : g.sourceStride / 4, prims, Number(viewport[3] < 0)]);
            if (g.largePoints) new Float32Array(geometryParameters.buffer).set([...viewport.slice(0, 4), passWidth, passHeight], 4);
            const expansion = [[960, uniform(geometryParameters)], [961, captured]];
            if (expanded) expansion.push([962, records]);
            else expansion.push([962, ids], [963, emitted], [964, records]);
            const steps = [[capture, [[960, uniform(parameters)], ...verticesBound, ...indexResources, [970, captured]]], [g.expand, expansion]];
            if (p.desc.push_size && (capture.groups.has(p.push) || g.expand.groups.has(p.push))) this.pushWrite();
            const groups = steps.map(([stage, internal]) => {
                const result = [...stage.groups.keys()].map(index => [index, this.bindGroup(stage, 0, index)]);
                if (result.some(([, group]) => !group)) throw new Error("geometry capture has an unbound descriptor");
                result.push([g.own, this.device.createBindGroup({ layout: stage.gpu.getBindGroupLayout(g.own),
                    entries: internal.map(([binding, buffer, range]) => ({ binding, resource: { buffer, ...range } })) })]);
                return result;
            });
            this.endPasses();
            const pass = this.encoder().beginComputePass();
            for (const [i, [stage]] of steps.entries()) {
                pass.setPipeline(stage.gpu);
                for (const [binding, group] of groups[i]) pass.setBindGroup(binding, group);
                pass.dispatchWorkgroups(workgroups[i]);
            }
            pass.end();
            this.resumePass();
            const stat = g.polygon ? "nonSolidDraws" : g.cull ? "cullDistanceDraws" : "geometryDraws";
            if (g.polygon || !g.largePoints) this.stats[stat] = (this.stats[stat] || 0) + 1;
            if (g.largePoints) this.stats.largePointDraws = (this.stats.largePointDraws || 0) + 1;
            if (indexed) this.stats.indexedCaptureDraws = (this.stats.indexedCaptureDraws || 0) + 1;
            return { count, buffer: records };
        }

        // ------------------------------------------------------------------
        // Transform feedback (VK_EXT_transform_feedback): WebGPU's vertex
        // stage cannot write storage buffers, so a draw that captures runs
        // its vertex shader as a compute shader first (vx/naga/src/xfb.rs),
        // in a compute pass between two halves of the render pass, into
        // scratch buffers copied where the transform feedback buffers are
        // (a vertex buffer and a capture buffer may be one memory, which a
        // dispatch cannot have as storage both read and written). The
        // primitives that fit are counted here (GL ES 3.0 captures draws of
        // lists, not indexed nor indirect): so are the counters and queries.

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
        xfbPipeline(p) {
            if (p.xfb !== undefined) return p.xfb;
            p.xfb = null;
            try {
                const vs = p.vertexSource, d = p.desc;
                // (its own resources in a group the vertex shader does not use)
                const group = [0, 1, 2, 3].find(g => !p.groups.has(g));
                if (group === undefined) throw new Error("the vertex shader uses every bind group");
                const words = [group, d.attributes.length];
                for (const a of d.attributes) words.push(a.location, a.binding, a.format, a.offset);
                words.push(d.buffers.length);
                for (const v of d.buffers) words.push(v.binding, v.stride, v.rate ? 1 : 0);
                const t = this.translateXfb(vs.shader, p.push, p.storage, words);
                if (t.error) throw new Error(t.error);
                const st = this.stageState(t, vs.stage);
                const module = this.device.createShaderModule({ code: "diagnostic(off, derivative_uniformity);\n" + t.wgsl });
                const gpu = this.device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "vx_xfb", constants: st.constants } });
                const groups = new Map();
                for (const [g, binding, kind] of st.entry ? st.entry.bindings : []) {
                    if (!groups.has(g)) groups.set(g, new Map());
                    groups.get(g).set(binding, kind);
                }
                p.xfb = { kind: "pipeline", gpu, groups, push: p.push, bindGroups: new Map(), group, strides: t.xfb.strides, buffers: t.xfb.buffers,
                    slots: t.xfb.slots };
            } catch (error) {
                this.warn("xfb:" + error.message, "a capturing draw's compute shader failed: " + error.message);
            }
            return p.xfb;
        }

        /** The vertices of draw `b` (vertices, instances, first vertex, first instance) captured */
        capture(p, b) {
            const x = this.state.xfb;
            const vertices = LIST_VERTICES[p.desc.topology];
            if (!vertices) { this.warn("xfb-topology", "captures of strips and fans are not done (GL ES 3.0 captures lists)"); return; }
            const c = this.xfbPipeline(p);
            if (!c) return;
            const [count, instances, firstVertex, firstInstance] = b;
            const primitives = Math.floor(count / vertices), needed = primitives * instances;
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
            if (p.desc.push_size && p.groups.has(p.push)) this.pushWrite();
            const groups = [];
            for (const group of c.groups.keys()) {
                const bg = this.bindGroup(c, 0, group);
                if (!bg) return;
                groups.push([group, bg]);
            }
            // the parameters (VxXfbParams), the vertex buffers' memories, the scratch buffers
            const params = new Uint32Array(20);
            params.set([firstVertex, primitives * vertices, firstInstance, instances, 0, limit]);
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
        resumePass() {
            const d = JSON.parse(JSON.stringify(this.passDesc));
            for (const c of d.colors) if (c) { if (c.store === 1 && !this.preciseOcclusion) this.warn("resume-discard", "a pass ended in its middle (a capture, a copy of an attachment it samples) whose attachments it discards"); c.load = 0; }
            if (d.depth) { d.depth.load = 0; d.depth.stencil_load = 0; }
            // (its occlusion queries go on in no pass: an occlusion query across a capture counts its first half)
            if (!this.preciseOcclusion) d.occlusion = 0;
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
         * the non-coherent behaviour). Multisampled ones are not copied.
         */
        attachmentCopies(p) {
            this.substitutes = null;
            if (!this.passTextures || !this.passTextures.size) return;
            const views = new Set();
            for (const [group, used] of p.groups) {
                for (const [binding, kind] of used) {
                    // (push constants share a group with the last set when there are 4)
                    if (group === p.push && binding === PUSH_BINDING || samplerBinding(binding) || !/^texture/.test(kind)) continue;
                    const d = this.boundDescriptor(p, 0, group, binding);
                    const v = d && this.objects.get(d.rid);
                    if (v && v.kind === "view" && this.attachmentConflict(v)) views.add(v);
                }
            }
            if (!views.size) return;
            this.endPass();
            const substitutes = new Map();
            for (const v of views) {
                const t = v.texture;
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
                substitutes.set(v, copy.createView(Object.assign({}, v.descriptor)));
            }
            this.resumePass();
            this.substitutes = substitutes;
        }

        /** The compute shader of a capturing draw (vx_translate_xfb), naga loaded */
        translateXfb(shader, push, storage, words) {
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
            return JSON.parse(text);
        }

        /** push constants into the push buffer, before the pass they are for (a copy is not in a pass) */
        pushWrite() {
            const s = this.state;
            if (s.pushWritten === s.pushVersion && this.pushBuffer) return;
            if (!this.pushBuffer || this.pushUsed + 256 > this.pushBuffer.size) {
                this.pushBuffer = this.device.createBuffer({ size: 256 * 256, usage: BUFFER.STORAGE | BUFFER.COPY_DST });
                this.pushUsed = 0;
            }
            s.pushOffset = this.pushUsed;
            this.pushUsed += 256;
            // (queue writes go before the encoder's work: each place is written once, before the submit that reads it)
            this.device.queue.writeBuffer(this.pushBuffer, s.pushOffset, s.push);
            s.pushWritten = s.pushVersion;
        }

        dispatch(b, indirect, specialized = false) {
            const p = this.state.compute;
            if (!specialized && (p?.deferredSources || p?.gpu && this.state.nullGroups?.[1].size))
                return this.withResourcePipeline(p, 1, () => this.dispatch(b, indirect, true));
            if (!p?.gpu) return;
            this.stats.dispatches++;
            if (p.serialLimit) {
                this.dispatchSerial(p, b, indirect);
                return;
            }
            const mapped = this.descriptorMappings.has(p.groups);
            if (!mapped && p.desc.push_size && p.groups.has(p.push)) this.pushWrite();
            this.endPass();
            if (mapped && !this.prepareDescriptorBank(p, 1)) return;
            this.swizzleCopies(p, 1);
            // (integer images sampled with samplers that repeat: a variant of the shader)
            const wraps = this.samplerWraps(p, 1);
            const q = wraps.length ? this.wrapComputeVariant(p, wraps) : p;
            if (!q) return;
            // (the bind groups first: their copies are outside the compute pass)
            const writable = this.writableBuffers(p);
            const groups = [];
            for (const group of p.groups.keys()) {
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
                if (m) pass.dispatchWorkgroupsIndirect(m.buffer, b[1] + b[2] * 0x100000000);
            } else pass.dispatchWorkgroups(b[0], b[1], b[2]);
        }

        dispatchSerial(p, b, indirect) {
            const reject = detail => { throw new SerialComputeError("experimental Vulkan memory model: " + detail); };
            if (indirect || b.length !== 3) reject("only direct dispatch is supported");
            if (b.some(size => size === 0)) return;
            if (b[0] * b[1] * b[2] * p.workgroup.reduce((a, b) => a * b) > p.serialLimit) reject("virtual invocation budget exceeded");
            this.endPasses();
            const sizes = this.bindingSizes.get(p.groups);
            const ranges = new Map();
            for (const [group, used] of p.groups) {
                const contents = this.state.groups[1].get(group);
                for (const binding of used.keys()) {
                    const d = contents?.descriptors.get(descriptorKey(binding));
                    const m = d && this.memory(d.rid);
                    if (!m || (d.type !== 7 && d.type !== 9) || d.offset % 4 || d.size % 4 ||
                        d.size < sizes.get(group << 16 | binding) || d.offset + d.size > m.size) reject("invalid storage buffer binding");
                    if (!ranges.has(m.buffer)) ranges.set(m.buffer, []);
                    const others = ranges.get(m.buffer), end = d.offset + d.size;
                    if (others.some(([first, last]) => d.offset < last && first < end)) reject("overlapping storage buffer bindings");
                    others.push([d.offset, end]);
                }
            }
            const writable = this.writableBuffers(p);
            const groups = [];
            for (const group of p.groups.keys()) {
                const bg = this.bindGroup(p, 1, group, writable);
                if (!bg) reject("missing storage buffer binding");
                groups.push([group, bg]);
            }
            const encoder = this.encoder();
            const counts = this.scratch(16, BUFFER.UNIFORM | BUFFER.COPY_DST);
            const dimensions = new Uint32Array([b[0], b[1], b[2], 0]);
            encoder.copyBufferToBuffer(this.staging(new Uint8Array(dimensions.buffer)), 0, counts, 0, 16);
            const countsGroup = this.device.createBindGroup({ layout: p.gpu.getBindGroupLayout(p.push),
                entries: [{ binding: PUSH_BINDING, resource: { buffer: counts } }] });
            const pass = encoder.beginComputePass();
            pass.setPipeline(p.gpu);
            for (const [group, bg] of groups) pass.setBindGroup(group, bg);
            pass.setBindGroup(p.push, countsGroup);
            pass.dispatchWorkgroups(1);
            pass.end();
            this.stats.serialDispatches++;
        }

        /**
         * vkCmdClearAttachments: in the render pass, a draw over each rectangle
         * writing the value into the one attachment (the others masked)
         */
        clearAttachments(d) {
            const pass = this.pass, info = this.passInfo;
            if (!pass || !info) return;
            const precise = this.preciseOcclusion;
            const colors = info.colors.map(c => c && this.format(c.format));
            const depthFormat = info.depth ? this.format(info.depth.format) : null;
            for (const a of d.attachments) {
                const color = a.aspect & ASPECT.COLOR;
                if (color && !colors[a.index]) continue;
                const key = "clear:" + colors.map(f => f ? f.gpu : "-").join(",") + ":" + (depthFormat ? depthFormat.gpu : "") + ":" +
                    info.samples + ":" + (color ? "c" + a.index : "d" + (a.aspect & (ASPECT.DEPTH | ASPECT.STENCIL))) +
                    (precise ? ":occlusion" : "");
                let p = this.pipelines.get(key);
                if (!p) {
                    const type = f => f.uint ? "u32" : f.sint ? "i32" : "f32";
                    const outputs = colors.map((f, i) => f ? "@location(" + i + ") c" + i + ": vec4<" + type(f) + ">" : null).filter(x => x);
                    const values = colors.map((f, i) => !f ? null : "c" + i + " = " + (i === a.index ?
                        (f.uint ? "value.bits" : f.sint ? "bitcast<vec4<i32>>(value.bits)" : "bitcast<vec4<f32>>(value.bits)") : "vec4<" + type(f) + ">()") + ";").filter(x => x);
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
                        fragment: { module, entryPoint: "fs", targets: colors.map((f, i) => f ? { format: f.gpu, writeMask: color && i === a.index ? alphaMask(f) : 0 } : null) },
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
                    p = this.device.createRenderPipeline(descriptor);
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
                    const x0 = Math.max(0, r.x), y0 = Math.max(0, r.y);
                    const x1 = Math.min(this.state.passWidth, r.x + r.width), y1 = Math.min(this.state.passHeight, r.y + r.height);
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
