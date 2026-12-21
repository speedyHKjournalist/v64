#version 450
layout(set=0, binding=0, r32ui) uniform uimage2D uintImage;
layout(set=0, binding=1, r32i) uniform iimage2D intImage;
layout(location=0) out vec4 color;
layout(constant_id=0) const bool multisampled = false;

void main()
{
    // A multisampled pixel may run the fragment shader more than once.
    uint oldUnsigned = multisampled ? imageAtomicExchange(uintImage, ivec2(2, 1), 113u) : imageAtomicAdd(uintImage, ivec2(2, 1), 3u);
    int oldSigned = multisampled ? imageAtomicExchange(intImage, ivec2(2, 1), -143) : imageAtomicAdd(intImage, ivec2(2, 1), -9);
    bool matched = (oldUnsigned == 107u || oldUnsigned == (multisampled ? 113u : 110u)) &&
        (oldSigned == -125 || oldSigned == (multisampled ? -143 : -134));
    color = matched ? vec4(0, 1, 0, 1) : vec4(1, 0, 0, 1);
}
