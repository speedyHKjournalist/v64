// Experimental Vulkan precise occlusion: count the samples admitted by the
// original draw's output merger. WebGPU's native occlusion query may return 1
// for any nonempty query, so it cannot implement VK_QUERY_CONTROL_PRECISE_BIT.
(function(global) {
    "use strict";

    const format = "r16float";
    // Keep each blended integer exactly representable in binary16. The
    // executor uses vertices/indices * instances as a conservative bound.
    const segmentBudget = 256;
    const add = { srcFactor: "one", dstFactor: "one", operation: "add" };
    const outputAttributes = /@\w+\([^)]*\)\s*/g;

    class PreciseOcclusionError extends Error {}

    // Naga's WGSL entry interface consists of individual attributes or a
    // result struct. Leave its computations and discard in a helper and
    // append the counter to the outputs of the original draw.
    function appendFragmentOutput(source, entryPoint, slot, bias) {
        const entry = new RegExp("@fragment\\s+fn\\s+" + entryPoint + "\\s*\\(").exec(source);
        if (!entry) throw new PreciseOcclusionError("precise occlusion requires a recognized fragment entry point");
        const start = entry.index + entry[0].length;
        let end = start, nesting = 1;
        for (; end < source.length && nesting; ++end) {
            if (source[end] === "(") ++nesting;
            else if (source[end] === ")") --nesting;
        }
        let params = source.slice(start, end - 1);
        const args = params.replace(outputAttributes, "");
        const argumentsList = args.split(",").filter(p => p.trim()).map(p => p.split(":")[0].trim()).join(", ");
        const bodyAt = source.indexOf("{", end);
        const result = source.slice(end, bodyAt).replace(/^\s*->\s*/, "").trim();
        const type = result.replace(outputAttributes, "");
        const members = [];
        if (type && type !== result) {
            members.push([result.slice(0, result.length - type.length).trim(), "color", type]);
        } else if (type) {
            const structure = new RegExp("struct\\s+" + type + "\\s*\\{([^}]+)\\}").exec(source);
            if (!structure) throw new PreciseOcclusionError("precise occlusion requires a recognized fragment result");
            for (const [, attr, name, memberType] of structure[1].matchAll(/((?:@\w+\([^)]*\)\s*)+)(\w+)\s*:\s*([^,;]+)[,;]/g))
                members.push([attr.trim(), name, memberType.trim()]);
        }
        const outputs = members.filter(([attr]) => {
            const location = /@location\((\d+)\)/.exec(attr);
            return !location || Number(location[1]) < slot;
        });
        if (!bias && members.some(([attr]) => attr.includes("@blend_src")))
            throw new PreciseOcclusionError("precise occlusion with dual-source blending is unsupported");

        let name = bias ? "v86_d24" : "v86_occlusion";
        while (source.includes(name)) name += "_";
        let attribute = "@location(" + slot + ")", value = "1.0", prelude = "";
        if (bias) {
            if (outputs.some(([attr]) => attr.includes("@builtin(frag_depth)"))) return source;
            attribute = "@builtin(frag_depth)";
            let position = /@builtin\(position\)\s+(\w+)\s*:/.exec(params)?.[1];
            if (!position) {
                position = name + "_position";
                params += (params.trim() && !params.trim().endsWith(",") ? ", " : "") +
                    "@builtin(position) " + position + ": vec4f";
            }
            const z = position + ".z";
            // Metal can implement depth24plus with floating point depth.
            // Apply the fixed UNORM unit independently of the Z exponent.
            let delta = (bias.depthBias / 0xffffff) + "f";
            if (bias.depthBiasSlopeScale) delta += " + " + bias.depthBiasSlopeScale +
                "f * max(abs(dpdx(" + z + ")), abs(dpdy(" + z + ")))";
            if (bias.depthBiasClamp) delta = (bias.depthBiasClamp > 0 ? "min" : "max") +
                "(" + delta + ", " + bias.depthBiasClamp + "f)";
            prelude = "    let " + name + "_depth = clamp(" + z + " + (" + delta + "), 0.0, 1.0);\n";
            value = name + "_depth";
        }
        const call = name + "_body(" + argumentsList + ")";
        return source.slice(0, entry.index) + "fn " + name + "_body(" + args + ")" +
            (type ? " -> " + type + " " : " ") + source.slice(bodyAt) +
            "\nstruct " + name + "_result {\n" + outputs.map(([attr, field, fieldType]) =>
                "    " + attr + " " + field + ": " + fieldType + ",\n").join("") +
            "    " + attribute + " " + name + "_extra: f32,\n};\n" +
            "@fragment fn " + entryPoint + "(" + params + ") -> " + name + "_result {\n" +
            prelude + "    " + (type ? "let " + name + "_value = " : "") + call + ";\n" +
            "    return " + name + "_result(" + outputs.map(([, field]) =>
                name + "_value" + (type === result ? "." + field : "") + ", ").join("") + value + ");\n}\n";
    }

    class PreciseOcclusionCounter {
        constructor(vx, formats, width, height, samples) {
            if (!global.D9WGFrameReplayer.counterFitsFormats(formats, vx.device.limits))
                throw new PreciseOcclusionError("precise occlusion requires a spare color attachment");
            this.vx = vx;
            this.width = width;
            this.height = height;
            this.samples = samples;
            this.slot = formats.length;
            const texture = vx.device.createTexture({ size: [width, height], format, sampleCount: samples,
                usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
            vx.transient.push(texture);
            this.view = texture.createView();
            this.query = null;
            this.bound = 0;
        }

        attachment() {
            return { view: this.view, loadOp: "clear", clearValue: [0, 0, 0, 0], storeOp: "store" };
        }

        target(enabled) {
            return { format, writeMask: enabled ? 1 : 0, blend: { color: add, alpha: add } };
        }

        descriptor(original, enabled) {
            const fragment = original.fragment;
            const source = this.vx.fragmentSources.get(fragment.module);
            if (!source) throw new PreciseOcclusionError("precise occlusion requires translated fragment source");
            return { ...original, fragment: { ...fragment,
                module: this.vx.device.createShaderModule({ code: appendFragmentOutput(source, fragment.entryPoint, this.slot) }),
                targets: [...Array.from({ length: this.slot }, (_, i) => fragment.targets[i] || null), this.target(enabled)],
            } };
        }

        begin(pool, index) {
            if (this.query) throw new PreciseOcclusionError("overlapping precise occlusion queries");
            this.query = { pool, index, total: this.vx.scratch(8, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC) };
        }

        splitLargeDraw(kind, words, topology, preservesPrimitiveIds, draw) {
            if (!this.query || kind === 2 || words[0] * words[1] <= segmentBudget || !preservesPrimitiveIds()) return false;
            const verticesPerPrimitive = topology === 0 ? 1 : topology === 1 ? 2 : topology === 3 ? 3 : 0;
            if (!verticesPerPrimitive) return false;
            const [count, instances, first] = words;
            const instanceField = kind === 0 ? 3 : 4;
            const instanceBase = words[instanceField];
            const chunkSize = Math.floor(segmentBudget / verticesPerPrimitive) * verticesPerPrimitive;
            const segment = words.slice();
            if (count <= chunkSize) {
                const step = Math.floor(segmentBudget / count);
                for (let instance = 0; instance < instances; instance += step) {
                    segment[1] = Math.min(step, instances - instance);
                    segment[instanceField] = instanceBase + instance;
                    draw(segment);
                }
            } else {
                segment[1] = 1;
                for (let instance = 0; instance < instances; instance++) {
                    segment[instanceField] = instanceBase + instance;
                    for (let offset = 0; offset < count; offset += chunkSize) {
                        segment[0] = Math.min(chunkSize, count - offset);
                        segment[2] = first + offset;
                        draw(segment);
                    }
                }
            }
            return true;
        }

        reserveDraw(kind, words) {
            if (!this.query) return 0;
            // Validate before any draw preparation can split the pass. Two
            // passes for different stencil faces still count each face once.
            const bound = words[0] * words[1];
            if (kind === 2 || bound > segmentBudget)
                throw new PreciseOcclusionError("precise occlusion requires a bounded direct draw");
            if (this.bound + bound > segmentBudget) {
                this.vx.endPass();
                this.vx.resumePass();
            }
            return bound;
        }

        reduce() {
            if (!this.bound || !this.query) return;
            const vx = this.vx, key = "precise-occlusion:" + this.samples;
            let pipeline = vx.pipelines.get(key);
            if (!pipeline) {
                const code = global.D9WGFrameReplayer.sampleReductionSource(this.samples);
                pipeline = vx.device.createComputePipeline({ layout: "auto",
                    compute: { module: vx.device.createShaderModule({code}), entryPoint: "main" } });
                vx.pipelines.set(key, pipeline);
            }
            const bindings = vx.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
                { binding: 0, resource: this.view }, { binding: 1, resource: { buffer: this.query.total } },
            ] });
            const pass = vx.encoder().beginComputePass();
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, bindings);
            pass.dispatchWorkgroups(Math.ceil(this.width / 8), Math.ceil(this.height / 8));
            pass.end();
            this.bound = 0;
        }

        end(pool, index, memory, append) {
            if (this.query?.pool !== pool || this.query.index !== index || !memory || index * 8 + 8 > memory.buffer.size)
                throw new PreciseOcclusionError("precise occlusion query end does not match its begin");
            const vx = this.vx;
            vx.endPass();
            vx.publishQueryResult(this.query.total, 0, memory, index, append);
            this.query = null;
            vx.resumePass();
        }
    }

    global.V86VXPreciseOcclusion = { PreciseOcclusionCounter, PreciseOcclusionError, appendFragmentOutput };
})(typeof globalThis !== "undefined" ? globalThis : this);
