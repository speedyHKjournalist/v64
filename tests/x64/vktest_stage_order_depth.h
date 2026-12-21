static int verify_stage_ordering_depth(int early, int queries)
{
    PFN_vkCmdBeginRendering begin_rendering = (PFN_vkCmdBeginRendering)vkGetDeviceProcAddr(device, "vkCmdBeginRendering");
    PFN_vkCmdEndRendering end_rendering = (PFN_vkCmdEndRendering)vkGetDeviceProcAddr(device, "vkCmdEndRendering");
    if(!begin_rendering || !end_rendering) { EXPECT(0, "core dynamic rendering is required"); return 1; }
    struct OrderedDepth {
        uint32_t vertices, fragments, guard[2], payload[2], observed;
        float depth[6];
        uint32_t visible_guard[2], visible_payload[2];
    };
    Buffer storage = buffer(sizeof(struct OrderedDepth), 1), readback = buffer(sizeof(struct OrderedDepth), 1);
    Buffer pixels = buffer(24, 1);
    if(!storage.map || !readback.map || !pixels.map) return 1;
    memset(storage.map, 0, storage.size);
    const VkFormat color_format = VK_FORMAT_R8G8B8A8_UNORM, depth_format = VK_FORMAT_D32_SFLOAT;
    Image color = image(color_format, 3, 1, 1, VK_SAMPLE_COUNT_1_BIT, VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT);
    Image depth = image(depth_format, 3, 1, 1, VK_SAMPLE_COUNT_1_BIT, VK_IMAGE_USAGE_DEPTH_STENCIL_ATTACHMENT_BIT |
        (queries ? VK_IMAGE_USAGE_TRANSIENT_ATTACHMENT_BIT : VK_IMAGE_USAGE_TRANSFER_SRC_BIT));
    const VkImageView color_view = view_of(&color, VK_IMAGE_ASPECT_COLOR_BIT), depth_view = view_of(&depth, VK_IMAGE_ASPECT_DEPTH_BIT);
    Pipeline p = { 0 };
    VkDescriptorPool pool;
    VkDescriptorSet set;
    if(graphics_memory_set(&p, &storage, 1, 0, &pool, &set)) return 1;
    const VkShaderModule vs = shader(SPV_stage_memory_order_depth_vert, sizeof SPV_stage_memory_order_depth_vert);
    const VkShaderModule fs = early ? shader(SPV_stage_memory_order_depth_early_frag, sizeof SPV_stage_memory_order_depth_early_frag) :
        shader(SPV_stage_memory_order_depth_frag, sizeof SPV_stage_memory_order_depth_frag);
    VkPipelineShaderStageCreateInfo stages[] = {
        { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_VERTEX_BIT, .module = vs, .pName = "main" },
        { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_FRAGMENT_BIT, .module = fs, .pName = "main" },
    };
    const VkPipelineVertexInputStateCreateInfo vertex = { .sType = VK_STRUCTURE_TYPE_PIPELINE_VERTEX_INPUT_STATE_CREATE_INFO };
    const VkPipelineInputAssemblyStateCreateInfo assembly = { .sType = VK_STRUCTURE_TYPE_PIPELINE_INPUT_ASSEMBLY_STATE_CREATE_INFO,
        .topology = VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST };
    const VkViewport vp = { 0, 0, 2, 1, 0, 1 };
    const VkRect2D scissor = { { 0, 0 }, { 2, 1 } };
    const VkPipelineViewportStateCreateInfo viewport = { .sType = VK_STRUCTURE_TYPE_PIPELINE_VIEWPORT_STATE_CREATE_INFO,
        .viewportCount = 1, .pViewports = &vp, .scissorCount = 1, .pScissors = &scissor };
    const VkDynamicState scissor_state = VK_DYNAMIC_STATE_SCISSOR;
    const VkPipelineDynamicStateCreateInfo dynamic = { .sType = VK_STRUCTURE_TYPE_PIPELINE_DYNAMIC_STATE_CREATE_INFO,
        .dynamicStateCount = 1, .pDynamicStates = &scissor_state };
    const VkPipelineRasterizationStateCreateInfo raster = { .sType = VK_STRUCTURE_TYPE_PIPELINE_RASTERIZATION_STATE_CREATE_INFO,
        .polygonMode = VK_POLYGON_MODE_FILL, .lineWidth = 1 };
    const VkPipelineMultisampleStateCreateInfo ms = { .sType = VK_STRUCTURE_TYPE_PIPELINE_MULTISAMPLE_STATE_CREATE_INFO,
        .rasterizationSamples = VK_SAMPLE_COUNT_1_BIT };
    const VkPipelineDepthStencilStateCreateInfo z = { .sType = VK_STRUCTURE_TYPE_PIPELINE_DEPTH_STENCIL_STATE_CREATE_INFO,
        .depthTestEnable = VK_TRUE, .depthWriteEnable = VK_TRUE, .depthCompareOp = VK_COMPARE_OP_LESS };
    const VkPipelineColorBlendAttachmentState attachment = { .colorWriteMask = 0xf };
    const VkPipelineColorBlendStateCreateInfo blend = { .sType = VK_STRUCTURE_TYPE_PIPELINE_COLOR_BLEND_STATE_CREATE_INFO,
        .attachmentCount = 1, .pAttachments = &attachment };
    const VkPipelineRenderingCreateInfo rendering = { .sType = VK_STRUCTURE_TYPE_PIPELINE_RENDERING_CREATE_INFO,
        .colorAttachmentCount = 1, .pColorAttachmentFormats = &color_format, .depthAttachmentFormat = depth_format };
    const VkGraphicsPipelineCreateInfo info = { .sType = VK_STRUCTURE_TYPE_GRAPHICS_PIPELINE_CREATE_INFO, .pNext = &rendering,
        .stageCount = 2, .pStages = stages, .pVertexInputState = &vertex, .pInputAssemblyState = &assembly,
        .pViewportState = &viewport, .pRasterizationState = &raster, .pMultisampleState = &ms, .pDepthStencilState = &z,
        .pColorBlendState = &blend, .pDynamicState = queries ? &dynamic : NULL, .layout = p.layout };
    const int ordered = driver_id == VK_DRIVER_ID_MESA_VENUS;
    CHECK(vkCreateGraphicsPipelines(device, VK_NULL_HANDLE, 1, &info, 0, &p.pipeline));

    const VkRenderingAttachmentInfo render_color = { .sType = VK_STRUCTURE_TYPE_RENDERING_ATTACHMENT_INFO, .imageView = color_view,
        .imageLayout = VK_IMAGE_LAYOUT_GENERAL, .loadOp = VK_ATTACHMENT_LOAD_OP_CLEAR, .storeOp = VK_ATTACHMENT_STORE_OP_STORE,
        .clearValue.color.float32 = { 10.0f / 255.0f, 0, 0, 1 } };
    const VkRenderingAttachmentInfo render_depth = { .sType = VK_STRUCTURE_TYPE_RENDERING_ATTACHMENT_INFO, .imageView = depth_view,
        .imageLayout = VK_IMAGE_LAYOUT_GENERAL, .loadOp = VK_ATTACHMENT_LOAD_OP_CLEAR,
        .storeOp = queries ? VK_ATTACHMENT_STORE_OP_DONT_CARE : VK_ATTACHMENT_STORE_OP_STORE,
        .clearValue.depthStencil = { 1, 0 } };
    const VkRenderingInfo area = { .sType = VK_STRUCTURE_TYPE_RENDERING_INFO, .renderArea = { { 0, 0 }, { 3, 1 } },
        .layerCount = 1, .colorAttachmentCount = 1, .pColorAttachments = &render_color, .pDepthAttachment = &render_depth };
    VkCommandBuffer cb = begin();
    VkQueryPool occlusion = VK_NULL_HANDLE;
    Buffer indirect = { 0 }, results = { 0 };
    if(queries)
    {
        const VkQueryPoolCreateInfo query_info = { .sType = VK_STRUCTURE_TYPE_QUERY_POOL_CREATE_INFO,
            .queryType = VK_QUERY_TYPE_OCCLUSION, .queryCount = 3 };
        CHECK(vkCreateQueryPool(device, &query_info, 0, &occlusion));
        indirect = buffer(sizeof(VkDrawIndirectCommand), 1);
        const VkDrawIndirectCommand command = { .vertexCount = 3, .instanceCount = 1 };
        memcpy(indirect.map, &command, sizeof command);
        results = buffer(6 * sizeof(uint64_t), 1);
        vkCmdResetQueryPool(cb, occlusion, 0, 3);
    }
    layout(cb, color.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    layout(cb, depth.image, VK_IMAGE_ASPECT_DEPTH_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    begin_rendering(cb, &area);
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, p.pipeline);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, p.layout, 0, 1, &set, 0, 0);
    if(queries)
    {
        const VkRect2D columns[] = { { { 0, 0 }, { 1, 1 } }, { { 1, 0 }, { 1, 1 } } };
        // Both pixels belong to one query, across an indirect argument read.
        vkCmdBeginQuery(cb, occlusion, 0, 0);
        vkCmdSetScissor(cb, 0, 1, &columns[0]);
        vkCmdDraw(cb, 3, 1, 0, 0);
        vkCmdSetScissor(cb, 0, 1, &columns[1]);
        vkCmdDrawIndirect(cb, indirect.buffer, 0, 1, sizeof(VkDrawIndirectCommand));
        vkCmdEndQuery(cb, occlusion, 0);
        vkCmdSetScissor(cb, 0, 1, &scissor);
        vkCmdBeginQuery(cb, occlusion, 1, 0);
        vkCmdDraw(cb, 3, 1, 3, 0);
        vkCmdEndQuery(cb, occlusion, 1);
        vkCmdBeginQuery(cb, occlusion, 2, 0);
        vkCmdDraw(cb, 3, 1, 6, 0);
        vkCmdEndQuery(cb, occlusion, 2);
    }
    else vkCmdDraw(cb, 9, 1, 0, 0);
    end_rendering(cb);
    barrier(cb);
    const VkBufferCopy transfer = { .size = storage.size };
    vkCmdCopyBuffer(cb, storage.buffer, readback.buffer, 1, &transfer);
    VkBufferImageCopy image_copy = { .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .imageExtent = { 3, 1, 1 } };
    vkCmdCopyImageToBuffer(cb, color.image, VK_IMAGE_LAYOUT_GENERAL, pixels.buffer, 1, &image_copy);
    if(queries) vkCmdCopyQueryPoolResults(cb, occlusion, 0, 3, results.buffer, 0, 2 * sizeof(uint64_t),
        VK_QUERY_RESULT_64_BIT | VK_QUERY_RESULT_WAIT_BIT | VK_QUERY_RESULT_WITH_AVAILABILITY_BIT);
    else
    {
        image_copy.imageSubresource.aspectMask = VK_IMAGE_ASPECT_DEPTH_BIT;
        image_copy.bufferOffset = 12;
        vkCmdCopyImageToBuffer(cb, depth.image, VK_IMAGE_LAYOUT_GENERAL, pixels.buffer, 1, &image_copy);
    }
    barrier(cb);
    CHECK(run(cb));
    const struct OrderedDepth *data = (const struct OrderedDepth *)readback.map;
    const float *resolved_depth = (const float *)(pixels.map + 12);
    EXPECT(data->vertices == (queries ? 12u : 9u) && data->fragments == (early ? 3u : 5u), "fragment invocations follow the depth execution mode (%u/%u)",
        data->vertices, data->fragments);
    for(unsigned x = 0; x < 2; x++)
    {
        EXPECT(data->visible_guard[x] == 1 && data->visible_payload[x] == 51 + x, "visible fragments published their payload");
        EXPECT(data->guard[x] == (early ? 0u : 1u) && data->payload[x] == (early ? 0u : 71 + x), "occluded fragment side effects for the selected mode");
        EXPECT(data->depth[x] == 0.5f && data->depth[2 + x] == (early ? 0.0f : 0.75f), "guest fragment received the rasterized depth");
    }
    EXPECT(data->depth[4] == 0.25f && data->depth[5] == 0, "only the covered final pixel was shaded");
    const unsigned acquired = early ? 51 : 71;
    EXPECT(data->observed == acquired || (!ordered && (data->observed == 0 || data->observed == 51)),
        "the last primitive acquired the payload permitted by depth visibility");
    EXPECT(pixels.map[0] == data->observed && pixels.map[4] == 41 && pixels.map[8] == 10, "only the depth-passing fragments wrote color");
    if(queries)
    {
        uint64_t host[3];
        CHECK(vkGetQueryPoolResults(device, occlusion, 0, 3, sizeof host, host, sizeof(uint64_t), VK_QUERY_RESULT_64_BIT | VK_QUERY_RESULT_WAIT_BIT));
        const uint64_t *copied = (const uint64_t *)results.map;
        EXPECT(host[0] && !host[1] && host[2], "visible and occluded queries (%llu,%llu,%llu)",
            (unsigned long long)host[0], (unsigned long long)host[1], (unsigned long long)host[2]);
        if(ordered) EXPECT(host[0] == 2 && host[2] == 1, "native query segments count each visible sample once");
        for(unsigned i = 0; i < 3; i++) EXPECT(copied[2 * i] == host[i] && copied[2 * i + 1], "query copy and availability %u", i);
        if(!failure[0]) printf("VKTEST stage-order-queries mode=%s samples=%llu,%llu,%llu transient=1\n", early ? "early" : "late",
            (unsigned long long)host[0], (unsigned long long)host[1], (unsigned long long)host[2]);
        vkDestroyQueryPool(device, occlusion, 0);
        buffer_free(&indirect);
        buffer_free(&results);
    }
    else
    {
        EXPECT(resolved_depth[0] == 0.25f && resolved_depth[1] == 0.5f && resolved_depth[2] == 1.0f,
            "actual depth attachment contains both winning depths and the untouched clear");
        if(!failure[0]) printf("VKTEST stage-order-depth mode=%s vertices=9 fragments=%u occluded=%u acquired=%u depths=0.25,0.5,1\n",
            early ? "early" : "late", data->fragments, data->guard[0] + data->guard[1], data->observed);
    }
    vkDestroyShaderModule(device, fs, 0);
    vkDestroyShaderModule(device, vs, 0);
    vkDestroyDescriptorPool(device, pool, 0);
    pipeline_free(&p);
    vkDestroyImageView(device, color_view, 0);
    vkDestroyImageView(device, depth_view, 0);
    image_free(&color);
    image_free(&depth);
    buffer_free(&pixels);
    buffer_free(&readback);
    buffer_free(&storage);
    return !!failure[0];
}

static int test_stage_ordering_depth(void)
{
    return verify_stage_ordering_depth(0, 0) || verify_stage_ordering_depth(1, 0);
}

static int test_stage_ordering_queries(void)
{
    return verify_stage_ordering_depth(0, 1) || verify_stage_ordering_depth(1, 1);
}
