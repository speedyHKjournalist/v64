struct UniformBlock { v: array<vec4u, 2048> }
struct StorageBlock { v: array<u32> }
struct Push { words: array<vec4u, 16> }
var<immediate> pc: Push;

@group(0) @binding(0) var<uniform> u0: UniformBlock;
@group(0) @binding(1) var<uniform> u1: UniformBlock;
@group(1) @binding(0) var<uniform> u2: UniformBlock;
@group(1) @binding(1) var<uniform> u3: UniformBlock;
@group(2) @binding(0) var<uniform> u4: UniformBlock;
@group(2) @binding(1) var<uniform> u5: UniformBlock;
@group(3) @binding(0) var<uniform> u6: UniformBlock;
@group(3) @binding(1) var<uniform> u7: UniformBlock;
@group(4) @binding(0) var<uniform> u8: UniformBlock;
@group(4) @binding(1) var<uniform> u9: UniformBlock;
@group(5) @binding(0) var<uniform> u10: UniformBlock;
@group(5) @binding(1) var<uniform> u11: UniformBlock;
@group(6) @binding(0) var<uniform> u12: UniformBlock;
@group(6) @binding(1) var<uniform> u13: UniformBlock;
@group(6) @binding(2) var<uniform> u14: UniformBlock;
@group(0) @binding(3) var<storage, read_write> s0: StorageBlock;
@group(0) @binding(4) var<storage, read_write> s1: StorageBlock;
@group(1) @binding(3) var<storage, read_write> s2: StorageBlock;
@group(1) @binding(4) var<storage, read_write> s3: StorageBlock;
@group(2) @binding(3) var<storage, read_write> s4: StorageBlock;
@group(2) @binding(4) var<storage, read_write> s5: StorageBlock;
@group(3) @binding(3) var<storage, read_write> s6: StorageBlock;
@group(3) @binding(4) var<storage, read_write> s7: StorageBlock;

@compute @workgroup_size(1)
fn main() {
    var sum = u0.v[2047].x + 2u*u1.v[2047].x + 3u*u2.v[2047].x + 4u*u3.v[2047].x + 5u*u4.v[2047].x +
        6u*u5.v[2047].x + 7u*u6.v[2047].x + 8u*u7.v[2047].x + 9u*u8.v[2047].x + 10u*u9.v[2047].x +
        11u*u10.v[2047].x + 12u*u11.v[2047].x + 13u*u12.v[2047].x + 14u*u13.v[2047].x + 15u*u14.v[2047].x;
    let tail = pc.words[15].w;
    let index = 1u + (tail & 1u);
    sum += pc.words[0].x + pc.words[7].z + tail;
    s0.v[index] = sum + s0.v[0] * 1u + 1000u * arrayLength(&s0.v);
    s1.v[index] = sum + s1.v[0] * 2u + 1000u * arrayLength(&s1.v);
    s2.v[index] = sum + s2.v[0] * 3u + 1000u * arrayLength(&s2.v);
    s3.v[index] = sum + s3.v[0] * 4u + 1000u * arrayLength(&s3.v);
    s4.v[index] = sum + s4.v[0] * 5u + 1000u * arrayLength(&s4.v);
    s5.v[index] = sum + s5.v[0] * 6u + 1000u * arrayLength(&s5.v);
    s6.v[index] = sum + s6.v[0] * 7u + 1000u * arrayLength(&s6.v);
    s7.v[index] = sum + s7.v[0] * 8u + 1000u * arrayLength(&s7.v);
}
