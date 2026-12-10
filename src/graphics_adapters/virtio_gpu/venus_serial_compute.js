// The experimental Vulkan memory model uses native execution for API-ordered
// memory and relaxed storage atomics. The serial branch runs bounded compute
// with storage synchronization in one physical invocation.

const OP = {
    EXTENSION: 10, EXT_INST_IMPORT: 11, MEMORY_MODEL: 14, ENTRY_POINT: 15, EXECUTION_MODE: 16, CAPABILITY: 17,
    TYPE_INT: 21, TYPE_RUNTIME_ARRAY: 29, TYPE_STRUCT: 30, TYPE_POINTER: 32,
    CONSTANT: 43, CONSTANT_COMPOSITE: 44, SPEC_CONSTANT: 50, SPEC_CONSTANT_COMPOSITE: 51, SPEC_CONSTANT_OP: 52,
    FUNCTION: 54, VARIABLE: 59, LOAD: 61, STORE: 62, COPY_MEMORY: 63, COPY_MEMORY_SIZED: 64, ACCESS_CHAIN: 65, IN_BOUNDS_ACCESS_CHAIN: 66,
    DECORATE: 71, MEMBER_DECORATE: 72,
    IADD: 128, ISUB: 130, IMUL: 132, SELECT: 169, ULESS_THAN: 176, CONTROL_BARRIER: 224, MEMORY_BARRIER: 225, ATOMIC_LOAD: 227, ATOMIC_STORE: 228,
    ATOMIC_EXCHANGE: 229, ATOMIC_COMPARE_EXCHANGE: 230, ATOMIC_IADD: 234, ATOMIC_ISUB: 235, ATOMIC_AND: 240, ATOMIC_OR: 241, ATOMIC_XOR: 242,
    PHI: 245, LOOP_MERGE: 246, SELECTION_MERGE: 247, LABEL: 248, BRANCH: 249, BRANCH_CONDITIONAL: 250, EXECUTION_MODE_ID: 331,
};
const ATOMICS = new Set([OP.ATOMIC_LOAD, OP.ATOMIC_STORE, OP.ATOMIC_EXCHANGE, OP.ATOMIC_IADD,
    OP.ATOMIC_AND, OP.ATOMIC_OR, OP.ATOMIC_XOR]);
const RELAXED_STORAGE_ATOMICS = new Set([OP.ATOMIC_LOAD, OP.ATOMIC_STORE, OP.ATOMIC_EXCHANGE, OP.ATOMIC_COMPARE_EXCHANGE, OP.ATOMIC_IADD,
    OP.ATOMIC_ISUB, OP.ATOMIC_AND, OP.ATOMIC_OR, OP.ATOMIC_XOR]);
const SIMPLE = new Set([
    0, 19, 20, 23, 33, 41, 42, 56, 65, // Nop, Void, Bool, Vector, Function type, true, false, End, AccessChain
    79, 80, 81, 83, 124, // VectorShuffle, CompositeConstruct, CompositeExtract, CopyObject, Bitcast
    OP.IADD, OP.ISUB, OP.IMUL, 164, 165, 166, 167, 168, OP.SELECT, 170, 171, OP.ULESS_THAN, 194, 196, 197, 198, 199,
    OP.PHI, OP.LABEL, 253, // Phi, Label, Return
]);
const DEBUG = new Set([2, 3, 4, 5, 6, 7, 8, 317, 330]); // source, names, source locations and ModuleProcessed
const STORAGE_BUFFER = 12;
const ALLOWED_STORAGE = new Set([1, 7, STORAGE_BUFFER]); // Input, Function, StorageBuffer
const DECORATION = { SPEC_ID: 1, BLOCK: 2, ARRAY_STRIDE: 6, BUILTIN: 11, NON_WRITABLE: 24, NON_READABLE: 25,
    BINDING: 33, DESCRIPTOR_SET: 34, OFFSET: 35 };
