// Experimental address space for Vulkan buffer device addresses.
// The high word identifies a live VkDeviceMemory. Adding the byte offset may
// carry into the high word. Shader loads/stores access the original VX memory.
import { VX } from "../renderer_protocol.js";

const LOW_BASE = 0xffffff00, HIGH_BASE = 0x12345;
const ADDRESS_BINDINGS = 4, MAX_BYTES = 128 * 1024 * 1024;
const MAX_ALIAS_VARIANTS = 16;
const DUMMY_STRIDE = 256;
export const LEGACY_ADDRESS_SET = 1, ADDRESS_EXTENSION = "VK_KHR_buffer_device_address";

function require_address(condition, reason)
{
    if(!condition) throw new Error("experimental buffer address: " + reason);
}

export function reserve_address_slot(ctx, device, memory)
{
    const live = [...ctx.objects.values()].filter(m => m.address_device === device);
    const used = new Set(live.map(m => m.address_slot));
    let slot = 1;
    while(slot < ADDRESS_BINDINGS && used.has(slot)) slot++;
    if(memory.size > MAX_BYTES) return false;
    if(slot === ADDRESS_BINDINGS)
    {
        // Keep the first three direct bindings. The last binding is a
        // virtual range with stable, disjoint offsets until each free.
        let offset = 0;
        const packed = live.filter(m => m.address_slot === slot);
        packed.sort((a, b) => (a.address_offset || 0) - (b.address_offset || 0));
        for(const m of packed)
        {
            const start = m.address_offset || 0;
            if(offset + memory.size <= start) break;
            offset = Math.ceil((start + m.size) / DUMMY_STRIDE) * DUMMY_STRIDE;
        }
        if(offset + memory.size > MAX_BYTES) return false;
        memory.address_offset = offset;
    }
    memory.address_device = device;
    memory.address_slot = slot;
    return true;
}

export function buffer_address(device, buffer)
{
    const memory = buffer?.memory;
    if(!device?.experimental_address || memory?.address_device !== device || !(buffer.usage & 0x20000)) return 0;
    return (HIGH_BASE + memory.address_slot) * 0x100000000 + LOW_BASE + (memory.address_offset || 0) + buffer.offset;
}

// Materialize the shared binding in command order. All draws in one
// render pass share its contents. A dispatch publishes its writes before
// the next command. Only actual allocation bytes are copied back.
export function publish_address_space(vk, cb)
{
    const packed = cb.packed_address;
    if(!packed) return;
    for(const m of packed.parts)
        vk.vx.command(VX.COPY_BUFFER, [packed.rid, m.address_offset || 0, 0, m.rid, 0, 0, Math.ceil(m.size / 4) * 4, 0]);
    vk.vx.command(VX.DESTROY, [packed.rid]);
    cb.packed_address = null;
}

// A descriptor set may contain arrays of addressable buffers that are
// accessed exclusively through physical pointers. Only descriptors declared
// by the shader need a second access path into the physical bank.
const descriptor_bindings = new WeakMap();
function address_descriptor(pipeline, group, binding)
{
    let used = descriptor_bindings.get(pipeline);
    if(!used)
    {
        used = new Set();
        const sources = pipeline.address_stages || [{ bytes: pipeline.address_spirv }];
        for(const { bytes } of sources)
        {
            if(!bytes) return true;
            const aligned = bytes.byteOffset % 4 ? Uint8Array.from(bytes) : bytes;
            const sets = new Map(), bindings = new Map();
            for(const [op, w] of instructions(new Uint32Array(aligned.buffer, aligned.byteOffset, aligned.byteLength / 4)))
            {
                if(op !== SPV.Decorate) continue;
                if(w[1] === 34) sets.set(w[0], w[2]);
                if(w[1] === 33) bindings.set(w[0], w[2]);
            }
            for(const [id, slot] of bindings) used.add((sets.get(id) ?? 0) + ":" + slot);
        }
        descriptor_bindings.set(pipeline, used);
    }
    return used.has(group + ":" + binding);
}

/** Bind live allocations directly and use a shared binding for storage aliases. */
export function bind_address_space(vk, ctx, pipeline, cb, write)
{
    const { address_device: device, address_set = LEGACY_ADDRESS_SET } = pipeline;
    const point = pipeline.bind_point ?? 1;
    const bindings_by_set = point ? cb.address_sets : cb.graphics_address_sets;
    const memories = Array(ADDRESS_BINDINGS).fill(null), parts = [];
    for(const m of ctx.objects.values())
    {
        if(m.type !== "memory" || m.address_device !== device) continue;
        memories[m.address_slot - 1] = m;
        if(m.address_slot === ADDRESS_BINDINGS) parts.push(m);
        write(m, 0, m.size);
    }
    if(parts.length > 1 || parts[0]?.address_offset)
    {
        if(!cb.packed_address)
        {
            const rid = vk.new_rid();
            const size = Math.max(...parts.map(m => (m.address_offset || 0) + Math.ceil(m.size / 4) * 4));
            vk.vx.command(VX.MEMORY_CREATE, [rid, size, 0]);
            for(const m of parts)
                vk.vx.command(VX.COPY_BUFFER, [m.rid, 0, 0, rid, m.address_offset || 0, 0, Math.ceil(m.size / 4) * 4, 0]);
            cb.packed_address = { rid, size, parts };
        }
        memories[ADDRESS_BINDINGS - 1] = cb.packed_address;
    }
    const aliases = [];
    for(const [group, bindings] of [...(bindings_by_set || [])].sort(([a], [b]) => a - b))
    {
        for(const d of bindings)
        {
            if(d.memory.address_device !== device || !address_descriptor(pipeline, group, d.binding)) continue;
            const slot = d.memory.address_slot - 1;
            require_address(d.element === 0 && [6, 7, 8, 9].includes(d.type), "address alias requires a single buffer descriptor");
            require_address(d.offset >= 0 && d.offset % 4 === 0 && d.size >= 4 && d.offset + d.size <= d.memory.size,
                "address alias requires an aligned range in the allocation");
            aliases.push({ group, binding: d.binding, slot, offset: d.offset + (d.memory.address_offset || 0), size: d.size });
        }
    }
    vk.vx.command(VX.BIND_PIPELINE, [aliases.length || pipeline.address_deferred ? alias_pipeline(vk, pipeline, aliases) : pipeline.rid]);
    const dummy_size = ADDRESS_BINDINGS * DUMMY_STRIDE;
    if(device.address_dummy_size !== dummy_size && memories.includes(null))
    {
        if(device.address_dummy) vk.vx.command(VX.DESTROY, [device.address_dummy]);
        device.address_dummy = vk.new_rid();
        device.address_dummy_size = dummy_size;
        vk.vx.command(VX.MEMORY_CREATE, [device.address_dummy, dummy_size, 0]);
    }
    const words = [];
    for(const [slot, memory] of memories.entries())
    {
        words.push(slot, 0, 7, memory ? memory.rid : device.address_dummy, 0, memory ? 0 : slot * DUMMY_STRIDE, 0, memory ? Math.ceil(memory.size / 4) * 4 : 4);
    }
    vk.vx.command(VX.SET_BIND_GROUP, [point << 16 | address_set, ADDRESS_BINDINGS, ...words]);
}

