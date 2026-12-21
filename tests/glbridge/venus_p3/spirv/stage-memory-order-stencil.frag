#version 450
#extension GL_KHR_memory_scope_semantics : require
#pragma use_vulkan_memory_model
#ifdef EARLY_STENCIL
layout(early_fragment_tests) in;
#endif
layout(set = 0, binding = 0, std430) buffer Shared {
    uint vertices, fragments, guard[6];
    devicecoherent uint payload[6];
    uint observed[3], faces[7];
} data;
layout(location = 0) flat in uint primitive;
layout(location = 0) out vec4 color;

uint acquire(uint slot)
{
    uint flag = atomicLoad(data.guard[slot], gl_ScopeDevice, gl_StorageSemanticsBuffer,
        gl_SemanticsAcquire | gl_SemanticsMakeVisible);
    return flag == 1u ? data.payload[slot] : 0u;
}

void main()
{
    const uint published[3] = uint[3](61u, 71u, 79u);
    const uint colors[3] = uint[3](41u, 233u, 88u);
    uint x = uint(gl_FragCoord.x);
    uint slot = primitive * 2u + x;
    atomicAdd(data.fragments, 1u, gl_ScopeDevice, gl_StorageSemanticsBuffer,
        gl_SemanticsAcquireRelease | gl_SemanticsMakeAvailable | gl_SemanticsMakeVisible);
    data.faces[slot] = gl_FrontFacing ? 1u : 2u;
    uint red;
    if (primitive < 3u) {
        data.payload[slot] = published[primitive] + x;
        atomicStore(data.guard[slot], 1u, gl_ScopeDevice, gl_StorageSemanticsBuffer,
            gl_SemanticsRelease | gl_SemanticsMakeAvailable);
        red = colors[primitive];
    } else {
        uint front = acquire(0u), stencilFail = acquire(2u), depthFail = acquire(4u);
        data.observed[0] = front;
        data.observed[1] = stencilFail;
        data.observed[2] = depthFail;
        red = depthFail != 0u ? depthFail : stencilFail != 0u ? stencilFail : front;
    }
    color = vec4(float(red) / 255.0, 0, 0, 1);
}
