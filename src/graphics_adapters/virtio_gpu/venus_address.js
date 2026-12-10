// Experimental address space for Vulkan buffer device addresses.
// The high word identifies a live VkDeviceMemory. Adding the byte offset may
// carry into the high word. Shader loads/stores access the original VX memory.
import { VX } from "../renderer_protocol.js";

const LOW_BASE = 0xffffff00, HIGH_BASE = 0x12345;
const MAX_ALLOCATIONS = 4, MAX_BYTES = 128 * 1024 * 1024;
const MAX_ALIAS_VARIANTS = 16;
const DUMMY_STRIDE = 256;
export const LEGACY_ADDRESS_SET = 1, ADDRESS_EXTENSION = "VK_KHR_buffer_device_address";

function require_address(condition, reason)
{
    if(!condition) throw new Error("experimental buffer address: " + reason);
}

export function reserve_address_slot(ctx, device, memory)
{
    const used = new Set([...ctx.objects.values()].filter(m => m.address_device === device).map(m => m.address_slot));
    let slot = 1;
    while(used.has(slot)) slot++;
    if(slot > MAX_ALLOCATIONS || memory.size > MAX_BYTES) return false;
    memory.address_device = device;
    memory.address_slot = slot;
    return true;
}

export function buffer_address(device, buffer)
{
    const memory = buffer?.memory;
    if(!device?.experimental_address || memory?.address_device !== device || !(buffer.usage & 0x20000)) return 0;
    return (HIGH_BASE + memory.address_slot) * 0x100000000 + LOW_BASE + buffer.offset;
}

/** Bind live allocations directly and use a shared binding for storage aliases. */
export function bind_address_space(vk, ctx, pipeline, cb, write)
{
    const { address_device: device, address_set = LEGACY_ADDRESS_SET } = pipeline;
    const memories = Array(MAX_ALLOCATIONS).fill(null);
    for(const m of ctx.objects.values())
    {
        if(m.type === "memory" && m.address_device === device) memories[m.address_slot - 1] = m;
    }
    const aliases = [];
    for(const [group, bindings] of [...(cb.address_sets || [])].sort(([a], [b]) => a - b))
    {
        for(const d of bindings)
        {
            const slot = memories.indexOf(d.memory);
            if(slot < 0) continue;
            require_address(d.element === 0 && (d.type === 7 || d.type === 9), "address alias requires a single storage buffer descriptor");
            require_address(d.offset >= 0 && d.offset % 4 === 0 && d.size >= 4 && d.offset + d.size <= d.memory.size,
                "address alias requires an aligned range in the allocation");
            aliases.push({ group, binding: d.binding, slot, offset: d.offset, size: d.size });
        }
    }
    vk.vx.command(VX.BIND_PIPELINE, [aliases.length ? alias_pipeline(vk, pipeline, aliases) : pipeline.rid]);
    const dummy_size = MAX_ALLOCATIONS * DUMMY_STRIDE;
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
        if(memory) write(memory, 0, memory.size);
    }
    vk.vx.command(VX.SET_BIND_GROUP, [1 << 16 | address_set, MAX_ALLOCATIONS, ...words]);
}

function alias_pipeline(vk, pipeline, aliases)
{
    const { address_spirv, address_desc } = pipeline;
    require_address(address_spirv && address_desc && !address_desc.null_descriptors, "address alias requires a supported compute pipeline");
    const variants = pipeline.address_variants || (pipeline.address_variants = new Map());
    const key = aliases.map(a => [a.group, a.binding, a.slot, a.offset, a.size].join(",")).join(":");
    if(variants.has(key)) return variants.get(key);
    const shader = lower_address_module(address_spirv, pipeline.address_set, aliases);
    require_address(shader, "address alias shader is unavailable");
    const shader_id = vk.new_rid(), pipeline_id = vk.new_rid();
    const desc = { ...address_desc, stages: [{ ...address_desc.stages[0], shader: shader_id }] };
    if(variants.size >= MAX_ALIAS_VARIANTS)
    {
        const [old_key, old_id] = variants.entries().next().value;
        variants.delete(old_key);
        vk.vx.command(VX.DESTROY, [old_id]);
    }
    vk.vx.command(VX.SHADER_CREATE, [shader_id, shader.length], shader);
    vk.vx.command(VX.PIPELINE_CREATE, [pipeline_id], new TextEncoder().encode(JSON.stringify(desc)));
    vk.vx.command(VX.DESTROY, [shader_id]);
    variants.set(key, pipeline_id);
    return pipeline_id;
}