const MAX_WORDS = 4096;
const MAX_LOOP_ITERATIONS = 64;
const SCOPE_DEVICE = 1, SCOPE_WORKGROUP = 2, SCOPE_QUEUE_FAMILY = 5;
const LOGICAL = 0, PHYSICAL_STORAGE_BUFFER_64 = 5348;
const ALIGNED = 2, NON_PRIVATE_POINTER = 0x20;
const IMAGE_MEMORY_FLAGS = 0xF00;
export const GLSL_MEMORY_MODEL = 1, VULKAN_MEMORY_MODEL = 3;

function check(condition, detail)
{
    if(!condition) throw new Error("experimental Vulkan memory model: " + detail);
}

function spirv_string(w)
{
    const bytes = [];
    for(const word of w)
    {
        for(let i = 0; i < 32; i += 8)
        {
            const byte = word >>> i & 255;
            if(!byte) return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
            bytes.push(byte);
        }
    }
    throw new Error("unterminated SPIR-V string");
}

/** The memory model for a module with Logical or PhysicalStorageBuffer64 addressing. */
export function spirv_memory_model(bytes)
{
    if(bytes.byteLength < 20 || bytes.byteLength % 4) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if(view.getUint32(0, true) !== 0x07230203) return null;
    let model = null;
    for(let at = 20; at < view.byteLength;)
    {
        const header = view.getUint32(at, true), count = header >>> 16;
        if(!count || at + count * 4 > view.byteLength) return null;
        if((header & 0xFFFF) === OP.MEMORY_MODEL)
        {
            if(model !== null || count !== 3) return null;
            const addressing = view.getUint32(at + 4, true);
            if(addressing !== LOGICAL && addressing !== PHYSICAL_STORAGE_BUFFER_64) return null;
            model = view.getUint32(at + 8, true);
        }
        at += count * 4;
    }
    return model;
}

function ordinary_memory_operands(w, first, max_masks)
{
    const operands = [];
    for(let at = first; at < w.length;)
    {
        const flags = w[at++];
        if(operands.length === max_masks || (flags & ~(ALIGNED | NON_PRIVATE_POINTER))) return null;
        if(flags & ALIGNED)
        {
            if(at === w.length) return null;
            operands.push([ALIGNED, w[at++]]);
        }
        else operands.push([0]);
    }
    while(operands.length && operands[operands.length - 1][0] === 0) operands.pop();
    return w.slice(0, first).concat(operands.flat());
}

/**
 * Use ordinary shader execution for API-ordered operations and relaxed
 * storage atomics. Venus runs all shader invocations on one GPU queue,
 * so WebGPU storage atomics cover the QueueFamily and Device scopes here.
 */
