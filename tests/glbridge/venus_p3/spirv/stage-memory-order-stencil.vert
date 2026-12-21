#version 450
#extension GL_KHR_memory_scope_semantics : require
#pragma use_vulkan_memory_model
layout(set = 0, binding = 0, std430) buffer Shared {
    uint vertices, fragments, guard[6];
    devicecoherent uint payload[6];
    uint observed[3], faces[7];
} data;
layout(location = 0) flat out uint primitive;
void main()
{
    const vec2 points[3] = vec2[3](vec2(-1, -1), vec2(3, -1), vec2(-1, 3));
    const float depths[4] = float[4](0.5, 0.25, 0.75, 0.125);
    primitive = uint(gl_VertexIndex) / 3u;
    int corner = gl_VertexIndex % 3;
    if ((primitive == 1u || primitive == 2u) && corner != 0) corner = 3 - corner;
    vec2 p = points[corner];
    if (primitive == 3u) p.x = p.x * 0.375 - 0.625;
    gl_Position = vec4(p, depths[primitive], 1);
    atomicAdd(data.vertices, 1u, gl_ScopeDevice, gl_StorageSemanticsBuffer,
        gl_SemanticsAcquireRelease | gl_SemanticsMakeAvailable | gl_SemanticsMakeVisible);
}
