#version 450
#extension GL_KHR_memory_scope_semantics : require
#pragma use_vulkan_memory_model
layout(std140, set=1, binding=0) uniform Input { uint addend; } inputValues;
#ifdef MERGED_LAYOUT
layout(std140, set=2, binding=0) uniform SecondExtra { uint addend; } secondExtra;
layout(std140, set=3, binding=0) uniform ThirdExtra { uint addend; } thirdExtra;
#endif
layout(std430, set=6, binding=0) buffer Shared { uint flag, payload, received, fragments; } sharedData;
layout(push_constant) uniform Push { uint value; } pc;
layout(location=0) out vec4 color;

void main()
{
    uint value = 0u;
    if (atomicLoad(sharedData.flag, gl_ScopeDevice, gl_StorageSemanticsBuffer,
        gl_SemanticsAcquire | gl_SemanticsMakeVisible) == 1u) {
        value = sharedData.payload + inputValues.addend + pc.value;
#ifdef MERGED_LAYOUT
        value += secondExtra.addend + thirdExtra.addend;
#endif
    }
    sharedData.received = value;
    atomicAdd(sharedData.fragments, 1u, gl_ScopeDevice, gl_StorageSemanticsBuffer,
        gl_SemanticsAcquireRelease | gl_SemanticsMakeAvailable | gl_SemanticsMakeVisible);
    color = vec4(float(value) / 255.0, 0, 0, 1);
}
