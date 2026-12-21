static int verify_stage_ordering_stencil(VkFormat format, int early)
{
    PFN_vkCmdBeginRendering begin_rendering = (PFN_vkCmdBeginRendering)vkGetDeviceProcAddr(device, "vkCmdBeginRendering");
    PFN_vkCmdEndRendering end_rendering = (PFN_vkCmdEndRendering)vkGetDeviceProcAddr(device, "vkCmdEndRendering");
    if(!begin_rendering || !end_rendering) { EXPECT(0, "core dynamic rendering is required"); return 1; }
    struct OrderedStencil {
        uint32_t vertices, fragments, guard[6], payload[6], observed[3], faces[7];
    };
    const int combined = format == VK_FORMAT_D24_UNORM_S8_UINT;
    const VkImageAspectFlags aspects = VK_IMAGE_ASPECT_STENCIL_BIT | (combined ? VK_IMAGE_ASPECT_DEPTH_BIT : 0);
    Buffer storage = buffer(sizeof(struct OrderedStencil), 1), readback = buffer(sizeof(struct OrderedStencil), 1);
    Buffer pixels = buffer(16, 1);
    if(!storage.map || !readback.map || !pixels.map) return 1;
    memset(storage.map, 0, storage.size);
    const VkFormat color_format = VK_FORMAT_R8G8B8A8_UNORM;
    Image color = image(color_format, 3, 1, 1, VK_SAMPLE_COUNT_1_BIT, VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT);
    Image stencil = image(format, 3, 1, 1, VK_SAMPLE_COUNT_1_BIT, VK_IMAGE_USAGE_DEPTH_STENCIL_ATTACHMENT_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT);
    const VkImageView color_view = view_of(&color, VK_IMAGE_ASPECT_COLOR_BIT), stencil_view = view_of(&stencil, aspects);
    Pipeline p = { 0 };
    VkDescriptorPool pool;
    VkDescriptorSet set;
    if(graphics_memory_set(&p, &storage, 1, 0, &pool, &set)) return 1;
    const VkShaderModule vs = shader(SPV_stage_memory_order_stencil_vert, sizeof SPV_stage_memory_order_stencil_vert);
    const VkShaderModule fs = early ? shader(SPV_stage_memory_order_stencil_early_frag, sizeof SPV_stage_memory_order_stencil_early_frag) :
        shader(SPV_stage_memory_order_stencil_frag, sizeof SPV_stage_memory_order_stencil_frag);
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
    const VkPipelineRasterizationStateCreateInfo raster = { .sType = VK_STRUCTURE_TYPE_PIPELINE_RASTERIZATION_STATE_CREATE_INFO,
        .polygonMode = VK_POLYGON_MODE_FILL, .frontFace = VK_FRONT_FACE_CLOCKWISE, .lineWidth = 1 };
    const VkPipelineMultisampleStateCreateInfo ms = { .sType = VK_STRUCTURE_TYPE_PIPELINE_MULTISAMPLE_STATE_CREATE_INFO,
        .rasterizationSamples = VK_SAMPLE_COUNT_1_BIT };
    const VkPipelineDepthStencilStateCreateInfo z = { .sType = VK_STRUCTURE_TYPE_PIPELINE_DEPTH_STENCIL_STATE_CREATE_INFO,
        .depthTestEnable = combined, .depthWriteEnable = combined, .depthCompareOp = VK_COMPARE_OP_LESS,
        .stencilTestEnable = VK_TRUE,
        .front = { .failOp = VK_STENCIL_OP_KEEP, .passOp = VK_STENCIL_OP_REPLACE, .depthFailOp = VK_STENCIL_OP_KEEP,
            .compareOp = VK_COMPARE_OP_EQUAL, .compareMask = 0x0f, .writeMask = 0xf0, .reference = 0x30 },
        .back = { .failOp = VK_STENCIL_OP_REPLACE, .passOp = VK_STENCIL_OP_INCREMENT_AND_CLAMP, .depthFailOp = VK_STENCIL_OP_INVERT,
            .compareOp = VK_COMPARE_OP_EQUAL, .compareMask = 0xf0, .writeMask = 0xf7, .reference = 0x47 } };
    const VkDynamicState stencil_states[] = { VK_DYNAMIC_STATE_STENCIL_COMPARE_MASK, VK_DYNAMIC_STATE_STENCIL_WRITE_MASK,
        VK_DYNAMIC_STATE_STENCIL_REFERENCE };
    const VkPipelineDynamicStateCreateInfo dynamic = { .sType = VK_STRUCTURE_TYPE_PIPELINE_DYNAMIC_STATE_CREATE_INFO,
        .dynamicStateCount = 3, .pDynamicStates = stencil_states };
    const int dynamic_masks = !combined && early;
    const VkPipelineColorBlendAttachmentState attachment = { .colorWriteMask = 0xf };
    const VkPipelineColorBlendStateCreateInfo blend = { .sType = VK_STRUCTURE_TYPE_PIPELINE_COLOR_BLEND_STATE_CREATE_INFO,
        .attachmentCount = 1, .pAttachments = &attachment };
    const VkPipelineRenderingCreateInfo rendering = { .sType = VK_STRUCTURE_TYPE_PIPELINE_RENDERING_CREATE_INFO,
        .colorAttachmentCount = 1, .pColorAttachmentFormats = &color_format, .depthAttachmentFormat = combined ? format : VK_FORMAT_UNDEFINED, .stencilAttachmentFormat = format };
    const VkGraphicsPipelineCreateInfo info = { .sType = VK_STRUCTURE_TYPE_GRAPHICS_PIPELINE_CREATE_INFO, .pNext = &rendering,
        .stageCount = 2, .pStages = stages, .pVertexInputState = &vertex, .pInputAssemblyState = &assembly,
        .pViewportState = &viewport, .pRasterizationState = &raster, .pMultisampleState = &ms, .pDepthStencilState = &z,
        .pColorBlendState = &blend, .pDynamicState = dynamic_masks ? &dynamic : NULL, .layout = p.layout };
    const int ordered = driver_id == VK_DRIVER_ID_MESA_VENUS;
    CHECK(vkCreateGraphicsPipelines(device, VK_NULL_HANDLE, 1, &info, 0, &p.pipeline));

    const VkRenderingAttachmentInfo render_color = { .sType = VK_STRUCTURE_TYPE_RENDERING_ATTACHMENT_INFO, .imageView = color_view,
        .imageLayout = VK_IMAGE_LAYOUT_GENERAL, .loadOp = VK_ATTACHMENT_LOAD_OP_CLEAR, .storeOp = VK_ATTACHMENT_STORE_OP_STORE,
        .clearValue.color.float32 = { 10.0f / 255.0f, 0, 0, 1 } };
    const VkRenderingAttachmentInfo render_stencil = { .sType = VK_STRUCTURE_TYPE_RENDERING_ATTACHMENT_INFO, .imageView = stencil_view,
        .imageLayout = VK_IMAGE_LAYOUT_GENERAL, .loadOp = VK_ATTACHMENT_LOAD_OP_CLEAR, .storeOp = VK_ATTACHMENT_STORE_OP_STORE,
        .clearValue.depthStencil = { 1, 0xa0 } };
    const VkRenderingInfo area = { .sType = VK_STRUCTURE_TYPE_RENDERING_INFO, .renderArea = { { 0, 0 }, { 3, 1 } },
        .layerCount = 1, .colorAttachmentCount = 1, .pColorAttachments = &render_color, .pDepthAttachment = combined ? &render_stencil : NULL,
        .pStencilAttachment = &render_stencil };
    VkCommandBuffer cb = begin();
    layout(cb, color.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    layout(cb, stencil.image, aspects, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    begin_rendering(cb, &area);
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, p.pipeline);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, p.layout, 0, 1, &set, 0, 0);
    if(dynamic_masks)
    {
        vkCmdSetStencilCompareMask(cb, VK_STENCIL_FACE_FRONT_BIT, z.front.compareMask);
        vkCmdSetStencilCompareMask(cb, VK_STENCIL_FACE_BACK_BIT, z.back.compareMask);
        vkCmdSetStencilWriteMask(cb, VK_STENCIL_FACE_FRONT_BIT, z.front.writeMask);
        vkCmdSetStencilWriteMask(cb, VK_STENCIL_FACE_BACK_BIT, z.back.writeMask);
        vkCmdSetStencilReference(cb, VK_STENCIL_FACE_FRONT_BIT, z.front.reference);
        vkCmdSetStencilReference(cb, VK_STENCIL_FACE_BACK_BIT, z.back.reference);
    }
    vkCmdDraw(cb, 12, 1, 0, 0);
    end_rendering(cb);
    barrier(cb);
    const VkBufferCopy transfer = { .size = storage.size };
    vkCmdCopyBuffer(cb, storage.buffer, readback.buffer, 1, &transfer);
    VkBufferImageCopy image_copy = { .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .imageExtent = { 3, 1, 1 } };
    vkCmdCopyImageToBuffer(cb, color.image, VK_IMAGE_LAYOUT_GENERAL, pixels.buffer, 1, &image_copy);
    image_copy.imageSubresource.aspectMask = VK_IMAGE_ASPECT_STENCIL_BIT;
    image_copy.bufferOffset = 12;
    vkCmdCopyImageToBuffer(cb, stencil.image, VK_IMAGE_LAYOUT_GENERAL, pixels.buffer, 1, &image_copy);
    barrier(cb);
    CHECK(run(cb));
    const struct OrderedStencil *data = (const struct OrderedStencil *)readback.map;
    const unsigned expected_fragments = early ? (combined ? 3u : 5u) : 7u;
    EXPECT(data->vertices == 12 && data->fragments == expected_fragments,
        "fragment invocations follow stencil/depth execution mode (%u/%u)", data->vertices, data->fragments);
    const uint32_t sent[] = { 61, 71, 79 };
    const int ran[] = { 1, !early, !early || !combined };
    for(unsigned primitive = 0; primitive < 3; primitive++)
    {
        for(unsigned x = 0; x < 2; x++)
        {
            const unsigned slot = 2 * primitive + x;
            EXPECT(data->guard[slot] == (unsigned)ran[primitive] && data->payload[slot] == (ran[primitive] ? sent[primitive] + x : 0),
                "per-primitive publication after stencil/depth tests (%u,%u)", primitive, x);
            EXPECT(data->faces[slot] == (ran[primitive] ? (primitive ? 2u : 1u) : 0u),
                "fragment sees original face for primitive %u", primitive);
        }
        const uint32_t expected = ran[primitive] ? sent[primitive] : 0;
        EXPECT(data->observed[primitive] == expected || (!ordered && data->observed[primitive] == 0),
            "subsequent acquire from primitive %u (%u, expected %u)", primitive, data->observed[primitive], expected);
    }
    EXPECT(data->faces[6] == 1, "the final primitive is front-facing");
    const unsigned newest = data->observed[2] ? data->observed[2] : data->observed[1] ? data->observed[1] : data->observed[0];
    EXPECT(pixels.map[0] == newest && pixels.map[4] == (combined ? 41 : 88) && pixels.map[8] == 10,
        "only stencil/depth passing fragments wrote color (%u,%u,%u)", pixels.map[0], pixels.map[4], pixels.map[8]);
    const uint8_t *resolved = (const uint8_t *)pixels.map + 12;
    EXPECT(resolved[0] == 0x30 && resolved[1] == (combined ? 0xb0 : 0x40) && resolved[2] == 0xa0,
        "stencil attachment bytes encode front/back pass, stencil fail and depth fail (%02x,%02x,%02x)", resolved[0], resolved[1], resolved[2]);
    if(!failure[0]) printf("VKTEST stage-order-stencil format=%s mode=%s masks=%s vertices=12 fragments=%u stencil-failed-effects=%u depth-failed-effects=%u acquired=%u,%u,%u color=%u,%u,%u stencil=%u,%u,%u\n",
        combined ? "D24S8" : "S8", early ? "early" : "late", dynamic_masks ? "dynamic" : "fixed", data->fragments, data->guard[2] + data->guard[3],
        combined ? data->guard[4] + data->guard[5] : 0, data->observed[0], data->observed[1], data->observed[2],
        pixels.map[0], pixels.map[4], pixels.map[8], resolved[0], resolved[1], resolved[2]);
    vkDestroyShaderModule(device, fs, 0);
    vkDestroyShaderModule(device, vs, 0);
    vkDestroyDescriptorPool(device, pool, 0);
    pipeline_free(&p);
    vkDestroyImageView(device, color_view, 0);
    vkDestroyImageView(device, stencil_view, 0);
    image_free(&color);
    image_free(&stencil);
    buffer_free(&pixels);
    buffer_free(&readback);
    buffer_free(&storage);
    return !!failure[0];
}

static int test_stage_ordering_stencil(void)
{
    return verify_stage_ordering_stencil(VK_FORMAT_D24_UNORM_S8_UINT, 0) ||
        verify_stage_ordering_stencil(VK_FORMAT_D24_UNORM_S8_UINT, 1) ||
        verify_stage_ordering_stencil(VK_FORMAT_S8_UINT, 0) ||
        verify_stage_ordering_stencil(VK_FORMAT_S8_UINT, 1);
}
