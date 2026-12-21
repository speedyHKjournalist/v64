static int test_compute_image_atomics(void)
{
    enum { GROUPS = 12, THREADS = GROUPS * 4, MIP_WORDS = 4 * 2, BASE_WORDS = 8 * 4, IMAGE_WORDS = MIP_WORDS + BASE_WORDS };
    const VkDeviceSize result_bytes = THREADS * 4 * sizeof(uint32_t);
    Image payload[2] = {
        image_flags(VK_FORMAT_R32_UINT, 8, 4, 2, VK_SAMPLE_COUNT_1_BIT,
            VK_IMAGE_USAGE_STORAGE_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT,
            VK_IMAGE_CREATE_MUTABLE_FORMAT_BIT),
        image(VK_FORMAT_R32_UINT, 8, 4, 2, VK_SAMPLE_COUNT_1_BIT,
            VK_IMAGE_USAGE_STORAGE_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT),
    };
    Buffer result = buffer(result_bytes, 0), capture = buffer(result_bytes + 2 * IMAGE_WORDS * sizeof(uint32_t), 1);
    if(!capture.map) return 1;
    VkImageView views[3];
    for(unsigned i = 0; i < 3; i++)
    {
        const VkImageViewCreateInfo info = { .sType = VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO,
            .image = payload[i == 1].image, .viewType = VK_IMAGE_VIEW_TYPE_2D,
            .format = i == 2 ? VK_FORMAT_R32_SINT : VK_FORMAT_R32_UINT,
            .subresourceRange = { VK_IMAGE_ASPECT_COLOR_BIT, 1, 1, 0, 1 } };
        CHECK(vkCreateImageView(device, &info, 0, &views[i]));
    }

    Pipeline p = { 0 };
    const VkDescriptorSetLayoutBinding bindings[] = {
        { 0, VK_DESCRIPTOR_TYPE_STORAGE_IMAGE, 3, VK_SHADER_STAGE_COMPUTE_BIT, 0 },
        { 1, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_COMPUTE_BIT, 0 },
        { 2, VK_DESCRIPTOR_TYPE_STORAGE_IMAGE, 1, VK_SHADER_STAGE_COMPUTE_BIT, 0 },
    };
    const VkDescriptorSetLayoutCreateInfo set_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO,
        .bindingCount = 3, .pBindings = bindings };
    CHECK(vkCreateDescriptorSetLayout(device, &set_info, 0, &p.set_layout));
    const VkPipelineLayoutCreateInfo layout_info = { .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO,
        .setLayoutCount = 1, .pSetLayouts = &p.set_layout };
    CHECK(vkCreatePipelineLayout(device, &layout_info, 0, &p.layout));
    const VkDescriptorPoolSize sizes[] = { { VK_DESCRIPTOR_TYPE_STORAGE_IMAGE, 4 }, { VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1 } };
    const VkDescriptorPoolCreateInfo pool_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO,
        .maxSets = 1, .poolSizeCount = 2, .pPoolSizes = sizes };
    VkDescriptorPool dpool;
    CHECK(vkCreateDescriptorPool(device, &pool_info, 0, &dpool));
    const VkDescriptorSetAllocateInfo alloc = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO,
        .descriptorPool = dpool, .descriptorSetCount = 1, .pSetLayouts = &p.set_layout };
    VkDescriptorSet set;
    CHECK(vkAllocateDescriptorSets(device, &alloc, &set));
    const VkDescriptorImageInfo image_info[] = {
        { VK_NULL_HANDLE, views[0], VK_IMAGE_LAYOUT_GENERAL },
        { VK_NULL_HANDLE, views[1], VK_IMAGE_LAYOUT_GENERAL },
        { VK_NULL_HANDLE, views[0], VK_IMAGE_LAYOUT_GENERAL },
        { VK_NULL_HANDLE, views[2], VK_IMAGE_LAYOUT_GENERAL },
    };
    const VkDescriptorBufferInfo result_info = { result.buffer, 0, result.size };
    const VkWriteDescriptorSet writes[] = {
        { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = set, .dstBinding = 0,
          .descriptorCount = 3, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_IMAGE, .pImageInfo = image_info },
        { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = set, .dstBinding = 1,
          .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &result_info },
        { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = set, .dstBinding = 2,
          .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_IMAGE, .pImageInfo = &image_info[3] },
    };
    vkUpdateDescriptorSets(device, 3, writes, 0, 0);
    const VkShaderModule cs = shader(SPV_compute_image_atomics_comp, sizeof SPV_compute_image_atomics_comp);
    const VkComputePipelineCreateInfo pipeline_info = { .sType = VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO,
        .stage = { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_COMPUTE_BIT,
            .module = cs, .pName = "main" }, .layout = p.layout };
    CHECK(vkCreateComputePipelines(device, VK_NULL_HANDLE, 1, &pipeline_info, 0, &p.pipeline));
    vkDestroyShaderModule(device, cs, 0);

    VkCommandBuffer cb = begin();
    for(unsigned i = 0; i < 2; i++)
    {
        layout(cb, payload[i].image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
        const VkClearColorValue seed[] = { { .uint32 = { 204 } }, { .uint32 = { 65 } } };
        for(unsigned mip = 0; mip < 2; mip++)
        {
            const VkImageSubresourceRange range = { VK_IMAGE_ASPECT_COLOR_BIT, mip, 1, 0, 1 };
            vkCmdClearColorImage(cb, payload[i].image, VK_IMAGE_LAYOUT_GENERAL, &seed[mip], 1, &range);
        }
    }
    vkCmdFillBuffer(cb, result.buffer, 0, result.size, 0xffffffffu);
    barrier(cb);
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_COMPUTE, p.pipeline);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_COMPUTE, p.layout, 0, 1, &set, 0, 0);
    vkCmdDispatch(cb, GROUPS, 1, 1);
    for(unsigned i = 0; i < 2; i++)
        layout(cb, payload[i].image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_GENERAL, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL);
    barrier(cb);
    const VkBufferCopy result_copy = { .size = result.size };
    vkCmdCopyBuffer(cb, result.buffer, capture.buffer, 1, &result_copy);
    for(unsigned i = 0; i < 2; i++)
    {
        const VkDeviceSize dst = result_bytes + i * IMAGE_WORDS * sizeof(uint32_t);
        const VkBufferImageCopy copies[] = {
            { .bufferOffset = dst, .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 1, 0, 1 }, .imageExtent = { 4, 2, 1 } },
            { .bufferOffset = dst + MIP_WORDS * sizeof(uint32_t), .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 },
              .imageExtent = { 8, 4, 1 } },
        };
        vkCmdCopyImageToBuffer(cb, payload[i].image, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, capture.buffer, 2, copies);
    }
    const VkMemoryBarrier readback = { .sType = VK_STRUCTURE_TYPE_MEMORY_BARRIER,
        .srcAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT, .dstAccessMask = VK_ACCESS_HOST_READ_BIT };
    vkCmdPipelineBarrier(cb, VK_PIPELINE_STAGE_TRANSFER_BIT, VK_PIPELINE_STAGE_HOST_BIT, 0, 1, &readback, 0, 0, 0, 0);
    CHECK(run(cb));

    const uint32_t *words = (const uint32_t *)capture.map;
    const uint32_t *pixels[2] = { words + THREADS * 4, words + THREADS * 4 + IMAGE_WORDS };
    const unsigned counts[] = { 32, 16 };
    uint32_t tickets[2] = { 0 }, winners[2] = { 0 };
    for(unsigned id = 0; id < THREADS; id++)
    {
        const unsigned physical_image = id / 4 % 3 == 1;
        const uint32_t *record = words + id * 4;
        const uint32_t ticket = record[0] - 65;
        EXPECT(ticket < counts[physical_image], "contended image atomic ticket range");
        if(ticket < counts[physical_image])
        {
            EXPECT(!(tickets[physical_image] & (1u << ticket)), "image atomic tickets must be unique across workgroups and views");
            tickets[physical_image] |= 1u << ticket;
        }
        EXPECT(record[1] == 65 || record[1] == pixels[physical_image][7], "compare exchange must return the previous texel");
        if(record[1] == 65)
        {
            winners[physical_image]++;
            EXPECT(pixels[physical_image][7] == 0x80000000u + id, "the compare exchange winner must reach the actual image");
        }
        EXPECT(record[2] == (65u << 16 | 65u) && record[3] == 4, "image loads and imageSize must address the selected mip view");
    }
    for(unsigned i = 0; i < 2; i++)
    {
        EXPECT(winners[i] == 1, "exactly one compare exchange winner per image");
        EXPECT(pixels[i][0] == 0xabcd0000u + i * 4 && pixels[i][1] == 65 + counts[i], "ordinary stores and atomic totals after GPU copy");
        EXPECT(pixels[i][6] == 0xfedc0000u + i * 4, "atomic stores must reach the actual image");
        EXPECT(pixels[i][2] == (i ? 65u : (uint32_t)-48), "signed atomic minimum through an aliased view");
        for(unsigned texel = 3; texel < 6; texel++)
            EXPECT(pixels[i][texel] == 65, "untouched texels in the written mip");
        for(unsigned texel = MIP_WORDS; texel < IMAGE_WORDS; texel++)
            EXPECT(pixels[i][texel] == 204, "untouched base mip");
    }
    if(!failure[0]) printf("VKTEST image atomics workgroups=12 descriptors=4 images=2 tickets=32,16 winners=2 signedMin=-48\n");
    vkDestroyDescriptorPool(device, dpool, 0);
    pipeline_free(&p);
    for(unsigned i = 0; i < 3; i++) vkDestroyImageView(device, views[i], 0);
    for(unsigned i = 0; i < 2; i++) image_free(&payload[i]);
    buffer_free(&capture);
    buffer_free(&result);
    return !!failure[0];
}