function alias_pipeline(vk, pipeline, aliases)
{
    const { address_spirv, address_desc } = pipeline;
    require_address((address_spirv || pipeline.address_stages) && address_desc && (!aliases.length || !address_desc.null_descriptors), "address alias requires a supported pipeline");
    const variants = pipeline.address_variants || (pipeline.address_variants = new Map());
    const key = aliases.map(a => [a.group, a.binding, a.slot, a.offset, a.size].join(",")).join(":");
    if(variants.has(key)) return variants.get(key);
    // A guest may destroy its shader modules before the first draw.
    // Recreate every stage from the pipeline's retained SPIR-V.
    const sources = pipeline.address_stages || [{ address: true, bytes: address_spirv }];
    const shaders = sources.map(({ address, bytes }) => {
        const shader = address ? lower_address_module(bytes, pipeline.address_set, aliases) : bytes;
        require_address(shader, "address alias shader is unavailable");
        return shader;
    });
    const pipeline_id = vk.new_rid();
    const stages = address_desc.stages.map((stage, i) => {
        const shader = vk.new_rid();
        vk.vx.command(VX.SHADER_CREATE, [shader, shaders[i].length], shaders[i]);
        return { ...stage, shader };
    });
    const desc = { ...address_desc, stages };
    if(variants.size >= MAX_ALIAS_VARIANTS)
    {
        const [old_key, old_id] = variants.entries().next().value;
        variants.delete(old_key);
        vk.vx.command(VX.DESTROY, [old_id]);
    }
    vk.vx.command(VX.PIPELINE_CREATE, [pipeline_id], new TextEncoder().encode(JSON.stringify(desc)));
    for(const stage of stages) vk.vx.command(VX.DESTROY, [stage.shader]);
    variants.set(key, pipeline_id);
    return pipeline_id;
}

const SPV = {
    AtomicLoad: 227, AtomicStore: 228, AtomicAnd: 240, AtomicOr: 241,
    ExtInstImport: 11, ExtInst: 12, UConvert: 113, FConvert: 115, Not: 200,
    Name: 5, MemberName: 6, Line: 8, NoLine: 317, TypeBool: 20,
    Extension: 10, MemoryModel: 14, EntryPoint: 15, Capability: 17, TypeVoid: 19, TypeInt: 21, TypeFloat: 22, TypeVector: 23, TypeMatrix: 24,
    TypeArray: 28, TypeRuntimeArray: 29, TypeStruct: 30, TypePointer: 32, TypeFunction: 33, TypeForwardPointer: 39,
    Constant: 43, ConstantComposite: 44, ConstantNull: 46,
    Function: 54, FunctionParameter: 55, FunctionEnd: 56, FunctionCall: 57, Variable: 59, Load: 61, Store: 62, CopyMemory: 63,
    AccessChain: 65, InBoundsAccessChain: 66, PtrAccessChain: 67, ArrayLength: 68, InBoundsPtrAccessChain: 70, Decorate: 71, MemberDecorate: 72,
    CompositeConstruct: 80, CompositeExtract: 81, CopyObject: 83, Bitcast: 124, IAdd: 128, ISub: 130, IMul: 132,
    LogicalAnd: 167, IEqual: 170, ShiftRightLogical: 194, ShiftLeftLogical: 196, BitwiseAnd: 199, ULessThan: 176, Select: 169,
    ControlBarrier: 224, MemoryBarrier: 225, Phi: 245,
    Label: 248, SelectionMerge: 247, BranchConditional: 250, Switch: 251,
    Return: 253, ReturnValue: 254,
};

function instructions(words)
{
    const result = [];
    for(let i = 5; i < words.length;)
    {
        const n = words[i] >>> 16;
        require_address(n && i + n <= words.length, "invalid SPIR-V instruction size");
        result.push([words[i] & 65535, Array.from(words.subarray(i + 1, i + n))]);
        i += n;
    }
    return result;
}

/** Keep physical addresses in two u32s, including pointers stored in blocks
 * and passed to functions. Dereference aligned words through the original
 * allocation's storage buffer. */