export function lower_parallel_memory_model(bytes, device_scope, fragment_atomics)
{
    if(spirv_memory_model(bytes) !== VULKAN_MEMORY_MODEL) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const code = Array.from({ length: 5 }, (_, i) => view.getUint32(i * 4, true));
    const word_types = new Set(), storage_types = new Map(), storage_pointers = new Map(), constants = new Map();
    let logical = false, atomic_stages = true, device_constant, declaration_at = -1;
    const added_constants = [];
    for(let at = 20; at < view.byteLength;)
    {
        const header = view.getUint32(at, true), count = header >>> 16, op = header & 0xffff;
        let w = Array.from({ length: count - 1 }, (_, i) => view.getUint32(at + (i + 1) * 4, true));
        at += count * 4;
        if(op === OP.TYPE_INT && w[1] === 32) word_types.add(w[0]);
        if(op === OP.TYPE_POINTER && w[1] === STORAGE_BUFFER && word_types.has(w[2])) storage_types.set(w[0], w[2]);
        if([OP.VARIABLE, OP.ACCESS_CHAIN, OP.IN_BOUNDS_ACCESS_CHAIN].includes(op) && storage_types.has(w[0]))
            storage_pointers.set(w[1], storage_types.get(w[0]));
        if(op === OP.CONSTANT && w.length === 3 && word_types.has(w[0]))
        {
            constants.set(w[1], { type: w[0], value: w[2] });
            if(w[2] === SCOPE_DEVICE) device_constant = w[1];
        }
        if(op === OP.ENTRY_POINT && w[0] !== 5 && (w[0] !== 4 || !fragment_atomics)) atomic_stages = false;
        if(op === OP.FUNCTION && declaration_at < 0) declaration_at = code.length;
        if(op >= 227 && op <= 242)
        {
            const store = op === OP.ATOMIC_STORE, scope_index = store ? 1 : 3;
            const compare = op === OP.ATOMIC_COMPARE_EXCHANGE;
            const type = storage_pointers.get(w[store ? 0 : 2]);
            const scope = constants.get(w[scope_index]);
            if(!RELAXED_STORAGE_ATOMICS.has(op) || !logical || !atomic_stages ||
                w.length !== (store ? 4 : op === OP.ATOMIC_LOAD ? 5 : compare ? 8 : 6) || !type || (!store && type !== w[0]) ||
                constants.get(w[scope_index + 1])?.value !== 0 ||
                compare && constants.get(w[scope_index + 2])?.value !== 0 ||
                !(scope?.value === SCOPE_QUEUE_FAMILY || scope?.value === SCOPE_DEVICE && device_scope)) return null;
            // GLSL450 SPIR-V has no QueueFamily scope. WebGPU maps this
            // operation back to its storage atomic on the same queue.
            if(scope.value === SCOPE_QUEUE_FAMILY)
            {
                if(device_constant === undefined)
                {
                    device_constant = code[3]++;
                    added_constants.push(4 << 16 | OP.CONSTANT, scope.type, device_constant, SCOPE_DEVICE);
                }
                w[scope_index] = device_constant;
            }
        }
        // The remaining atomics and memory instructions need additional
        // scope, ordering, image or pointer validation.
        if(op >= 400 || op === OP.CONTROL_BARRIER || op === OP.MEMORY_BARRIER ||
            op >= 305 && op <= 316 || op >= 318 && op <= 320 ||
            op === 329 || op === 259 || op === 260) return null;
        if(op === OP.CAPABILITY && (w[0] === 5345 || w[0] === 5346)) continue;
        if(op === OP.EXTENSION && spirv_string(w) === "SPV_KHR_vulkan_memory_model") continue;
        if(op === OP.MEMORY_MODEL)
        {
            logical = w[0] === LOGICAL;
            w[1] = GLSL_MEMORY_MODEL;
        }
        if(op === OP.LOAD || op === OP.STORE || op === OP.COPY_MEMORY || op === OP.COPY_MEMORY_SIZED)
        {
            const first = op === OP.LOAD || op === OP.COPY_MEMORY_SIZED ? 3 : 2;
            w = ordinary_memory_operands(w, first, op === OP.COPY_MEMORY || op === OP.COPY_MEMORY_SIZED ? 2 : 1);
            if(!w) return null;
        }
        if(op >= 87 && op <= 99)
        {
            const first = op === 99 ? 3 : [89, 90, 93, 94, 96, 97].includes(op) ? 5 : 4;
            if(w.length > first && (w[first] & IMAGE_MEMORY_FLAGS)) return null;
        }
        code.push((w.length + 1) << 16 | op, ...w);
    }
    if(added_constants.length) code.splice(declaration_at, 0, ...added_constants);
    return new Uint8Array(Uint32Array.from(code).buffer);
}

