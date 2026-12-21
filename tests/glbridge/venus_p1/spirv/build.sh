#!/bin/sh
# Run from any directory with SPIRV-Tools on PATH.
set -eu
cd "$(dirname "$0")"

for source in ./*.spvasm; do
    output="${source%.spvasm}.spv"
    spirv-as --target-env vulkan1.3 "$source" -o "$output"
    case "$source" in
        ./scalar-block-layout.spvasm)
            spirv-val --target-env vulkan1.3 --scalar-block-layout "$output"
            ;;
        *)
            spirv-val --target-env vulkan1.3 "$output"
            ;;
    esac
done

# Use the same byte layout and inputs to exercise narrow arithmetic independently
# of the storage-only declarations.
for width in 8 16; do
    output="int${width}-arithmetic.spv"
    awk -v width="$width" '
        /^OpCapability Shader$/ { print; print "OpCapability Int" width; next }
        /^%delta =/ { print "%delta = OpConstant %narrow 45"; next }
        /^%(wide|updated) =/ { next }
        /^%new =/ { print "%new = OpIAdd %narrow %old %delta"; next }
        { print }
    ' "int${width}-storage.spvasm" |
        spirv-as --target-env vulkan1.3 - -o "$output"
    spirv-val --target-env vulkan1.3 "$output"
done

# The negative control changes only the semantics of the flag operations.
sed -e 's/^%release = OpConstant %u32 8260$/%release = OpConstant %u32 0/' \
    -e 's/^%acquire = OpConstant %u32 16450$/%acquire = OpConstant %u32 0/' \
    vulkan-memory-model.spvasm |
    spirv-as --target-env vulkan1.3 - -o vulkan-memory-model-relaxed.spv
spirv-val --target-env vulkan1.3 vulkan-memory-model-relaxed.spv

# The guest probe requests Vulkan 1.1 plus KHR_buffer_device_address. SPIR-V
# 1.3 lists only Input and Output variables in the entry point interface.
sed -e '/^OpMemoryModel/i\
OpExtension "SPV_KHR_physical_storage_buffer"
' -e 's/"main" %params %id/"main" %id/' buffer-device-address.spvasm |
    spirv-as --target-env vulkan1.1 - -o buffer-device-address-vk11.spv
spirv-val --target-env vulkan1.1 buffer-device-address-vk11.spv
