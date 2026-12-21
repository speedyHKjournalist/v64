#version 450
#extension GL_KHR_memory_scope_semantics : require
#pragma use_vulkan_memory_model
layout(constant_id = 0) const bool fan = false;
layout(constant_id = 1) const bool last = false;
layout(constant_id = 2) const bool restart = false;
layout(set = 0, binding = 0, std430) buffer Shared {
    uint vertices, fragments;
    uint tokens[8], guard[4];
    devicecoherent uint payload[4];
    uint observed[8], sources[8], facing[8], tickets[8];
} data;
layout(location = 0) flat in uint source;
layout(location = 0) out vec4 color;
void main()
{
    uint instance = source / 4u;
    uint primitive = source % 4u - (last ? 2u : uint(fan));
    uint x = uint(gl_FragCoord.x) - uint(restart);
    uint ticket = atomicAdd(data.fragments, 1u, gl_ScopeDevice, gl_StorageSemanticsBuffer,
        gl_SemanticsAcquireRelease | gl_SemanticsMakeAvailable | gl_SemanticsMakeVisible);
    if (primitive > 1u || instance > 1u || x > 1u) {
        color = vec4(1, 1, 1, 0);
        return;
    }
    uint slot = instance * 4u + primitive * 2u + x;
    uint pixel = instance * 2u + x;
    data.tickets[slot] = ticket;
    data.facing[slot] = gl_FrontFacing ? 1u : 2u;
    data.sources[slot] = atomicLoad(data.tokens[source], gl_ScopeDevice, gl_StorageSemanticsBuffer,
        gl_SemanticsAcquire | gl_SemanticsMakeVisible);
    uint red = 3u + instance;
    if (primitive == 0u) {
        data.payload[pixel] = 17u + instance * 16u + x;
        atomicStore(data.guard[pixel], 1u, gl_ScopeDevice, gl_StorageSemanticsBuffer,
            gl_SemanticsRelease | gl_SemanticsMakeAvailable);
    } else {
        uint flag = atomicLoad(data.guard[pixel], gl_ScopeDevice, gl_StorageSemanticsBuffer,
            gl_SemanticsAcquire | gl_SemanticsMakeVisible);
        red = flag == 1u ? data.payload[pixel] : 0u;
        data.observed[slot] = red;
    }
    color = vec4(float(red) / 255.0, 1, 1, 0);
}
