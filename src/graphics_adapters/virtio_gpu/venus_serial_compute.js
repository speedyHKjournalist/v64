// The experimental Vulkan memory model uses native execution for API-ordered
// memory and relaxed storage atomics. The serial branch runs bounded compute
// with storage synchronization in one physical workgroup.

const OP = {
    NAME: 5, EXTENSION: 10, EXT_INST_IMPORT: 11, MEMORY_MODEL: 14, ENTRY_POINT: 15, EXECUTION_MODE: 16, CAPABILITY: 17,
    TYPE_VOID: 19, TYPE_BOOL: 20, TYPE_INT: 21, TYPE_FLOAT: 22, TYPE_VECTOR: 23, TYPE_IMAGE: 25,
    TYPE_ARRAY: 28, TYPE_RUNTIME_ARRAY: 29, TYPE_STRUCT: 30, TYPE_POINTER: 32, TYPE_FUNCTION: 33,
    CONSTANT: 43, CONSTANT_COMPOSITE: 44, SPEC_CONSTANT: 50, SPEC_CONSTANT_COMPOSITE: 51, SPEC_CONSTANT_OP: 52,
    FUNCTION: 54, FUNCTION_PARAMETER: 55, FUNCTION_END: 56, FUNCTION_CALL: 57, VARIABLE: 59, IMAGE_TEXEL_POINTER: 60,
    LOAD: 61, STORE: 62, COPY_MEMORY: 63, COPY_MEMORY_SIZED: 64, ACCESS_CHAIN: 65, IN_BOUNDS_ACCESS_CHAIN: 66,
    DECORATE: 71, MEMBER_DECORATE: 72, COMPOSITE_CONSTRUCT: 80, COMPOSITE_EXTRACT: 81, IMAGE_READ: 98, IMAGE_WRITE: 99,
    IADD: 128, ISUB: 130, IMUL: 132, SELECT: 169, I_EQUAL: 170, I_NOT_EQUAL: 171, UGREATER_THAN: 172, SGREATER_THAN: 173,
    UGREATER_THAN_EQUAL: 174, SGREATER_THAN_EQUAL: 175, ULESS_THAN: 176, SLESS_THAN: 177,
    ULESS_THAN_EQUAL: 178, SLESS_THAN_EQUAL: 179, BITWISE_OR: 197, BITWISE_XOR: 198, BITWISE_AND: 199,
    CONTROL_BARRIER: 224, MEMORY_BARRIER: 225, ATOMIC_LOAD: 227, ATOMIC_STORE: 228,
    ATOMIC_EXCHANGE: 229, ATOMIC_COMPARE_EXCHANGE: 230, ATOMIC_INCREMENT: 232, ATOMIC_DECREMENT: 233,
    ATOMIC_IADD: 234, ATOMIC_ISUB: 235, ATOMIC_SMIN: 236, ATOMIC_UMIN: 237, ATOMIC_SMAX: 238, ATOMIC_UMAX: 239,
    ATOMIC_AND: 240, ATOMIC_OR: 241, ATOMIC_XOR: 242,
    PHI: 245, LOOP_MERGE: 246, SELECTION_MERGE: 247, LABEL: 248, BRANCH: 249, BRANCH_CONDITIONAL: 250, SWITCH: 251, RETURN: 253, EXECUTION_MODE_ID: 331,
};
const ATOMICS = new Set([OP.ATOMIC_LOAD, OP.ATOMIC_STORE, OP.ATOMIC_EXCHANGE, OP.ATOMIC_COMPARE_EXCHANGE, OP.ATOMIC_IADD, OP.ATOMIC_ISUB,
    OP.ATOMIC_INCREMENT, OP.ATOMIC_DECREMENT, OP.ATOMIC_SMIN, OP.ATOMIC_UMIN, OP.ATOMIC_SMAX, OP.ATOMIC_UMAX,
    OP.ATOMIC_AND, OP.ATOMIC_OR, OP.ATOMIC_XOR]);
const RELAXED_STORAGE_ATOMICS = new Set([OP.ATOMIC_LOAD, OP.ATOMIC_STORE, OP.ATOMIC_EXCHANGE, OP.ATOMIC_COMPARE_EXCHANGE, OP.ATOMIC_IADD,
    OP.ATOMIC_ISUB, OP.ATOMIC_AND, OP.ATOMIC_OR, OP.ATOMIC_XOR]);
const IMAGE_ATOMIC_ARITHMETIC = new Map([
    [OP.ATOMIC_IADD, OP.IADD], [OP.ATOMIC_ISUB, OP.ISUB],
    [OP.ATOMIC_INCREMENT, OP.IADD], [OP.ATOMIC_DECREMENT, OP.ISUB],
    [OP.ATOMIC_AND, OP.BITWISE_AND], [OP.ATOMIC_OR, OP.BITWISE_OR], [OP.ATOMIC_XOR, OP.BITWISE_XOR],
]);
const IMAGE_ATOMIC_COMPARISON = new Map([
    [OP.ATOMIC_SMIN, OP.SLESS_THAN], [OP.ATOMIC_UMIN, OP.ULESS_THAN],
    [OP.ATOMIC_SMAX, OP.SGREATER_THAN], [OP.ATOMIC_UMAX, OP.UGREATER_THAN],
]);
const SIMPLE = new Set([
    0, 19, 33, 41, 42, 56, OP.ACCESS_CHAIN, OP.IN_BOUNDS_ACCESS_CHAIN, // Nop, Void, Function type, true, false, End, AccessChain
    79, 80, 81, 83, 124, // VectorShuffle, CompositeConstruct, CompositeExtract, CopyObject, Bitcast
    OP.IADD, OP.ISUB, OP.IMUL, 164, 165, 166, 167, 168, OP.SELECT, 170, 171, 172, 173, 174, 175, OP.ULESS_THAN, 177, 178, 179,
    194, 196, 197, 198, 199,
    OP.PHI, OP.LABEL, 253, // Phi, Label, Return
]);
const DEBUG = new Set([2, 3, 4, 5, 6, 7, 8, 317, 330]); // source, names, source locations and ModuleProcessed
const STORAGE_BUFFER = 12, PHYSICAL_STORAGE_BUFFER = 5349;
const IMAGE_STORAGE = 11;
const UNIFORM_CONSTANT = 0;
const IMAGE_FORMAT_R32I = 24, IMAGE_FORMAT_R32UI = 33;
const WORKGROUP_STORAGE = 4;
const ALLOWED_STORAGE = new Set([1, WORKGROUP_STORAGE, 7, STORAGE_BUFFER]); // Input, Workgroup, Function, StorageBuffer
const DECORATION = { SPEC_ID: 1, BLOCK: 2, BUFFER_BLOCK: 3, ARRAY_STRIDE: 6, BUILTIN: 11, NON_WRITABLE: 24, NON_READABLE: 25,
    BINDING: 33, DESCRIPTOR_SET: 34, OFFSET: 35 };
const MAX_WORDS = 4096;
const MAX_LOOP_ITERATIONS = 64;
const MAX_COPY_BYTES = 256;
const LOOP_COMPARISONS = new Map([
    [OP.ULESS_THAN, [false, 1, false]], [OP.SLESS_THAN, [true, 1, false]],
    [OP.ULESS_THAN_EQUAL, [false, 1, true]], [OP.SLESS_THAN_EQUAL, [true, 1, true]],
    [OP.UGREATER_THAN, [false, -1, false]], [OP.SGREATER_THAN, [true, -1, false]],
    [OP.UGREATER_THAN_EQUAL, [false, -1, true]], [OP.SGREATER_THAN_EQUAL, [true, -1, true]],
]);
const SCOPE_DEVICE = 1, SCOPE_WORKGROUP = 2, SCOPE_SUBGROUP = 3, SCOPE_QUEUE_FAMILY = 5;
const LOGICAL = 0, PHYSICAL_STORAGE_BUFFER_64 = 5348;
const ALIGNED = 2, MAKE_POINTER_AVAILABLE = 8, MAKE_POINTER_VISIBLE = 16, NON_PRIVATE_POINTER = 0x20;
const MAKE_TEXEL_AVAILABLE = 0x100, MAKE_TEXEL_VISIBLE = 0x200, NON_PRIVATE_TEXEL = 0x400;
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

// One invocation per replay turn orders graphics storage accesses at each
// Vulkan shader scope from Device through Invocation, as well as QueueFamily.
function replay_scope(scope)
{
    return scope >= SCOPE_DEVICE && scope <= SCOPE_QUEUE_FAMILY;
}

function ordinary_memory_operands(w, first, allowed, constants)
{
    const operands = [];
    let scoped = false;
    for(let at = first; at < w.length;)
    {
        const flags = w[at++];
        const ordered_access = allowed[operands.length];
        if(ordered_access === undefined || (flags & ~(ALIGNED | NON_PRIVATE_POINTER | ordered_access))) return null;
        if(flags & ALIGNED)
        {
            if(at === w.length) return null;
            operands.push([ALIGNED, w[at++]]);
        }
        else operands.push([0]);
        if(flags & ordered_access)
        {
            const scope = constants.get(w[at++])?.value;
            if(!(flags & NON_PRIVATE_POINTER) || !replay_scope(scope)) return null;
            scoped = true;
        }
    }
    while(operands.length && operands[operands.length - 1][0] === 0) operands.pop();
    return { words: w.slice(0, first).concat(operands.flat()), scoped };
}

/**
 * Use ordinary shader execution for API-ordered operations and relaxed
 * storage atomics. Venus runs all shader invocations on one GPU queue,
 * so WebGPU storage atomics cover the QueueFamily and Device scopes here.
 */
export function lower_parallel_memory_model(bytes, device_scope, fragment_atomics)
{
    return lower_memory_model(bytes, device_scope, fragment_atomics, null);
}

// Schedule the release and acquire stages in separate GPU passes. A reverse
// pair needs a fragment pass before the vertex pass for the next primitive.
export function lower_ordered_stage_memory_model(bytes, stage, reverse = false)
{
    if(stage !== 1 && stage !== 16) return null;
    return lower_memory_model(bytes, true, true, stage === 1 ? 0 : 4, (stage === 1) !== reverse);
}

