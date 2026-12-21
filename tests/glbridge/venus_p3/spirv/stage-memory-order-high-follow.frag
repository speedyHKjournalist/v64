#version 450
layout(std140, set=1, binding=0) uniform Input { uint addend; } inputValues;
layout(std430, set=6, binding=0) buffer Shared { uint flag, payload, received, fragments; } sharedData;
layout(push_constant) uniform Push { uint value; } pc;
layout(location=0) out vec4 color;

void main()
{
    atomicAdd(sharedData.fragments, 1u);
    color = vec4(0, float(inputValues.addend + pc.value) / 255.0, 0, 1);
}
