#version 450
#extension GL_KHR_memory_scope_semantics : require
#pragma use_vulkan_memory_model
layout(set = 0, binding = 0, std430) buffer Shared {
    uint vertices, fragments, guard[2];
    devicecoherent uint payload[2];
    uint observed, depthBits[6];
    uint visibleGuard[2];
    devicecoherent uint visiblePayload[2];
} data;
layout(location = 0) flat out uint primitive;
void main()
{
    const vec2 points[3] = vec2[3](vec2(-1, -1), vec2(3, -1), vec2(-1, 3));
    primitive = uint(gl_VertexIndex) / 3u;
    vec2 p = points[gl_VertexIndex % 3];
    if (primitive == 2u) p.x = p.x * 0.375 - 0.625;
    float z = primitive == 0u ? 0.5 : primitive == 1u ? 0.75 : 0.25;
    gl_Position = vec4(p, z, 1);
    atomicAdd(data.vertices, 1u, gl_ScopeDevice, gl_StorageSemanticsBuffer,
        gl_SemanticsAcquireRelease | gl_SemanticsMakeAvailable | gl_SemanticsMakeVisible);
}