// Interleave vertex and fragment passes per primitive when a stage both
// publishes and consumes. Its invocations still run in parallel, so it is
// safe to relax its atomics only if no invocation can acquire a flag released
// by that same stage. Prove disjoint aligned offsets in a single SSBO.
export function lower_bidirectional_stage_memory_model(bytes, stage)
{
    if(stage !== 1 && stage !== 16 || spirv_memory_model(bytes) !== VULKAN_MEMORY_MODEL) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const constants = new Map(), pointers = new Map(), variables = new Map(), offsets = new Map(), members = new Map();
    const reads = new Set(), writes = new Set();
    let root;
    for(let at = 20; at < view.byteLength;)
    {
        const header = view.getUint32(at, true), count = header >>> 16, op = header & 0xffff;
        const w = Array.from({ length: count - 1 }, (_, i) => view.getUint32(at + (i + 1) * 4, true));
        at += count * 4;
        if(op === OP.CONSTANT && w.length === 3) constants.set(w[1], w[2]);
        if(op === OP.TYPE_POINTER && (w[1] === STORAGE_BUFFER || w[1] === 2)) pointers.set(w[0], w[2]);
        if(op === OP.VARIABLE && pointers.has(w[0])) variables.set(w[1], pointers.get(w[0]));
        if(op === OP.MEMBER_DECORATE && w[2] === DECORATION.OFFSET) offsets.set(w[0] + "/" + w[1], w[3]);
        if((op === OP.ACCESS_CHAIN || op === OP.IN_BOUNDS_ACCESS_CHAIN) && w.length === 4 && variables.has(w[2]))
        {
            const offset = offsets.get(variables.get(w[2]) + "/" + constants.get(w[3]));
            if(offset !== undefined && !(offset % 4)) members.set(w[1], [w[2], offset]);
        }
        if(op === OP.MEMORY_BARRIER) return null;
        if(!ATOMICS.has(op)) continue;
        if(op !== OP.ATOMIC_LOAD && op !== OP.ATOMIC_STORE) return null;
        const store = op === OP.ATOMIC_STORE, member = members.get(w[store ? 0 : 2]);
        if(!member || root !== undefined && root !== member[0]) return null;
        root = member[0];
        (store ? writes : reads).add(member[1]);
    }
    if(!writes.size || !reads.size || [...reads].some(offset => writes.has(offset))) return null;
    return lower_memory_model(bytes, true, true, stage === 1 ? 0 : 4, null);
}

// With one invocation per GPU pass, ordering also holds between two
// invocations of the same stage, including accesses to dynamically chosen words.
export function lower_serial_stage_memory_model(bytes, stage)
{
    if(stage !== 1 && stage !== 16) return null;
    return lower_memory_model(bytes, true, true, stage === 1 ? 0 : 4, null, true);
}

// Replay is also available after resolving physical addresses or storage
// image descriptors. Workgroup memory needs the separate phased path.
export function lower_ordered_compute(bytes)
{
    return lower_memory_model(bytes, true, true, 5, null, true);
}

// This profile exposes one invocation per subgroup. A subgroup control
// barrier has no peers, but Workgroup variables still belong to the real
// workgroup. Preserve their atomic operations in native compute.
export function lower_single_lane_shared(bytes)
{
    return lower_memory_model(bytes, true, false, 5, null, true, SCOPE_SUBGROUP);
}

// A workgroup-wide rendezvous can implement acquire/release when every
// lane reaches it. Restrict the extra barriers to the entry's first block.
export function lower_uniform_shared(bytes, replay_groups = false)
{
    return lower_memory_model(bytes, true, false, 5, null, true, SCOPE_WORKGROUP, replay_groups);
}

function serial_stage_semantics(bits, shared = false)
{
    if(bits === 0) return true;
    const storage = shared ? 0x940 : 0x840;
    if(bits === undefined || (bits & ~(0x600e | storage)) || !(bits & storage)) return false;
    const order = bits & 14;
    return [2, 4, 8].includes(order) && (!(bits & 0x2000) || order !== 2) && (!(bits & 0x4000) || order !== 4);
}

function emit(out, op, ...args)
{
    out.push((args.length + 1) << 16 | op, ...args);
}

// The replay executes one shader invocation at a time. Keep the read and
// write at the atomic instruction so each one observes the preceding access.
// The ordinary SPIR-V image passes will add robust coordinate checks if needed.
class SerialStageImageAtomics
{
    constructor(code)
    {
        this.code = code;
        this.images = new Map();
        this.descriptors = new Map();
        this.globals = new Set();
        this.arrayElements = new Map();
        this.arrayPointers = new Map();
        this.arrayBindings = new Map();
        this.indexed = new Map();
        this.pointers = new Map();
        this.values = new Map();
        this.texels = new Map();
        this.vectors = new Map();
        this.vectorTypes = new Set();
        this.types = new Map();
        this.conditionalStores = new Map();
        this.ones = new Map();
        this.declarations = [];
        this.helpers = [];
        this.boolean = 0;
        this.void = 0;
    }

    id() { return this.code[3]++; }

    observe(op, w, words, signed)
    {
        if(op === OP.TYPE_IMAGE && w[2] <= 2 && w[5] === 0 && w[6] === 2 && words.has(w[1]) &&
            w[7] === (signed.has(w[1]) ? IMAGE_FORMAT_R32I : IMAGE_FORMAT_R32UI)) // single-sampled 1D, 2D or 3D storage image
            this.images.set(w[0], w[1]);
        if(op === OP.TYPE_ARRAY && this.images.has(w[1])) this.arrayElements.set(w[0], w[1]);
        if(op === OP.TYPE_POINTER)
        {
            if(w[1] === UNIFORM_CONSTANT && this.arrayElements.has(w[2]))
                this.arrayPointers.set(w[0], this.arrayElements.get(w[2]));
            if(w[1] === UNIFORM_CONSTANT && this.images.has(w[2])) this.descriptors.set(w[0], w[2]);
            if(w[1] === IMAGE_STORAGE) this.pointers.set(w[0], w[2]);
        }
        if(op === OP.TYPE_VECTOR && words.has(w[1]))
        {
            this.vectors.set(w[1] + "/" + w[2], w[0]);
            this.vectorTypes.add(w[0]);
        }
        if(op === OP.TYPE_FUNCTION) this.types.set(w.slice(1).join(), w[0]);
        if(op === OP.TYPE_BOOL) this.boolean = w[0];
        if(op === OP.TYPE_VOID) this.void = w[0];
        if(op === OP.VARIABLE && this.descriptors.has(w[0])) this.globals.add(w[1]);
        if(op === OP.VARIABLE && this.arrayPointers.has(w[0])) this.arrayBindings.set(w[1], this.arrayPointers.get(w[0]));
        if((op === OP.ACCESS_CHAIN || op === OP.IN_BOUNDS_ACCESS_CHAIN) && w.length === 4 &&
            this.arrayBindings.has(w[2]) && this.arrayBindings.get(w[2]) === this.descriptors.get(w[0]) &&
            words.has(this.values.get(w[3])))
            this.indexed.set(w[1], { type: w[0], root: w[2], index: w[3], indexType: this.values.get(w[3]) });
        if(words.has(w[0]) || this.descriptors.has(w[0]) || this.vectorTypes.has(w[0])) this.values.set(w[1], w[0]);
    }

    pointer(w, constants)
    {
        const image = this.descriptors.get(this.values.get(w[2]));
        const scalar = this.images.get(image);
        const coordinate = this.values.get(w[3]);
        if(w.length !== 5 || !scalar || this.pointers.get(w[0]) !== scalar || !coordinate || constants.get(w[4])?.value !== 0)
            return false;
        const global = this.globals.has(w[2]) ? w[2] : null;
        this.texels.set(w[1], {image, scalar, coordinate, address: w[3], global, indexed: this.indexed.get(w[2])});
        emit(this.code, OP.LOAD, image, w[1], w[2]);
        return true;
    }

    storeIf(global, image, coordinate, vector, indexed)
    {
        const signature = [this.void, coordinate, vector, this.boolean];
        // Pass the already evaluated index into the conditional store. Rebuild
        // its access chain in the helper so the load and write address the same
        // descriptor, without passing a function-local pointer across functions.
        if(indexed) signature.push(indexed.indexType);
        const key = signature.join();
        const target_key = (indexed?.root ?? global) + "/" + key;
        if(this.conditionalStores.has(target_key)) return this.conditionalStores.get(target_key);
        let type = this.types.get(key);
        if(!type)
        {
            type = this.id();
            emit(this.declarations, OP.TYPE_FUNCTION, type, ...signature);
            this.types.set(key, type);
        }
        const fn = this.id(), target = this.id(), address = this.id(), texel = this.id(), condition = this.id();
        const write = this.id(), done = this.id(), out = this.helpers;
        emit(out, OP.FUNCTION, this.void, fn, 0, type);
        for(const [type, id] of [[coordinate, address], [vector, texel], [this.boolean, condition]])
            emit(out, OP.FUNCTION_PARAMETER, type, id);
        const index = indexed && this.id();
        if(indexed) emit(out, OP.FUNCTION_PARAMETER, indexed.indexType, index);
        emit(out, OP.LABEL, this.id());
        emit(out, OP.SELECTION_MERGE, done, 0);
        emit(out, OP.BRANCH_CONDITIONAL, condition, write, done);
        emit(out, OP.LABEL, write);
        if(indexed)
        {
            global = this.id();
            emit(out, OP.ACCESS_CHAIN, indexed.type, global, indexed.root, index);
        }
        emit(out, OP.LOAD, image, target, global);
        emit(out, OP.IMAGE_WRITE, target, address, texel);
        emit(out, OP.BRANCH, done);
        emit(out, OP.LABEL, done);
        emit(out, OP.RETURN);
        emit(out, OP.FUNCTION_END);
        this.conditionalStores.set(target_key, fn);
        return fn;
    }

