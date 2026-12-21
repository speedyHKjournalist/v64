// Guest-side pressure test for the opt-in P1 device limits. All 15 UBOs and
// eight writable runtime SSBOs share the compute stage. Large UBOs make
// the spilled blocks larger than a WebGPU uniform buffer binding.
static int descriptor_pressure(int expanded_counts)
{
    if(setup()) return 1;
    VkPhysicalDeviceProperties props;
    vkGetPhysicalDeviceProperties(physical, &props);
    printf("VKTEST descriptor limits sets=%u ubo=%u ssbo=%u push=%u\n", props.limits.maxBoundDescriptorSets,
        props.limits.maxPerStageDescriptorUniformBuffers, props.limits.maxPerStageDescriptorStorageBuffers,
        props.limits.maxPushConstantsSize);
    if(props.limits.maxBoundDescriptorSets < 7 || props.limits.maxPerStageDescriptorUniformBuffers < 15 ||
        props.limits.maxPerStageDescriptorStorageBuffers < 8 || props.limits.maxPushConstantsSize < 256) return 1;
    if(expanded_counts && (props.limits.maxPerStageResources < 200 || props.limits.maxDescriptorSetUniformBuffers < 90 ||
        props.limits.maxDescriptorSetStorageBuffers < 96 || props.limits.maxDescriptorSetStorageImages < 144)) return 1;
    VkDescriptorSetLayout layouts[7];
    for(unsigned g = 0; g < 7; g++)
    {
        VkDescriptorSetLayoutBinding bindings[7];
        unsigned n = g == 6 ? 3 : 2;
        for(unsigned j = 0; j < n; j++) bindings[j] = (VkDescriptorSetLayoutBinding){ j, VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER, 1, VK_SHADER_STAGE_COMPUTE_BIT, 0 };
        if(g < 4) for(unsigned j = 0; j < 2; j++)
            bindings[n++] = (VkDescriptorSetLayoutBinding){ 3 + j, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_COMPUTE_BIT, 0 };
        if(expanded_counts && g == 6)
        {
            // These descriptors count toward the pipeline layout but have no
            // stage visibility. The shader still uses all 23 active buffers.
            bindings[n++] = (VkDescriptorSetLayoutBinding){ 4096, VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER, 75, 0, 0 };
            bindings[n++] = (VkDescriptorSetLayoutBinding){ 4097, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 88, 0, 0 };
            bindings[n++] = (VkDescriptorSetLayoutBinding){ 4098, VK_DESCRIPTOR_TYPE_STORAGE_IMAGE, 144, 0, 0 };
        }
        VkDescriptorSetLayoutCreateInfo ci = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO,
            .bindingCount = n, .pBindings = bindings };
        VkDescriptorSetLayoutSupport support = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_SUPPORT };
        vkGetDescriptorSetLayoutSupport(device, &ci, &support);
        if(!support.supported) return 1;
        CHECK(vkCreateDescriptorSetLayout(device, &ci, 0, &layouts[g]));
    }
    VkPushConstantRange range = { VK_SHADER_STAGE_COMPUTE_BIT, 0, 256 };
    VkPipelineLayoutCreateInfo li = { .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO, .setLayoutCount = 7,
        .pSetLayouts = layouts, .pushConstantRangeCount = 1, .pPushConstantRanges = &range };
    VkPipelineLayout layout;
    CHECK(vkCreatePipelineLayout(device, &li, 0, &layout));
    VkShaderModule cs = shader(SPV_descriptor_pressure_wgsl, sizeof SPV_descriptor_pressure_wgsl);
    VkComputePipelineCreateInfo ci = { .sType = VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO, .layout = layout,
        .stage = { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_COMPUTE_BIT,
            .module = cs, .pName = "main" } };
    VkPipeline pipeline;
    CHECK(vkCreateComputePipelines(device, 0, 1, &ci, 0, &pipeline));
    VkDescriptorPoolSize sizes[] = { { VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER, expanded_counts ? 168 : 18 },
        { VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, expanded_counts ? 184 : 8 }, { VK_DESCRIPTOR_TYPE_STORAGE_IMAGE, 288 } };
    VkDescriptorPoolCreateInfo pi = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO,
        .maxSets = 8, .poolSizeCount = expanded_counts ? 3 : 2, .pPoolSizes = sizes };
    VkDescriptorPool dp;
    CHECK(vkCreateDescriptorPool(device, &pi, 0, &dp));
    VkDescriptorSet sets[8];
    VkDescriptorSetAllocateInfo ai = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO, .descriptorPool = dp,
        .descriptorSetCount = 7, .pSetLayouts = layouts };
    CHECK(vkAllocateDescriptorSets(device, &ai, sets));
    ai.descriptorSetCount = 1;
    ai.pSetLayouts = &layouts[6];
    CHECK(vkAllocateDescriptorSets(device, &ai, &sets[7]));

    const uint32_t uniform_range = 32768;
    Buffer ub = buffer(18 * uniform_range, 1), ss[8];
    uint32_t push[64], sums[2] = {0};
    VkDescriptorBufferInfo desc[26];
    VkWriteDescriptorSet writes[26];
    if(!ub.map) return 1;
    for(unsigned i = 0; i < 64; i++) push[i] = 83 + 7 * i;
    push[63] = 300;
    for(unsigned i = 0; i < 26; i++)
    {
        unsigned set, binding;
        VkDescriptorType type;
        if(i < 18)
        {
            uint32_t v = 31 + (i * 13) % 101;
            *(uint32_t *)(ub.map + uniform_range * (i + 1) - 16) = v;
            desc[i] = (VkDescriptorBufferInfo){ ub.buffer, uniform_range * i, uniform_range };
            set = i < 12 ? i / 2 : i < 15 ? 6 : 7;
            binding = i < 12 ? i % 2 : (i - 12) % 3;
            type = VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER;
            if(i < 15) sums[0] += (i + 1) * v;
            if(i < 12 || i >= 15) sums[1] += (i < 12 ? i + 1 : i - 2) * v;
        }
        else
        {
            unsigned j = i - 18;
            ss[j] = buffer(16, 1);
            if(!ss[j].map) return 1;
            uint32_t initial[] = { 99 + j, 0xcdcdcdcd, 0xcdcdcdcd, 0xdec0adad };
            memcpy(ss[j].map, initial, sizeof initial);
            desc[i] = (VkDescriptorBufferInfo){ ss[j].buffer, 0, 4 * (3 + (j & 1)) };
            set = j / 2;
            binding = 3 + j % 2;
            type = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER;
        }
        writes[i] = (VkWriteDescriptorSet){ .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = sets[set],
            .dstBinding = binding, .descriptorCount = 1, .descriptorType = type, .pBufferInfo = &desc[i] };
    }
    vkUpdateDescriptorSets(device, 26, writes, 0, 0);
    if(expanded_counts)
    {
        VkWriteDescriptorSet extra_write = { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET,
            .dstSet = sets[6], .dstBinding = 4097, .dstArrayElement = 87, .descriptorCount = 1,
            .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &desc[18] };
        vkUpdateDescriptorSets(device, 1, &extra_write, 0, 0);
    }
    VkCommandBuffer cb = begin();
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_COMPUTE, pipeline);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_COMPUTE, layout, 0, 7, sets, 0, 0);
    vkCmdPushConstants(cb, layout, VK_SHADER_STAGE_COMPUTE_BIT, 0, 256, push);
    vkCmdDispatch(cb, 1, 1, 1);
    barrier(cb);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_COMPUTE, layout, 6, 1, &sets[7], 0, 0);
    uint32_t tail = 983;
    vkCmdPushConstants(cb, layout, VK_SHADER_STAGE_COMPUTE_BIT, 252, 4, &tail);
    vkCmdDispatch(cb, 1, 1, 1);
    CHECK(run(cb));
    for(unsigned j = 0; j < 8; j++)
    {
        uint32_t common = push[0] + push[30] + (99+j) * (j+1) + 1000 * (3 + (j & 1));
        uint32_t expected[] = { 99+j, sums[0]+common+push[63], sums[1]+common+tail, 0xdec0adad };
        if(memcmp(ss[j].map, expected, sizeof expected))
        {
            const uint32_t *got = (const uint32_t *)ss[j].map;
            printf("VKTEST descriptor buffer %u got %u %u expected %u %u\n", j, got[1], got[2], expected[1], expected[2]);
            return 1;
        }
    }
    if(expanded_counts)
        printf("VKTEST descriptor layout PASS perStageResources=200 ubo=90 ssbo=96 storageImages=144\n");
    printf("VKTEST descriptor PASS sets=7 ubo=15 ssbo=8 push=256 dispatches=2 verifiedWords=32\n");
    for(unsigned i = 0; i < 8; i++) buffer_free(&ss[i]);
    buffer_free(&ub);
    vkDestroyDescriptorPool(device, dp, 0);
    vkDestroyPipeline(device, pipeline, 0);
    vkDestroyShaderModule(device, cs, 0);
    vkDestroyPipelineLayout(device, layout, 0);
    for(unsigned i = 0; i < 7; i++) vkDestroyDescriptorSetLayout(device, layouts[i], 0);
    vkDestroyCommandPool(device, pool, 0);
    vkDestroyDevice(device, 0);
    vkDestroyInstance(instance, 0);
    return 0;
}
