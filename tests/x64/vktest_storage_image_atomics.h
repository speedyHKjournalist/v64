static Target atomic_image_msaa_target(void)
{
    const VkFormat format = VK_FORMAT_R8G8B8A8_UNORM;
    Target t = { .samples = 4 };
    t.color = image(format, SIZE, SIZE, 1, VK_SAMPLE_COUNT_4_BIT,
        VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT | VK_IMAGE_USAGE_TRANSIENT_ATTACHMENT_BIT);
    t.resolve = image(format, SIZE, SIZE, 1, VK_SAMPLE_COUNT_1_BIT, VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT);
    t.views[0] = view_of(&t.color, VK_IMAGE_ASPECT_COLOR_BIT);
    t.views[1] = view_of(&t.resolve, VK_IMAGE_ASPECT_COLOR_BIT);
    const VkAttachmentDescription attachments[] = {
        { .format = format, .samples = VK_SAMPLE_COUNT_4_BIT, .loadOp = VK_ATTACHMENT_LOAD_OP_CLEAR,
            .storeOp = VK_ATTACHMENT_STORE_OP_DONT_CARE, .finalLayout = VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL },
        { .format = format, .samples = VK_SAMPLE_COUNT_1_BIT, .loadOp = VK_ATTACHMENT_LOAD_OP_DONT_CARE,
            .storeOp = VK_ATTACHMENT_STORE_OP_STORE, .finalLayout = VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL },
    };
    const VkAttachmentReference color = { 0, VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL };
    const VkAttachmentReference resolve = { 1, VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL };
    const VkSubpassDescription subpass = { .pipelineBindPoint = VK_PIPELINE_BIND_POINT_GRAPHICS,
        .colorAttachmentCount = 1, .pColorAttachments = &color, .pResolveAttachments = &resolve };
    const VkRenderPassCreateInfo pass = { .sType = VK_STRUCTURE_TYPE_RENDER_PASS_CREATE_INFO,
        .attachmentCount = 2, .pAttachments = attachments, .subpassCount = 1, .pSubpasses = &subpass };
    vkCreateRenderPass(device, &pass, 0, &t.pass);
    const VkFramebufferCreateInfo framebuffer = { .sType = VK_STRUCTURE_TYPE_FRAMEBUFFER_CREATE_INFO,
        .renderPass = t.pass, .attachmentCount = 2, .pAttachments = t.views, .width = SIZE, .height = SIZE, .layers = 1 };
    vkCreateFramebuffer(device, &framebuffer, 0, &t.framebuffer);
    return t;
}