    atomic(op, w, pointer, texel)
    {
        const {image, scalar, coordinate, address, global, indexed} = texel;
        const key = scalar + "/4";
        let vector = this.vectors.get(key);
        if(!vector)
        {
            vector = this.id();
            emit(this.declarations, OP.TYPE_VECTOR, vector, scalar, 4);
            this.vectors.set(key, vector);
        }
        const store = op === OP.ATOMIC_STORE, old = w[1];
        if(!store)
        {
            const loaded = this.id();
            emit(this.code, OP.IMAGE_READ, vector, loaded, pointer, address);
            emit(this.code, OP.COMPOSITE_EXTRACT, scalar, old, loaded, 0);
        }
        if(op === OP.ATOMIC_LOAD) return;
        const compare = op === OP.ATOMIC_COMPARE_EXCHANGE;
        const arithmetic = IMAGE_ATOMIC_ARITHMETIC.get(op), comparison = IMAGE_ATOMIC_COMPARISON.get(op);
        let value = w[store ? 3 : compare ? 6 : 5], condition;
        if(compare || comparison)
        {
            if(!this.boolean)
            {
                this.boolean = this.id();
                emit(this.declarations, OP.TYPE_BOOL, this.boolean);
            }
            condition = this.id();
            emit(this.code, compare ? OP.I_EQUAL : comparison, this.boolean, condition, old, compare ? w[7] : value);
        }
        if(arithmetic && value === undefined)
        {
            if(!this.ones.has(scalar))
            {
                const one = this.id();
                emit(this.declarations, OP.CONSTANT, scalar, one, 1);
                this.ones.set(scalar, one);
            }
            value = this.ones.get(scalar);
        }
        if(arithmetic || comparison)
        {
            const updated = this.id();
            if(arithmetic) emit(this.code, arithmetic, scalar, updated, old, value);
            else emit(this.code, OP.SELECT, scalar, updated, condition, old, value);
            value = updated;
        }
        const packed = this.id();
        emit(this.code, OP.COMPOSITE_CONSTRUCT, vector, packed, value, value, value, value);
        if(compare) emit(this.code, OP.FUNCTION_CALL, this.void, this.id(), this.storeIf(global, image, coordinate, vector, indexed),
            address, packed, condition, ...(indexed ? [indexed.index] : []));
        else emit(this.code, OP.IMAGE_WRITE, pointer, address, packed);
    }
}

