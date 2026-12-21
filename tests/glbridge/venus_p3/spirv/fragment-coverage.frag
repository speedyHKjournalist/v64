#version 450
#extension GL_KHR_memory_scope_semantics : require
#pragma use_vulkan_memory_model
layout(std430, set = 0, binding = 0) buffer Samples { uint total, hits[192], tags[192], front[192]; };
layout(location = 0) flat in uint tag;
layout(location = 1) noperspective in vec2 uv;
void main()
{
    if (gl_HelperInvocation) return;
    uint index = uint(gl_FragCoord.y) * 16u + uint(gl_FragCoord.x);
    if (uint(uv.x * 16.0) != uint(gl_FragCoord.x)) return;
    atomicAdd(total, 1u, gl_ScopeDevice, gl_StorageSemanticsBuffer,
        gl_SemanticsAcquireRelease | gl_SemanticsMakeAvailable | gl_SemanticsMakeVisible);
    atomicAdd(hits[index], 1u);
    atomicAdd(tags[index], tag);
    if (gl_FrontFacing) atomicAdd(front[index], 1u);
}
