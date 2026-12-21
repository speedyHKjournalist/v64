export const header = `#version 450
#extension GL_KHR_memory_scope_semantics : require
#pragma use_vulkan_memory_model
layout(set=0,binding=0,std430) buffer Data { uint flag; uint count; } data;
layout(set=0,binding=1,std430) buffer Mirror { uint count; uint payload; } mirror;
layout(set=0,binding=2,std430) readonly buffer Input { uint a; uint b; } inputData;
`;
export const poll = `layout(local_size_x=4) in;
void main(){
    if(gl_GlobalInvocationID.x == 0u) {
        while(atomicLoad(data.flag, gl_ScopeDevice,gl_StorageSemanticsBuffer,gl_SemanticsAcquire)==0u) {}
        atomicAdd(data.count, inputData.a);
    } else {
        atomicAdd(mirror.count, 1u);
        atomicStore(data.flag,1u,gl_ScopeDevice,gl_StorageSemanticsBuffer,gl_SemanticsRelease);
    }
}`;

export const fallthrough = `layout(local_size_x=4) in;
shared uint scratch[4];
void main() {
    uint lane = gl_LocalInvocationIndex;
    scratch[lane] = lane;
    switch (gl_WorkGroupID.x) {
        case 0u:
            atomicAdd(data.count, 1u, gl_ScopeDevice, gl_StorageSemanticsBuffer, gl_SemanticsAcquireRelease);
            barrier();
            scratch[lane] += 4u;
        case 1u:
            barrier();
            atomicAdd(mirror.payload, scratch[(lane+1u)&3u]);
            break;
        default: break;
    }
}`;
