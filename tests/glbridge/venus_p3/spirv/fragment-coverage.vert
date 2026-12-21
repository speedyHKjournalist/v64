#version 450
#ifdef STORES
#extension GL_KHR_memory_scope_semantics : require
#pragma use_vulkan_memory_model
layout(constant_id = 0) const bool asList = true;
layout(std430, set = 0, binding = 0) buffer Samples { uint total; };
#endif
layout(location = 0) flat out uint tag;
layout(location = 1) noperspective out vec2 uv;
void main()
{
    int vertex = gl_VertexIndex;
#ifdef STORES
    const int list[6] = int[6](0, 1, 2, 2, 1, 3);
    if (asList) vertex = list[vertex];
    atomicAdd(total, 1u, gl_ScopeDevice, gl_StorageSemanticsBuffer,
        gl_SemanticsAcquireRelease | gl_SemanticsMakeAvailable | gl_SemanticsMakeVisible);
#endif
    ivec2 corner = ivec2((vertex & 1) ^ gl_InstanceIndex, vertex >> 1);
    tag = uint(gl_InstanceIndex) + 1u;
    uv = vec2(corner);
    gl_Position = vec4(vec2(2 * corner - 1), 0, 1);
}