export function lower_address_module(bytes, descriptor_set, aliases = [])
{
    if(bytes.byteLength < 20 || bytes.byteLength % 4) return null;
    const aligned = bytes.byteOffset % 4 ? Uint8Array.from(bytes) : bytes;
    const words = new Uint32Array(aligned.buffer, aligned.byteOffset, aligned.byteLength / 4);
    if(words[0] !== 0x07230203) return null;
    const ops = instructions(words);
    if(!ops.some(([op, w]) => op === SPV.MemoryModel && w[0] === 5348)) return null;
    require_address(words.length <= 65536 && words[3] > 0 && words[3] <= 65536, "shader exceeds the address translation budget");
    const out = Array.from(words.subarray(0, 5));
    let bound = words[3];
    const id = () => bound++;
    const emit = (op, ...args) => out.push((args.length + 1) << 16 | op, ...args);
    const find_type = (op, ...args) => ops.find(([o,w]) => o === op && w.length === args.length + 1 &&
        args.every((v,i) => v === w[i + 1]))?.[1][0];
    const u32 = find_type(SPV.TypeInt, 32, 0) || id(), v2 = find_type(SPV.TypeVector, u32, 2) || id();
    const void_type = find_type(SPV.TypeVoid), bool = find_type(SPV.TypeBool);
    require_address(void_type, "missing void type");
    const bool_type = bool || id();
    const types = new Map(ops.filter(([op]) => op >= 19 && op < 39).map(([op, w]) => [w[0], [op, w]]));
    const physical_types = new Map(), value_types = new Map(), constants = new Map(), strides = new Map(), offsets = new Map();
    const bindings = new Map(), sets = new Map();
    const matrices = new Map(), row_major = new Set();
    const globals = Array.from({ length: ADDRESS_BINDINGS }, id), array = id(), block = id(), block_ptr = id();
    // The physical bank stores raw words. Signed extrema require a
    // signed atomic pointer, while arithmetic and bitwise operations
    // preserve their bits with either interpretation.
    const signed_extrema = ops.some(([op]) => op === 236 || op === 238);
    const cell = signed_extrema ? find_type(SPV.TypeInt, 32, 1) : u32;
    require_address(cell, "missing physical atomic integer type");
    const existing_ptr = find_type(SPV.TypePointer, 12, cell), word_ptr = existing_ptr || id();
    const loads = id(), stores = id();
    const literals = new Map();
    const c = v => {
        if(!literals.has(v)) literals.set(v, id());
        return literals.get(v);
    };
    let in_function = false;
    for(const [op, w] of ops)
    {
        if(op === SPV.TypePointer && w[1] === 5349) physical_types.set(w[0], w[2]);
        if(op === SPV.Decorate)
        {
            if(w[1] === 34) require_address(w[2] < descriptor_set, "guest descriptor set exceeds the device limit");
            if(w[1] === 6) strides.set(w[0], w[2]);
            if(aliases.length && w[1] === 33) bindings.set(w[0], w[2]);
            if(aliases.length && w[1] === 34) sets.set(w[0], w[2]);
        }
        if(op === SPV.MemberDecorate && w[2] === 7) matrices.set(w[0] + ":" + w[1], w[3]);
        if(op === SPV.MemberDecorate && w[2] === 4) row_major.add(w[0] + ":" + w[1]);
        if(op === SPV.MemberDecorate && w[2] === 35) offsets.set(w[0] + ":" + w[1], w[3]);
        if(op === SPV.EntryPoint) require_address([0, 4, 5].includes(w[0]), "unsupported buffer address stage");
        if(op === SPV.MemoryModel) require_address(w[1] === 1, "expected GLSL450 memory model");
        if(op === SPV.Function) in_function = true;
        if(w.length >= 2 && types.has(w[0]) && (in_function || op === SPV.Variable || op >= 41 && op <= 52)) value_types.set(w[1], w[0]);
        if(op === SPV.Constant && w.length === 3) constants.set(w[1], w[2]);
        if(op === SPV.ConstantNull) constants.set(w[1], 0);
    }
    const alias_roots = new Map(), alias_pointers = new Map();
    const by_binding = new Map(aliases.map(a => [a.group + ":" + a.binding, a]));
    const aliased_chain = op => op === SPV.AccessChain || op === SPV.InBoundsAccessChain;
    for(const [op, w] of ops)
    {
        if(op === SPV.Variable)
        {
            const alias = by_binding.get(sets.get(w[1]) + ":" + bindings.get(w[1]));
            if(!alias) continue;
            const pointee = types.get(w[0])?.[1][2];
            require_address((w[2] === 12 || w[2] === 2) && types.get(pointee)?.[0] === SPV.TypeStruct,
                "address alias requires a uniform or storage block");
            const access = { ...alias, load: id(), store: id() };
            alias_roots.set(w[1], access);
            alias_pointers.set(w[1], access);
        }
        if(aliased_chain(op) && alias_pointers.has(w[2])) alias_pointers.set(w[1], alias_pointers.get(w[2]));
    }
    // Once a physical pointer or an aliased descriptor has been converted
    // to word accesses its old block layout is no longer used by the GPU.
    // Do not expose dead matrix strides to WebGPU's typed block importer.
    const live_blocks = new Set();
    const visit_type = type => {
        if(live_blocks.has(type) || physical_types.has(type)) return;
        live_blocks.add(type);
        const [op, args] = types.get(type) || [];
        if(op === SPV.TypePointer) visit_type(args[2]);
        if(op === SPV.TypeStruct) args.slice(1).forEach(visit_type);
        if(op === SPV.TypeArray || op === SPV.TypeRuntimeArray) visit_type(args[1]);
    };
    for(const [op, w] of ops) if(op === SPV.Variable && !alias_roots.has(w[1])) visit_type(w[0]);
    const zero_address = alias_roots.size ? id() : 0;
    const address = v => physical_types.has(value_types.get(v));
    const word = t => {
        const [op, args] = types.get(t) || [];
        return t === u32 || (op === SPV.TypeInt || op === SPV.TypeFloat) && args[1] === 32;
    };
    const scalar_bytes = type => {
        if(word(type)) return 4;
        const [op, args] = types.get(type) || [];
        if(op === SPV.TypeInt && args[1] === 8) return 1;
        return (op === SPV.TypeInt || op === SPV.TypeFloat) && args[1] === 16 ? 2 : 0;
    };
    const unsigned = (value, type) => {
        require_address(word(type), "physical memory access must target a 32-bit scalar");
        if(type === u32) return value;
        const bits = id();
        emit(SPV.Bitcast, u32, bits, value);
        return bits;
    };
    const result = (op, type, ...args) => {
        const value = id();
        emit(op, type, value, ...args);
        return value;
    };
    const binary = (op, a, b) => result(op, u32, a, b);
    const add_address = (base, low, high) => {
        const l = result(SPV.CompositeExtract, u32, base, 0), h = result(SPV.CompositeExtract, u32, base, 1);
        const sum = binary(SPV.IAdd, l, low);
        const carry = result(SPV.ULessThan, bool_type, sum, l);
        const upper = binary(SPV.IAdd, binary(SPV.IAdd, h, high), result(SPV.Select, u32, carry, c(1), c(0)));
        return result(SPV.CompositeConstruct, v2, sum, upper);
    };
    const element_address = (base, index, stride) => {
        const type = value_types.get(index);
        require_address(types.get(type)?.[0] === SPV.TypeInt && word(type) && stride > 0,
            "physical element index must be a 32-bit integer with a known stride");
        const fixed = constants.get(index);
        if(fixed !== undefined)
        {
            const offset = BigInt(fixed | 0) * BigInt(stride);
            if(!offset) return base;
            return add_address(base, c(Number(BigInt.asUintN(32, offset))), c(Number(BigInt.asUintN(32, offset >> 32n))));
        }
        const index_bits = unsigned(index, type);
        const shift = 31 - Math.clz32(stride);
        let low, high;
        if(stride === 2 ** shift)
        {
            low = shift ? binary(SPV.ShiftLeftLogical, index_bits, c(shift)) : index_bits;
            high = shift ? binary(SPV.ShiftRightLogical, index_bits, c(32 - shift)) : c(0);
        }
        else
        {
            // Multiply the unsigned 16-bit halves without truncating the
            // full 32-by-32-bit product before computing the high word.
            const a = binary(SPV.BitwiseAnd, index_bits, c(0xFFFF));
            const b = binary(SPV.ShiftRightLogical, index_bits, c(16));
            const x = c(stride & 0xFFFF), y = c(stride >>> 16);
            const bottom = binary(SPV.IMul, a, x);
            const middle1 = binary(SPV.IAdd, binary(SPV.IMul, b, x), binary(SPV.ShiftRightLogical, bottom, c(16)));
            const middle2 = binary(SPV.IAdd, binary(SPV.IMul, a, y), binary(SPV.BitwiseAnd, middle1, c(0xFFFF)));
            low = binary(SPV.IAdd, binary(SPV.ShiftLeftLogical, middle2, c(16)), binary(SPV.BitwiseAnd, bottom, c(0xFFFF)));
            high = binary(SPV.IAdd, binary(SPV.IMul, b, y),
                binary(SPV.IAdd, binary(SPV.ShiftRightLogical, middle1, c(16)), binary(SPV.ShiftRightLogical, middle2, c(16))));
        }
        const positive = result(SPV.ULessThan, bool_type, index_bits, c(0x80000000));
        high = binary(SPV.ISub, high, result(SPV.Select, u32, positive, c(0), c(stride)));
        return add_address(base, low, high);
    };
    // Matrix layout belongs to the enclosing block member. Preserve it
    // across access chains that stop at a matrix or one of its columns.
    const matrix_members = new Map(), vector_strides = new Map();
    const chain = (op, w, pointer, pointee, resultPointee) => {
        const base_type = value_types.get(w[2]);
        let first = 3, matrix = matrix_members.get(w[2]), component_stride = vector_strides.get(w[2]);
        if(op === SPV.PtrAccessChain || op === SPV.InBoundsPtrAccessChain)
        {
            pointer = element_address(pointer, w[3], strides.get(base_type));
            first++;
        }
        for(const index of w.slice(first))
        {
            const [op, args] = types.get(pointee) || [];
            if(op === SPV.TypeStruct)
            {
                const member = constants.get(index), offset = offsets.get(pointee + ":" + member);
                require_address(offset !== undefined && args[member + 1], "physical structure member needs a constant index and byte offset");
                if(offset) pointer = add_address(pointer, c(offset), c(0));
                matrix = pointee + ":" + member;
                pointee = args[member + 1];
            }
            else if(op === SPV.TypeMatrix)
            {
                const stride = matrices.get(matrix), row = row_major.has(matrix);
                require_address(stride && word(types.get(args[1])?.[1][1]), "matrix member needs a stride and 32-bit components");
                // SPIR-V indexes column then row even for row-major memory.
                pointer = element_address(pointer, index, row ? 4 : stride);
                component_stride = row ? stride : 4;
                pointee = args[1];
            }
            else
            {
                require_address(op === SPV.TypeArray || op === SPV.TypeRuntimeArray || op === SPV.TypeVector,
                    "unsupported physical access chain pointee");
                pointer = element_address(pointer, index, op === SPV.TypeVector ? component_stride || scalar_bytes(args[1]) : strides.get(pointee));
                pointee = args[1];
            }
        }
        require_address(pointee === resultPointee, "address access chain result type does not match");
        if(matrices.has(matrix)) matrix_members.set(w[1], matrix);
        if(component_stride && component_stride !== 4) vector_strides.set(w[1], component_stride);
        emit(SPV.CopyObject, v2, w[1], pointer);
    };
    // Pointer values and vectors can straddle a low-word carry. Address
    // each scalar separately, including the third word of packed vec3.
    const vector = type => {
        if(physical_types.has(type)) return [v2, u32, 2];
        const [op, args] = types.get(type) || [];
        return op === SPV.TypeVector && scalar_bytes(args[1]) && args[2] >= 2 && args[2] <= 4 ? args : null;
    };
    const component = (pointer, i, stride) => i ? add_address(pointer, c(stride * i), c(0)) : pointer;
    const matrix_layout = (type, pointer) => {
        const [, column, count] = types.get(type)[1];
        const member = matrix_members.get(pointer), stride = matrices.get(member);
        require_address(stride && vector(column), "physical matrix needs a stride and 32-bit components");
        return { column, count, columnStride: row_major.has(member) ? 4 : stride, rowStride: row_major.has(member) ? stride : 4 };
    };
    // Physical storage is word-addressed. Derive the bit position from
    // the low two address bits, including for tightly packed three-lane vectors.
    const lane_shift = pointer => binary(SPV.ShiftLeftLogical,
        binary(SPV.BitwiseAnd, result(SPV.CompositeExtract, u32, pointer, 0), c(3)), c(3));
    const packed_atomic = (op, pointer, value) => {
        if(!atomics.has(op)) atomics.set(op, { op, control: [c(1), c(0)], fn: id() });
        return result(SPV.FunctionCall, u32, atomics.get(op).fn, pointer, value);
    };
    let half;
    const half_types = () => {
        if(!half)
        {
            const f32 = find_type(SPV.TypeFloat, 32) || id();
            const pair = find_type(SPV.TypeVector, f32, 2) || id();
            const glsl = ops.find(([op, w]) => op === SPV.ExtInstImport &&
                new TextDecoder().decode(new Uint32Array(w.slice(1)).buffer).split("\0")[0] === "GLSL.std.450")?.[1][0];
            half = { f32, pair, glsl: glsl || id(), imported: !!glsl };
        }
        return half;
    };
    const read_scalar = (type, pointer, load) => {
        const bits = result(SPV.FunctionCall, u32, load, pointer);
        if(word(type)) return type === u32 ? bits : result(SPV.Bitcast, type, bits);
        require_address(load === loads && scalar_bytes(type), "unsupported packed physical load");
        const lane = binary(SPV.ShiftRightLogical, bits, lane_shift(pointer));
        if(types.get(type)[0] === SPV.TypeInt) return result(SPV.UConvert, type, lane);
        const { f32, pair, glsl } = half_types();
        const unpacked = result(SPV.ExtInst, pair, glsl, 62, lane); // UnpackHalf2x16
        return result(SPV.FConvert, type, result(SPV.CompositeExtract, f32, unpacked, 0));
    };
    const write_scalar = (type, pointer, store, value) => {
        if(word(type)) return emit(SPV.FunctionCall, void_type, id(), store, pointer, unsigned(value, type));
        const width = scalar_bytes(type);
        require_address(store === stores && width, "unsupported packed physical store");
        let bits;
        if(types.get(type)[0] === SPV.TypeInt) bits = result(SPV.UConvert, u32, value);
        else
        {
            const { f32, pair, glsl } = half_types();
            const f = result(SPV.FConvert, f32, value);
            bits = result(SPV.ExtInst, u32, glsl, 58, result(SPV.CompositeConstruct, pair, f, f)); // PackHalf2x16
        }
        // Atomic masks keep disjoint writes to adjacent bytes independent.
        const shift = lane_shift(pointer), mask = c(width === 1 ? 255 : 65535);
        packed_atomic(SPV.AtomicAnd, pointer, result(SPV.Not, u32, binary(SPV.ShiftLeftLogical, mask, shift)));
        packed_atomic(SPV.AtomicOr, pointer, binary(SPV.ShiftLeftLogical, binary(SPV.BitwiseAnd, bits, mask), shift));
    };
    const alignment = type => scalar_bytes(type) || scalar_bytes(vector(type)?.[1]) ||
        (types.get(type)?.[0] === SPV.TypeMatrix ? 4 : Infinity);
    const read_value = (type, dest, pointer, load, stride = vector_strides.get(pointer)) => {
        if(types.get(type)?.[0] === SPV.TypeMatrix)
        {
            const { column, count, columnStride: column_stride, rowStride: row_stride } = matrix_layout(type, pointer);
            const columns = Array.from({ length: count }, (_, i) => {
                const value = id();
                read_value(column, value, component(pointer, i, column_stride), load, row_stride);
                return value;
            });
            emit(SPV.CompositeConstruct, type, dest, ...columns);
            return;
        }
        const lanes = vector(type);
        if(lanes)
        {
            const [target, scalar, count] = lanes;
            const values = Array.from({ length: count }, (_, i) => {
                return read_scalar(scalar, component(pointer, i, stride || scalar_bytes(scalar)), load);
            });
            emit(SPV.CompositeConstruct, target, dest, ...values);
        }
        else if(type === u32) emit(SPV.FunctionCall, u32, dest, load, pointer);
        else emit(SPV.CopyObject, type, dest, read_scalar(type, pointer, load));
    };
    const write_value = (pointer, value, store, type = value_types.get(value), stride = vector_strides.get(pointer)) => {
        if(types.get(type)?.[0] === SPV.TypeMatrix)
        {
            const { column, count, columnStride: column_stride, rowStride: row_stride } = matrix_layout(type, pointer);
            for(let i = 0; i < count; i++)
            {
                const part = result(SPV.CompositeExtract, column, value, i);
                write_value(component(pointer, i, column_stride), part, store, column, row_stride);
            }
            return;
        }
        const lanes = vector(type);
        if(lanes)
        {
            const [, scalar, count] = lanes;
            for(let i = 0; i < count; i++)
            {
                const lane = result(SPV.CompositeExtract, scalar, value, i);
                write_scalar(scalar, component(pointer, i, stride || scalar_bytes(scalar)), store, lane);
            }
        }
        else write_scalar(type, pointer, store, value);
    };
    const physical_type = type => physical_types.has(type) ? v2 : type;
    const function_type = (...args) => ops.find(([op, w]) => op === SPV.TypeFunction && w.length === args.length + 1 &&
        args.every((type, i) => physical_type(w[i + 1]) === type))?.[1][0];
    const existing_load = function_type(u32, v2), existing_store = function_type(void_type, v2, u32);
    const load_type = existing_load || id(), store_type = existing_store || id();
    // SPIR-V integer exchange and binary read-modify-write operations
    // must be issued directly at the selected physical storage word.
    const atomics = new Map();
    const existing_atomic = function_type(u32, v2, u32), atomic_type = existing_atomic || id();
    const existing_cas = function_type(u32, v2, u32, u32), cas_type = existing_cas || id();
    const as_cell = value => cell === u32 ? value : result(SPV.Bitcast, cell, value);
    const as_bits = value => unsigned(value, cell);
    let annotated = false, declaration_at = -1;
    in_function = false;
    for(const [op, w] of ops)
    {
        if(!annotated && op >= 19 && op <= 39)
        {
            emit(SPV.Decorate, array, 6, 4);
            emit(SPV.Decorate, block, 2);
            emit(SPV.MemberDecorate, block, 0, 35, 0);
            for(const [i, g] of globals.entries()) { emit(SPV.Decorate, g, 34, descriptor_set); emit(SPV.Decorate, g, 33, i); }
            emit(SPV.TypeInt, u32, 32, 0);
            emit(SPV.TypeVector, v2, u32, 2);
            annotated = true;
        }
        if(declaration_at < 0 && op === SPV.Function)
        {
            if(!bool) emit(SPV.TypeBool, bool_type);
            emit(SPV.TypeRuntimeArray, array, cell);
            emit(SPV.TypeStruct, block, array);
            emit(SPV.TypePointer, block_ptr, 12, block);
            if(!existing_ptr) emit(SPV.TypePointer, word_ptr, 12, cell);
            if(!existing_load) emit(SPV.TypeFunction, load_type, u32, v2);
            if(!existing_store) emit(SPV.TypeFunction, store_type, void_type, v2, u32);
            declaration_at = out.length;
            for(const g of globals) emit(SPV.Variable, block_ptr, g, 12);
        }
        if(op === SPV.MemberDecorate && [4, 5, 7].includes(w[2]) && !live_blocks.has(w[0])) continue;
        if(op === SPV.Decorate && w[1] === 2 && !live_blocks.has(w[0]) &&
            [...matrices.keys()].some(key => key.startsWith(w[0] + ":"))) continue;
        if(op === SPV.Capability && w[0] === 5347) continue;
        if(op === SPV.Extension && new TextDecoder().decode(new Uint32Array(w).buffer).split("\0")[0] === "SPV_KHR_physical_storage_buffer") continue;
        if(op === SPV.TypeInt && w[0] === u32 || op === SPV.TypeVector && w[0] === v2) continue;
        if(physical_types.has(w[0]) && [SPV.TypePointer, SPV.TypeForwardPointer, SPV.Name, SPV.Decorate].includes(op)) continue;
        if(alias_roots.has(w[0]) && (op === SPV.Name || op === SPV.Decorate) || op === SPV.Variable && alias_roots.has(w[1])) continue;
        if(op === SPV.Decorate && (w[1] === 5355 || w[1] === 5356 || address(w[0]) && [19, 20].includes(w[1]))) continue;
        if(op === SPV.MemoryModel) { emit(op, 0, w[1]); continue; }
        if(alias_roots.size && (op === SPV.ControlBarrier || op === SPV.MemoryBarrier))
        {
            const semantics = constants.get(w[2]);
            require_address(op === SPV.ControlBarrier && constants.get(w[0]) === 2 && constants.get(w[1]) === 2 &&
                (semantics === 0x48 || semantics === 0x108 || semantics === 0x148),
            "address alias supports only acquire-release workgroup control barriers");
        }
        if(op === SPV.EntryPoint && words[1] >= 0x10400)
        {
            let first = 2;
            while([0, 8, 16, 24].every(shift => (w[first] >>> shift & 255) !== 0)) first++;
            emit(op, ...w.slice(0, first + 1), ...w.slice(first + 1).filter(v => !alias_roots.has(v)), ...globals);
            continue;
        }
        if(aliased_chain(op) && alias_pointers.has(w[2]))
        {
            chain(op, w, alias_roots.has(w[2]) ? zero_address : w[2], types.get(value_types.get(w[2]))?.[1][2], types.get(w[0])?.[1][2]);
            continue;
        }
        if(op === SPV.ArrayLength && alias_pointers.has(w[2]))
        {
            const { size } = alias_pointers.get(w[2]);
            const structure = types.get(value_types.get(w[2]))?.[1][2];
            const member = types.get(structure)?.[1][w[3] + 1];
            const offset = offsets.get(structure + ":" + w[3]), stride = strides.get(member);
            require_address(alias_roots.has(w[2]) && types.get(member)?.[0] === SPV.TypeRuntimeArray && offset !== undefined && stride > 0 && w[0] === u32,
                "unsupported array length of an aliased storage buffer");
            emit(SPV.CopyObject, u32, w[1], c(Math.max(0, Math.floor((size - offset) / stride))));
            continue;
        }
        if(op === SPV.Load && alias_pointers.has(w[2]))
        {
            require_address(!alias_roots.has(w[2]) && (word(w[0]) || vector(w[0]) || types.get(w[0])?.[0] === SPV.TypeMatrix) && (w.length === 3 || w.length === 5 && w[3] === 2 && w[4] >= 4),
                "expected an aligned word or vector load from the aliased buffer");
            const { load } = alias_pointers.get(w[2]);
            read_value(w[0], w[1], w[2], load);
            continue;
        }
        if(op === SPV.Store && alias_pointers.has(w[0]))
        {
            require_address(!alias_roots.has(w[0]) && (w.length === 2 || w.length === 4 && w[2] === 2 && w[3] >= 4),
                "expected a scalar store to the aliased storage buffer");
            const { store } = alias_pointers.get(w[0]);
            write_value(w[0], w[1], store);
            continue;
        }
        if(op === SPV.AtomicLoad && address(w[2]) || op === SPV.AtomicStore && address(w[0]))
        {
            const store = op === SPV.AtomicStore;
            const pointer = w[store ? 0 : 2], type = physical_types.get(value_types.get(pointer));
            const control = store ? w.slice(1, 3) : w.slice(3);
            require_address(w.length === (store ? 4 : 5) && word(type) && types.get(type)?.[0] === SPV.TypeInt &&
                type === (store ? value_types.get(w[3]) : w[0]) && control.every(x => constants.has(x)),
                "expected a 32-bit physical atomic access with constant scope and semantics");
            const key = [op, ...control].join(":");
            if(!atomics.has(key)) atomics.set(key, { op, control, store, fn: id() });
            const fn = atomics.get(key).fn;
            if(store) write_value(pointer, w[3], fn);
            else read_value(type, w[1], pointer, fn);
            continue;
        }
        if((op === 229 || op === 230 || op >= 234 && op <= 242) && address(w[2]))
        {
            const cas = op === 230;
            require_address(w.length === (cas ? 8 : 6) && word(w[0]) && types.get(w[0])?.[0] === SPV.TypeInt &&
                constants.has(w[3]) && constants.has(w[4]) && (!cas || constants.has(w[5])),
                "expected a 32-bit integer physical atomic with constant scope and semantics");
            require_address(!signed_extrema || op !== 237 && op !== 239, "mixed physical signed and unsigned extrema");
            const control = w.slice(3, cas ? 6 : 5);
            const key = [op, ...control].join(":");
            if(!atomics.has(key)) atomics.set(key, { op, control, cas, fn: id() });
            const args = w.slice(cas ? 6 : 5).map(value => unsigned(value, w[0]));
            const dest = w[0] === u32 ? w[1] : id();
            emit(SPV.FunctionCall, u32, dest, atomics.get(key).fn, w[2], ...args);
            if(dest !== w[1]) emit(SPV.Bitcast, w[0], w[1], dest);
            continue;
        }
        if(op === SPV.Load && address(w[2]))
        {
            require_address(w.length === 5 && w[3] === 2 && w[4] >= alignment(w[0]), "expected aligned physical load");
            read_value(w[0], w[1], w[2], loads);
            continue;
        }
        if(op === SPV.Store && address(w[0]))
        {
            require_address(w.length === 4 && w[2] === 2 && w[3] >= alignment(value_types.get(w[1])), "expected aligned physical store");
            write_value(w[0], w[1], stores);
            continue;
        }
        if(op === SPV.CopyMemory && (address(w[0]) || address(w[1])))
        {
            require_address(address(w[0]) && address(w[1]) && word(physical_types.get(value_types.get(w[0]))) &&
                word(physical_types.get(value_types.get(w[1]))), "copy requires two physical 32-bit scalar pointers");
            const aligned_both = w.length === 4 && w[2] === 2 && w[3] >= 4 ||
                w.length === 6 && w[2] === 2 && w[3] >= 4 && w[4] === 2 && w[5] >= 4;
            require_address(aligned_both, "expected an aligned physical 32-bit copy");
            const value = result(SPV.FunctionCall, u32, loads, w[1]);
            emit(SPV.FunctionCall, void_type, id(), stores, w[0], value);
            continue;
        }
        if(op === SPV.Bitcast && (physical_types.has(w[0]) || address(w[2])))
        {
            require_address(physical_type(w[0]) === v2 && physical_type(value_types.get(w[2])) === v2,
                "expected a two-word integer address bitcast");
            emit(SPV.CopyObject, v2, w[1], w[2]);
            continue;
        }
        if(physical_types.has(w[0]) && [SPV.AccessChain, SPV.InBoundsAccessChain, SPV.PtrAccessChain, SPV.InBoundsPtrAccessChain].includes(op))
        {
            require_address(address(w[2]), "physical access chain needs a physical base pointer");
            chain(op, w, w[2], physical_types.get(value_types.get(w[2])), physical_types.get(w[0]));
            continue;
        }
        if(op === SPV.TypeStruct || op === SPV.TypeFunction || op === SPV.TypeArray || op === SPV.TypeRuntimeArray)
        {
            emit(op, w[0], ...w.slice(1).map(physical_type));
            continue;
        }
        if(op === SPV.TypePointer)
        {
            emit(op, w[0], w[1], physical_type(w[2]));
            continue;
        }
        if([SPV.Function, SPV.FunctionParameter, SPV.FunctionCall, SPV.Load, SPV.Phi, SPV.Select, SPV.CopyObject,
            SPV.ConstantNull, SPV.CompositeExtract].includes(op) && physical_types.has(w[0]))
        {
            emit(op, v2, ...w.slice(1));
            continue;
        }
        if(op === SPV.Function) in_function = true;
        if(in_function && alias_pointers.size)
        {
            // Result IDs are introduced by the chains above. Here only the
            // remaining operands can use an aliased pointer.
            const uses = op === SPV.Line || op === SPV.NoLine || op === SPV.Function ? [] :
                op === SPV.Variable ? w.slice(3) : op === SPV.CompositeExtract ? w.slice(2, 3) : w;
            require_address(!uses.some(x => alias_pointers.has(x)), "unsupported operation on an aliased storage buffer: " + op);
        }
        // For unhandled instructions check result types and pointer operands.
        // Some operands are literals, so this can also reject a larger module.
        if(in_function && ![SPV.Line, SPV.NoLine, SPV.Function, SPV.FunctionCall, SPV.ReturnValue, SPV.Variable,
            SPV.Load, SPV.Store, SPV.CompositeConstruct, SPV.CompositeExtract].includes(op))
            require_address(!w.some(x => physical_types.has(x) || address(x)), "unsupported physical pointer operation " + op);
        if(op === SPV.FunctionEnd) in_function = false;
        emit(op, ...w);
    }
    for(const { fn, store, op, control, cas } of [{ fn: loads }, { fn: stores, store: true }, ...atomics.values()])
    {
        const load = !op || op === SPV.AtomicLoad;
        emit(SPV.Function, store ? void_type : u32, fn, 0, store ? store_type : cas ? cas_type : load ? load_type : atomic_type);
        const address = id(), val = store || !load ? id() : 0;
        emit(SPV.FunctionParameter, v2, address);
        if(val) emit(SPV.FunctionParameter, u32, val);
        const comparator = cas ? id() : 0;
        if(cas) emit(SPV.FunctionParameter, u32, comparator);
        emit(SPV.Label, id());
        const low = id(), high = id(), borrow = id(), carry = id(), tag = id(), slot = id(), relative = id(), index = id();
        emit(SPV.CompositeExtract, u32, low, address, 0);
        emit(SPV.CompositeExtract, u32, high, address, 1);
        emit(SPV.ULessThan, bool_type, borrow, low, c(LOW_BASE));
        emit(SPV.Select, u32, carry, borrow, c(1), c(0));
        emit(SPV.ISub, u32, tag, high, carry);
        emit(SPV.ISub, u32, slot, tag, c(HIGH_BASE));
        emit(SPV.ISub, u32, relative, low, c(LOW_BASE));
        emit(SPV.ShiftRightLogical, u32, index, relative, c(2));
        const labels = globals.map(id), end = id();
        emit(SPV.SelectionMerge, end, 0);
        emit(SPV.Switch, slot, end, ...labels.flatMap((label, i) => [i + 1, label]));
        for(const [i,label] of labels.entries())
        {
            emit(SPV.Label, label);
            const ptr = id();
            emit(SPV.AccessChain, word_ptr, ptr, globals[i], c(0), index);
            if(op === SPV.AtomicStore) { emit(op, ptr, ...control, as_cell(val)); emit(SPV.Return); }
            else if(op === SPV.AtomicLoad) emit(SPV.ReturnValue, as_bits(result(op, cell, ptr, ...control)));
            else if(store) { emit(SPV.Store, ptr, as_cell(val)); emit(SPV.Return); }
            else if(op) emit(SPV.ReturnValue, as_bits(result(op, cell, ptr, ...control,
                as_cell(val), ...(cas ? [as_cell(comparator)] : []))));
            else emit(SPV.ReturnValue, as_bits(result(SPV.Load, cell, ptr)));
        }
        emit(SPV.Label, end);
        if(store) emit(SPV.Return); else emit(SPV.ReturnValue, c(0));
        emit(SPV.FunctionEnd);
    }
    // Ordinary descriptor bounds still apply after removing its WebGPU
    // binding. Both access paths target the same hidden storage variable.
    for(const alias of alias_roots.values())
    {
        for(const store of [false, true])
        {
            emit(SPV.Function, store ? void_type : u32, store ? alias.store : alias.load, 0, store ? store_type : load_type);
            const address = id(), value = store ? id() : 0;
            emit(SPV.FunctionParameter, v2, address);
            if(store) emit(SPV.FunctionParameter, u32, value);
            emit(SPV.Label, id());
            const low = result(SPV.CompositeExtract, u32, address, 0), high = result(SPV.CompositeExtract, u32, address, 1);
            const in_range = result(SPV.ULessThan, bool_type, low, c(alias.size - 3));
            const no_carry = result(SPV.IEqual, bool_type, high, c(0));
            const aligned = result(SPV.IEqual, bool_type, binary(SPV.BitwiseAnd, low, c(3)), c(0));
            const allowed = result(SPV.LogicalAnd, bool_type, result(SPV.LogicalAnd, bool_type, in_range, no_carry), aligned);
            const access = id(), end = id();
            emit(SPV.SelectionMerge, end, 0);
            emit(SPV.BranchConditional, allowed, access, end);
            emit(SPV.Label, access);
            const offset = binary(SPV.IAdd, low, c(alias.offset));
            const index = binary(SPV.ShiftRightLogical, offset, c(2));
            const ptr = result(SPV.AccessChain, word_ptr, globals[alias.slot], c(0), index);
            if(store) { emit(SPV.Store, ptr, as_cell(value)); emit(SPV.Return); }
            else emit(SPV.ReturnValue, as_bits(result(SPV.Load, cell, ptr)));
            emit(SPV.Label, end);
            if(store) emit(SPV.Return); else emit(SPV.ReturnValue, c(0));
            emit(SPV.FunctionEnd);
        }
    }
    require_address(declaration_at >= 0, "missing shader function");
    const declarations = Array.from(literals, ([v, k]) => [4 << 16 | SPV.Constant, u32, k, v]).flat();
    if(half)
    {
        const { f32, pair } = half;
        if(!types.has(f32)) declarations.push(3 << 16 | SPV.TypeFloat, f32, 32);
        if(!types.has(pair)) declarations.push(4 << 16 | SPV.TypeVector, pair, f32, 2);
    }
    if(atomics.size && !existing_atomic) declarations.push(5 << 16 | SPV.TypeFunction, atomic_type, u32, v2, u32);
    if(!existing_cas && [...atomics.values()].some(a => a.cas))
        declarations.push(6 << 16 | SPV.TypeFunction, cas_type, u32, v2, u32, u32);
    if(zero_address) declarations.push(5 << 16 | SPV.ConstantComposite, v2, zero_address, c(0), c(0));
    out.splice(declaration_at, 0, ...declarations);
    if(half && !half.imported)
    {
        let at = 5;
        while((out[at] & 65535) !== SPV.MemoryModel) at += out[at] >>> 16;
        out.splice(at, 0, 6 << 16 | SPV.ExtInstImport, half.glsl, 0x4c534c47, 0x6474732e, 0x3035342e, 0);
    }
    out[3] = bound;
    return new Uint8Array(new Uint32Array(out).buffer);
}
