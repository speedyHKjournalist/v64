#version 450
#extension GL_KHR_memory_scope_semantics : require
#ifdef VX_MRT
#extension GL_EXT_spirv_intrinsics : require
spirv_instruction(id=232) uint atomicIncrement(spirv_by_reference uint word, uint scope, uint semantics);
spirv_instruction(id=233) uint atomicDecrement(spirv_by_reference uint word, uint scope, uint semantics);
#endif
#pragma use_vulkan_memory_model

layout(set = 0, binding = 0, std430) buffer Publication { uint flag, acquired, values[4]; } data;
layout(set = 0, binding = 1, r32ui) uniform devicecoherent readonly uimage2D payload;
layout(location = 0) out vec4 color;
#ifdef VX_MRT
layout(location = 1) out uint raw;
#endif

void main()
{
    ivec2 pixel = ivec2(gl_FragCoord.xy);
#ifdef VX_MRT
    pixel.y -= 31;
#endif
    uint value = 0u;
    if(atomicLoad(data.flag, gl_ScopeDevice, gl_StorageSemanticsBuffer | gl_StorageSemanticsImage,
        gl_SemanticsAcquire | gl_SemanticsMakeVisible) == 1u)
    {
        value = imageLoad(payload, pixel).r;
#ifdef VX_MRT
        const uint order = gl_StorageSemanticsBuffer | gl_SemanticsAcquireRelease;
        atomicIncrement(data.acquired, gl_ScopeSubgroup, order);
        uint old = atomicIncrement(data.values[pixel.y * 2 + pixel.x], gl_ScopeDevice, order);
        uint next = atomicDecrement(data.values[pixel.y * 2 + pixel.x], gl_ScopeSubgroup, order);
        if(old != 0xffffffffu || next != 0u) value = 0xbad0u;
#else
        atomicAdd(data.acquired, 1u);
#endif
    }
    data.values[pixel.y * 2 + pixel.x] = value;
#ifdef VX_MRT
    raw = value ^ 0x9284a76bu;
#endif
    color = vec4(float(value & 255u), float((value >> 8u) & 255u), float((value >> 16u) & 255u), 255.0) / 255.0;
}