function lower_memory_model(bytes, device_scope, fragment_atomics, ordered_stage, release = false, serial = false, shared_scope = 0, replay_groups = false)
{
    const model = spirv_memory_model(bytes);
    if(model !== VULKAN_MEMORY_MODEL && !(serial && model === GLSL_MEMORY_MODEL)) return null;
    const compute = serial && ordered_stage === 5;
    const shared_types = new Set(), shared_pointers = new Set();
    let shared_barrier = false, workgroup_constant, entry_id, barrier_scope;
    const rendezvous = shared_scope === SCOPE_WORKGROUP;
    let wide_fence = false, external_atomic = false, scoped_atomic = false;
    let entry_block = false;
    const barrier_masks = new Map();
    const physical_types = new Set(), physical_pointers = new Set();
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const code = Array.from({ length: 5 }, (_, i) => view.getUint32(i * 4, true));
    const image_atomics = serial && !shared_scope ? new SerialStageImageAtomics(code) : null;
    const word_types = new Set(), signed_words = new Set(), ssbo_types = new Set(), ssbo_pointers = new Set();
    const storage_types = new Map(), storage_pointers = new Map(), constants = new Map();
    const legacy_blocks = new Set(), legacy_types = new Map(), legacy_pointers = new Set();
    const units = new Map();
    let logical = false, atomic_stages = true, device_constant, relaxed_constant, declaration_at = -1;
    const ordered = ordered_stage !== null;
    const phase_semantics = release ? 0x2044 : 0x4042;
    let image_access = false, image_fence = false, published = false, needs_replay = false;
    let entries = 0, ordered_atomics = 0, ordered_operations = 0, has_loop = false;
    const added_constants = [];
    function barrier_mask(semantics)
    {
        const bits = (semantics.value & 0x940) | 8;
        if(!barrier_masks.has(bits))
        {
            const id = code[3]++;
            emit(added_constants, OP.CONSTANT, semantics.type, id, bits);
            barrier_masks.set(bits, id);
        }
        return barrier_masks.get(bits);
    }
    for(let at = 20; at < view.byteLength;)
    {
        const header = view.getUint32(at, true), count = header >>> 16, op = header & 0xffff;
        let w = Array.from({ length: count - 1 }, (_, i) => view.getUint32(at + (i + 1) * 4, true));
        at += count * 4;
        let after_atomic;
        if(rendezvous)
        {
            if(op === OP.ENTRY_POINT) entry_id = w[1];
            if(op === OP.FUNCTION) entry_block = w[1] === entry_id;
            if(op === OP.FUNCTION_END || op === OP.FUNCTION_CALL || op >= OP.BRANCH && op <= 255) entry_block = false;
        }
        if(op === OP.TYPE_INT && w[1] === 32) word_types.add(w[0]);
        if(serial)
        {
            if(op === OP.TYPE_INT && w[1] === 32 && w[2]) signed_words.add(w[0]);
            if(compute && !shared_scope && op === OP.VARIABLE && w[2] === WORKGROUP_STORAGE) return null;
            if(shared_scope)
            {
                if(op === OP.TYPE_POINTER && w[1] === WORKGROUP_STORAGE) shared_types.add(w[0]);
                if(shared_types.has(w[0]) && [OP.VARIABLE, OP.ACCESS_CHAIN, OP.IN_BOUNDS_ACCESS_CHAIN].includes(op))
                    shared_pointers.add(w[1]);
                if(op === OP.IMAGE_TEXEL_POINTER && storage_types.has(w[0]))
                    storage_pointers.set(w[1], storage_types.get(w[0]));
                if(op === OP.CONTROL_BARRIER)
                {
                    const semantics = constants.get(w[2]), memory_scope = constants.get(w[1])?.value;
                    if(w.length !== 3 || constants.get(w[0])?.value !== shared_scope || !semantics ||
                        !(memory_scope === shared_scope || memory_scope === 4 && !semantics.value)) return null;
                    if(rendezvous)
                    {
                        if(!entry_block || !serial_stage_semantics(semantics.value, true)) return null;
                        barrier_scope = w[0];
                        // A control-only barrier may have Invocation memory scope.
                        // Preserve its rendezvous even with separate memory fences.
                        const mask = semantics.value ? semantics : { type: semantics.type, value: 0x108 };
                        emit(code, op, barrier_scope, barrier_scope, barrier_mask(mask));
                    }
                    ordered_operations++;
                    shared_barrier = true;
                    continue;
                }
            }
            if(op === OP.TYPE_POINTER && w[1] === PHYSICAL_STORAGE_BUFFER) physical_types.add(w[0]);
            if(physical_types.has(w[0]) && [OP.ACCESS_CHAIN, OP.IN_BOUNDS_ACCESS_CHAIN, OP.LOAD].includes(op))
                physical_pointers.add(w[1]);
            if(op === OP.TYPE_POINTER && (w[1] === STORAGE_BUFFER || w[1] === PHYSICAL_STORAGE_BUFFER)) ssbo_types.add(w[0]);
            if([OP.VARIABLE, OP.ACCESS_CHAIN, OP.IN_BOUNDS_ACCESS_CHAIN].includes(op) && ssbo_types.has(w[0])) ssbo_pointers.add(w[1]);
            image_atomics?.observe(op, w, word_types, signed_words);
            if(image_atomics && op === OP.IMAGE_TEXEL_POINTER)
            {
                if(!image_atomics.pointer(w, constants)) return null;
                continue;
            }
        }
        if(op === OP.TYPE_POINTER && (w[1] === STORAGE_BUFFER || physical_types.has(w[0]) || shared_types.has(w[0]) || shared_scope && w[1] === IMAGE_STORAGE) && word_types.has(w[2])) storage_types.set(w[0], w[2]);
        if([OP.VARIABLE, OP.ACCESS_CHAIN, OP.IN_BOUNDS_ACCESS_CHAIN].includes(op) && storage_types.has(w[0]))
            storage_pointers.set(w[1], storage_types.get(w[0]));
        if(ordered)
        {
            if(op === OP.DECORATE && w[1] === DECORATION.BUFFER_BLOCK) legacy_blocks.add(w[0]);
            if(op === OP.TYPE_POINTER && w[1] === 2) legacy_types.set(w[0], w[2]); // Uniform
            if(op === OP.VARIABLE && legacy_blocks.has(legacy_types.get(w[0]))) legacy_pointers.add(w[1]);
            if((op === OP.ACCESS_CHAIN || op === OP.IN_BOUNDS_ACCESS_CHAIN) && legacy_pointers.has(w[2]))
            {
                legacy_pointers.add(w[1]);
                const type = legacy_types.get(w[0]);
                if(word_types.has(type)) storage_pointers.set(w[1], type);
            }
        }
        if(op === OP.CONSTANT && w.length === 3 && word_types.has(w[0]))
        {
            constants.set(w[1], { type: w[0], value: w[2] });
            if(w[2] === 1) units.set(w[0], w[1]);
            if(shared_scope && w[2] === SCOPE_WORKGROUP) workgroup_constant = w[1];
            if(w[2] === SCOPE_DEVICE) device_constant = w[1];
            if(w[2] === 0) relaxed_constant = w[1];
        }
        if(op === OP.ENTRY_POINT)
        {
            entries++;
            if(ordered)
            {
                if(w[0] !== ordered_stage) return null;
            }
            else if(w[0] !== 5 && (w[0] !== 4 || !fragment_atomics)) atomic_stages = false;
        }
        if(op === OP.FUNCTION && declaration_at < 0) declaration_at = code.length;
        // An acquire before all image accesses, or a release after all
        // of them, is provided by WebGPU's command usage scopes. Keep
        // intra-dispatch communication and loops on the replay path.
        if(!ordered && device_scope)
        {
            if(op === OP.FUNCTION_CALL || op === OP.LOOP_MERGE || op >= 227 && op <= 242) needs_replay = true;
            if(op >= 87 && op <= 99)
            {
                if(published) return null;
                image_access = true;
            }
            if(op === OP.MEMORY_BARRIER)
            {
                const semantics = constants.get(w[1])?.value;
                if(w.length !== 2 || constants.get(w[0])?.value !== SCOPE_DEVICE ||
                    !(semantics === 0x4808 && !image_access || semantics === 0x2808 && image_access)) return null;
                published = semantics === 0x2808;
                image_fence = true;
                continue;
            }
        }
        if(ordered && op === OP.MEMORY_BARRIER)
        {
            const bits = constants.get(w[1])?.value;
            const scope = constants.get(w[0])?.value;
            if(shared_scope && scope !== shared_scope)
            {
                // A fence paired exclusively with Workgroup atomics has
                // no synchronizing partner outside this workgroup. Check
                // the entire module, including atomics after the fence.
                if(!rendezvous || !barrier_scope || !(bits & 0x100) ||
                    (scope !== SCOPE_DEVICE && scope !== SCOPE_QUEUE_FAMILY)) return null;
                wide_fence = true;
            }
            if(w.length !== 2 || !(serial ? replay_scope(scope) : scope === SCOPE_DEVICE) ||
                (serial ? !bits || !serial_stage_semantics(bits, shared_scope) : bits !== phase_semantics)) return null;
            if(rendezvous)
            {
                if(!entry_block) return null;
                emit(code, OP.CONTROL_BARRIER, barrier_scope ?? w[0], barrier_scope ?? w[0], barrier_mask(constants.get(w[1])));
            }
            ordered_operations++;
            continue;
        }
        if(op >= 227 && op <= 242)
        {
            const store = op === OP.ATOMIC_STORE, scope_index = store ? 1 : 3;
            const compare = op === OP.ATOMIC_COMPARE_EXCHANGE;
            const pointer = w[store ? 0 : 2], image = image_atomics?.texels.get(pointer);
            const type = image?.scalar ?? storage_pointers.get(pointer);
            const scope = constants.get(w[scope_index]);
            const semantics = constants.get(w[scope_index + 1]);
            // A storage atomic can have wider scope than the shared data it
            // publishes. Keep its queue-wide atomicity and synchronize only
            // the Workgroup memory class at the local rendezvous.
            const wide_scope = rendezvous && (scope?.value === SCOPE_DEVICE || scope?.value === SCOPE_QUEUE_FAMILY);
            const wide_guard = wide_scope && !shared_pointers.has(pointer) &&
                (replay_groups || (semantics?.value & 0x940) === 0x100) && !compare;
            // Conversely, only invocations of this workgroup can address
            // a shared guard. Keep the payload classes in the barrier mask.
            const local_guard = wide_scope && shared_pointers.has(pointer);
            if(rendezvous && !shared_pointers.has(pointer)) external_atomic = true;
            if(shared_scope && scope?.value !== shared_scope && !wide_guard && !local_guard) return null;
            if(shared_scope && scope?.value === shared_scope)
            {
                scoped_atomic = true;
                if(rendezvous) barrier_scope = barrier_scope ?? w[scope_index];
            }
            const extremum = op >= OP.ATOMIC_SMIN && op <= OP.ATOMIC_UMAX;
            // Volatile alone does not add acquire/release ordering.
            // Keep each operation as an observable WGSL storage atomic.
            const volatile_atomic = semantics?.value === 0x8000 && !ordered;
            const step = (serial || volatile_atomic) && (op === OP.ATOMIC_INCREMENT || op === OP.ATOMIC_DECREMENT);
            if(!(RELAXED_STORAGE_ATOMICS.has(op) || step || serial && extremum &&
                (image || signed_words.has(type) === (op === OP.ATOMIC_SMIN || op === OP.ATOMIC_SMAX))) || !logical || !atomic_stages ||
                w.length !== (store ? 4 : op === OP.ATOMIC_LOAD || step ? 5 : compare ? 8 : 6) || !type || (!store && type !== w[0]) ||
                !semantics || !ordered && !volatile_atomic && semantics.value !== 0 ||
                compare && !serial && constants.get(w[scope_index + 2])?.value !== (volatile_atomic ? 0x8000 : 0) ||
                !(serial ? replay_scope(scope?.value) : scope?.value === SCOPE_QUEUE_FAMILY || scope?.value === SCOPE_DEVICE && device_scope)) return null;
            if(ordered)
            {
                const read_modify_write = !store && op !== OP.ATOMIC_LOAD && !compare;
                const publishes = release ?? store;
                const expected = publishes ? 0x2044 : 0x4042;
                if(!serial && scope.value !== SCOPE_DEVICE) return null;
                if(serial)
                {
                    const order = semantics.value & 14;
                    if(!serial_stage_semantics(semantics.value, shared_scope) || store && order && order !== 4 ||
                        op === OP.ATOMIC_LOAD && order && order !== 2) return null;
                    if(compare)
                    {
                        const failure = constants.get(w[scope_index + 2])?.value;
                        if(!serial_stage_semantics(failure, shared_scope) || failure !== 0 &&
                            ((failure & 14) !== 2 || order !== 2 && order !== 8)) return null;
                    }
                }
                else if(op !== (publishes ? OP.ATOMIC_STORE : OP.ATOMIC_LOAD) && !read_modify_write ||
                    semantics.value !== 0 && semantics.value !== expected) return null;
                ordered_atomics++;
                if(semantics.value) ordered_operations++;
                // A serial turn has exclusive access to the physical bank.
                // Preserve the exact address and perform aligned scalar I/O.
                if(!shared_scope && physical_pointers.has(pointer) && (store || op === OP.ATOMIC_LOAD))
                {
                    if(store) emit(code, OP.STORE, pointer, w[3], ALIGNED, 4);
                    else emit(code, OP.LOAD, w[0], w[1], pointer, ALIGNED, 4);
                    continue;
                }
                if(image)
                {
                    // The conditional-store helper needs the binding's access
                    // mode, which SPIR-V records on the image variable.
                    if(compare && image.global === null && !image.indexed) return null;
                    image_atomics.atomic(op, w, pointer, image);
                    continue;
                }
                if(relaxed_constant === undefined)
                {
                    relaxed_constant = code[3]++;
                    added_constants.push(4 << 16 | OP.CONSTANT, semantics.type, relaxed_constant, 0);
                }
                if(rendezvous && semantics.value)
                {
                    if(!entry_block || !barrier_scope || compare || step) return null;
                    const mask = barrier_mask(semantics);
                    if(semantics.value & (4 | 8)) emit(code, OP.CONTROL_BARRIER, barrier_scope, barrier_scope, mask);
                    if(semantics.value & (2 | 8)) after_atomic = mask;
                }
                w[scope_index + 1] = relaxed_constant;
                if(compare) w[scope_index + 2] = relaxed_constant;
            }
            if(volatile_atomic)
            {
                if(relaxed_constant === undefined)
                {
                    relaxed_constant = code[3]++;
                    emit(added_constants, OP.CONSTANT, semantics.type, relaxed_constant, 0);
                }
                w[scope_index + 1] = relaxed_constant;
                if(compare) w[scope_index + 2] = relaxed_constant;
            }
            // GLSL450 SPIR-V has no QueueFamily scope. WebGPU maps this
            // operation back to its storage atomic on the same queue.
            if(shared_scope && !wide_guard)
            {
                if(workgroup_constant === undefined)
                {
                    workgroup_constant = code[3]++;
                    emit(added_constants, OP.CONSTANT, scope.type, workgroup_constant, SCOPE_WORKGROUP);
                }
                w[scope_index] = workgroup_constant;
            }
            else if(scope.value === SCOPE_QUEUE_FAMILY || serial && scope.value !== SCOPE_DEVICE)
            {
                if(device_constant === undefined)
                {
                    device_constant = code[3]++;
                    added_constants.push(4 << 16 | OP.CONSTANT, scope.type, device_constant, SCOPE_DEVICE);
                }
                w[scope_index] = device_constant;
            }
            if(step)
            {
                // WGSL provides atomicAdd/Sub. Preserve the SPIR-V result
                // type and the old value returned by Increment/Decrement.
                if(!units.has(type))
                {
                    const one = code[3]++;
                    units.set(type, one);
                    emit(added_constants, OP.CONSTANT, type, one, 1);
                }
                emit(code, op === OP.ATOMIC_INCREMENT ? OP.ATOMIC_IADD : OP.ATOMIC_ISUB, ...w, units.get(type));
                continue;
            }
        }
        // The remaining atomics and memory instructions need additional
        // scope, ordering, image or pointer validation.
        if(op === OP.LOOP_MERGE) has_loop = true;
        if(op >= 400 || op === OP.CONTROL_BARRIER || op === OP.MEMORY_BARRIER || ordered && !serial && op === OP.LOOP_MERGE ||
            op >= 305 && op <= 316 || op >= 318 && op <= 320 ||
            op === 329 || op === 259 || op === 260) return null;
        if(op === OP.CAPABILITY && (w[0] === 5345 || w[0] === 5346)) continue;
        if(op === OP.EXTENSION && spirv_string(w) === "SPV_KHR_vulkan_memory_model") continue;
        if(op === OP.MEMORY_MODEL)
        {
            logical = w[0] === LOGICAL || serial && w[0] === PHYSICAL_STORAGE_BUFFER_64;
            w[1] = GLSL_MEMORY_MODEL;
        }
        if(op === OP.LOAD || op === OP.STORE || op === OP.COPY_MEMORY || op === OP.COPY_MEMORY_SIZED)
        {
            const first = op === OP.LOAD || op === OP.COPY_MEMORY_SIZED ? 3 : 2;
            if(w.length > first)
            {
                const storage = id => serial && (ssbo_pointers.has(id) || legacy_pointers.has(id) || physical_pointers.has(id) || shared_pointers.has(id));
                const load = id => storage(id) ? MAKE_POINTER_VISIBLE : 0;
                const store = id => storage(id) ? MAKE_POINTER_AVAILABLE : 0;
                // CopyMemory carries target and source memory operands independently.
                const allowed = op === OP.LOAD ? [load(w[2])] : op === OP.STORE ? [store(w[0])] :
                    [store(w[0]), load(w[1])];
                const operands = ordinary_memory_operands(w, first, allowed, constants);
                if(!operands) return null;
                if(operands.scoped) ordered_operations++;
                w = operands.words;
            }
        }
        if(op >= 87 && op <= 99)
        {
            const first = op === 99 ? 3 : [89, 90, 93, 94, 96, 97].includes(op) ? 5 : 4;
            if(w.length > first && (w[first] & IMAGE_MEMORY_FLAGS))
            {
                // These simple storage texel operands are ordered by the
                // replay shader's texture barrier, or a pass boundary.
                const access = op === 98 ? MAKE_TEXEL_VISIBLE : op === 99 ? MAKE_TEXEL_AVAILABLE : 0;
                const flags = w[first];
                // Sample has one operand before the scope. SignExtend,
                // ZeroExtend and Nontemporal carry no trailing operands.
                const ordinary = flags & (0x40 | 0x3000 | 0x4000);
                const after_sample = first + 1 + Number(!!(ordinary & 0x40));
                if(!serial || !access || !(flags & NON_PRIVATE_TEXEL) || (ordinary & 0x3000) === 0x3000 ||
                    flags & ~(NON_PRIVATE_TEXEL | access | ordinary) || w.length !== after_sample + Number(!!(flags & access)) ||
                    flags & access && !replay_scope(constants.get(w[after_sample])?.value))
                    return null;
                if(flags & access) ordered_operations++;
                w = ordinary ? w.slice(0, first).concat(ordinary, w.slice(first + 1, after_sample)) : w.slice(0, first);
            }
        }
        emit(code, op, ...w);
        if(after_atomic) emit(code, OP.CONTROL_BARRIER, barrier_scope, barrier_scope, after_atomic);
    }
    // External atomics paired with a wide fence require a storage barrier
    // between virtual groups, in addition to barriers within each group.
    if(wide_fence && !ordered_atomics || replay_groups !== (wide_fence && external_atomic)) return null;
    // Storage-only publication needs no pre-existing control barrier.
    // Subgroups have one lane and workgroup ordering adds its own barriers.
    if(shared_scope && !shared_barrier && !scoped_atomic) return null;
    if(compute && (!shared_scope && !ordered_atomics || has_loop)) return null;
    if(image_fence && (!image_access || needs_replay || !atomic_stages || !logical || entries !== 1)) return null;
    if(ordered && (!logical || entries !== 1 || !serial && !ordered_atomics || !ordered_operations)) return null;
    if(serial && has_loop && !bounded_stage_loops(code, declaration_at, constants, word_types, signed_words)) return null;
    if(image_atomics?.pointers.size)
    {
        const unused = [];
        for(let at = 5; at < declaration_at;)
        {
            const count = code[at] >>> 16, op = code[at] & 0xffff;
            if((op === OP.TYPE_POINTER || op === OP.DECORATE || op === OP.NAME) && image_atomics.pointers.has(code[at + 1]))
                unused.push([at, count]); // Image pointer declaration or its annotation/name
            at += count;
        }
        for(const [at, count] of unused.reverse())
        {
            code.splice(at, count);
            declaration_at -= count;
        }
        added_constants.push(...image_atomics.declarations);
        code.push(...image_atomics.helpers);
    }
    if(added_constants.length) code.splice(declaration_at, 0, ...added_constants);
    return new Uint8Array(Uint32Array.from(code).buffer);
}

