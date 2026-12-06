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
