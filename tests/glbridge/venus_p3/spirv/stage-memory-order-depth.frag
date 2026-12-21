#version 450
#extension GL_KHR_memory_scope_semantics : require
#pragma use_vulkan_memory_model
#ifdef EARLY_DEPTH
layout(early_fragment_tests) in;
#endif
layout(set = 0, binding = 0, std430) buffer Shared {
    uint vertices, fragments, guard[2];
    devicecoherent uint payload[2];
    uint observed, depthBits[6];
    uint visibleGuard[2];
    devicecoherent uint visiblePayload[2];
} data;
layout(location = 0) flat in uint primitive;
layout(location = 0) out vec4 color;
void main()
{
    uint x = uint(gl_FragCoord.x);
    atomicAdd(data.fragments, 1u, gl_ScopeDevice, gl_StorageSemanticsBuffer,
        gl_SemanticsAcquireRelease | gl_SemanticsMakeAvailable | gl_SemanticsMakeVisible);
    data.depthBits[primitive * 2u + x] = floatBitsToUint(gl_FragCoord.z);
    uint red = 41u;
    if (primitive == 0u) {
        data.visiblePayload[x] = 51u + x;
        atomicStore(data.visibleGuard[x], 1u, gl_ScopeDevice, gl_StorageSemanticsBuffer,
            gl_SemanticsRelease | gl_SemanticsMakeAvailable);
    } else if (primitive == 1u) {
        data.payload[x] = 71u + x;
        atomicStore(data.guard[x], 1u, gl_ScopeDevice, gl_StorageSemanticsBuffer,
            gl_SemanticsRelease | gl_SemanticsMakeAvailable);
        red = 233u;
    } else if (primitive == 2u) {
        uint flag = atomicLoad(data.guard[x], gl_ScopeDevice, gl_StorageSemanticsBuffer,
            gl_SemanticsAcquire | gl_SemanticsMakeVisible);
        if (flag == 1u) red = data.payload[x];
        else {
            uint visible = atomicLoad(data.visibleGuard[x], gl_ScopeDevice, gl_StorageSemanticsBuffer,
                gl_SemanticsAcquire | gl_SemanticsMakeVisible);
            red = visible == 1u ? data.visiblePayload[x] : 0u;
        }
        data.observed = red;
    }
    color = vec4(float(red) / 255.0, 0, 0, 1);
}
