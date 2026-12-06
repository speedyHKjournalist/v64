// Opt-in P1 guest regression. The driver, address-bearing allocations, compute
// pipeline and mapped records stay live while the host restores the whole VM.
int access(const char *, int);
int usleep(unsigned);

static int address_target(Buffer *b)
{
    b->size = 512;
    VkBufferCreateInfo info = { .sType = VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO, .size = b->size,
        .usage = VK_BUFFER_USAGE_STORAGE_BUFFER_BIT | VK_BUFFER_USAGE_SHADER_DEVICE_ADDRESS_BIT };
    CHECK(vkCreateBuffer(device, &info, 0, &b->buffer));
    VkMemoryRequirements req;
    vkGetBufferMemoryRequirements(device, b->buffer, &req);
    VkMemoryAllocateFlagsInfo flags = { .sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_FLAGS_INFO,
        .flags = VK_MEMORY_ALLOCATE_DEVICE_ADDRESS_BIT };
    VkMemoryAllocateInfo alloc = { .sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, .pNext = &flags,
        .allocationSize = req.size, .memoryTypeIndex = memory_type(req.memoryTypeBits,
            VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT) };
    CHECK(vkAllocateMemory(device, &alloc, 0, &b->memory));
    CHECK(vkBindBufferMemory(device, b->buffer, b->memory, 0));
    CHECK(vkMapMemory(device, b->memory, 0, VK_WHOLE_SIZE, 0, (void **)&b->map));
    return 0;
}

static int address_snapshot(void)
{
    if(setup()) return 1;
    PFN_vkGetBufferDeviceAddressKHR get_address =
        (PFN_vkGetBufferDeviceAddressKHR)vkGetDeviceProcAddr(device, "vkGetBufferDeviceAddressKHR");
    if(!get_address) return 1;
    Buffer targets[2] = {0}, records = buffer(32, 1);
    struct record { VkDeviceAddress address; uint32_t offset, delta; } *rows = (void *)records.map;
    VkBufferDeviceAddressInfo queries[2];
    VkDeviceAddress bases[2];
    uint32_t expected[2][128];
    if(!rows) return 1;
    for(unsigned i = 0; i < 2; i++)
    {
        if(address_target(&targets[i])) return 1;
        queries[i] = (VkBufferDeviceAddressInfo){ .sType = VK_STRUCTURE_TYPE_BUFFER_DEVICE_ADDRESS_INFO,
            .buffer = targets[i].buffer };
        bases[i] = get_address(device, &queries[i]);
        if(!bases[i] || (i && bases[i] == bases[0])) return 1;
        for(unsigned k = 0; k < 128; k++) expected[i][k] = 500 * i + 3 * k + 19;
        memcpy(targets[i].map, expected[i], sizeof expected[i]);
        rows[i] = (struct record){ bases[i] + 252, 8, 17 + i * 31 };
    }
    VkDescriptorSetLayoutBinding binding = { 0, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_COMPUTE_BIT, 0 };
    VkDescriptorSetLayoutCreateInfo si = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO,
        .bindingCount = 1, .pBindings = &binding };
    VkDescriptorSetLayout sl;
    CHECK(vkCreateDescriptorSetLayout(device, &si, 0, &sl));
    VkPipelineLayoutCreateInfo li = { .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO, .setLayoutCount = 1, .pSetLayouts = &sl };
    VkPipelineLayout pl;
    CHECK(vkCreatePipelineLayout(device, &li, 0, &pl));
    VkShaderModule cs = shader(SPV_address_comp, sizeof SPV_address_comp);
    VkComputePipelineCreateInfo ci = { .sType = VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO, .layout = pl,
        .stage = { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_COMPUTE_BIT,
            .module = cs, .pName = "main" } };
    VkPipeline pipeline;
    CHECK(vkCreateComputePipelines(device, 0, 1, &ci, 0, &pipeline));
    VkDescriptorPoolSize size = { VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1 };
    VkDescriptorPoolCreateInfo pi = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO,
        .maxSets = 1, .poolSizeCount = 1, .pPoolSizes = &size };
    VkDescriptorPool dp;
    CHECK(vkCreateDescriptorPool(device, &pi, 0, &dp));
    VkDescriptorSetAllocateInfo ai = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO,
        .descriptorPool = dp, .descriptorSetCount = 1, .pSetLayouts = &sl };
    VkDescriptorSet ds;
    CHECK(vkAllocateDescriptorSets(device, &ai, &ds));
    VkDescriptorBufferInfo bi = { records.buffer, 0, 32 };
    VkWriteDescriptorSet wr = { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = ds,
        .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &bi };
    vkUpdateDescriptorSets(device, 1, &wr, 0, 0);
    for(unsigned pass = 1; pass <= 3; pass++)
    {
        VkCommandBuffer cb = begin();
        vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_COMPUTE, pipeline);
        vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_COMPUTE, pl, 0, 1, &ds, 0, 0);
        vkCmdDispatch(cb, 2, 1, 1);
        CHECK(run(cb));
        for(unsigned i = 0; i < 2; i++)
        {
            unsigned at = 252 + 8 * pass;
            expected[i][at / 4] += 17 + i * 31;
            if(get_address(device, &queries[i]) != bases[i] || rows[i].address != bases[i] + at ||
                memcmp(targets[i].map, expected[i], sizeof expected[i]))
            {
                printf("VKTEST address mismatch pass %u target %u offset %u observed %u expected %u\n",
                    pass, i, at, ((uint32_t *)targets[i].map)[at / 4], expected[i][at / 4]);
                return 1;
            }
        }
        printf("VKTEST address pass %u ok\n", pass);
        fflush(0);
        if(pass == 2) while(access("/tmp/venus-address-resume", 0)) usleep(50000);
    }
    vkDestroyPipeline(device, pipeline, 0);
    vkDestroyShaderModule(device, cs, 0);
    vkDestroyDescriptorPool(device, dp, 0);
    vkDestroyPipelineLayout(device, pl, 0);
    vkDestroyDescriptorSetLayout(device, sl, 0);
    for(unsigned i = 0; i < 2; i++) buffer_free(&targets[i]);
    buffer_free(&records);
    vkDestroyCommandPool(device, pool, 0);
    vkDestroyDevice(device, 0);
    vkDestroyInstance(instance, 0);
    return 0;
}
