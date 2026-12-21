#version 450
#extension GL_KHR_memory_scope_semantics : require
#pragma use_vulkan_memory_model
layout(set = 0, binding = 0, std430) buffer Shared {
    uint flag;
    devicecoherent uint vertexPayload, fragmentPayload;
    uint counter;
    uint vertexTickets[6], pixelTickets[4], pixelSeen[4], vertexSeen[6];
    int signedMinimum;
    uint unsignedMaximum;
} data;
layout(location = 0) flat in uint primitive;
layout(location = 0) out vec4 color;
void main()
{
    uint sampleIndex = primitive * 2u + uint(gl_FragCoord.x);
    data.pixelTickets[sampleIndex] = atomicAdd(data.counter, 1u, gl_ScopeDevice, gl_StorageSemanticsBuffer,
        gl_SemanticsAcquireRelease | gl_SemanticsMakeAvailable | gl_SemanticsMakeVisible);
    uint id = sampleIndex + 6u;
    for(int row = -5; row <= -3; row += 2)
        for(uint col = 5u; col > 1u; col -= 2u)
            atomicMin(data.signedMinimum, -int(id + uint(row + 5) + ((5u - col) >> 1u)) - 1,
                gl_ScopeDevice, gl_StorageSemanticsBuffer,
                gl_SemanticsAcquireRelease | gl_SemanticsMakeAvailable | gl_SemanticsMakeVisible);
    for(uint i = 3u; i <= 7u; i += 2u)
    {
        atomicMax(data.unsignedMaximum, 0x80000000u + id + ((i - 3u) >> 1u), gl_ScopeDevice, gl_StorageSemanticsBuffer,
            gl_SemanticsAcquireRelease | gl_SemanticsMakeAvailable | gl_SemanticsMakeVisible);
    }
    uint flag = atomicCompSwap(data.flag, 99u, 100u, gl_ScopeDevice,
        gl_StorageSemanticsBuffer, gl_SemanticsAcquireRelease | gl_SemanticsMakeAvailable | gl_SemanticsMakeVisible,
        gl_StorageSemanticsBuffer, gl_SemanticsAcquire | gl_SemanticsMakeVisible);
    uint value = flag == 2u ? data.fragmentPayload : flag == 1u ? data.vertexPayload : 0u;
    if(sampleIndex == 0u && flag == 1u)
    {
        data.fragmentPayload = value + 54u;
        if(atomicCompSwap(data.flag, 1u, 2u, gl_ScopeDevice,
            gl_StorageSemanticsBuffer, gl_SemanticsAcquireRelease | gl_SemanticsMakeAvailable | gl_SemanticsMakeVisible,
            gl_StorageSemanticsBuffer, gl_SemanticsAcquire | gl_SemanticsMakeVisible) != 1u)
            data.pixelTickets[sampleIndex] = 0xffffffffu;
    }
    data.pixelSeen[sampleIndex] = value;
    color = vec4(float(value) / 255.0, 0, 0, 1);
}
