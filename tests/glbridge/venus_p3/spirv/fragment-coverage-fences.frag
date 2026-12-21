#version 450
#extension GL_KHR_memory_scope_semantics : require
#pragma use_vulkan_memory_model
layout(std430, set = 0, binding = 0) buffer Samples {
    uint unused;
    devicecoherent uint hits[192];
    uint copies[192], tags[192];
};
layout(location = 0) flat in uint tag;
void main()
{
    uint i = uint(gl_FragCoord.y) * 16u + uint(gl_FragCoord.x);
    hits[i] = i + 1u;
    memoryBarrier(gl_ScopeQueueFamily, gl_StorageSemanticsBuffer,
        gl_SemanticsAcquireRelease | gl_SemanticsMakeAvailable | gl_SemanticsMakeVisible);
    copies[i] = hits[i] + 47u;
    tags[i] = tag;
}
