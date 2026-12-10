enum { ATOMIC_TILE = 8, ATOMIC_PIXELS = ATOMIC_TILE * ATOMIC_TILE, ATOMIC_WORDS = 1 + ATOMIC_PIXELS * 9 };

static void verify_fragment_atomics(const uint32_t *storage, unsigned draw, Buffer *image)
{
    uint8_t seen[ATOMIC_PIXELS] = { 0 };
    EXPECT(storage[0] == (draw + 1) * ATOMIC_PIXELS, "fragment atomic counter");
    for(unsigned i = 0; i < ATOMIC_PIXELS; i++)
    {
        const uint32_t prior = draw ? 48 : 17 + i;
        const uint32_t expected[] = { prior, prior + 1, 240, 250, 58, 51, 48 };
        const uint32_t *records = storage + 1 + ATOMIC_PIXELS + i * 8;
        const uint32_t ticket = records[0] - draw * ATOMIC_PIXELS;
        EXPECT(ticket < ATOMIC_PIXELS && !seen[ticket], "fragment atomic return values must form a permutation");
        if(ticket < ATOMIC_PIXELS) seen[ticket] = 1;
        EXPECT(storage[1 + i] == 48 && !memcmp(records + 1, expected, sizeof expected), "fragment atomic values and storage visibility");
        const uint8_t *p = pixel(image, i % ATOMIC_TILE, i / ATOMIC_TILE);
        EXPECT(p[0] == 48 && p[1] == prior && p[2] == 0 && p[3] == 255, "fragment colors record atomic operations and cross-draw visibility");
    }
}

