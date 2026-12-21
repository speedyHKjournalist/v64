#version 450
layout(set=0, binding=0, r32ui) uniform uimage2D uintImage;
layout(set=0, binding=1, r32i) uniform iimage2D intImage;

void main()
{
    const vec2 vertices[3] = vec2[3](vec2(-1, -1), vec2(3, -1), vec2(-1, 3));
    gl_Position = vec4(vertices[gl_VertexIndex], 0, 1);
    if (gl_VertexIndex == 0) {
        imageAtomicAdd(uintImage, ivec2(0, 0), 5u);
        imageAtomicAdd(intImage, ivec2(1, 0), -7);
    }
}
