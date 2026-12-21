#version 450
#extension GL_KHR_memory_scope_semantics : require
#pragma use_vulkan_memory_model
layout(std140, set=4, binding=0) uniform Input { uint addend; } inputValues;
#ifdef MERGED_LAYOUT
layout(std140, set=0, binding=0) uniform FirstExtra { uint addend; } firstExtra;
layout(std140, set=5, binding=0) uniform LastExtra { uint addend; } lastExtra;
#endif
layout(std430, set=6, binding=0) buffer Shared { uint flag, payload, received, fragments; } sharedData;
layout(push_constant) uniform Push { uint value; } pc;

void main()
{
    const vec2 vertices[3] = vec2[3](vec2(-1, -1), vec2(3, -1), vec2(-1, 3));
    gl_Position = vec4(vertices[gl_VertexIndex], 0, 1);
    if (gl_VertexIndex == 0) {
        uint payload = inputValues.addend + pc.value;
#ifdef MERGED_LAYOUT
        payload += firstExtra.addend + lastExtra.addend;
#endif
        sharedData.payload = payload;
        atomicStore(sharedData.flag, 1u, gl_ScopeDevice, gl_StorageSemanticsBuffer,
            gl_SemanticsRelease | gl_SemanticsMakeAvailable);
    }
}