// Replaying an invocation to completion cannot service a spin wait on another
// invocation. Accept loops only when their back edge has a proven finite bound.
function bounded_stage_loops(code, start, typed_constants, words, signed)
{
    if(start < 0) return false;
    const constants = new Map([...typed_constants].map(([id, c]) => [id, c.value]));
    const uints = new Set([...words].filter(type => !signed.has(type)));
    const selectors = new Set(constants.keys());
    let instructions = [], labels = new Map(), owners = [], label, loop = false;
    for(let i = start; i < code.length;)
    {
        const header = code[i], op = header & 0xffff, end = i + (header >>> 16);
        const args = code.slice(i + 1, end);
        i = end;
        if(op === OP.LABEL) { label = args[0]; labels.set(label, instructions.length); }
        instructions.push([op, args]);
        owners.push(label);
        if(op === OP.LOOP_MERGE) loop = true;
        // The edge decoder consumes one literal word per switch case. Only
        // admit selectors whose 32-bit integer result type is known here.
        if([OP.PHI, OP.LOAD, OP.IADD, OP.ISUB, OP.SELECT, OP.FUNCTION_PARAMETER, OP.COMPOSITE_EXTRACT].includes(op) &&
            words.has(args[0])) selectors.add(args[1]);
        if(op === 56) // OpFunctionEnd
        {
            if(loop)
            {
                if(instructions.some(([op, args]) => op === OP.SWITCH && !selectors.has(args[0]))) return false;
                try { loop_budget(instructions, labels, owners, constants, words, uints, true); }
                catch(e) { return false; }
            }
            instructions = []; labels = new Map(); owners = []; loop = false;
        }
    }
    return true;
}

// OpSwitch has a default label followed by literal/label pairs. Serial
// compute admits only 32-bit selectors. Never treat a literal as an SSA id.
function branch_targets(op, args)
{
    if(op === OP.SWITCH)
    {
        check(args.length >= 2 && args.length % 2 === 0, "invalid switch operands");
        return [...new Set(args.filter((_, index) => index % 2))];
    }
    return op === OP.BRANCH_CONDITIONAL ? args.slice(1, 3) : args.slice(0, 1);
}

function loop_budget(instructions, labels, owners, constants, integers, uints, graphics = false)
{
    const loops = [], edges = [], definitions = new Map();
    for(const [at, [op, args]] of instructions.entries())
    {
        if(op === OP.LOOP_MERGE) loops.push(at);
        if(graphics && op === OP.LOAD || op === OP.PHI || op === OP.IADD || op === OP.ISUB || op === OP.SELECT || LOOP_COMPARISONS.has(op))
        {
            check(!definitions.has(args[1]), "duplicate control-flow value");
            definitions.set(args[1], at);
        }
        if(op !== OP.BRANCH && op !== OP.BRANCH_CONDITIONAL && op !== OP.SWITCH && op !== OP.SELECTION_MERGE) continue;
        const targets = branch_targets(op, args);
        check((op === OP.SWITCH || targets.length === (op === OP.BRANCH_CONDITIONAL ? 2 : 1)) &&
            targets.every(label => labels.has(label)), "invalid control flow target");
        for(const target of targets) edges.push({ at, op, target });
    }
    if(!loops.length)
    {
        check(edges.every(({ at, target }) => labels.get(target) > at), "control flow must branch forward");
        return 0;
    }
    const bounded = (condition, detail) => check(condition, "unverified bounded loop: " + detail);
    const proven_back_edges = new Set();
    function verify_loop(loop)
    {
        const header = owners[loop], header_at = labels.get(header);
        const [, merge_args] = instructions[loop];
        const [merge, latch, control] = merge_args, merge_at = labels.get(merge), latch_at = labels.get(latch);
        let condition_at = loop + 1;
        // glslang may put the comparison in a separate block immediately after
        // the header. The back edge still has to land at the induction phi.
        if(instructions[condition_at]?.[0] === OP.BRANCH)
        {
            const test = instructions[condition_at][1][0];
            bounded(labels.get(test) === condition_at + 1, "invalid loop test block");
            condition_at = labels.get(test) + 1;
            while(condition_at < instructions.length && owners[condition_at] === test &&
                instructions[condition_at][0] !== OP.BRANCH_CONDITIONAL) condition_at++;
            bounded(owners[condition_at] === test, "missing loop test branch");
        }
        const [branch, condition_args] = instructions[condition_at] || [];
        const [condition, yes, no] = condition_args || [];
        const body = yes === merge ? no : yes;
        bounded(merge_args.length === 3 && control === 0 && branch === OP.BRANCH_CONDITIONAL &&
            condition_args.length === 3 && (yes === merge || no === merge) && header_at < loop && loop < labels.get(body) &&
            labels.get(body) < latch_at && latch_at < merge_at, "invalid header, continuation, or merge");

        const def = (id, opcode) => {
            const at = definitions.get(id);
            const [op, args] = instructions[at] || [];
            bounded(op === opcode, "unexpected counter, limit, or comparison instruction");
            return [at, args];
        };
        const comparison_at = definitions.get(condition);
        const [relation, compare] = instructions[comparison_at] || [];
        const rule = LOOP_COMPARISONS.get(relation);
        bounded(rule && compare.length === 4 && comparison_at < condition_at &&
            (owners[comparison_at] === header || owners[comparison_at] === owners[condition_at]), "invalid loop comparison");
        let [signed, direction, inclusive] = rule;
        let [,, counter, limit] = compare;
        const induction = definitions.get(counter);
        if(instructions[induction]?.[0] !== OP.PHI || owners[induction] !== header)
        {
            [counter, limit] = [limit, counter];
            direction = -direction;
        }
        if(yes === merge)
        {
            direction = -direction;
            inclusive = !inclusive;
        }
        const [phi_at, phi] = def(counter, OP.PHI);
        bounded(phi.length === 6 && integers.has(phi[0]) && uints.has(phi[0]) !== signed &&
            owners[phi_at] === header && header_at < phi_at && phi_at < comparison_at, "invalid induction value or condition");

        const natural = (initial, preheader, next, continuation) => continuation === latch ?
            { initial, preheader, next } : null;
        const counter_sources = natural(...phi.slice(2)) || natural(...phi.slice(4), ...phi.slice(2, 4));
        bounded(counter_sources && constants.has(counter_sources.initial) &&
            labels.get(counter_sources.preheader) < header_at, "expected a constant counter initializer outside the loop");
        const increment_at = definitions.get(counter_sources.next);
        const [operation, advance] = instructions[increment_at] || [];
        bounded((operation === OP.IADD || operation === OP.ISUB) && advance.length === 4 &&
            advance[0] === phi[0] && owners[increment_at] === latch, "expected a constant counter update in the continuation");
        const operand = advance[2] === counter ? advance[3] : operation === OP.IADD && advance[3] === counter ? advance[2] : undefined;
        const decode = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff ? (signed ? value | 0 : value) : NaN;
        const stride = decode(constants.get(operand)) * (operation === OP.IADD ? direction : -direction);
        bounded(stride > 0, "expected a nonzero constant step toward the loop limit");

        let limit_value = constants.get(limit);
        // Captured graphics runs the loop in the guest invocation, without
        // compute's host dispatch budget. A strict unit-step comparison with
        // an invariant SSA limit terminates even at either integer extreme.
        const limit_at = definitions.get(limit);
        const runtime = graphics && limit_value === undefined && !inclusive && stride === 1 &&
            limit_at < header_at && instructions[limit_at][1][0] === phi[0];
        if(runtime)
        {
            limit_value = direction > 0 ? signed ? 0x7fffffff : 0xffffffff : signed ? 0x80000000 : 0;
        }
        else if(limit_value === undefined)
        {
            // A runtime limit is accepted only as min(runtimeValue, knownCap).
            const [select_at, select] = def(limit, OP.SELECT);
            const [check_at, range] = def(select[2], OP.ULESS_THAN);
            bounded(!signed && direction > 0 && select.length === 5 && range.length === 4 && select[0] === phi[0] &&
                select[3] === range[2] && select[4] === range[3] && check_at < select_at && select_at < header_at,
                "expected an unsigned runtime limit clamped before entering the loop");
            limit_value = constants.get(select[4]);
        }
        bounded(limit_value !== undefined, "expected a constant loop bound");
        const initial = decode(constants.get(counter_sources.initial));
        const remaining = direction * (decode(limit_value) - initial) + Number(inclusive);
        const cap = Math.max(0, Math.ceil(remaining / stride));
        bounded(runtime || cap <= MAX_LOOP_ITERATIONS, "limit exceeds " + MAX_LOOP_ITERATIONS + " iterations");
        // The continuation executes after the last body iteration as well.
        // Every preceding counter lies between the initial and final values.
        const next = initial + direction * cap * stride;
        bounded(next >= (signed ? -0x80000000 : 0) && next <= (signed ? 0x7fffffff : 0xffffffff),
            "counter can wrap before exiting the loop");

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
                    proven_back_edges.add(at);
                    continue;
                }
            }
            bounded(at >= header_at && at < merge_at || target_at < header_at || target_at >= merge_at, "additional loop entry");
        }
        bounded(initial_edges === 1 && back_edges === 1, "expected one entry edge and one back edge");
        return { header_at, merge_at, cap: runtime ? 0 : cap };
    }
    const ranges = loops.map(verify_loop).sort((a, b) => a.header_at - b.header_at);
    bounded(edges.every(({ at, target }) => labels.get(target) > at || proven_back_edges.has(at)),
        "unverified control flow back edge");
    const nesting = [];
    let peak = 1;
    for(const range of ranges)
    {
        while(nesting.length && range.header_at >= nesting.at(-1).merge_at) nesting.pop();
        const parent = nesting.at(-1);
        bounded(!parent || range.merge_at <= parent.merge_at, "intersecting loop constructs");
        range.visits = (1 + range.cap) * (parent?.visits || 1);
        bounded(range.visits <= 1 + MAX_LOOP_ITERATIONS, "nested loops exceed the invocation budget");
        peak = Math.max(peak, range.visits);
        nesting.push(range);
    }
    return peak - 1;
}