const SPV = {
    Name: 5, MemberName: 6, Line: 8, NoLine: 317, TypeBool: 20,
    Extension: 10, MemoryModel: 14, EntryPoint: 15, Capability: 17, TypeVoid: 19, TypeInt: 21, TypeFloat: 22, TypeVector: 23,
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
    require_address(words.length <= 16384 && words[3] > 0 && words[3] <= 65536, "shader exceeds the address prototype budget");
    const out = Array.from(words.subarray(0, 5));
    let bound = words[3];
    const id = () => bound++;
    const emit = (op, ...args) => out.push((args.length + 1) << 16 | op, ...args);
    const findType = (op, ...args) => ops.find(([o,w]) => o === op && w.length === args.length + 1 &&
        args.every((v,i) => v === w[i + 1]))?.[1][0];
    const u32 = findType(SPV.TypeInt, 32, 0) || id(), v2 = findType(SPV.TypeVector, u32, 2) || id();
    const voidType = findType(SPV.TypeVoid), bool = findType(SPV.TypeBool);
    require_address(voidType, "missing void type");
    const boolType = bool || id();
    const types = new Map(ops.filter(([op]) => op >= 19 && op < 39).map(([op, w]) => [w[0], [op, w]]));
    const physicalTypes = new Map(), valueTypes = new Map(), constants = new Map(), strides = new Map(), offsets = new Map();
    const bindings = new Map(), sets = new Map();
    const globals = Array.from({ length: MAX_ALLOCATIONS }, id), array = id(), block = id(), blockPtr = id();
    const existingPtr = findType(SPV.TypePointer, 12, u32), wordPtr = existingPtr || id();
    const loads = id(), stores = id();
    const literals = new Map();
    const c = v => {
        if(!literals.has(v)) literals.set(v, id());
        return literals.get(v);
    };
    let inFunction = false;
    for(const [op, w] of ops)
    {
        if(op === SPV.TypePointer && w[1] === 5349) physicalTypes.set(w[0], w[2]);
        if(op === SPV.Decorate)
        {
            if(w[1] === 34) require_address(w[2] < descriptor_set, "guest descriptor set exceeds the device limit");
            if(w[1] === 6) strides.set(w[0], w[2]);
            if(aliases.length && w[1] === 33) bindings.set(w[0], w[2]);
            if(aliases.length && w[1] === 34) sets.set(w[0], w[2]);
        }
        if(op === SPV.MemberDecorate && w[2] === 35) offsets.set(w[0] + ":" + w[1], w[3]);
        if(op === SPV.EntryPoint) require_address(w[0] === 5, "compute stages only");
        if(op === SPV.MemoryModel) require_address(w[1] === 1, "expected GLSL450 memory model");
        if(op === SPV.Function) inFunction = true;
        if(w.length >= 2 && types.has(w[0]) && (inFunction || op === SPV.Variable || op >= 41 && op <= 52)) valueTypes.set(w[1], w[0]);
        if(op === SPV.Constant && w.length === 3) constants.set(w[1], w[2]);
        if(op === SPV.ConstantNull) constants.set(w[1], 0);
    }
    const aliasRoots = new Map(), aliasPointers = new Map();
    const byBinding = new Map(aliases.map(a => [a.group + ":" + a.binding, a]));
    const aliasedChain = op => op === SPV.AccessChain || op === SPV.InBoundsAccessChain;
    for(const [op, w] of ops)
    {
        if(op === SPV.Variable)
        {
            const alias = byBinding.get(sets.get(w[1]) + ":" + bindings.get(w[1]));
            if(!alias) continue;
            const pointee = types.get(w[0])?.[1][2];
            require_address(w[2] === 12 && types.get(pointee)?.[0] === SPV.TypeStruct,
                "address alias requires a StorageBuffer block");
            const access = { ...alias, load: id(), store: id() };
            aliasRoots.set(w[1], access);
            aliasPointers.set(w[1], access);
        }
        if(aliasedChain(op) && aliasPointers.has(w[2])) aliasPointers.set(w[1], aliasPointers.get(w[2]));
    }
    const zeroAddress = aliasRoots.size ? id() : 0;
    const address = v => physicalTypes.has(valueTypes.get(v));
    const word = t => {
        const [op, args] = types.get(t) || [];
        return t === u32 || (op === SPV.TypeInt || op === SPV.TypeFloat) && args[1] === 32;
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
    const addAddress = (base, low, high) => {
        const l = result(SPV.CompositeExtract, u32, base, 0), h = result(SPV.CompositeExtract, u32, base, 1);
        const sum = binary(SPV.IAdd, l, low);
        const carry = result(SPV.ULessThan, boolType, sum, l);
        const upper = binary(SPV.IAdd, binary(SPV.IAdd, h, high), result(SPV.Select, u32, carry, c(1), c(0)));
        return result(SPV.CompositeConstruct, v2, sum, upper);
    };
    const elementAddress = (base, index, stride) => {
        const type = valueTypes.get(index);
        require_address(types.get(type)?.[0] === SPV.TypeInt && word(type) && stride > 0,
            "physical element index must be a 32-bit integer with a known stride");
        const fixed = constants.get(index);
        if(fixed !== undefined)
        {
            const offset = BigInt(fixed | 0) * BigInt(stride);
            if(!offset) return base;
            return addAddress(base, c(Number(BigInt.asUintN(32, offset))), c(Number(BigInt.asUintN(32, offset >> 32n))));
        }
        const indexBits = unsigned(index, type);
        const shift = 31 - Math.clz32(stride);
        let low, high;
        if(stride === 2 ** shift)
        {
            low = shift ? binary(SPV.ShiftLeftLogical, indexBits, c(shift)) : indexBits;
            high = shift ? binary(SPV.ShiftRightLogical, indexBits, c(32 - shift)) : c(0);
        }
        else
        {
            // Multiply the unsigned 16-bit halves without truncating the
            // full 32-by-32-bit product before computing the high word.
            const a = binary(SPV.BitwiseAnd, indexBits, c(0xFFFF));
            const b = binary(SPV.ShiftRightLogical, indexBits, c(16));
            const x = c(stride & 0xFFFF), y = c(stride >>> 16);
            const bottom = binary(SPV.IMul, a, x);
            const middle1 = binary(SPV.IAdd, binary(SPV.IMul, b, x), binary(SPV.ShiftRightLogical, bottom, c(16)));
            const middle2 = binary(SPV.IAdd, binary(SPV.IMul, a, y), binary(SPV.BitwiseAnd, middle1, c(0xFFFF)));
            low = binary(SPV.IAdd, binary(SPV.ShiftLeftLogical, middle2, c(16)), binary(SPV.BitwiseAnd, bottom, c(0xFFFF)));
            high = binary(SPV.IAdd, binary(SPV.IMul, b, y),
                binary(SPV.IAdd, binary(SPV.ShiftRightLogical, middle1, c(16)), binary(SPV.ShiftRightLogical, middle2, c(16))));
        }
        const positive = result(SPV.ULessThan, boolType, indexBits, c(0x80000000));
        high = binary(SPV.ISub, high, result(SPV.Select, u32, positive, c(0), c(stride)));
        return addAddress(base, low, high);
    };
    const chain = (op, w, pointer, pointee, resultPointee) => {
        const baseType = valueTypes.get(w[2]);
        let first = 3;
        if(op === SPV.PtrAccessChain || op === SPV.InBoundsPtrAccessChain)
        {
            pointer = elementAddress(pointer, w[3], strides.get(baseType));
            first++;
        }
        for(const index of w.slice(first))
        {
            const [op, args] = types.get(pointee) || [];
            if(op === SPV.TypeStruct)
            {
                const member = constants.get(index), offset = offsets.get(pointee + ":" + member);
                require_address(offset !== undefined && args[member + 1], "physical structure member needs a constant index and byte offset");
                if(offset) pointer = addAddress(pointer, c(offset), c(0));
                pointee = args[member + 1];
            }
            else
            {
                require_address(op === SPV.TypeArray || op === SPV.TypeRuntimeArray || op === SPV.TypeVector,
                    "unsupported physical access chain pointee");
                pointer = elementAddress(pointer, index, op === SPV.TypeVector && word(args[1]) ? 4 : strides.get(pointee));
                pointee = args[1];
            }
        }
        require_address(pointee === resultPointee, "address access chain result type does not match");
        emit(SPV.CopyObject, v2, w[1], pointer);
    };
    const physical_type = type => physicalTypes.has(type) ? v2 : type;
    const function_type = (...args) => ops.find(([op, w]) => op === SPV.TypeFunction && w.length === args.length + 1 &&
        args.every((type, i) => physical_type(w[i + 1]) === type))?.[1][0];
    const existingLoad = function_type(u32, v2), existingStore = function_type(voidType, v2, u32);
    const loadType = existingLoad || id(), storeType = existingStore || id();
    let annotated = false, declaration_at = -1;
    inFunction = false;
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
            if(!bool) emit(SPV.TypeBool, boolType);
            emit(SPV.TypeRuntimeArray, array, u32);
            emit(SPV.TypeStruct, block, array);
            emit(SPV.TypePointer, blockPtr, 12, block);
            if(!existingPtr) emit(SPV.TypePointer, wordPtr, 12, u32);
            if(!existingLoad) emit(SPV.TypeFunction, loadType, u32, v2);
            if(!existingStore) emit(SPV.TypeFunction, storeType, voidType, v2, u32);
            declaration_at = out.length;
            for(const g of globals) emit(SPV.Variable, blockPtr, g, 12);
        }
        if(op === SPV.Capability && w[0] === 5347) continue;
        if(op === SPV.Extension && new TextDecoder().decode(new Uint32Array(w).buffer).split("\0")[0] === "SPV_KHR_physical_storage_buffer") continue;
        if(op === SPV.TypeInt && w[0] === u32 || op === SPV.TypeVector && w[0] === v2) continue;
        if(physicalTypes.has(w[0]) && [SPV.TypePointer, SPV.TypeForwardPointer, SPV.Name, SPV.Decorate].includes(op)) continue;
        if(aliasRoots.has(w[0]) && (op === SPV.Name || op === SPV.Decorate) || op === SPV.Variable && aliasRoots.has(w[1])) continue;
        if(op === SPV.Decorate && address(w[0]) && [19, 20, 5355, 5356].includes(w[1])) continue;
        if(op === SPV.MemoryModel) { emit(op, 0, w[1]); continue; }
        if(aliasRoots.size && (op === SPV.ControlBarrier || op === SPV.MemoryBarrier))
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
            emit(op, ...w.slice(0, first + 1), ...w.slice(first + 1).filter(v => !aliasRoots.has(v)), ...globals);
            continue;
        }
        if(aliasedChain(op) && aliasPointers.has(w[2]))
        {
            chain(op, w, aliasRoots.has(w[2]) ? zeroAddress : w[2], types.get(valueTypes.get(w[2]))?.[1][2], types.get(w[0])?.[1][2]);
            continue;
        }
        if(op === SPV.ArrayLength && aliasPointers.has(w[2]))
        {
            const { size } = aliasPointers.get(w[2]);
            const structure = types.get(valueTypes.get(w[2]))?.[1][2];
            const member = types.get(structure)?.[1][w[3] + 1];
            const offset = offsets.get(structure + ":" + w[3]), stride = strides.get(member);
            require_address(aliasRoots.has(w[2]) && types.get(member)?.[0] === SPV.TypeRuntimeArray && offset !== undefined && stride > 0 && w[0] === u32,
                "unsupported array length of an aliased storage buffer");
            emit(SPV.CopyObject, u32, w[1], c(Math.max(0, Math.floor((size - offset) / stride))));
            continue;
        }
        if(op === SPV.Load && aliasPointers.has(w[2]))
        {
            require_address(!aliasRoots.has(w[2]) && word(w[0]) && (w.length === 3 || w.length === 5 && w[3] === 2 && w[4] >= 4),
                "expected a scalar load from the aliased storage buffer");
            const { load } = aliasPointers.get(w[2]);
            if(w[0] === u32) emit(SPV.FunctionCall, u32, w[1], load, w[2]);
            else emit(SPV.Bitcast, w[0], w[1], result(SPV.FunctionCall, u32, load, w[2]));
            continue;
        }
        if(op === SPV.Store && aliasPointers.has(w[0]))
        {
            require_address(!aliasRoots.has(w[0]) && (w.length === 2 || w.length === 4 && w[2] === 2 && w[3] >= 4),
                "expected a scalar store to the aliased storage buffer");
            const { store } = aliasPointers.get(w[0]);
            emit(SPV.FunctionCall, voidType, id(), store, w[0], unsigned(w[1], valueTypes.get(w[1])));
            continue;
        }
        if(op === SPV.Load && address(w[2]))
        {
            require_address(word(w[0]) && w.length === 5 && w[3] === 2 && w[4] >= 4, "expected aligned physical 32-bit load");
            if(w[0] === u32) emit(SPV.FunctionCall, u32, w[1], loads, w[2]);
            else emit(SPV.Bitcast, w[0], w[1], result(SPV.FunctionCall, u32, loads, w[2]));
            continue;
        }
        if(op === SPV.Store && address(w[0]))
        {
            require_address(w.length === 4 && w[2] === 2 && w[3] >= 4, "expected aligned physical 32-bit store");
            emit(SPV.FunctionCall, voidType, id(), stores, w[0], unsigned(w[1], valueTypes.get(w[1])));
            continue;
        }
        if(op === SPV.CopyMemory && (address(w[0]) || address(w[1])))
        {
            require_address(address(w[0]) && address(w[1]) && word(physicalTypes.get(valueTypes.get(w[0]))) &&
                word(physicalTypes.get(valueTypes.get(w[1]))), "copy requires two physical 32-bit scalar pointers");
            const aligned_both = w.length === 4 && w[2] === 2 && w[3] >= 4 ||
                w.length === 6 && w[2] === 2 && w[3] >= 4 && w[4] === 2 && w[5] >= 4;
            require_address(aligned_both, "expected an aligned physical 32-bit copy");
            const value = result(SPV.FunctionCall, u32, loads, w[1]);
            emit(SPV.FunctionCall, voidType, id(), stores, w[0], value);
            continue;
        }
        if(op === SPV.Bitcast && (physicalTypes.has(w[0]) || address(w[2])))
        {
            require_address(physical_type(w[0]) === v2 && physical_type(valueTypes.get(w[2])) === v2,
                "expected a two-word integer address bitcast");
            emit(SPV.CopyObject, v2, w[1], w[2]);
            continue;
        }
        if(physicalTypes.has(w[0]) && [SPV.AccessChain, SPV.InBoundsAccessChain, SPV.PtrAccessChain, SPV.InBoundsPtrAccessChain].includes(op))
        {
            require_address(address(w[2]), "physical access chain needs a physical base pointer");
            chain(op, w, w[2], physicalTypes.get(valueTypes.get(w[2])), physicalTypes.get(w[0]));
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
            SPV.ConstantNull, SPV.CompositeExtract].includes(op) && physicalTypes.has(w[0]))
        {
            emit(op, v2, ...w.slice(1));
            continue;
        }
        if(op === SPV.Function) inFunction = true;
        if(inFunction && aliasPointers.size)
        {
            // Result IDs are introduced by the chains above. Here only the
            // remaining operands can use an aliased pointer.
            const uses = op === SPV.Line || op === SPV.NoLine || op === SPV.Function ? [] :
                op === SPV.Variable ? w.slice(3) : op === SPV.CompositeExtract ? w.slice(2, 3) : w;
            require_address(!uses.some(x => aliasPointers.has(x)), "unsupported operation on an aliased storage buffer: " + op);
        }
        // For unhandled instructions check result types and pointer operands.
        // Some operands are literals, so this can also reject a larger module.
        if(inFunction && ![SPV.Line, SPV.NoLine, SPV.Function, SPV.FunctionCall, SPV.ReturnValue, SPV.Variable,
            SPV.Load, SPV.Store, SPV.CompositeConstruct, SPV.CompositeExtract].includes(op))
            require_address(!w.some(x => physicalTypes.has(x) || address(x)), "unsupported physical pointer operation " + op);
        if(op === SPV.FunctionEnd) inFunction = false;
        emit(op, ...w);
    }
    for(const store of [false, true])
    {
        emit(SPV.Function, store ? voidType : u32, store ? stores : loads, 0, store ? storeType : loadType);
        const address = id(), val = store ? id() : 0;
        emit(SPV.FunctionParameter, v2, address);
        if(store) emit(SPV.FunctionParameter, u32, val);
        emit(SPV.Label, id());
        const low = id(), high = id(), borrow = id(), carry = id(), tag = id(), slot = id(), relative = id(), index = id();
        emit(SPV.CompositeExtract, u32, low, address, 0);
        emit(SPV.CompositeExtract, u32, high, address, 1);
        emit(SPV.ULessThan, boolType, borrow, low, c(LOW_BASE));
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
            emit(SPV.AccessChain, wordPtr, ptr, globals[i], c(0), index);
            if(store) { emit(SPV.Store, ptr, val); emit(SPV.Return); }
            else { const result = id(); emit(SPV.Load, u32, result, ptr); emit(SPV.ReturnValue, result); }
        }
        emit(SPV.Label, end);
        if(store) emit(SPV.Return); else emit(SPV.ReturnValue, c(0));
        emit(SPV.FunctionEnd);
    }
    // Ordinary descriptor bounds still apply after removing its WebGPU
    // binding. Both access paths target the same hidden storage variable.
    for(const alias of aliasRoots.values())
    {
        for(const store of [false, true])
        {
            emit(SPV.Function, store ? voidType : u32, store ? alias.store : alias.load, 0, store ? storeType : loadType);
            const address = id(), value = store ? id() : 0;
            emit(SPV.FunctionParameter, v2, address);
            if(store) emit(SPV.FunctionParameter, u32, value);
            emit(SPV.Label, id());
            const low = result(SPV.CompositeExtract, u32, address, 0), high = result(SPV.CompositeExtract, u32, address, 1);
            const inRange = result(SPV.ULessThan, boolType, low, c(alias.size - 3));
            const noCarry = result(SPV.IEqual, boolType, high, c(0));
            const aligned = result(SPV.IEqual, boolType, binary(SPV.BitwiseAnd, low, c(3)), c(0));
            const allowed = result(SPV.LogicalAnd, boolType, result(SPV.LogicalAnd, boolType, inRange, noCarry), aligned);
            const access = id(), end = id();
            emit(SPV.SelectionMerge, end, 0);
            emit(SPV.BranchConditional, allowed, access, end);
            emit(SPV.Label, access);
            const offset = binary(SPV.IAdd, low, c(alias.offset));
            const index = binary(SPV.ShiftRightLogical, offset, c(2));
            const ptr = result(SPV.AccessChain, wordPtr, globals[alias.slot], c(0), index);
            if(store) { emit(SPV.Store, ptr, value); emit(SPV.Return); }
            else emit(SPV.ReturnValue, result(SPV.Load, u32, ptr));
            emit(SPV.Label, end);
            if(store) emit(SPV.Return); else emit(SPV.ReturnValue, c(0));
            emit(SPV.FunctionEnd);
        }
    }
    require_address(declaration_at >= 0, "missing shader function");
    const declarations = Array.from(literals, ([v, k]) => [4 << 16 | SPV.Constant, u32, k, v]).flat();
    if(zeroAddress) declarations.push(5 << 16 | SPV.ConstantComposite, v2, zeroAddress, c(0), c(0));
    out.splice(declaration_at, 0, ...declarations);
    out[3] = bound;
    return new Uint8Array(new Uint32Array(out).buffer);
}
