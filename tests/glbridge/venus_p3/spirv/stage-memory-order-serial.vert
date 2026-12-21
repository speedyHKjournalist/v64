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
layout(location = 0) flat out uint primitive;
layout(constant_id = 0) const uint verticesPerPrimitive = 3u;
void main()
{
    const vec2 pos[3] = vec2[3](vec2(-1, -1), vec2(3, -1), vec2(-1, 3));
    uint vertex = uint(gl_VertexIndex);
    primitive = vertex / verticesPerPrimitive;
    vec2 position = verticesPerPrimitive == 3u ? pos[vertex % 3u] :
        vec2(verticesPerPrimitive == 1u ? -0.5 : (vertex % 2u == 0u ? -1.0 : 1.0), 0);
    gl_Position = vec4(position, 0, 1);
    gl_PointSize = 1.0;
    data.vertexTickets[vertex] = atomicAdd(data.counter, 1u, gl_ScopeDevice, gl_StorageSemanticsBuffer,
        gl_SemanticsAcquireRelease | gl_SemanticsMakeAvailable | gl_SemanticsMakeVisible);
    uint id = vertex;
    for(int row = 5; row >= 3; row -= 2)
        for(uint col = 3u; col <= 5u; col += 2u)
            atomicMin(data.signedMinimum, -int(id + uint(5 - row) + ((col - 3u) >> 1u)) - 1,
                gl_ScopeDevice, gl_StorageSemanticsBuffer,
                gl_SemanticsAcquireRelease | gl_SemanticsMakeAvailable | gl_SemanticsMakeVisible);
    for(uint i = 9u; i >= 5u; i -= 2u)
    {
        atomicMax(data.unsignedMaximum, 0x80000000u + id + ((9u - i) >> 1u), gl_ScopeDevice, gl_StorageSemanticsBuffer,
            gl_SemanticsAcquireRelease | gl_SemanticsMakeAvailable | gl_SemanticsMakeVisible);
    }
    if(vertex == 0u)
    {
        data.vertexPayload = 23u;
        if(atomicCompSwap(data.flag, 0u, 1u, gl_ScopeDevice,
            gl_StorageSemanticsBuffer, gl_SemanticsAcquireRelease | gl_SemanticsMakeAvailable | gl_SemanticsMakeVisible,
            gl_StorageSemanticsBuffer, gl_SemanticsAcquire | gl_SemanticsMakeVisible) != 0u)
            data.vertexTickets[vertex] = 0xffffffffu;
    }
    uint flag = atomicCompSwap(data.flag, 99u, 100u, gl_ScopeDevice,
        gl_StorageSemanticsBuffer, gl_SemanticsAcquireRelease | gl_SemanticsMakeAvailable | gl_SemanticsMakeVisible,
        gl_StorageSemanticsBuffer, gl_SemanticsAcquire | gl_SemanticsMakeVisible);
    data.vertexSeen[vertex] = flag == 2u ? data.fragmentPayload : flag == 1u ? data.vertexPayload : 0u;
}