// Values derived solely from constants and read-only workgroup/grid builtins
// can select a different path per virtual workgroup, but never per lane.
function workgroup_uniform_values(instructions)
{
    const values = new Set(), pointers = new Set();
    for(const [op, w] of instructions)
    {
        if(op === OP.DECORATE && w[1] === DECORATION.BUILTIN && [24, 25, 26].includes(w[2])) pointers.add(w[0]);
        if(op >= 41 && op <= 44 || op >= 48 && op <= 52) values.add(w[1]);
        if([OP.ACCESS_CHAIN, OP.IN_BOUNDS_ACCESS_CHAIN].includes(op) && pointers.has(w[2]) && w.slice(3).every(v => values.has(v)))
            pointers.add(w[1]);
        if(op === OP.LOAD && pointers.has(w[2])) values.add(w[1]);
        if(op === 81 && values.has(w[2])) values.add(w[1]); // CompositeExtract with literal indices
        if((op === 83 || op === 124 || op >= OP.IADD && op <= OP.IMUL || op >= 164 && op <= 179 || op >= 194 && op <= 199) &&
            w.slice(2).every(v => values.has(v))) values.add(w[1]);
    }
    return values;
}

/** Find blocks where all physical lanes rendezvous, including acyclic selection merges. */
function uniform_blocks(instructions, labels, uniform_values = null)
{
    const edges = new Map(), merges = new Map(), predecessors = new Map(), uniform_branches = new Set();
    let label;
    for(const [op, w] of instructions)
    {
        if(op === OP.LABEL) label = w[0];
        if(op === OP.SELECTION_MERGE) merges.set(label, w[0]);
        if(op !== OP.BRANCH && op !== OP.BRANCH_CONDITIONAL && op !== OP.SWITCH) continue;
        const targets = branch_targets(op, w);
        if(op !== OP.BRANCH && uniform_values?.has(w[0])) uniform_branches.add(label);
        edges.set(label, targets);
        for(const target of targets)
        {
            if(!predecessors.has(target)) predecessors.set(target, new Set());
            predecessors.get(target).add(label);
        }
    }

    const uniform = new Set([labels.keys().next().value]);
    for(const [start, start_at] of labels)
    {
        const targets = edges.get(start);
        // A switch label may also be reached by falling through an earlier
        // arm. Every incoming edge must be forward and chosen by all lanes.
        const incoming = predecessors.get(start);
        if(incoming && [...incoming].every(from => labels.get(from) < start_at && uniform.has(from) &&
            (edges.get(from).length === 1 || uniform_branches.has(from)))) uniform.add(start);
        if(!uniform.has(start) || !targets) continue;

        const merge = merges.get(start), merge_at = labels.get(merge);
        if(!(merge_at > start_at)) continue;
        const region = new Set([start]);
        const pending = targets.map(target => [target, start_at]);
        let complete = true;
        while(pending.length && complete)
        {
            const [target, from_at] = pending.pop(), target_at = labels.get(target);
            if(target === merge) continue;
            const successors = edges.get(target);
            if(!(target_at > from_at && target_at < merge_at) || !successors)
            {
                complete = false;
                continue;
            }
            if(region.has(target)) continue;
            region.add(target);
            for(const successor of successors) pending.push([successor, target_at]);
        }
        if(complete && predecessors.has(merge) && [...predecessors.get(merge)].every(block => region.has(block)))
            uniform.add(merge);
    }
    return uniform;
}

function check_serial_phases(instructions, owners, uniform)
{
    let phases = 1, returned = false;
    for(const [index, [op]] of instructions.entries())
    {
        if(op === 253) returned = true; // OpReturn
        if(op === OP.CONTROL_BARRIER)
        {
            check(uniform.has(owners[index]) && !returned,
                "mixed device ordering requires workgroup-uniform barriers");
            phases++;
        }
    }
    return phases;
}

// Spill an SSA result at its definition. Reload at its actual use (on the
// predecessor edge for Phi), since a uniform branch may skip a rendezvous.
// Storage reads keep the value observed by that lane before the barrier.
function spill_phase_values(code, pointer_types)
{
    const types = new Set(), function_pointers = new Map(), definitions = new Map(), tails = new Map();
    for(const [id, [type, storage]] of pointer_types)
        if(storage === 7) function_pointers.set(type, id);
    const declarations = [], variables = [], instructions = [];
    let phase = 0, label, function_at, locals_at, previous;
    const id = () => code[3]++;
    let extra_words = 0;
    const emit = (out, op, words) => out.push((words.length + 1) << 16 | op, ...words);
    const insert = (out, op, words) => {
        extra_words += words.length + 1;
        check(extra_words <= 4 * MAX_WORDS, "workgroup replay spill code exceeds the shader budget");
        emit(out, op, words);
    };
    for(let at = 5; at < code.length;)
    {
        const count = code[at] >>> 16, op = code[at] & 0xffff;
        const words = code.slice(at + 1, at + count);
        at += count;
        if(op >= 19 && op <= 33) types.add(words[0]);
        if(op === OP.FUNCTION) function_at = instructions.length;
        if(op === OP.LABEL)
        {
            label = words[0];
            if(locals_at === undefined) locals_at = instructions.length + 1;
        }
        const typed = label !== undefined && types.has(words[0]) && op !== OP.VARIABLE;
        // Keep consecutive Phi nodes together, and keep the branch next to
        // its selection/loop merge when inserting predecessor loads.
        const after = op === OP.PHI && previous?.op === OP.PHI ? previous.after : [];
        const inst = { op, words, typed, phase, before: [], after, loaded: new Map() };
        if(typed) definitions.set(words[1], inst);
        if(op === OP.BRANCH || op === OP.BRANCH_CONDITIONAL || op === OP.SWITCH)
            tails.set(label, previous.op === OP.SELECTION_MERGE || previous.op === OP.LOOP_MERGE ? previous : inst);
        instructions.push(inst);
        previous = inst;
        if(op === OP.CONTROL_BARRIER) phase++;
    }
    const restore = (value, place) => {
        const def = definitions.get(value);
        if(!def || def.phase === place.phase) return value;
        if(place.loaded.has(value)) return place.loaded.get(value);
        const restored = id(), [type] = def.words;
        if(pointer_types.has(type))
        {
            check(def.op === OP.ACCESS_CHAIN || def.op === OP.IN_BOUNDS_ACCESS_CHAIN || def.op === 83,
                "cannot rebuild this pointer across a workgroup barrier");
            const operands = def.words.slice(2).map(operand => restore(operand, place));
            insert(place.before, def.op, [type, restored, ...operands]);
        }
        else
        {
            if(!def.slot)
            {
                if(!function_pointers.has(type))
                {
                    const pointer = id();
                    function_pointers.set(type, pointer);
                    insert(declarations, OP.TYPE_POINTER, [pointer, 7, type]);
                }
                def.slot = id();
                insert(variables, OP.VARIABLE, [function_pointers.get(type), def.slot, 7]);
                insert(def.after, OP.STORE, [def.slot, value]);
            }
            insert(place.before, OP.LOAD, [type, restored, def.slot]);
        }
        place.loaded.set(value, restored);
        return restored;
    };
    for(const [index, inst] of instructions.entries())
    {
        const { op, words, typed } = inst;
        if(op === OP.PHI)
        {
            inst.operands = words.slice();
            for(let i = 2; i < words.length; i += 2)
                inst.operands[i] = restore(words[i], tails.get(words[i + 1]));
            continue;
        }
        if(!inst.phase || !typed && ![OP.STORE, OP.COPY_MEMORY, OP.ATOMIC_STORE, OP.BRANCH_CONDITIONAL, OP.SWITCH].includes(op)) continue;
        // The normalized load/store and copy instructions have no memory
        // operands. Shuffle indices, composite indices and branch weights are literals.
        const branch = op === OP.BRANCH_CONDITIONAL || op === OP.SWITCH;
        const end = op === 79 ? 4 : op === 81 ? 3 : branch ? 1 : words.length;
        const prior = instructions[index - 1];
        const place = branch && (prior.op === OP.SELECTION_MERGE || prior.op === OP.LOOP_MERGE) ? prior : inst;
        inst.operands = words.slice();
        for(let i = typed ? 2 : 0; i < end; i++) inst.operands[i] = restore(words[i], place);
    }
    const rewritten = code.slice(0, 5);
    for(const [i, inst] of instructions.entries())
    {
        if(i === function_at) rewritten.push(...declarations);
        if(i === locals_at) rewritten.push(...variables);
        rewritten.push(...inst.before);
        emit(rewritten, inst.op, inst.operands || inst.words);
        if(inst.after !== instructions[i + 1]?.after) rewritten.push(...inst.after);
    }
    return { code: rewritten, spill_count: variables.length / 4 };
}

