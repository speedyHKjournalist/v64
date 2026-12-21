struct Continuation {
    read_before: u32,
    acquire_old: u32,
    release_old: u32,
    read_after: u32,
    before_group: u32,
    release_group: u32,
    acquire_group: u32,
    after_group: u32,
}

override wave: u32 = 0u;
override war: bool;
override rmw: bool;

@group(0) @binding(0) var<storage, read_write> payload: array<u32>;
@group(0) @binding(1) var<storage, read_write> guard: array<atomic<u32>>;
// First half: direct payload and guard offsets, indirect peer record, wave.
// Second half: peer payload and guard offsets, reached through a permutation.
@group(0) @binding(2) var<storage, read> routes: array<vec4<u32>>;
@group(0) @binding(3) var<storage, read_write> state: array<Continuation>;

fn value(i: u32) -> u32 { return 0x12345600u + i; }

@compute @workgroup_size(32)
fn snapshot(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x;
    state[i].read_before = payload[routes[routes[i].z].x];
}

// Remap logical invocation IDs at each continuation so the readback can check
// its synchronization and payload accesses against the actual workgroup IDs.
@compute @workgroup_size(32)
fn before_release(@builtin(global_invocation_id) id: vec3<u32>, @builtin(workgroup_id) group: vec3<u32>) {
    let i = id.x ^ 32u;
    let route = routes[i];
    if (route.w == wave) {
        if (war) {
            state[i].read_before = payload[routes[route.z].x];
        } else {
            payload[route.x] = value(i) + (state[i].read_before >> 31u);
        }
        state[i].before_group = group.x;
    }
}

@compute @workgroup_size(32)
fn release_guard(@builtin(global_invocation_id) id: vec3<u32>, @builtin(workgroup_id) group: vec3<u32>) {
    let i = id.x ^ 64u;
    let route = routes[i];
    if (route.w == wave) {
        if (rmw) {
            state[i].release_old = atomicExchange(&guard[route.y], 1u);
        } else {
            atomicStore(&guard[route.y], 1u);
        }
        state[i].release_group = group.x;
    }
}

@compute @workgroup_size(32)
fn acquire_guard(@builtin(global_invocation_id) id: vec3<u32>, @builtin(workgroup_id) group: vec3<u32>) {
    let i = id.x ^ 128u;
    let route = routes[i];
    if (route.w == wave) {
        let slot = routes[route.z].y;
        if (rmw) {
            state[i].acquire_old = atomicExchange(&guard[slot], 2u);
        } else {
            state[i].acquire_old = atomicLoad(&guard[slot]);
        }
        state[i].acquire_group = group.x;
    }
}

@compute @workgroup_size(32)
fn after_acquire(@builtin(global_invocation_id) id: vec3<u32>, @builtin(workgroup_id) group: vec3<u32>) {
    let i = id.x ^ 96u;
    let route = routes[i];
    if (route.w == wave) {
        if (war) {
            if (state[i].acquire_old != 0u) {
                payload[route.x] = value(i);
            }
        } else {
            // The CTS also reads the partner when the guard was zero.
            state[i].read_after = payload[routes[route.z].x];
        }
        state[i].after_group = group.x;
    }
}