static int storage_image_atomics(int msaa)
{
    enum { WIDTH = 4, HEIGHT = 2, WORDS = WIDTH * HEIGHT, COLOR_BYTES = SIZE * SIZE * 4 };
    const VkFormat formats[] = { VK_FORMAT_R32_UINT, VK_FORMAT_R32_SINT };
    const uint32_t initial[][WORDS] = {
        { 31, 42, 319, 0xaabbcdefu, 28, 59, 107, 5009 },
        { 813, -23, 342, -45, 74, 5, -125, -2091 },
    };
    const uint32_t expected[][WORDS] = {
        { 41, 42, 319, 0xaabbcdefu, 28, 59, 113, 5009 },
        { 813, -37, 342, -45, 74, 5, -143, -2091 },
    };
    const VkImageUsageFlags usage = VK_IMAGE_USAGE_STORAGE_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT;
    const VkShaderStageFlags shaders = VK_SHADER_STAGE_VERTEX_BIT | VK_SHADER_STAGE_FRAGMENT_BIT;
    Image images[2];
    VkImageView views[2];
    VkDescriptorSetLayoutBinding bindings[2];
    VkDescriptorImageInfo resources[2];
    for(uint32_t i = 0; i < 2; i++)
    {
        images[i] = image(formats[i], WIDTH, HEIGHT, 1, VK_SAMPLE_COUNT_1_BIT, usage);
        views[i] = view_of(&images[i], VK_IMAGE_ASPECT_COLOR_BIT);
        bindings[i] = (VkDescriptorSetLayoutBinding){ i, VK_DESCRIPTOR_TYPE_STORAGE_IMAGE, 1, shaders, 0 };
        resources[i] = (VkDescriptorImageInfo){ VK_NULL_HANDLE, views[i], VK_IMAGE_LAYOUT_GENERAL };
    }
    Target color = msaa ? atomic_image_msaa_target() : target(0, 1, (VkClearColorValue){ 0 });
    Buffer upload = buffer(sizeof initial, 1), readback = buffer(sizeof expected + COLOR_BYTES, 1);
    memcpy(upload.map, initial, sizeof initial);

    Pipeline p = { 0 };
    const VkDescriptorSetLayoutCreateInfo set_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO,
        .bindingCount = 2, .pBindings = bindings };
    CHECK(vkCreateDescriptorSetLayout(device, &set_info, 0, &p.set_layout));
    const VkPipelineLayoutCreateInfo layout_info = { .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO,
        .setLayoutCount = 1, .pSetLayouts = &p.set_layout };
    CHECK(vkCreatePipelineLayout(device, &layout_info, 0, &p.layout));
    const VkDescriptorPoolSize pool_size = { VK_DESCRIPTOR_TYPE_STORAGE_IMAGE, 2 };
    const VkDescriptorPoolCreateInfo pool_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO,
        .maxSets = 1, .poolSizeCount = 1, .pPoolSizes = &pool_size };
    VkDescriptorPool descriptors;
    CHECK(vkCreateDescriptorPool(device, &pool_info, 0, &descriptors));
    const VkDescriptorSetAllocateInfo alloc = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO,
        .descriptorPool = descriptors, .descriptorSetCount = 1, .pSetLayouts = &p.set_layout };
    VkDescriptorSet set;
    CHECK(vkAllocateDescriptorSets(device, &alloc, &set));
    VkWriteDescriptorSet writes[2];
    for(uint32_t i = 0; i < 2; i++)
        writes[i] = (VkWriteDescriptorSet){ .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = set, .dstBinding = i,
            .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_IMAGE, .pImageInfo = &resources[i] };
    vkUpdateDescriptorSets(device, 2, writes, 0, 0);

    const VkShaderModule vs = shader(SPV_storage_image_atomics_vert, sizeof SPV_storage_image_atomics_vert);
    const VkShaderModule fs = shader(SPV_storage_image_atomics_frag, sizeof SPV_storage_image_atomics_frag);
    const VkBool32 multisampled = msaa;
    const VkSpecializationMapEntry msaa_constant = { 0, 0, sizeof multisampled };
    const VkSpecializationInfo fragment_constants = { 1, &msaa_constant, sizeof multisampled, &multisampled };
    const VkPipelineShaderStageCreateInfo stages[] = {
        { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_VERTEX_BIT, .module = vs, .pName = "main" },
        { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_FRAGMENT_BIT, .module = fs, .pName = "main",
            .pSpecializationInfo = &fragment_constants },
    };
    const VkPipelineVertexInputStateCreateInfo vertex = { .sType = VK_STRUCTURE_TYPE_PIPELINE_VERTEX_INPUT_STATE_CREATE_INFO };
    const VkPipelineInputAssemblyStateCreateInfo assembly = { .sType = VK_STRUCTURE_TYPE_PIPELINE_INPUT_ASSEMBLY_STATE_CREATE_INFO,
        .topology = VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST };
    const VkPipelineViewportStateCreateInfo viewport = { .sType = VK_STRUCTURE_TYPE_PIPELINE_VIEWPORT_STATE_CREATE_INFO,
        .viewportCount = 1, .scissorCount = 1 };
    const VkPipelineRasterizationStateCreateInfo raster = { .sType = VK_STRUCTURE_TYPE_PIPELINE_RASTERIZATION_STATE_CREATE_INFO,
        .polygonMode = VK_POLYGON_MODE_FILL, .lineWidth = 1 };
    const VkSampleMask mask = 1;
    const VkPipelineMultisampleStateCreateInfo ms = { .sType = VK_STRUCTURE_TYPE_PIPELINE_MULTISAMPLE_STATE_CREATE_INFO,
        .rasterizationSamples = msaa ? VK_SAMPLE_COUNT_4_BIT : VK_SAMPLE_COUNT_1_BIT, .pSampleMask = &mask };
    const VkPipelineColorBlendAttachmentState attachment = { .colorWriteMask = 0xF };
    const VkPipelineColorBlendStateCreateInfo blend = { .sType = VK_STRUCTURE_TYPE_PIPELINE_COLOR_BLEND_STATE_CREATE_INFO,
        .attachmentCount = 1, .pAttachments = &attachment };
    const VkDynamicState states[] = { VK_DYNAMIC_STATE_VIEWPORT, VK_DYNAMIC_STATE_SCISSOR };
    const VkPipelineDynamicStateCreateInfo dynamic = { .sType = VK_STRUCTURE_TYPE_PIPELINE_DYNAMIC_STATE_CREATE_INFO,
        .dynamicStateCount = 2, .pDynamicStates = states };
    const VkGraphicsPipelineCreateInfo pipeline_info = { .sType = VK_STRUCTURE_TYPE_GRAPHICS_PIPELINE_CREATE_INFO,
        .stageCount = 2, .pStages = stages, .pVertexInputState = &vertex, .pInputAssemblyState = &assembly,
        .pViewportState = &viewport, .pRasterizationState = &raster, .pMultisampleState = &ms, .pColorBlendState = &blend,
        .pDynamicState = &dynamic, .layout = p.layout, .renderPass = color.pass };
    CHECK(vkCreateGraphicsPipelines(device, VK_NULL_HANDLE, 1, &pipeline_info, 0, &p.pipeline));
    vkDestroyShaderModule(device, fs, 0);
    vkDestroyShaderModule(device, vs, 0);

    VkQueryPool query = VK_NULL_HANDLE;
    const VkQueryPoolCreateInfo query_info = { .sType = VK_STRUCTURE_TYPE_QUERY_POOL_CREATE_INFO,
        .queryType = VK_QUERY_TYPE_OCCLUSION, .queryCount = 1 };
    if(msaa) CHECK(vkCreateQueryPool(device, &query_info, 0, &query));
    VkCommandBuffer cb = begin();
    if(query) vkCmdResetQueryPool(cb, query, 0, 1);
    VkBufferImageCopy copy = { .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .imageExtent = { WIDTH, HEIGHT, 1 } };
    for(uint32_t i = 0; i < 2; i++)
    {
        copy.bufferOffset = i * sizeof initial[0];
        layout(cb, images[i].image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
        vkCmdCopyBufferToImage(cb, upload.buffer, images[i].image, VK_IMAGE_LAYOUT_GENERAL, 1, &copy);
    }
    barrier(cb);
    begin_pass(cb, &color, 0, 0, 1);
    if(query) vkCmdBeginQuery(cb, query, 0, 0);
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, p.pipeline);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, p.layout, 0, 1, &set, 0, 0);
    for(int x = 0; x < 2; x++)
    {
        const VkRect2D scissor = { { x, 0 }, { 1, 1 } };
        vkCmdSetScissor(cb, 0, 1, &scissor);
        vkCmdDraw(cb, 3, 1, 0, 0);
    }
    if(query) vkCmdEndQuery(cb, query, 0);
    vkCmdEndRenderPass(cb);
    barrier(cb);
    for(uint32_t i = 0; i < 2; i++)
    {
        copy.bufferOffset = COLOR_BYTES + i * sizeof expected[0];
        vkCmdCopyImageToBuffer(cb, images[i].image, VK_IMAGE_LAYOUT_GENERAL, readback.buffer, 1, &copy);
    }
    copy.bufferOffset = 0;
    copy.imageExtent = (VkExtent3D){ SIZE, SIZE, 1 };
    vkCmdCopyImageToBuffer(cb, msaa ? color.resolve.image : color.color.image,
        VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, readback.buffer, 1, &copy);
    barrier(cb);
    CHECK(run(cb));

    const uint32_t *words = (const uint32_t *)(readback.map + COLOR_BYTES);
    EXPECT(!memcmp(words, expected[0], sizeof expected[0]), "R32_UINT vertex and fragment atomic image bytes");
    EXPECT(!memcmp(words + WORDS, expected[1], sizeof expected[1]), "R32_SINT vertex and fragment atomic image bytes");
    const int green = msaa ? 64 : 255, blue = msaa ? 191 : 0;
    EXPECT(pixel_is(&readback, 0, 0, 0, green, blue, msaa) && pixel_is(&readback, 1, 0, 0, green, blue, msaa) &&
        pixel_is(&readback, 2, 0, 0, 0, 255, 0), "fragment atomic return values and retained attachment bytes");
    if(failure[0]) printf("VKTEST image words vertex=%u,%d fragment=%u,%d pixels=%08x,%08x,%08x\n",
        words[0], (int32_t)words[WORDS + 1], words[6], (int32_t)words[WORDS + 6],
        ((uint32_t *)readback.map)[0], ((uint32_t *)readback.map)[1], ((uint32_t *)readback.map)[2]);
    if(!failure[0]) printf("VKTEST storage-image-atomics draws=2 imageBytes=%u\n", (unsigned)sizeof expected);
    if(query)
    {
        uint64_t samples = 0;
        CHECK(vkGetQueryPoolResults(device, query, 0, 1, sizeof samples, &samples, sizeof samples,
            VK_QUERY_RESULT_64_BIT | VK_QUERY_RESULT_WAIT_BIT));
        EXPECT(samples >= (driver_id == VK_DRIVER_ID_MESA_VENUS ? 2u : 1u), "occlusion query survives the render pass splits");
        if(!failure[0]) printf("VKTEST storage-image-atomics-msaa resolvedPixels=2 samples=%llu\n", (unsigned long long)samples);
        vkDestroyQueryPool(device, query, 0);
    }
    vkDestroyDescriptorPool(device, descriptors, 0);
    pipeline_free(&p);
    target_free(&color);
    buffer_free(&upload);
    buffer_free(&readback);
    for(unsigned i = 0; i < 2; i++)
    {
        vkDestroyImageView(device, views[i], 0);
        image_free(&images[i]);
    }
    return !!failure[0];
}

static int test_storage_image_atomics(void) { return storage_image_atomics(0); }
static int test_storage_image_atomics_msaa(void) { return storage_image_atomics(1); }
