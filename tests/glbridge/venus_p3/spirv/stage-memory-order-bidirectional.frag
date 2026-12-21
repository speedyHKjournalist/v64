#version 450
#extension GL_KHR_memory_scope_semantics : require
#pragma use_vulkan_memory_model
layout(set = 0, binding = 0, std430) buffer Shared { uint vertexFlag, vertexPayload, fragmentFlag, fragmentPayload; } data;
layout(location = 0) flat in uint first;
layout(location = 1) flat in uint received;
layout(location = 0) out vec4 color;
void main()
{
    uint value = received;
    if(first == 1u)
    {
        if(atomicLoad(data.vertexFlag, gl_ScopeDevice, gl_StorageSemanticsBuffer,
            gl_SemanticsAcquire | gl_SemanticsMakeVisible) == 1u)
            value = data.vertexPayload;
        data.fragmentPayload = 54u + value;
        atomicStore(data.fragmentFlag, 1u, gl_ScopeDevice, gl_StorageSemanticsBuffer,
            gl_SemanticsRelease | gl_SemanticsMakeAvailable);
    }
    color = vec4(float(value) / 255.0, 0, 0, 1);
}
