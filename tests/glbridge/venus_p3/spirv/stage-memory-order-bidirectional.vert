#version 450
#extension GL_KHR_memory_scope_semantics : require
#pragma use_vulkan_memory_model
layout(set = 0, binding = 0, std430) buffer Shared { uint vertexFlag, vertexPayload, fragmentFlag, fragmentPayload; } data;
layout(location = 0) flat out uint first;
layout(location = 1) flat out uint received;
void main()
{
    const vec2 pos[3] = vec2[3](vec2(-0.99, -0.9), vec2(-0.01, -0.9), vec2(-0.5, 0.9));
    first = uint(gl_VertexIndex < 3);
    gl_Position = vec4(pos[gl_VertexIndex % 3] + vec2(1.0 - float(first), 0), 0, 1);
    received = 0u;
    if(gl_VertexIndex == 0)
    {
        data.vertexPayload = 23u;
        atomicStore(data.vertexFlag, 1u, gl_ScopeDevice, gl_StorageSemanticsBuffer,
            gl_SemanticsRelease | gl_SemanticsMakeAvailable);
    }
    if(first == 0u && atomicLoad(data.fragmentFlag, gl_ScopeDevice, gl_StorageSemanticsBuffer,
        gl_SemanticsAcquire | gl_SemanticsMakeVisible) == 1u)
        received = data.fragmentPayload;
}
