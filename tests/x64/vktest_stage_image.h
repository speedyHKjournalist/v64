static int test_stage_ordering_image(void)
{
    enum { TILE = 2, TEXELS_WIDE = 4, PIXELS = TILE * TILE, COLOR_BYTES = SIZE * SIZE * 4 };
    const uint32_t initial[2 + PIXELS] = { 0, 0, ~0u, ~0u, ~0u, ~0u };
    const VkDeviceSize texel_bytes = TEXELS_WIDE * TILE * sizeof(uint32_t);
    const int mrt = requested_api >= VK_API_VERSION_1_4;
    const VkDeviceSize texel_offset = COLOR_BYTES * (1 + mrt), storage_offset = texel_offset + texel_bytes;
    Target color = make_target(0, 1, mrt ? VK_FORMAT_R32_UINT : VK_FORMAT_UNDEFINED);
    Image payload = image(VK_FORMAT_R32_UINT, TEXELS_WIDE, TILE, 1, VK_SAMPLE_COUNT_1_BIT,
        VK_IMAGE_USAGE_STORAGE_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT);
    VkImageView view = view_of(&payload, VK_IMAGE_ASPECT_COLOR_BIT);
    Buffer storage = buffer(sizeof initial, 0), capture = buffer(storage_offset + sizeof initial, 1);
    if(!capture.map) return 1;

    Pipeline p = { 0 };
    const VkShaderStageFlags stages_using_payload = VK_SHADER_STAGE_VERTEX_BIT | VK_SHADER_STAGE_FRAGMENT_BIT;
    const VkDescriptorSetLayoutBinding bindings[] = {
        { 0, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, stages_using_payload, 0 },
        { 1, VK_DESCRIPTOR_TYPE_STORAGE_IMAGE, 1, stages_using_payload, 0 },
    };
    const VkDescriptorSetLayoutCreateInfo set_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO,
        .bindingCount = 2, .pBindings = bindings };
    CHECK(vkCreateDescriptorSetLayout(device, &set_info, 0, &p.set_layout));
    const VkPipelineLayoutCreateInfo layout_info = { .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO,
        .setLayoutCount = 1, .pSetLayouts = &p.set_layout };
    CHECK(vkCreatePipelineLayout(device, &layout_info, 0, &p.layout));
    const VkDescriptorPoolSize sizes[] = { { VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1 }, { VK_DESCRIPTOR_TYPE_STORAGE_IMAGE, 1 } };
    const VkDescriptorPoolCreateInfo pool_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO,
        .maxSets = 1, .poolSizeCount = 2, .pPoolSizes = sizes };
    VkDescriptorPool dpool;
    CHECK(vkCreateDescriptorPool(device, &pool_info, 0, &dpool));
    const VkDescriptorSetAllocateInfo alloc = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO,
        .descriptorPool = dpool, .descriptorSetCount = 1, .pSetLayouts = &p.set_layout };
    VkDescriptorSet set;
    CHECK(vkAllocateDescriptorSets(device, &alloc, &set));
    const VkDescriptorBufferInfo storage_info = { storage.buffer, 0, storage.size };
    const VkDescriptorImageInfo image_info = { VK_NULL_HANDLE, view, VK_IMAGE_LAYOUT_GENERAL };
    const VkWriteDescriptorSet writes[] = {
        { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = set, .dstBinding = 0,
          .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &storage_info },
        { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = set, .dstBinding = 1,
          .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_IMAGE, .pImageInfo = &image_info },
    };
    vkUpdateDescriptorSets(device, 2, writes, 0, 0);

    const VkShaderModule vs = shader(SPV_stage_memory_order_image_vert, sizeof SPV_stage_memory_order_image_vert);
    const VkShaderModule fs = mrt ? shader(SPV_stage_memory_order_image_mrt_frag, sizeof SPV_stage_memory_order_image_mrt_frag) :
        shader(SPV_stage_memory_order_image_frag, sizeof SPV_stage_memory_order_image_frag);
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
    const VkPipelineColorBlendAttachmentState attachments[2] = { { .colorWriteMask = 0xF }, { .colorWriteMask = 0xF } };
    const VkPipelineColorBlendStateCreateInfo blend = { .sType = VK_STRUCTURE_TYPE_PIPELINE_COLOR_BLEND_STATE_CREATE_INFO,
        .attachmentCount = 1 + mrt, .pAttachments = attachments };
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

    VkCommandBuffer cb = begin();
    const VkImageSubresourceRange range = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1 };
    const VkClearColorValue zero = { .uint32 = { 0 } };
    layout(cb, payload.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    vkCmdClearColorImage(cb, payload.image, VK_IMAGE_LAYOUT_GENERAL, &zero, 1, &range);
    vkCmdUpdateBuffer(cb, storage.buffer, 0, sizeof initial, initial);
    barrier(cb);

    begin_pass(cb, &color, 0, 0, 1);
    // The 1.4 draw covers both sides of the replay tile boundary. Only
    // the viewport clips the fullscreen triangle to the four test pixels.
    const uint32_t origin_y = mrt ? 31 : 0;
    const VkViewport vp = { 0, origin_y, TILE, TILE, 0, 1 };
    const VkRect2D tile = { { 0, 0 }, { mrt ? SIZE : TILE, mrt ? SIZE : TILE } };
    vkCmdSetViewport(cb, 0, 1, &vp);
    vkCmdSetScissor(cb, 0, 1, &tile);
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, p.pipeline);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, p.layout, 0, 1, &set, 0, 0);
    vkCmdDraw(cb, 3, 1, 0, 0);
    vkCmdEndRenderPass(cb);

    layout(cb, payload.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_GENERAL, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL);
    barrier(cb);
    const VkBufferImageCopy color_copy = { .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 },
        .imageExtent = { SIZE, SIZE, 1 } };
    const VkBufferImageCopy payload_copy = { .bufferOffset = texel_offset, .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 },
        .imageExtent = { TEXELS_WIDE, TILE, 1 } };
    const VkBufferCopy storage_copy = { .dstOffset = storage_offset, .size = storage.size };
    vkCmdCopyImageToBuffer(cb, color.color.image, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, capture.buffer, 1, &color_copy);
    if(mrt)
    {
        VkBufferImageCopy raw_copy = color_copy;
        raw_copy.bufferOffset = COLOR_BYTES;
        vkCmdCopyImageToBuffer(cb, color.extra_color.image, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, capture.buffer, 1, &raw_copy);
    }
    vkCmdCopyImageToBuffer(cb, payload.image, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, capture.buffer, 1, &payload_copy);
    vkCmdCopyBuffer(cb, storage.buffer, capture.buffer, 1, &storage_copy);
    const VkMemoryBarrier readback = { .sType = VK_STRUCTURE_TYPE_MEMORY_BARRIER,
        .srcAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT, .dstAccessMask = VK_ACCESS_HOST_READ_BIT };
    vkCmdPipelineBarrier(cb, VK_PIPELINE_STAGE_TRANSFER_BIT, VK_PIPELINE_STAGE_HOST_BIT, 0, 1, &readback, 0, 0, 0, 0);
    CHECK(run(cb));

    const uint32_t *texels = (const uint32_t *)(capture.map + texel_offset);
    const uint32_t *words = (const uint32_t *)(capture.map + storage_offset);
    unsigned acquired = 0;
    EXPECT(words[0] == 1, "vertex did not publish the image");
    for(unsigned y = 0; y < TILE; y++)
    {
        for(unsigned x = 0; x < TEXELS_WIDE; x++)
        {
            const uint32_t value = x < TILE ? 0xab340031u + x + 258 * y : 0;
            EXPECT(texels[y * TEXELS_WIDE + x] == value, "storage image texel after GPU copy");
            const uint8_t *rgba = pixel(&capture, x, origin_y + y);
            if(x < TILE)
            {
                // The reference driver can acquire the initial flag. Only a load
                // that observes the release can read the image in that invocation.
                const uint32_t observed = words[2 + y * TILE + x];
                EXPECT(observed == value || (driver_id == VK_DRIVER_ID_MESA_LLVMPIPE && observed == 0),
                    "fragment did not read the published image texel");
                acquired += observed == value;
                EXPECT(rgba[0] == (uint8_t)observed && rgba[1] == (uint8_t)(observed >> 8) &&
                    rgba[2] == (uint8_t)(observed >> 16) && rgba[3] == 255, "fragment color disagrees with the captured texel");
            }
            else EXPECT(rgba[0] == 0 && rgba[1] == 0 && rgba[2] == 255 && rgba[3] == 255, "scissor margin was drawn");
        }
    }
    EXPECT(words[1] == acquired, "fragment acquire count disagrees with the captured texels");
    if(mrt)
    {
        const uint32_t *raw = (const uint32_t *)(capture.map + COLOR_BYTES);
        for(unsigned y = 0; y < SIZE; y++) for(unsigned x = 0; x < SIZE; x++)
        {
            const uint32_t expected = x < TILE && y >= origin_y && y < origin_y + TILE ?
                words[2 + (y - origin_y) * TILE + x] ^ 0x9284a76bu : 0;
            EXPECT(raw[y * SIZE + x] == expected, "second attachment lost a 32-bit output or changed the margin");
        }
        if(!failure[0]) printf("VKTEST stage-order-mrt rgba8+r32ui pixels=%u\n", SIZE * SIZE);
    }
    if(!failure[0]) printf("VKTEST stage-order-image draws=1 fragments=%u acquired=%u copiedTexels=%u\n", PIXELS, acquired, TEXELS_WIDE * TILE);
    vkDestroyDescriptorPool(device, dpool, 0);
    pipeline_free(&p);
    buffer_free(&capture);
    buffer_free(&storage);
    vkDestroyImageView(device, view, 0);
    image_free(&payload);
    target_free(&color);
    return !!failure[0];
}