function loop_budget(instructions, labels, owners, constants, uints)
{
    const loops = [], edges = [], definitions = new Map();
    for(const [at, [op, args]] of instructions.entries())
    {
        if(op === OP.LOOP_MERGE) loops.push(at);
        if([OP.PHI, OP.ULESS_THAN, OP.IADD, OP.SELECT].includes(op))
        {
            check(!definitions.has(args[1]), "duplicate control-flow value");
            definitions.set(args[1], at);
        }
        if(op !== OP.BRANCH && op !== OP.BRANCH_CONDITIONAL && op !== OP.SELECTION_MERGE) continue;
        const targets = op === OP.BRANCH_CONDITIONAL ? args.slice(1, 3) : args.slice(0, 1);
        check(targets.length === (op === OP.BRANCH_CONDITIONAL ? 2 : 1) &&
            targets.every(label => labels.has(label)), "invalid control flow target");
        for(const target of targets) edges.push({ at, op, target });
    }
    if(!loops.length)
    {
        check(edges.every(({ at, target }) => labels.get(target) > at), "control flow must branch forward");
        return 0;
    }
    const bounded = (condition, detail) => check(condition, "unverified bounded loop: " + detail);
    bounded(loops.length === 1, "expected a single counted loop");
    const [loop] = loops, header = owners[loop], header_at = labels.get(header);
    const [, merge_args] = instructions[loop];
    const [merge, latch, control] = merge_args, merge_at = labels.get(merge), latch_at = labels.get(latch);
    const [branch, condition_args] = instructions[loop + 1] || [];
    const [condition, body, exit] = condition_args || [];
    bounded(merge_args.length === 3 && control === 0 && branch === OP.BRANCH_CONDITIONAL &&
        condition_args.length === 3 && exit === merge && header_at < loop && loop < labels.get(body) &&
        labels.get(body) < latch_at && latch_at < merge_at, "invalid header, continuation, or merge");

    const def = (id, opcode) => {
        const at = definitions.get(id);
        const [op, args] = instructions[at] || [];
        bounded(op === opcode, "unexpected counter, limit, or comparison instruction");
        return [at, args];
    };
    const [comparison_at, compare] = def(condition, OP.ULESS_THAN);
    const [,, counter, limit] = compare;
    const [phi_at, phi] = def(counter, OP.PHI);
    bounded(compare.length === 4 && phi.length === 6 && uints.has(phi[0]) &&
        header_at < phi_at && phi_at < comparison_at && comparison_at < loop, "invalid induction value or condition");

    const natural = (initial, preheader, next, continuation) => continuation === latch ?
        { initial, preheader, next } : null;
    const counter_sources = natural(...phi.slice(2)) || natural(...phi.slice(4), ...phi.slice(2, 4));
    bounded(counter_sources && constants.get(counter_sources.initial) === 0 &&
        labels.get(counter_sources.preheader) < header_at, "expected a counter initialized to zero outside the loop");
    const [increment_at, advance] = def(counter_sources.next, OP.IADD);
    bounded(advance.length === 4 && advance[0] === phi[0] && owners[increment_at] === latch &&
        (advance[2] === counter && constants.get(advance[3]) === 1 ||
            advance[3] === counter && constants.get(advance[2]) === 1), "expected a unit increment in the continuation");

    let cap = constants.get(limit);
    if(cap === undefined)
    {
        // A runtime limit is accepted only as min(runtimeValue, knownCap).
        const [select_at, select] = def(limit, OP.SELECT);
        const [check_at, range] = def(select[2], OP.ULESS_THAN);
        bounded(select.length === 5 && range.length === 4 && select[0] === phi[0] &&
            select[3] === range[2] && select[4] === range[3] && check_at < select_at && select_at < header_at,
        "expected an unsigned runtime limit clamped before entering the loop");
        cap = constants.get(select[4]);
    }
    bounded(cap <= MAX_LOOP_ITERATIONS, "limit exceeds " + MAX_LOOP_ITERATIONS);

    let initial_edges = 0, back_edges = 0;
    for(const { at, op, target } of edges)
    {
        const target_at = labels.get(target);
        if(target === header && op === OP.BRANCH)
        {
            const from = owners[at];
            if(from === counter_sources.preheader && at < header_at)
            {
                initial_edges++;
                continue;
            }
            if(from === latch && at > increment_at)
            {
                back_edges++;
                continue;
            }
        }
        bounded(target_at > at && (at >= header_at && at < merge_at ||
            target_at < header_at || target_at >= merge_at), "additional loop entry or back edge");
    }
    bounded(initial_edges === 1 && back_edges === 1, "expected one entry edge and one back edge");
    return cap;
}

