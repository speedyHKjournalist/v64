static int test_storage_sampling(void)
{
    Image payload = image_flags(VK_FORMAT_R8G8_UNORM, 4, 1, 1, VK_SAMPLE_COUNT_1_BIT,
        VK_IMAGE_USAGE_STORAGE_BIT | VK_IMAGE_USAGE_SAMPLED_BIT | VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT |
        VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT, VK_IMAGE_CREATE_MUTABLE_FORMAT_BIT);
    VkImageView view = view_of(&payload, VK_IMAGE_ASPECT_COLOR_BIT);
    Buffer capture = buffer(24, 1);
    if(!capture.map) return 1;
    const VkSamplerCreateInfo sampler_info = { .sType = VK_STRUCTURE_TYPE_SAMPLER_CREATE_INFO };
    VkSampler sampler;
    CHECK(vkCreateSampler(device, &sampler_info, 0, &sampler));

    Pipeline p = { 0 };
    const VkDescriptorSetLayoutBinding bindings[] = {
        { 0, VK_DESCRIPTOR_TYPE_STORAGE_IMAGE, 1, VK_SHADER_STAGE_COMPUTE_BIT, 0 },
        { 1, VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER, 1, VK_SHADER_STAGE_COMPUTE_BIT, 0 },
        { 2, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_COMPUTE_BIT, 0 },
    };
    const VkDescriptorSetLayoutCreateInfo set_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO,
        .bindingCount = 3, .pBindings = bindings };
    CHECK(vkCreateDescriptorSetLayout(device, &set_info, 0, &p.set_layout));
    const VkPipelineLayoutCreateInfo layout_info = { .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO,
        .setLayoutCount = 1, .pSetLayouts = &p.set_layout };
    CHECK(vkCreatePipelineLayout(device, &layout_info, 0, &p.layout));

    const VkDescriptorPoolSize sizes[] = {
        { VK_DESCRIPTOR_TYPE_STORAGE_IMAGE, 1 }, { VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER, 1 }, { VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1 },
    };
    const VkDescriptorPoolCreateInfo pool_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO,
        .maxSets = 1, .poolSizeCount = 3, .pPoolSizes = sizes };
    VkDescriptorPool dpool;
    CHECK(vkCreateDescriptorPool(device, &pool_info, 0, &dpool));
    const VkDescriptorSetAllocateInfo alloc = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO,
        .descriptorPool = dpool, .descriptorSetCount = 1, .pSetLayouts = &p.set_layout };
    VkDescriptorSet set;
    CHECK(vkAllocateDescriptorSets(device, &alloc, &set));
    const VkDescriptorImageInfo storage = { VK_NULL_HANDLE, view, VK_IMAGE_LAYOUT_GENERAL };
    const VkDescriptorImageInfo sampled = { sampler, view, VK_IMAGE_LAYOUT_GENERAL };
    const VkDescriptorBufferInfo result = { capture.buffer, 0, 16 };
    const VkWriteDescriptorSet writes[] = {
        { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = set, .dstBinding = 0,
          .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_IMAGE, .pImageInfo = &storage },
        { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = set, .dstBinding = 1,
          .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER, .pImageInfo = &sampled },
        { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = set, .dstBinding = 2,
          .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &result },
    };
    vkUpdateDescriptorSets(device, 3, writes, 0, 0);

    const VkShaderModule cs[] = {
        shader(SPV_storage_sampling_write_comp, sizeof SPV_storage_sampling_write_comp),
        shader(SPV_storage_sampling_read_comp, sizeof SPV_storage_sampling_read_comp),
    };
    VkPipeline pipelines[2];
    for(unsigned i = 0; i < 2; i++)
    {
        const VkComputePipelineCreateInfo info = { .sType = VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO,
            .stage = { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_COMPUTE_BIT,
                .module = cs[i], .pName = "main" }, .layout = p.layout };
        CHECK(vkCreateComputePipelines(device, VK_NULL_HANDLE, 1, &info, 0, &pipelines[i]));
        vkDestroyShaderModule(device, cs[i], 0);
    }

    VkCommandBuffer cb = begin();
    layout(cb, payload.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    const VkClearColorValue clear = { .float32 = { 0.2f, 0.4f, 0, 1 } };
    const VkImageSubresourceRange range = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1 };
    vkCmdClearColorImage(cb, payload.image, VK_IMAGE_LAYOUT_GENERAL, &clear, 1, &range);
    barrier(cb);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_COMPUTE, p.layout, 0, 1, &set, 0, 0);
    for(unsigned i = 0; i < 2; i++)
    {
        vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_COMPUTE, pipelines[i]);
        vkCmdDispatch(cb, 1, 1, 1);
        barrier(cb);
    }
    layout(cb, payload.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_GENERAL, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL);
    const VkBufferImageCopy copy = { .bufferOffset = 16, .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 },
        .imageExtent = { 4, 1, 1 } };
    vkCmdCopyImageToBuffer(cb, payload.image, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, capture.buffer, 1, &copy);
    const VkMemoryBarrier readback = { .sType = VK_STRUCTURE_TYPE_MEMORY_BARRIER,
        .srcAccessMask = VK_ACCESS_SHADER_WRITE_BIT | VK_ACCESS_TRANSFER_WRITE_BIT, .dstAccessMask = VK_ACCESS_HOST_READ_BIT };
    vkCmdPipelineBarrier(cb, VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT | VK_PIPELINE_STAGE_TRANSFER_BIT, VK_PIPELINE_STAGE_HOST_BIT,
        0, 1, &readback, 0, 0, 0, 0);
    CHECK(run(cb));
    const uint32_t *sample = (const uint32_t *)capture.map;
    for(unsigned i = 0; i < 4; i++)
    {
        const uint8_t r = i % 2 ? 51 : 102, g = i % 2 ? 102 : 51;
        EXPECT(sample[i] == (0xff000000u | (uint32_t)g << 8 | r), "storage image changes must reach the sampler");
        EXPECT(capture.map[16 + i * 2] == r && capture.map[17 + i * 2] == g, "storage image changes must reach the transfer");
    }
    if(!failure[0]) printf("VKTEST combined storage and sampling format=rg8 texels=4 updates=2\n");
    for(unsigned i = 0; i < 2; i++) vkDestroyPipeline(device, pipelines[i], 0);
    vkDestroyDescriptorPool(device, dpool, 0);
    pipeline_free(&p);
    vkDestroySampler(device, sampler, 0);
    buffer_free(&capture);
    vkDestroyImageView(device, view, 0);
    image_free(&payload);
    return !!failure[0];
}
