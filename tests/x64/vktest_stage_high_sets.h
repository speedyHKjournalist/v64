static int check_stage_ordering_high_sets(int merged)
{
    const VkShaderStageFlags both = VK_SHADER_STAGE_VERTEX_BIT | VK_SHADER_STAGE_FRAGMENT_BIT;
    const VkDescriptorSetLayoutBinding uniform_binding = { 0, VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER, 1, both, 0 };
    const VkDescriptorSetLayoutBinding storage_binding = { 0, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER_DYNAMIC, 1, both, 0 };
    const VkDescriptorSetLayoutCreateInfo empty_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO };
    VkDescriptorSetLayoutCreateInfo uniform_info = empty_info, storage_info = empty_info;
    uniform_info.bindingCount = storage_info.bindingCount = 1;
    uniform_info.pBindings = &uniform_binding;
    storage_info.pBindings = &storage_binding;
    VkDescriptorSetLayout empty, uniform;
    Pipeline ordered = { 0 };
    CHECK(vkCreateDescriptorSetLayout(device, &empty_info, 0, &empty));
    CHECK(vkCreateDescriptorSetLayout(device, &uniform_info, 0, &uniform));
    CHECK(vkCreateDescriptorSetLayout(device, &storage_info, 0, &ordered.set_layout));
    const VkDescriptorSetLayout extra = merged ? uniform : empty;
    const VkDescriptorSetLayout layouts[] = { extra, uniform, extra, extra, uniform, extra, ordered.set_layout };
    const VkPushConstantRange push_range = { both, 0, sizeof(uint32_t) };
    const VkPipelineLayoutCreateInfo layout_info = { .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO,
        .setLayoutCount = 7, .pSetLayouts = layouts, .pushConstantRangeCount = 1, .pPushConstantRanges = &push_range };
    CHECK(vkCreatePipelineLayout(device, &layout_info, 0, &ordered.layout));
    const uint32_t active_count = merged ? 7 : 3;
    const VkDescriptorPoolSize pool_sizes[] = { { VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER, active_count - 1 },
        { VK_DESCRIPTOR_TYPE_STORAGE_BUFFER_DYNAMIC, 1 } };
    const VkDescriptorPoolCreateInfo pool_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO,
        .maxSets = active_count, .poolSizeCount = 2, .pPoolSizes = pool_sizes };
    VkDescriptorPool descriptors;
    CHECK(vkCreateDescriptorPool(device, &pool_info, 0, &descriptors));
    const unsigned sparse[] = { 1, 4, 6 };
    VkDescriptorSetLayout used[7];
    VkDescriptorSet sets[7];
    for(unsigned i = 0; i < active_count; i++) used[i] = layouts[merged ? i : sparse[i]];
    const VkDescriptorSetAllocateInfo allocate = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO,
        .descriptorPool = descriptors, .descriptorSetCount = active_count, .pSetLayouts = used };
    CHECK(vkAllocateDescriptorSets(device, &allocate, sets));

    VkPhysicalDeviceProperties properties;
    vkGetPhysicalDeviceProperties(physical, &properties);
    const uint32_t alignment = (uint32_t)properties.limits.minStorageBufferOffsetAlignment;
    const uint32_t stride = alignment < 16 ? 16 : alignment;
    const VkDeviceSize uniform_alignment = properties.limits.minUniformBufferOffsetAlignment;
    const VkDeviceSize uniform_stride = uniform_alignment < 16 ? 16 : uniform_alignment;
    Buffer storage = buffer(3 * stride, 1), readback = buffer(3 * stride, 1);
    Buffer inputs = buffer(6 * uniform_stride, 1);
    memset(storage.map, 0, storage.size);
    const uint32_t uniform_values[] = { 2, 101, 3, 5, 13, 7 };
    for(unsigned i = 0; i < 6; i++) memcpy(inputs.map + i * uniform_stride, &uniform_values[i], sizeof(uint32_t));
    VkDescriptorBufferInfo resources[7];
    VkWriteDescriptorSet writes[7];
    for(unsigned i = 0; i < active_count; i++)
    {
        const unsigned set = merged ? i : sparse[i];
        resources[i] = (VkDescriptorBufferInfo){ set == 6 ? storage.buffer : inputs.buffer, set == 6 ? 0 : set * uniform_stride, 16 };
        writes[i] = (VkWriteDescriptorSet){ .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = sets[i],
            .descriptorCount = 1, .descriptorType = set == 6 ? storage_binding.descriptorType : uniform_binding.descriptorType,
            .pBufferInfo = &resources[i] };
    }
    vkUpdateDescriptorSets(device, active_count, writes, 0, 0);

    Target target_image = target(0, 1, (VkClearColorValue){ 0 });
    Buffer color = buffer(SIZE * SIZE * 4, 1);
    VkPipelineShaderStageCreateInfo stages[] = {
        { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_VERTEX_BIT, .pName = "main" },
        { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_FRAGMENT_BIT, .pName = "main" },
    };
    const VkPipelineVertexInputStateCreateInfo vertex = { .sType = VK_STRUCTURE_TYPE_PIPELINE_VERTEX_INPUT_STATE_CREATE_INFO };
    const VkPipelineInputAssemblyStateCreateInfo assembly = { .sType = VK_STRUCTURE_TYPE_PIPELINE_INPUT_ASSEMBLY_STATE_CREATE_INFO,
        .topology = VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST };
    const VkPipelineViewportStateCreateInfo viewport = { .sType = VK_STRUCTURE_TYPE_PIPELINE_VIEWPORT_STATE_CREATE_INFO,
        .viewportCount = 1, .scissorCount = 1 };
    const VkPipelineRasterizationStateCreateInfo raster = { .sType = VK_STRUCTURE_TYPE_PIPELINE_RASTERIZATION_STATE_CREATE_INFO,
        .polygonMode = VK_POLYGON_MODE_FILL, .lineWidth = 1 };
    const VkPipelineMultisampleStateCreateInfo samples = { .sType = VK_STRUCTURE_TYPE_PIPELINE_MULTISAMPLE_STATE_CREATE_INFO,
        .rasterizationSamples = VK_SAMPLE_COUNT_1_BIT };
    const VkPipelineColorBlendAttachmentState attachment = { .colorWriteMask = 15 };
    const VkPipelineColorBlendStateCreateInfo blend = { .sType = VK_STRUCTURE_TYPE_PIPELINE_COLOR_BLEND_STATE_CREATE_INFO,
        .attachmentCount = 1, .pAttachments = &attachment };
    const VkDynamicState states[] = { VK_DYNAMIC_STATE_VIEWPORT, VK_DYNAMIC_STATE_SCISSOR };
    const VkPipelineDynamicStateCreateInfo dynamic = { .sType = VK_STRUCTURE_TYPE_PIPELINE_DYNAMIC_STATE_CREATE_INFO,
        .dynamicStateCount = 2, .pDynamicStates = states };
    const VkGraphicsPipelineCreateInfo info = { .sType = VK_STRUCTURE_TYPE_GRAPHICS_PIPELINE_CREATE_INFO,
        .stageCount = 2, .pStages = stages, .pVertexInputState = &vertex, .pInputAssemblyState = &assembly,
        .pViewportState = &viewport, .pRasterizationState = &raster, .pMultisampleState = &samples,
        .pColorBlendState = &blend, .pDynamicState = &dynamic, .layout = ordered.layout, .renderPass = target_image.pass };
    stages[0].module = merged ? shader(SPV_stage_memory_order_merged_vert, sizeof SPV_stage_memory_order_merged_vert) :
        shader(SPV_stage_memory_order_high_vert, sizeof SPV_stage_memory_order_high_vert);
    stages[1].module = merged ? shader(SPV_stage_memory_order_merged_frag, sizeof SPV_stage_memory_order_merged_frag) :
        shader(SPV_stage_memory_order_high_frag, sizeof SPV_stage_memory_order_high_frag);
    CHECK(vkCreateGraphicsPipelines(device, VK_NULL_HANDLE, 1, &info, 0, &ordered.pipeline));
    vkDestroyShaderModule(device, stages[0].module, 0);
    vkDestroyShaderModule(device, stages[1].module, 0);
    stages[0].module = shader(SPV_sample_rate_vert, sizeof SPV_sample_rate_vert);
    stages[1].module = shader(SPV_stage_memory_order_high_follow_frag, sizeof SPV_stage_memory_order_high_follow_frag);
    VkPipeline follow;
    CHECK(vkCreateGraphicsPipelines(device, VK_NULL_HANDLE, 1, &info, 0, &follow));
    vkDestroyShaderModule(device, stages[0].module, 0);
    vkDestroyShaderModule(device, stages[1].module, 0);

    VkCommandBuffer cb = begin();
    begin_pass(cb, &target_image, 0, 0, 1);
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, ordered.pipeline);
    for(unsigned i = 0; i < active_count - 1; i++)
        vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, ordered.layout, merged ? i : sparse[i], 1, &sets[i], 0, 0);
    const uint32_t pushes[] = { 7, 11 };
    for(uint32_t draw = 0; draw < 2; draw++)
    {
        const uint32_t offset = (draw + 1) * stride;
        const VkRect2D scissor = { { (int32_t)draw, 0 }, { 1, 1 } };
        vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, ordered.layout, 6, 1, &sets[active_count - 1], 1, &offset);
        vkCmdPushConstants(cb, ordered.layout, both, 0, sizeof pushes[draw], &pushes[draw]);
        vkCmdSetScissor(cb, 0, 1, &scissor);
        vkCmdDraw(cb, 3, 1, 0, 0);
    }
    const VkRect2D scissor = { { 2, 0 }, { 1, 1 } };
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, follow);
    vkCmdSetScissor(cb, 0, 1, &scissor);
    vkCmdDraw(cb, 3, 1, 0, 0);
    vkCmdEndRenderPass(cb);
    barrier(cb);
    const VkBufferCopy copy = { .size = storage.size };
    vkCmdCopyBuffer(cb, storage.buffer, readback.buffer, 1, &copy);
    const VkBufferImageCopy color_copy = { .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .imageExtent = { SIZE, SIZE, 1 } };
    vkCmdCopyImageToBuffer(cb, target_image.color.image, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, color.buffer, 1, &color_copy);
    barrier(cb);
    CHECK(run(cb));

    const uint32_t zero[4] = { 0 };
    EXPECT(!memcmp(readback.map, zero, sizeof zero), "dynamic base storage remains untouched");
    for(uint32_t draw = 0; draw < 2; draw++)
    {
        const uint32_t *words = (const uint32_t *)(readback.map + (draw + 1) * stride);
        const uint32_t payload = 13 + pushes[draw] + (merged ? 9 : 0);
        const uint32_t received = payload + 101 + pushes[draw] + (merged ? 8 : 0);
        if(words[0] != 1 || words[1] != payload || words[3] != draw + 1 ||
            (words[2] != received && !(driver_id == VK_DRIVER_ID_MESA_LLVMPIPE && words[2] == 0)))
        {
            printf("VKTEST high set draw %u words=%u,%u,%u,%u\n", draw, words[0], words[1], words[2], words[3]);
            EXPECT(0, "high set payload, dynamic offset or following pipeline");
        }
        EXPECT(pixel_is(&color, draw, 0, words[2], 0, 0, 0), "ordered fragment color readback");
    }
    EXPECT(pixel_is(&color, 2, 0, 0, 112, 0, 0), "following pipeline preserves push data and binding state");
    if(!failure[0]) printf("VKTEST high sets=7 active=%u draws=3 offsets=%u,%u\n", active_count, stride, 2 * stride);
    vkDestroyPipeline(device, follow, 0);
    vkDestroyDescriptorPool(device, descriptors, 0);
    pipeline_free(&ordered);
    vkDestroyDescriptorSetLayout(device, uniform, 0);
    vkDestroyDescriptorSetLayout(device, empty, 0);
    target_free(&target_image);
    buffer_free(&color);
    buffer_free(&inputs);
    buffer_free(&readback);
    buffer_free(&storage);
    return !!failure[0];
}

static int test_stage_ordering_high_sets(void) { return check_stage_ordering_high_sets(0); }
static int test_stage_ordering_merged_sets(void) { return check_stage_ordering_high_sets(1); }