/** Specialize and validate the subset before reporting pipeline creation success. */
export function prepare_serial_compute(bytes, entry, specialization, set_count)
{
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    check(view.byteLength % 4 === 0 && view.byteLength >= 20 && view.byteLength <= MAX_WORDS * 4, "shader size");
    const words = Array.from({ length: view.byteLength / 4 }, (_, i) => view.getUint32(i * 4, true));
    check(words[0] === 0x07230203 && words[3] > 0 && words[3] <= MAX_WORDS && words[4] === 0, "invalid SPIR-V header");
    check(set_count >= 0 && set_count < 4, "no bind group available for virtual dispatch dimensions");
    const instructions = [];
    const spec_ids = new Map(), constants = new Map(), composites = new Map(), labels = new Map();
    const owners = [];
    const uints = new Set(), scalars = new Set(), arrays = new Set(), blocks = new Set(), block_pointers = new Set();
    const sets = new Map(), bindings = new Map(), storage_buffers = new Set(), strides = new Set(), zero_offsets = new Set();
    let builtin_size, local_size, local_size_id, mode_entry, entry_id, function_id, owner;
    let control_barriers = 0;
    let memory_model = false;

    for(let at = 5; at < words.length;)
    {
        const count = words[at] >>> 16, op = words[at] & 0xFFFF;
        check(count > 0 && at + count <= words.length, "invalid instruction length");
        const args = words.slice(at + 1, at + count);
        instructions.push([op, args]);
        at += count;
        if(op === OP.DECORATE && args[1] === DECORATION.SPEC_ID)
        {
            check(args.length === 3 && !spec_ids.has(args[0]), "invalid SpecId");
            spec_ids.set(args[0], args[2]);
        }
        if(op === OP.LABEL)
        {
            check(!labels.has(args[0]), "duplicate label");
            labels.set(args[0], instructions.length - 1);
            owner = args[0];
        }
        owners.push(owner);
    }

    const code = words.slice(0, 5);
    const append = (op, args) => code.push((args.length + 1) << 16 | op, ...args);
    const constant = id => {
        check(constants.has(id), "unresolved integer constant " + id);
        return constants.get(id);
    };
    // Both scopes include the entire dispatch issued to this queue family.
    // The ordered invocation replay gives them the same storage ordering.
    const dispatch_scope = id => {
        const scope = constant(id);
        return scope === SCOPE_DEVICE || scope === SCOPE_QUEUE_FAMILY;
    };
    const semantics = (scope, mask, needed, control_barrier = false) => {
        const bits = constant(mask), ordering = bits & 14;
        check((dispatch_scope(scope) || control_barrier && constant(scope) === SCOPE_WORKGROUP) && (bits & ~0x604E) === 0 &&
            (ordering === 0 || ordering === 2 || ordering === 4 || ordering === 8) &&
            (!needed || ordering) && (!bits || (bits & 64) !== 0) &&
            (!(bits & 0x2000) || ordering === 4 || ordering === 8) &&
            (!(bits & 0x4000) || ordering === 2 || ordering === 8), "unsupported scope or memory semantics");
    };

    for(const [op, w] of instructions)
    {
        if(DEBUG.has(op)) continue;
        if(ATOMICS.has(op))
        {
            const store = op === OP.ATOMIC_STORE;
            check(w.length === (store ? 4 : op === OP.ATOMIC_LOAD ? 5 : 6) && (store || uints.has(w[0])), "non-u32 atomic");
            const scope = store ? 1 : 3;
            semantics(w[scope], w[scope + 1], false);
        }
        else switch(op)
        {
            case OP.CAPABILITY:
                check(w.length === 1 && [1, 5345, 5346].includes(w[0]), "unsupported capability " + w[0]);
                break;
            case OP.EXTENSION:
            case OP.EXT_INST_IMPORT:
                check(op === OP.EXTENSION ? spirv_string(w) === "SPV_KHR_vulkan_memory_model" :
                    spirv_string(w.slice(1)) === "GLSL.std.450", "unsupported extension or instruction set");
                break;
            case OP.MEMORY_MODEL:
                check(!memory_model && w.length === 2 && w[0] === 0 && w[1] === 3, "expected Logical Vulkan memory model");
                memory_model = true;
                break;
            case OP.ENTRY_POINT:
                check(entry_id === undefined && w[0] === 5 && spirv_string(w.slice(2)) === entry, "expected one selected compute entry point");
                entry_id = w[1];
                break;
            case OP.EXECUTION_MODE:
            case OP.EXECUTION_MODE_ID:
                check(mode_entry === undefined && w.length === 5 && w[1] === (op === OP.EXECUTION_MODE ? 17 : 38), "unsupported execution mode");
                mode_entry = w[0];
                if(op === OP.EXECUTION_MODE) local_size = w.slice(2);
                else local_size_id = w.slice(2);
                continue;
            case OP.DECORATE: {
                const [id, decoration, value] = w;
                if(decoration === DECORATION.SPEC_ID) continue;
                if(decoration === DECORATION.BUILTIN)
                {
                    check(w.length === 3 && value >= 24 && value <= 29, "unsupported builtin");
                    if(value === 25)
                    {
                        check(builtin_size === undefined, "duplicate WorkgroupSize");
                        builtin_size = id;
                        continue;
                    }
                }
                else if(decoration === DECORATION.DESCRIPTOR_SET) sets.set(id, value);
                else if(decoration === DECORATION.BINDING) bindings.set(id, value);
                else if(decoration === DECORATION.ARRAY_STRIDE)
                {
                    check(w.length === 3 && value === 4, "storage array stride must be four bytes");
                    strides.add(id);
                }
                else check([DECORATION.BLOCK, DECORATION.NON_WRITABLE, DECORATION.NON_READABLE].includes(decoration) && w.length === 2,
                    "unsupported decoration " + decoration);
                break;
            }
            case OP.MEMBER_DECORATE:
                check(w[1] === 0 && ((w[2] === DECORATION.OFFSET && w.length === 4 && w[3] === 0) ||
                    ([DECORATION.NON_WRITABLE, DECORATION.NON_READABLE].includes(w[2]) && w.length === 3)), "unsupported storage member layout");
                if(w[2] === DECORATION.OFFSET) zero_offsets.add(w[0]);
                break;
            case OP.TYPE_INT:
                check(w.length === 3 && w[1] === 32 && w[2] <= 1, "only 32-bit integers supported");
                scalars.add(w[0]);
                if(w[2] === 0) uints.add(w[0]);
                break;
            case OP.TYPE_RUNTIME_ARRAY:
                check(w.length === 2 && uints.has(w[1]) && strides.has(w[0]), "expected an array of u32 with stride four");
                arrays.add(w[0]);
                break;
            case OP.TYPE_STRUCT:
                check(w.length === 2 && arrays.has(w[1]) && zero_offsets.has(w[0]), "expected a block containing one u32 array");
                blocks.add(w[0]);
                break;
            case OP.TYPE_POINTER:
                check(w.length === 3 && ALLOWED_STORAGE.has(w[1]), "unsupported pointer storage class");
                if(w[1] === STORAGE_BUFFER)
                {
                    check(blocks.has(w[2]) || uints.has(w[2]) || arrays.has(w[2]), "unsupported storage buffer pointer");
                    if(blocks.has(w[2])) block_pointers.add(w[0]);
                }
                break;
            case OP.VARIABLE:
                check(w.length >= 3 && ALLOWED_STORAGE.has(w[2]), "unsupported variable storage class");
                if(w[2] === STORAGE_BUFFER)
                {
                    check(w.length === 3 && block_pointers.has(w[0]), "unsupported storage binding type");
                    storage_buffers.add(w[1]);
                }
                break;
            case OP.SPEC_CONSTANT:
            case OP.CONSTANT: {
                check(w.length === 3 && scalars.has(w[0]), "invalid integer constant");
                const spec = spec_ids.get(w[1]);
                const value = op === OP.SPEC_CONSTANT && Object.prototype.hasOwnProperty.call(specialization, spec) ? specialization[spec] : w[2];
                constants.set(w[1], value);
                append(OP.CONSTANT, [w[0], w[1], value]);
                continue;
            }
            case OP.SPEC_CONSTANT_COMPOSITE:
            case OP.CONSTANT_COMPOSITE:
                composites.set(w[1], w.slice(2));
                append(OP.CONSTANT_COMPOSITE, w);
                continue;
            case OP.SPEC_CONSTANT_OP: {
                check(w.length === 5 && scalars.has(w[0]) && [OP.IADD, OP.ISUB, OP.IMUL].includes(w[2]), "unsupported specialization operation");
                const left = constant(w[3]), right = constant(w[4]);
                const value = (w[2] === OP.IADD ? left + right : w[2] === OP.ISUB ? left - right : Math.imul(left, right)) >>> 0;
                constants.set(w[1], value);
                append(OP.CONSTANT, [w[0], w[1], value]);
                continue;
            }
            case OP.LOAD:
            case OP.STORE: {
                const operands = op === OP.LOAD ? 3 : 2;
                const pointer_semantics = op === OP.LOAD ? 0x30 : 0x28;
                check(w.length === operands || (w.length === operands + 1 && w[operands] === 0x20) ||
                    (w.length === operands + 2 && w[operands] === pointer_semantics && dispatch_scope(w[operands + 1])),
                    "unsupported pointer memory access semantics");
                append(op, w.slice(0, operands));
                continue;
            }
            case OP.CONTROL_BARRIER:
                check(w.length === 3 && constant(w[0]) === SCOPE_WORKGROUP, "expected a Workgroup execution-scope control barrier");
                semantics(w[1], w[2], true, true);
                control_barriers++;
                continue;
            case OP.MEMORY_BARRIER:
                check(w.length === 2, "invalid memory barrier");
                semantics(w[0], w[1], true);
                continue;
            case OP.FUNCTION:
                check(function_id === undefined && w.length === 4, "expected one function");
                function_id = w[1];
                break;
            case OP.LOOP_MERGE:
            case OP.SELECTION_MERGE:
            case OP.BRANCH:
            case OP.BRANCH_CONDITIONAL:
                break;
            default:
                check(SIMPLE.has(op), "unsupported instruction " + op);
                break;
        }
        append(op, w);
    }
    check(memory_model && function_id === entry_id && entry_id === mode_entry && entry_id > 0, "missing Vulkan compute entry point");
    const dimensions = builtin_size !== undefined ? composites.get(builtin_size)?.map(constant) :
        local_size_id ? local_size_id.map(constant) : local_size;
    check(dimensions?.length === 3 && dimensions.every(size => size > 0) && dimensions.reduce((a, b) => a * b) <= 256,
        "virtual workgroup size exceeds 256 invocations");
    check(!control_barriers || dimensions.every(size => size === 1),
        "Workgroup control barriers require a single invocation per virtual workgroup");
    const loop_iterations = loop_budget(instructions, labels, owners, constants, uints);
    const locations = new Set();
    for(const id of storage_buffers)
    {
        const set = sets.get(id), binding = bindings.get(id);
        check(set < set_count && binding < 128, "storage binding outside pipeline layout");
        const location = set * 128 + binding;
        check(!locations.has(location), "duplicate storage binding");
        locations.add(location);
    }
    // The execution mode belongs immediately after the entry point, before the annotations and types.
    let at = 5;
    while((code[at] & 0xFFFF) !== OP.ENTRY_POINT) at += code[at] >>> 16;
    code.splice(at + (code[at] >>> 16), 0, 6 << 16 | OP.EXECUTION_MODE, entry_id, 17, ...dimensions);
    return { code, workgroup: dimensions, max_invocations: Math.min(32768, Math.floor(4000000 / (instructions.length * (1 + loop_iterations)))) };
}
