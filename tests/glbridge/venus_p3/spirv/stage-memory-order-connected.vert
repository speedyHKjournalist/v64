#version 450
#extension GL_KHR_memory_scope_semantics : require
#pragma use_vulkan_memory_model
layout(constant_id = 0) const bool fan = false;
layout(constant_id = 2) const bool restart = false;
layout(set = 0, binding = 0, std430) buffer Shared {
    uint vertices, fragments;
    uint tokens[8], guard[4];
    devicecoherent uint payload[4];
    uint observed[8], sources[8], facing[8], tickets[8];
} data;
layout(location = 0) flat out uint source;
void main()
{
    const vec2 points[3] = vec2[3](vec2(-1, -1), vec2(3, -1), vec2(-1, 3));
    uint vertex = uint(gl_VertexIndex) - 3u;
    uint instance = uint(gl_InstanceIndex) - 7u;
    if (restart && vertex >= 5u) {
        instance = 1u;
        vertex -= 5u;
    }
    source = instance * 4u + vertex;
    gl_Position = vec4(points[vertex < 3u ? vertex : uint(fan)], 0, 1);
    atomicAdd(data.vertices, 1u, gl_ScopeDevice, gl_StorageSemanticsBuffer,
        gl_SemanticsAcquireRelease | gl_SemanticsMakeAvailable | gl_SemanticsMakeVisible);
    if (vertex < 4u)
        atomicStore(data.tokens[source], uint(gl_VertexIndex) + 16u * uint(gl_InstanceIndex), gl_ScopeDevice,
            gl_StorageSemanticsBuffer, gl_SemanticsRelease | gl_SemanticsMakeAvailable);
}
