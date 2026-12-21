#version 450
#extension GL_KHR_memory_scope_semantics : require
#pragma use_vulkan_memory_model

layout(set = 0, binding = 0, std430) buffer Publication { uint flag; } data;
layout(set = 0, binding = 1, r32ui) uniform devicecoherent writeonly uimage2D payload;

void main()
{
    const vec2 positions[3] = vec2[3](vec2(-1, -1), vec2(3, -1), vec2(-1, 3));
    gl_Position = vec4(positions[gl_VertexIndex], 0, 1);
    if(gl_VertexIndex == 0)
    {
        for(uint y = 0u; y < 2u; y++)
            for(uint x = 0u; x < 2u; x++)
                imageStore(payload, ivec2(x, y), uvec4(0xab340031u + x + 258u * y, 0, 0, 0));
        atomicStore(data.flag, 1u, gl_ScopeDevice, gl_StorageSemanticsBuffer | gl_StorageSemanticsImage,
            gl_SemanticsRelease | gl_SemanticsMakeAvailable);
    }
}
