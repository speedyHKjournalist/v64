// Experimental two-allocation address space for DeviceAddress buffer probes.
// The high word identifies a live VkDeviceMemory. Adding the byte offset may
// carry into the high word. Shader loads/stores access the original VX memory.
import { VX } from "../renderer_protocol.js";

const LOW_BASE = 0xffffff00, HIGH_BASE = 0x12345;
const MAX_ALLOCATIONS = 2, MAX_BYTES = 128 * 1024 * 1024;
export const ADDRESS_SET = 1, ADDRESS_EXTENSION = "VK_KHR_buffer_device_address";

function require_address(condition, reason)
{
    if(!condition) throw new Error("experimental buffer address: " + reason);
}

export function reserve_address_slot(ctx, device, memory)
{
    const used = new Set([...ctx.objects.values()].filter(m => m.address_device === device).map(m => m.address_slot));
    const slot = [1, 2].find(slot => !used.has(slot));
    if(!slot || memory.size > MAX_BYTES) return false;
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

/** Bind live allocations directly, so Vulkan pointer writes reach the original bytes. */
export function bind_address_space(vk, ctx, device, cb, write)
{
    const memories = Array(MAX_ALLOCATIONS).fill(null);
    for(const m of ctx.objects.values())
    {
        if(m.type === "memory" && m.address_device === device) memories[m.address_slot - 1] = m;
    }
    for(const set of cb.address_sets?.values() || [])
    {
        for(const d of set.descriptors.values())
        {
            const memory = ctx.objects.get(d.buffer)?.memory;
            require_address(!memory || !memories.includes(memory), "address allocation also used by a descriptor");
        }
    }
    if(!device.address_dummy && memories.includes(null))
    {
        device.address_dummy = vk.new_rid();
        vk.vx.command(VX.MEMORY_CREATE, [device.address_dummy, 512, 0]);
    }
    const words = [];
    for(const [slot, memory] of memories.entries())
    {
        words.push(slot, 0, 7, memory ? memory.rid : device.address_dummy, 0, memory ? 0 : slot * 256, 0, memory ? Math.ceil(memory.size / 4) * 4 : 4);
        if(memory) write(memory, 0, memory.size);
    }
    vk.vx.command(VX.SET_BIND_GROUP, [1 << 16 | ADDRESS_SET, MAX_ALLOCATIONS, ...words]);
}

const SPV = {
    Name: 5, MemberName: 6, Line: 8, NoLine: 317, TypeBool: 20,
    Extension: 10, MemoryModel: 14, EntryPoint: 15, Capability: 17, TypeVoid: 19, TypeInt: 21, TypeVector: 23,
    TypeRuntimeArray: 29, TypeStruct: 30, TypePointer: 32, TypeFunction: 33, Constant: 43,
    Function: 54, FunctionParameter: 55, FunctionEnd: 56, FunctionCall: 57, Variable: 59, Load: 61, Store: 62,
    AccessChain: 65, Decorate: 71, MemberDecorate: 72, CompositeExtract: 81, Bitcast: 124, ISub: 130,
    ShiftRightLogical: 194, ULessThan: 176, Select: 169, Label: 248, SelectionMerge: 247, Switch: 251,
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

/** Rewrite aligned u32 physical loads and stores through per-device storage
 * bindings. Keep address calculation, control flow and ordinary resources in
 * the original shader. A physical pointer cannot escape into other operations. */
export function lower_address_module(bytes)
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
    const u32 = findType(SPV.TypeInt, 32, 0), v2 = findType(SPV.TypeVector, u32, 2);
    const voidType = findType(SPV.TypeVoid), bool = findType(SPV.TypeBool);
    require_address(u32 && v2 && voidType, "expected vec2<u32> addresses");
    const boolType = bool || id();
    const physicalTypes = new Set(), casts = new Map(), valueTypes = new Map();
    const globals = [id(), id()], array = id(), block = id(), blockPtr = id();
    const existingPtr = findType(SPV.TypePointer, 12, u32), wordPtr = existingPtr || id();
    const loads = id(), stores = id(), loadType = id(), storeType = id();
    const literals = new Map([0, 1, 2, HIGH_BASE, LOW_BASE].map(v => [v, id()]));
    const c = v => literals.get(v);
    for(const [op, w] of ops)
    {
        if(op === SPV.TypePointer && w[1] === 5349)
        {
            require_address(w[2] === u32, "physical pointee must be u32");
            physicalTypes.add(w[0]);
        }
        if(op === SPV.Decorate && w[1] === 34) require_address(w[2] === 0, "one guest descriptor set supported");
        if(op === SPV.EntryPoint) require_address(w[0] === 5, "compute stages only");
        if(op === SPV.MemoryModel) require_address(w[1] === 1, "expected GLSL450 memory model");
        if([SPV.Load, 80, 81, 83, 169, 245, SPV.FunctionParameter, SPV.FunctionCall].includes(op)) valueTypes.set(w[1], w[0]);
    }
    for(const [op, w] of ops)
    {
        if(op === SPV.Bitcast && physicalTypes.has(w[0]))
        {
            require_address(valueTypes.get(w[2]) === v2, "expected a two-word integer address");
            casts.set(w[1], w[2]);
        }
    }
    require_address(casts.size > 0, "no supported address dereferences");
    let annotated = false, declared = false, inFunction = false;
    const removed = id => physicalTypes.has(id) || casts.has(id);
    for(const [op, w] of ops)
    {
        if(!annotated && op >= 19 && op <= 39)
        {
            emit(SPV.Decorate, array, 6, 4);
            emit(SPV.Decorate, block, 2);
            emit(SPV.MemberDecorate, block, 0, 35, 0);
            for(const [i, g] of globals.entries()) { emit(SPV.Decorate, g, 34, ADDRESS_SET); emit(SPV.Decorate, g, 33, i); }
            annotated = true;
        }
        if(!declared && op === SPV.Function)
        {
            if(!bool) emit(SPV.TypeBool, boolType);
            emit(SPV.TypeRuntimeArray, array, u32);
            emit(SPV.TypeStruct, block, array);
            emit(SPV.TypePointer, blockPtr, 12, block);
            if(!existingPtr) emit(SPV.TypePointer, wordPtr, 12, u32);
            emit(SPV.TypeFunction, loadType, u32, v2);
            emit(SPV.TypeFunction, storeType, voidType, v2, u32);
            for(const [v,k] of literals) emit(SPV.Constant, u32, k, v);
            for(const g of globals) emit(SPV.Variable, blockPtr, g, 12);
            declared = true;
        }
        if(op === SPV.Capability && w[0] === 5347) continue;
        if(op === SPV.Extension && new TextDecoder().decode(new Uint32Array(w).buffer).split("\0")[0] === "SPV_KHR_physical_storage_buffer") continue;
        if((op === SPV.TypePointer && physicalTypes.has(w[0])) || (op === SPV.Bitcast && casts.has(w[1]))) continue;
        if((op === SPV.Name || op === SPV.MemberName) && removed(w[0])) continue;
        if(op === SPV.MemoryModel) { emit(op, 0, w[1]); continue; }
        if(op === SPV.EntryPoint && words[1] >= 0x10400) { emit(op, ...w, ...globals); continue; }
        if(op === SPV.Load && casts.has(w[2]))
        {
            require_address(w[0] === u32 && w.length === 5 && w[3] === 2 && w[4] >= 4, "expected aligned physical u32 load");
            emit(SPV.FunctionCall, u32, w[1], loads, casts.get(w[2]));
            continue;
        }
        if(op === SPV.Store && casts.has(w[0]))
        {
            require_address(w.length === 4 && w[2] === 2 && w[3] >= 4, "expected aligned physical u32 store");
            emit(SPV.FunctionCall, voidType, id(), stores, casts.get(w[0]), w[1]);
            continue;
        }
        if(op === SPV.Function) inFunction = true;
        // Physical values may only flow from the address bitcast to a direct
        // aligned load/store. Reject escapes before returning shader success.
        // Unhandled instructions may also contain literals. The conservative
        // check can reject otherwise valid modules outside this small subset.
        if(inFunction && op !== SPV.Line && op !== SPV.NoLine)
            require_address(!w.some(removed), "physical pointer escapes the supported load/store operations");
        if(!inFunction && [28, 29, 30, 32, 33].includes(op))
            require_address(!w.slice(1).some(v => physicalTypes.has(v)), "nested physical pointer type");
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
        const labels = [id(), id()], end = id();
        emit(SPV.SelectionMerge, end, 0);
        emit(SPV.Switch, slot, end, 1, labels[0], 2, labels[1]);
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
    out[3] = bound;
    return new Uint8Array(new Uint32Array(out).buffer);
}