static int test_fragment_atomics(void)
{
    Target color[2] = { target(0, 1, (VkClearColorValue){ 0 }), target(0, 1, (VkClearColorValue){ 0 }) };
    Buffer storage = buffer(ATOMIC_WORDS * 4, 1), capture = buffer(ATOMIC_WORDS * 8, 1), image = buffer(SIZE * SIZE * 4, 1);
    if(!storage.map || !capture.map || !image.map) return 1;
    uint32_t *initial = (uint32_t *)storage.map;
    initial[0] = 0;
    for(unsigned i = 0; i < ATOMIC_PIXELS; i++) initial[1 + i] = 17 + i;
    memset(initial + 1 + ATOMIC_PIXELS, 0xff, 32 * ATOMIC_PIXELS);

    Pipeline p = { 0 };
    const VkDescriptorSetLayoutBinding binding = { 0, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_FRAGMENT_BIT, 0 };
    const VkDescriptorSetLayoutCreateInfo set_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO,
        .bindingCount = 1, .pBindings = &binding };
    CHECK(vkCreateDescriptorSetLayout(device, &set_info, 0, &p.set_layout));
    const VkPipelineLayoutCreateInfo layout_info = { .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO,
        .setLayoutCount = 1, .pSetLayouts = &p.set_layout };
    CHECK(vkCreatePipelineLayout(device, &layout_info, 0, &p.layout));
    const VkDescriptorPoolSize size = { VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1 };
    const VkDescriptorPoolCreateInfo pool_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO,
        .maxSets = 1, .poolSizeCount = 1, .pPoolSizes = &size };
    VkDescriptorPool dpool;
    CHECK(vkCreateDescriptorPool(device, &pool_info, 0, &dpool));
    const VkDescriptorSetAllocateInfo alloc = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO, .descriptorPool = dpool,
        .descriptorSetCount = 1, .pSetLayouts = &p.set_layout };
    VkDescriptorSet set;
    CHECK(vkAllocateDescriptorSets(device, &alloc, &set));
    const VkDescriptorBufferInfo buffer_info = { storage.buffer, 0, storage.size };
    const VkWriteDescriptorSet write = { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = set, .descriptorCount = 1,
        .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &buffer_info };
    vkUpdateDescriptorSets(device, 1, &write, 0, 0);

    const VkShaderModule vs = shader(SPV_sample_rate_vert, sizeof SPV_sample_rate_vert);
    const VkShaderModule fs = device_scope_probe ? shader(SPV_vulkan_fragment_device_atomics_frag, sizeof SPV_vulkan_fragment_device_atomics_frag) :
        shader(SPV_vulkan_fragment_queue_atomics_frag, sizeof SPV_vulkan_fragment_queue_atomics_frag);
    const VkPipelineShaderStageCreateInfo stages[] = {
        { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_VERTEX_BIT, .module = vs, .pName = "main" },
        { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_FRAGMENT_BIT, .module = fs, .pName = "main" },
    };
    const VkPipelineVertexInputStateCreateInfo vertex = { .sType = VK_STRUCTURE_TYPE_PIPELINE_VERTEX_INPUT_STATE_CREATE_INFO };
    const VkPipelineInputAssemblyStateCreateInfo assembly = { .sType = VK_STRUCTURE_TYPE_PIPELINE_INPUT_ASSEMBLY_STATE_CREATE_INFO,
        .topology = VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST };
    const VkPipelineViewportStateCreateInfo viewport = { .sType = VK_STRUCTURE_TYPE_PIPELINE_VIEWPORT_STATE_CREATE_INFO,
        .viewportCount = 1, .scissorCount = 1 };
    const VkPipelineRasterizationStateCreateInfo raster = { .sType = VK_STRUCTURE_TYPE_PIPELINE_RASTERIZATION_STATE_CREATE_INFO,
        .polygonMode = VK_POLYGON_MODE_FILL, .lineWidth = 1 };
    const VkPipelineMultisampleStateCreateInfo ms = { .sType = VK_STRUCTURE_TYPE_PIPELINE_MULTISAMPLE_STATE_CREATE_INFO,
        .rasterizationSamples = VK_SAMPLE_COUNT_1_BIT };
    const VkPipelineColorBlendAttachmentState attachment = { .colorWriteMask = 0xF };
    const VkPipelineColorBlendStateCreateInfo blend = { .sType = VK_STRUCTURE_TYPE_PIPELINE_COLOR_BLEND_STATE_CREATE_INFO,
        .attachmentCount = 1, .pAttachments = &attachment };
    const VkDynamicState states[] = { VK_DYNAMIC_STATE_VIEWPORT, VK_DYNAMIC_STATE_SCISSOR };
    const VkPipelineDynamicStateCreateInfo dynamic = { .sType = VK_STRUCTURE_TYPE_PIPELINE_DYNAMIC_STATE_CREATE_INFO,
        .dynamicStateCount = 2, .pDynamicStates = states };
    const VkGraphicsPipelineCreateInfo info = { .sType = VK_STRUCTURE_TYPE_GRAPHICS_PIPELINE_CREATE_INFO,
        .stageCount = 2, .pStages = stages, .pVertexInputState = &vertex, .pInputAssemblyState = &assembly,
        .pViewportState = &viewport, .pRasterizationState = &raster, .pMultisampleState = &ms, .pColorBlendState = &blend,
        .pDynamicState = &dynamic, .layout = p.layout, .renderPass = color[0].pass };
    CHECK(vkCreateGraphicsPipelines(device, VK_NULL_HANDLE, 1, &info, 0, &p.pipeline));
    const VkRect2D tile = { { 0, 0 }, { ATOMIC_TILE, ATOMIC_TILE } };
    VkCommandBuffer cb = begin();
    for(unsigned draw = 0; draw < 2; draw++)
    {
        begin_pass(cb, &color[draw], 0, 0, 0);
        vkCmdSetScissor(cb, 0, 1, &tile);
        vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, p.pipeline);
        vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, p.layout, 0, 1, &set, 0, 0);
        vkCmdDraw(cb, 3, 1, 0, 0);
        vkCmdEndRenderPass(cb);
        const VkBufferMemoryBarrier written = { .sType = VK_STRUCTURE_TYPE_BUFFER_MEMORY_BARRIER,
            .srcAccessMask = VK_ACCESS_SHADER_WRITE_BIT, .dstAccessMask = VK_ACCESS_SHADER_READ_BIT | VK_ACCESS_SHADER_WRITE_BIT | VK_ACCESS_TRANSFER_READ_BIT,
            .srcQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED, .dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED, .buffer = storage.buffer, .size = storage.size };
        vkCmdPipelineBarrier(cb, VK_PIPELINE_STAGE_FRAGMENT_SHADER_BIT, VK_PIPELINE_STAGE_FRAGMENT_SHADER_BIT | VK_PIPELINE_STAGE_TRANSFER_BIT,
            0, 0, 0, 1, &written, 0, 0);
        const VkBufferCopy copy = { .dstOffset = draw * storage.size, .size = storage.size };
        vkCmdCopyBuffer(cb, storage.buffer, capture.buffer, 1, &copy);
        barrier(cb);
    }
    CHECK(run(cb));
    for(unsigned draw = 0; draw < 2; draw++)
    {
        CHECK(read_target(&color[draw], &image));
        verify_fragment_atomics((const uint32_t *)capture.map + draw * ATOMIC_WORDS, draw, &image);
    }
    if(!failure[0]) printf("VKTEST memory-model-fragment-atomics ok scope=%s draws=2 pixels=128 operations=8 tickets=128 storageWords=1154\n",
        device_scope_probe ? "device" : "queue-family");
    else printf("VKTEST memory-model-fragment-atomics %s\n", failure);
    vkDestroyShaderModule(device, fs, 0);
    vkDestroyShaderModule(device, vs, 0);
    vkDestroyDescriptorPool(device, dpool, 0);
    pipeline_free(&p);
    buffer_free(&image);
    buffer_free(&capture);
    buffer_free(&storage);
    target_free(&color[1]);
    target_free(&color[0]);
    return !!failure[0];
}