// A pure polling loop may yield to a producer anywhere in the dispatch.
// Guard one-shot publication in a straight-line preheader. Retrying must
// not reissue a store or RMW, or require a result from a skipped instruction.
function lower_polling(code, uint, pointer_types)
{
    const body = [], labels = new Map(), predecessors = new Map(), targets = new Map(), constants = new Map();
    let block;
    for(let at = 5; at < code.length; at += code[at] >>> 16)
    {
        const op = code[at] & 65535, args = code.slice(at + 1, at + (code[at] >>> 16));
        if(op === OP.LABEL) { block = args[0]; labels.set(block, body.length); }
        if(op === OP.CONSTANT) constants.set(args[1], args[2]);
        if([OP.BRANCH, OP.BRANCH_CONDITIONAL, OP.SWITCH].includes(op))
        {
            for(const target of branch_targets(op, args))
            {
                if(!predecessors.has(target)) predecessors.set(target, new Set());
                predecessors.get(target).add(block);
            }
        }
        if([OP.VARIABLE, OP.ACCESS_CHAIN, OP.IN_BOUNDS_ACCESS_CHAIN].includes(op))
            targets.set(args[1], pointer_types.get(args[0])?.[1]);
        body.push({ op, args, block });
    }
    const loops = body.filter(inst => inst.op === OP.LOOP_MERGE);
    if(!loops.length || !uint) return null;
    const edits = [], publish = new Set();
    const boolean = body.find(i => i.op === OP.TYPE_BOOL)?.args[0];
    for(const marker of loops)
    {
        const { block: header, args: [merge, latch, control] } = marker;
        const start = labels.get(header), end = labels.get(merge), next = labels.get(latch);
        if(control || !(start < next && next < end)) return null;
        const test_index = body.findIndex((inst, i) => i > start && i < end && inst.op === OP.BRANCH_CONDITIONAL);
        const test = body[test_index];
        if(!test || !test.args.slice(1).includes(merge)) return null;
        // Both pre-test and post-test polls are allowed. The retry edge
        // must go straight back to the header through empty blocks only.
        let retry = test.args[1] === merge ? test.args[2] : test.args[1];
        for(let i = test_index + 1; i < end; i += 2)
        {
            if(labels.get(retry) !== i || predecessors.get(retry)?.size !== 1 ||
                body[i + 1].op !== OP.BRANCH) return null;
            retry = body[i + 1].args[0];
        }
        if(retry !== header || test.block !== latch && next < test_index) return null;
        const condition = body.slice(start, test_index);
        const pure = i => i.op === OP.ATOMIC_LOAD ||
            [OP.ATOMIC_IADD, OP.ATOMIC_ISUB, OP.ATOMIC_OR, OP.ATOMIC_XOR, OP.ATOMIC_UMAX].includes(i.op) &&
                constants.get(i.args[5]) === 0 ||
            [OP.ATOMIC_AND, OP.ATOMIC_UMIN].includes(i.op) && constants.get(i.args[5]) === 0xffffffff;
        // A lock acquisition may be retried only on the compare-failed
        // edge. The successful edge must leave the loop immediately.
        const compare = condition.find(i => i.op === OP.ATOMIC_COMPARE_EXCHANGE);
        if(compare)
        {
            const predicate = condition.at(-1);
            const equal = predicate.op === OP.I_EQUAL;
            const [,, a, b] = predicate.args;
            const old = compare.args[1], expected = compare.args[7];
            if(!equal && predicate.op !== OP.I_NOT_EQUAL || predicate.args[1] !== test.args[0] ||
                !(a === old && b === expected || b === old && a === expected) ||
                test.args[equal ? 1 : 2] !== merge) return null;
        }
        if(!compare && !condition.some(pure) || condition.some((i, index) =>
            [OP.PHI, OP.STORE, OP.SELECTION_MERGE, OP.SWITCH].includes(i.op) ||
            i.op === OP.BRANCH && labels.get(i.args[0]) !== start + index + 1)) return null;
        const prefix = new Set([test.block, header]);
        for(const id of prefix) for(const pred of predecessors.get(id) || []) prefix.add(pred);
        for(const i of body)
        {
            if(!prefix.has(i.block)) continue;
            if(i.op === OP.MEMORY_BARRIER || i.op === OP.COPY_MEMORY) return null;
            const external = i.op === OP.STORE && targets.get(i.args[0]) !== 7;
            if(!external && !(ATOMICS.has(i.op) && i !== compare && !pure(i))) continue;
            // The preheader has a single unconditional edge to this poll.
            // Splitting a different edge could invalidate downstream Phis.
            if(!boolean || loops.length !== 1 || i.block === header || i.block === latch ||
                body[start - 1].block !== i.block || body[start - 1].op !== OP.BRANCH ||
                body[start - 1].args[0] !== header) return null;
            if(!external && i.op !== OP.ATOMIC_STORE &&
                body.some(other => other !== i && other.op !== OP.NAME && other.args.includes(i.args[1]))) return null;
            publish.add(i);
        }
        if(publish.size && body.some(i => prefix.has(i.block) && labels.get(i.block) < start &&
            (ATOMICS.has(i.op) && !publish.has(i) ||
             i.op === OP.LOAD && ![1, 7].includes(targets.get(i.args[2]))))) return null;
        edits.push({ marker, test, end });
    }
    // Check the remaining CFG after deleting the yield edges.
    const removed = new Set(edits.map(e => e.end - 1));
    for(const [i, inst] of body.entries())
    {
        if(!removed.has(i) && [OP.BRANCH, OP.BRANCH_CONDITIONAL, OP.SWITCH].includes(inst.op) &&
            branch_targets(inst.op, inst.args).some(id => !(labels.get(id) > i))) return null;
    }
    const result = code.slice(0, 5);
    const variable = result[3]++, pointer = result[3]++, one = result[3]++;
    const zero = publish.size ? result[3]++ : 0;
    const append = (op, ...args) => emit(result, op, ...args);
    let named = false;
    for(let i = 0; i < body.length; i++)
    {
        const inst = body[i];
        if(!named && [OP.DECORATE, OP.MEMBER_DECORATE, OP.TYPE_VOID].includes(inst.op))
        {
            const name = new Uint8Array(20);
            name.set(new TextEncoder().encode("vx_serial_waiting"));
            append(OP.NAME, variable, ...new Uint32Array(name.buffer));
            named = true;
        }
        if(inst.op === OP.FUNCTION)
        {
            append(OP.TYPE_POINTER, pointer, 6, uint);
            append(OP.CONSTANT, uint, one, 1);
            if(zero) append(OP.CONSTANT, uint, zero, 0);
            append(OP.VARIABLE, pointer, variable, 6);
        }
        if(publish.has(inst))
        {
            const state = result[3]++, first = result[3]++, execute = result[3]++, join = result[3]++;
            append(OP.LOAD, uint, state, variable);
            append(OP.I_EQUAL, boolean, first, state, zero);
            append(OP.SELECTION_MERGE, join, 0);
            append(OP.BRANCH_CONDITIONAL, first, execute, join);
            append(OP.LABEL, execute);
            append(inst.op, ...inst.args);
            append(OP.BRANCH, join);
            append(OP.LABEL, join);
            continue;
        }
        if(inst.op === OP.ENTRY_POINT && code[1] >= 0x10400) inst.args.push(variable);
        if(inst.op === OP.LOOP_MERGE) continue;
        const edit = edits.find(e => e.test === inst);
        if(edit)
        {
            const merge = edit.marker.args[0], wait = result[3]++;
            append(OP.SELECTION_MERGE, merge, 0);
            const [condition, yes, no, ...weights] = inst.args;
            append(OP.BRANCH_CONDITIONAL, condition, yes === merge ? merge : wait, no === merge ? merge : wait, ...weights);
            append(OP.LABEL, wait);
            append(OP.STORE, variable, one);
            append(OP.RETURN);
            i = edit.end - 1;
            continue;
        }
        append(inst.op, ...inst.args);
    }
    return result;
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
    const uints = new Set(), integers = new Set(), floats = new Set(), bools = new Set(), storage_types = new Set();
    const pointer_types = new Map(), value_types = new Map(), value_bytes = new Map();
    const workgroup_pointers = new Set();
    const blocks = new Set(), block_pointers = new Set(), sets = new Map(), bindings = new Map(), storage_buffers = new Set();
    const scalar = id => integers.has(id) || floats.has(id);
    let builtin_size, local_size, local_size_id, mode_entry, entry_id, function_id, owner;
    let current_block;
    let ordered_access = false;
    let extra_work = 0;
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
            check(args.length === 1 && !labels.has(args[0]), "invalid or duplicate label");
            labels.set(args[0], instructions.length - 1);
            owner = args[0];
        }
        owners.push(owner);
    }

    // Older glslang targets spell SSBOs as Uniform + BufferBlock. Convert
    // only modules whose Uniform variables are all legacy storage buffers.
    const legacy = new Set(instructions.filter(([op, a]) => op === OP.DECORATE && a[1] === DECORATION.BUFFER_BLOCK).map(([, a]) => a[0]));
    if(legacy.size)
    {
        const roots = new Set();
        for(const [op, a] of instructions)
        {
            if(op === OP.DECORATE && a[1] === DECORATION.BUFFER_BLOCK) a[1] = DECORATION.BLOCK;
            if(op === OP.TYPE_POINTER && a[1] === 2)
            {
                if(legacy.has(a[2])) roots.add(a[0]);
                a[1] = STORAGE_BUFFER;
            }
            if(op === OP.VARIABLE && a[2] === 2)
            {
                check(roots.has(a[0]), "mixed uniform and legacy storage bindings");
                a[2] = STORAGE_BUFFER;
            }
        }
    }
    const control_barriers = instructions.some(([op]) => op === OP.CONTROL_BARRIER);
    const whole_workgroups = control_barriers || instructions.some(([op, w]) =>
        op === OP.VARIABLE && w[2] === WORKGROUP_STORAGE);
    const uniform = uniform_blocks(instructions, labels);
    let code = words.slice(0, 5);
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
        const memory_classes = whole_workgroups ? 0x140 : 0x40;
        check((dispatch_scope(scope) || control_barrier && constant(scope) === SCOPE_WORKGROUP) &&
            (bits & ~(0x600E | memory_classes)) === 0 && (ordering === 0 || ordering === 2 || ordering === 4 || ordering === 8) &&
            (!needed || ordering) && (!bits || (bits & memory_classes) !== 0) &&
            (!(bits & 0x2000) || ordering === 4 || ordering === 8) &&
            (!(bits & 0x4000) || ordering === 2 || ordering === 8), "unsupported scope or memory semantics");
    };
    const pointer_operands = (w, at, order, pointer) => {
        if(at === w.length) return at;
        const flags = w[at++];
        check(!(flags & ~(ALIGNED | NON_PRIVATE_POINTER | order)), "unsupported pointer memory access semantics");
        if(flags & ALIGNED)
        {
            const alignment = w[at++];
            check(alignment > 0 && (alignment & (alignment - 1)) === 0, "invalid pointer alignment");
        }
        if(flags & order)
        {
            const scope = w[at++];
            const shared = workgroup_pointers.has(pointer);
            check((flags & NON_PRIVATE_POINTER) && (shared ? constant(scope) === SCOPE_WORKGROUP : dispatch_scope(scope)),
                "unsupported pointer memory scope");
            if(!shared) ordered_access = true;
        }
        return at;
    };

    for(const [op, w] of instructions)
    {
        if(DEBUG.has(op)) continue;
        if([OP.VARIABLE, OP.ACCESS_CHAIN, OP.IN_BOUNDS_ACCESS_CHAIN, 83, OP.PHI, OP.SELECT].includes(op) && pointer_types.has(w[0]))
        {
            const [type, storage] = pointer_types.get(w[0]);
            value_types.set(w[1], type);
            if(storage === WORKGROUP_STORAGE) workgroup_pointers.add(w[1]);
        }
        if(ATOMICS.has(op))
        {
            const store = op === OP.ATOMIC_STORE, compare = op === OP.ATOMIC_COMPARE_EXCHANGE;
            const implicit = op === OP.ATOMIC_LOAD || op === OP.ATOMIC_INCREMENT || op === OP.ATOMIC_DECREMENT;
            const type = value_types.get(w[store ? 0 : 2]);
            check(w.length === (store ? 4 : implicit ? 5 : compare ? 8 : 6) && integers.has(type) && (store || w[0] === type), "non-32-bit storage atomic");
            if(op === OP.ATOMIC_SMIN || op === OP.ATOMIC_SMAX) check(!uints.has(type), "signed min/max requires a signed atomic pointer");
            if(op === OP.ATOMIC_UMIN || op === OP.ATOMIC_UMAX) check(uints.has(type), "unsigned min/max requires an unsigned atomic pointer");
            const scope = store ? 1 : 3;
            semantics(w[scope], w[scope + 1], false);
            const order = constant(w[scope + 1]) & 14;
            if(store) check(order === 0 || order === 4, "atomic store requires relaxed or release semantics");
            if(op === OP.ATOMIC_LOAD) check(order === 0 || order === 2, "atomic load requires relaxed or acquire semantics");
            if(compare)
            {
                semantics(w[scope], w[scope + 2], false);
                const failure = constant(w[scope + 2]) & 14;
                check(failure === 0 || failure === 2 && (order === 2 || order === 8), "invalid compare-exchange failure semantics");
            }
            if(whole_workgroups && order !== 0)
            {
                if(uniform.has(current_block))
                {
                    // All virtual workgroups run in one physical workgroup.
                    // Fence the relaxed WebGPU atomic on both sides at this
                    // common point so payload accesses can cross lanes.
                    const barrier = [w[scope], w[scope + 1]];
                    append(OP.MEMORY_BARRIER, barrier);
                    append(op, w);
                    append(OP.MEMORY_BARRIER, barrier);
                    extra_work += 2;
                    continue;
                }
                ordered_access = true;
            }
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
                    check(w.length === 3 && value >= 4 && value % 4 === 0, "invalid storage array stride");
                }
                else
                {
                    check([DECORATION.BLOCK, DECORATION.NON_WRITABLE, DECORATION.NON_READABLE].includes(decoration) && w.length === 2,
                        "unsupported decoration " + decoration);
                    if(decoration === DECORATION.BLOCK) blocks.add(id);
                }
                break;
            }
            case OP.MEMBER_DECORATE:
                check(w[2] === DECORATION.OFFSET && w.length === 4 && w[3] % 4 === 0 ||
                    [DECORATION.NON_WRITABLE, DECORATION.NON_READABLE].includes(w[2]) && w.length === 3, "unsupported storage member layout");
                break;
            case OP.TYPE_INT:
                check(w.length === 3 && w[1] === 32 && w[2] <= 1, "only 32-bit integers supported");
                integers.add(w[0]);
                storage_types.add(w[0]);
                value_bytes.set(w[0], 4);
                if(w[2] === 0) uints.add(w[0]);
                break;
            case OP.TYPE_BOOL:
                check(w.length === 1, "invalid boolean type");
                bools.add(w[0]);
                break;
            case OP.TYPE_FLOAT:
                check(w.length === 2 && w[1] === 32, "only 32-bit floats supported");
                floats.add(w[0]);
                storage_types.add(w[0]);
                value_bytes.set(w[0], 4);
                break;
            case OP.TYPE_VECTOR:
                check(w.length === 3 && (scalar(w[1]) || bools.has(w[1])) && w[2] >= 2 && w[2] <= 4, "unsupported vector type");
                if(scalar(w[1]))
                {
                    storage_types.add(w[0]);
                    value_bytes.set(w[0], 4 * w[2]);
                }
                break;
            case OP.TYPE_ARRAY:
            case OP.TYPE_RUNTIME_ARRAY:
                check(storage_types.has(w[1]) && (op === OP.TYPE_ARRAY ? w.length === 3 && constant(w[2]) > 0 : w.length === 2),
                    "invalid storage array type");
                storage_types.add(w[0]);
                if(op === OP.TYPE_ARRAY)
                    value_bytes.set(w[0], Math.min(MAX_COPY_BYTES + 1, (value_bytes.get(w[1]) ?? Infinity) * constant(w[2])));
                break;
            case OP.TYPE_STRUCT:
                check(w.slice(1).every(type => storage_types.has(type)), "unsupported storage structure members");
                storage_types.add(w[0]);
                value_bytes.set(w[0], w.slice(1).reduce((size, type) => size + (value_bytes.get(type) ?? Infinity), 0));
                break;
            case OP.TYPE_POINTER:
                check(w.length === 3 && ALLOWED_STORAGE.has(w[1]), "unsupported pointer storage class");
                pointer_types.set(w[0], [w[2], w[1]]);
                if(w[1] === STORAGE_BUFFER)
                {
                    check(storage_types.has(w[2]), "unsupported storage buffer pointer");
                    if(blocks.has(w[2])) block_pointers.add(w[0]);
                }
                break;
            case OP.VARIABLE:
                check(w.length >= 3 && ALLOWED_STORAGE.has(w[2]), "unsupported variable storage class");
                if(w[2] === WORKGROUP_STORAGE)
                {
                    check(w.length === 3, "workgroup initializers need separate state for each virtual workgroup");
                }
                if(w[2] === STORAGE_BUFFER)
                {
                    check(w.length === 3 && block_pointers.has(w[0]), "unsupported storage binding type");
                    storage_buffers.add(w[1]);
                }
                break;
            case OP.SPEC_CONSTANT:
            case OP.CONSTANT: {
                check(w.length === 3 && scalar(w[0]), "invalid scalar constant");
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
                check(w.length === 5 && integers.has(w[0]) && [OP.IADD, OP.ISUB, OP.IMUL].includes(w[2]), "unsupported specialization operation");
                const left = constant(w[3]), right = constant(w[4]);
                const value = (w[2] === OP.IADD ? left + right : w[2] === OP.ISUB ? left - right : Math.imul(left, right)) >>> 0;
                constants.set(w[1], value);
                append(OP.CONSTANT, [w[0], w[1], value]);
                continue;
            }
            case OP.LOAD:
            case OP.STORE: {
                const operands = op === OP.LOAD ? 3 : 2;
                const order = op === OP.LOAD ? 0x10 : 0x8;
                const pointer = w[op === OP.LOAD ? 2 : 0];
                check(w.length >= operands && pointer_operands(w, operands, order, pointer) === w.length,
                    "unsupported pointer memory access semantics");
                append(op, w.slice(0, operands));
                continue;
            }
            case OP.COPY_MEMORY: {
                const type = value_types.get(w[0]);
                const size = value_bytes.get(type);
                check(type === value_types.get(w[1]) && size > 0 && size <= MAX_COPY_BYTES, "unsupported ordered memory copy type or size");
                const source = pointer_operands(w, 2, 0x8, w[0]);
                check(pointer_operands(w, source, 0x10, w[1]) === w.length, "unsupported ordered copy memory operands");
                extra_work += size / 4;
                append(op, w.slice(0, 2));
                continue;
            }
            case OP.CONTROL_BARRIER:
                check(w.length === 3 && constant(w[0]) === SCOPE_WORKGROUP, "expected a Workgroup execution-scope control barrier");
                semantics(w[1], w[2], true, true);
                break;
            case OP.MEMORY_BARRIER:
                check(w.length === 2, "invalid memory barrier");
                semantics(w[0], w[1], true);
                if(uniform.has(current_block)) break;
                ordered_access = true;
                continue;
            case OP.LABEL:
                current_block = w[0];
                break;
            case OP.FUNCTION:
                check(function_id === undefined && w.length === 4, "expected one function");
                function_id = w[1];
                break;
            case OP.LOOP_MERGE:
            case OP.SELECTION_MERGE:
            case OP.BRANCH:
            case OP.BRANCH_CONDITIONAL:
            case OP.SWITCH:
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
    const serialize_lanes = whole_workgroups && ordered_access && dimensions.some(size => size > 1);
    if(serialize_lanes && control_barriers)
    {
        const phases = check_serial_phases(instructions, owners, uniform_blocks(instructions, labels, workgroup_uniform_values(instructions)));
        const original_words = code.length;
        const replay = spill_phase_values(code, pointer_types);
        // Every phase clones the function expression arena in Naga. Bound
        // aggregate growth rather than rejecting short shaders after 3 barriers.
        check(replay.code.length * phases <= MAX_WORDS * 20, "workgroup replay exceeds the phase budget");
        code = replay.code;
        const locals = instructions.filter(([op, w]) => op === OP.VARIABLE && w[2] === 7).length;
        // Naga checks the actual byte stride of all per-lane locals (including
        // Phi and branch state) against the private memory budget.
        extra_work += code.length - original_words + 2 * (locals + replay.spill_count + phases) * (phases - 1);
    }
    let poll = false, loop_iterations = 0;
    try { loop_iterations = loop_budget(instructions, labels, owners, constants, integers, uints); }
    catch(error)
    {
        const replay = !whole_workgroups && lower_polling(code, uints.values().next().value, pointer_types);
        if(!replay) throw error;
        code = replay;
        poll = true;
    }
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
    return { code, workgroup: dimensions, whole_workgroups, serialize_lanes, poll,
        max_invocations: poll ? Math.min(256, Math.floor(Math.sqrt(4000000 / instructions.length))) :
            Math.min(32768, Math.floor(4000000 / ((instructions.length + extra_work) * (1 + loop_iterations)))) };
}
