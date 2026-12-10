// Opt-in P1 guest regression. The driver, address-bearing allocations, compute
// pipeline and mapped records stay live while the host restores the whole VM.
int access(const char *, int);
int usleep(unsigned);

static int address_buffer(VkDeviceSize size, VkBuffer *buffer)
{
    VkBufferCreateInfo info = { .sType = VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO, .size = size,
        .usage = VK_BUFFER_USAGE_STORAGE_BUFFER_BIT | VK_BUFFER_USAGE_SHADER_DEVICE_ADDRESS_BIT | VK_BUFFER_USAGE_TRANSFER_SRC_BIT };
    CHECK(vkCreateBuffer(device, &info, 0, buffer));
    return 0;
}

static int address_target(Buffer *b)
{
    b->size = 512;
    if(address_buffer(b->size, &b->buffer)) return 1;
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

static int address_copy(int structured)
{
    if(setup()) return 1;
    PFN_vkGetBufferDeviceAddressKHR get_address =
        (PFN_vkGetBufferDeviceAddressKHR)vkGetDeviceProcAddr(device, "vkGetBufferDeviceAddressKHR");
    if(!get_address) return 1;
    Buffer targets[3] = {0}, records[2] = {buffer(32, 1), buffer(32, 1)}, readback = buffer(3 * 512, 1);
    if(!records[0].map || !records[1].map || !readback.map) return 1;

    uint32_t expected[3][128];
    VkDeviceAddress base[3];
    for(unsigned i = 0; i < 3; i++)
    {
        if(address_target(&targets[i])) return 1;
        const VkBufferDeviceAddressInfo query = { .sType = VK_STRUCTURE_TYPE_BUFFER_DEVICE_ADDRESS_INFO, .buffer = targets[i].buffer };
        base[i] = get_address(device, &query);
        if(!base[i] || (i > 0 && base[i] == base[0]) || (i > 1 && base[i] == base[1])) return 1;
        for(unsigned word = 0; word < 128; word++) expected[i][word] = 0xfeed0000 + 256 * i + word;
        memcpy(targets[i].map, expected[i], sizeof expected[i]);
    }

    VkBuffer alias;
    if(address_buffer(256, &alias)) return 1;
    VkMemoryRequirements alias_req;
    vkGetBufferMemoryRequirements(device, alias, &alias_req);
    if(256 % alias_req.alignment || alias_req.size > 256) return 1;
    CHECK(vkBindBufferMemory(device, alias, targets[0].memory, 256));
    const VkBufferDeviceAddressInfo alias_query = { .sType = VK_STRUCTURE_TYPE_BUFFER_DEVICE_ADDRESS_INFO, .buffer = alias };
    VkDeviceAddress alias_base = get_address(device, &alias_query);
    if(!alias_base) return 1;

    // The source and destination words are disjoint across all invocations.
    VkDeviceAddress sources[] = { base[0] + 4, base[1] + 8, base[2] + 12, alias_base + 12 };
    VkDeviceAddress destinations[] = { base[1] + 16, base[2] + 20, alias_base + 28, base[0] + 32 };
    if(structured)
    {
        // The first pointer starts at offset 256 and steps backwards across
        // the synthetic high-word boundary before loading its final member.
        sources[0] = base[0] + 252;
        destinations[1] = base[2] + 32;
        destinations[2] = alias_base + 44;
        destinations[3] = base[0] + 64;
        for(unsigned i = 0; i < 4; i++)
        {
            sources[i] += 12 * (i + 1) - 8;
            destinations[i] -= 12 * (i + 1) + 4;
        }
    }
    memcpy(records[0].map, sources, sizeof sources);
    memcpy(records[1].map, destinations, sizeof destinations);
    expected[1][4] = expected[0][structured ? 63 : 1];
    expected[2][structured ? 8 : 5] = expected[1][2];
    expected[0][structured ? 75 : 71] = expected[2][3];
    expected[0][structured ? 16 : 8] = expected[0][67];

    const VkDescriptorSetLayoutBinding binding = { 0, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_COMPUTE_BIT, 0 };
    const VkDescriptorSetLayoutCreateInfo set_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO,
        .bindingCount = 1, .pBindings = &binding };
    VkDescriptorSetLayout set_layout;
    CHECK(vkCreateDescriptorSetLayout(device, &set_info, 0, &set_layout));
    const VkDescriptorSetLayout layouts[] = { set_layout, set_layout };
    const VkPipelineLayoutCreateInfo layout_info = { .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO,
        .setLayoutCount = 2, .pSetLayouts = layouts };
    VkPipelineLayout layout;
    CHECK(vkCreatePipelineLayout(device, &layout_info, 0, &layout));
    VkShaderModule cs = structured ? shader(SPV_address_struct_copy_comp, sizeof SPV_address_struct_copy_comp) : memory_model_probe ?
        shader(SPV_address_copy_vulkan_comp, sizeof SPV_address_copy_vulkan_comp) :
        shader(SPV_address_copy_comp, sizeof SPV_address_copy_comp);
    const VkComputePipelineCreateInfo pipeline_info = { .sType = VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO, .layout = layout,
        .stage = { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_COMPUTE_BIT,
            .module = cs, .pName = "main" } };
    VkPipeline pipeline;
    CHECK(vkCreateComputePipelines(device, 0, 1, &pipeline_info, 0, &pipeline));

    const VkDescriptorPoolSize size = { VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 2 };
    const VkDescriptorPoolCreateInfo pool_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO,
        .maxSets = 2, .poolSizeCount = 1, .pPoolSizes = &size };
    VkDescriptorPool descriptor_pool;
    CHECK(vkCreateDescriptorPool(device, &pool_info, 0, &descriptor_pool));
    const VkDescriptorSetAllocateInfo alloc_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO,
        .descriptorPool = descriptor_pool, .descriptorSetCount = 2, .pSetLayouts = layouts };
    VkDescriptorSet sets[2];
    CHECK(vkAllocateDescriptorSets(device, &alloc_info, sets));
    for(unsigned i = 0; i < 2; i++)
    {
        const VkDescriptorBufferInfo data = { records[i].buffer, 0, records[i].size };
        const VkWriteDescriptorSet write = { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = sets[i],
            .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &data };
        vkUpdateDescriptorSets(device, 1, &write, 0, 0);
    }

    VkCommandBuffer cb = begin();
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_COMPUTE, pipeline);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_COMPUTE, layout, 0, 2, sets, 0, 0);
    vkCmdDispatch(cb, 4, 1, 1);
    barrier(cb);
    for(unsigned i = 0; i < 3; i++)
    {
        const VkBufferCopy copy = { .dstOffset = i * targets[i].size, .size = targets[i].size };
        vkCmdCopyBuffer(cb, targets[i].buffer, readback.buffer, 1, &copy);
    }
    CHECK(run(cb));
    const int different = memcmp(readback.map, expected, sizeof expected);
    if(!different) printf("VKTEST address-copy%s ok sets=2 allocations=3 alias=256 copiedWords=4 verifiedWords=384\n",
        structured ? "-struct" : memory_model_probe ? "-vulkan" : "");
    else printf("VKTEST address-copy readback differs from the original allocation contents\n");

    vkDestroyPipeline(device, pipeline, 0);
    vkDestroyShaderModule(device, cs, 0);
    vkDestroyDescriptorPool(device, descriptor_pool, 0);
    vkDestroyPipelineLayout(device, layout, 0);
    vkDestroyDescriptorSetLayout(device, set_layout, 0);
    vkDestroyBuffer(device, alias, 0);
    for(unsigned i = 0; i < 3; i++) buffer_free(&targets[i]);
    for(unsigned i = 0; i < 2; i++) buffer_free(&records[i]);
    buffer_free(&readback);
    vkDestroyCommandPool(device, pool, 0);
    vkDestroyDevice(device, 0);
    vkDestroyInstance(instance, 0);
    return different != 0;
}

static int address_ssbo_alias(void)
{
    if(setup()) return 1;
    enum { words = 128, bytes = words * 4, cases = 4 };
    Buffer addressed = { 0 }, ordinary = buffer(bytes, 1), capture = buffer(cases * 2 * bytes, 1);
    if(address_target(&addressed) || !ordinary.map || !capture.map) return 1;
    VkBufferCreateInfo alias_info = { .sType = VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO,
        .size = bytes, .usage = VK_BUFFER_USAGE_STORAGE_BUFFER_BIT };
    VkBuffer alias;
    CHECK(vkCreateBuffer(device, &alias_info, 0, &alias));
    CHECK(vkBindBufferMemory(device, alias, addressed.memory, 0));
    const VkBufferDeviceAddressInfo address_info = { .sType = VK_STRUCTURE_TYPE_BUFFER_DEVICE_ADDRESS_INFO, .buffer = addressed.buffer };
    PFN_vkGetBufferDeviceAddressKHR get_address =
        (PFN_vkGetBufferDeviceAddressKHR)vkGetDeviceProcAddr(device, "vkGetBufferDeviceAddressKHR");
    const VkDeviceAddress base = get_address ? get_address(device, &address_info) : 0;
    if(!base) return 1;

    uint32_t contents[2][words], expected[cases][2][words];
    for(unsigned i = 0; i < words; i++)
    {
        contents[0][i] = 0xABC00000 + i;
        contents[1][i] = 0xDEF00000 + i;
    }
    memcpy(addressed.map, contents[0], bytes);
    memcpy(ordinary.map, contents[1], bytes);

    const VkDescriptorType type = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER_DYNAMIC;
    const VkDescriptorSetLayoutBinding binding = { 0, type, 1, VK_SHADER_STAGE_COMPUTE_BIT, 0 };
    const VkDescriptorSetLayoutCreateInfo set_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO,
        .bindingCount = 1, .pBindings = &binding };
    VkDescriptorSetLayout set_layout;
    CHECK(vkCreateDescriptorSetLayout(device, &set_info, 0, &set_layout));
    const VkDescriptorPoolSize pool_size = { type, 2 };
    const VkDescriptorPoolCreateInfo pool_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO,
        .maxSets = 2, .poolSizeCount = 1, .pPoolSizes = &pool_size };
    VkDescriptorPool descriptors;
    CHECK(vkCreateDescriptorPool(device, &pool_info, 0, &descriptors));
    const VkDescriptorSetLayout layouts[] = { set_layout, set_layout };
    const VkDescriptorSetAllocateInfo sets_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO,
        .descriptorPool = descriptors, .descriptorSetCount = 2, .pSetLayouts = layouts };
    VkDescriptorSet sets[2];
    CHECK(vkAllocateDescriptorSets(device, &sets_info, sets));
    for(unsigned i = 0; i < 2; i++)
    {
        const VkDescriptorBufferInfo data = { i ? ordinary.buffer : alias, 0, 16 };
        const VkWriteDescriptorSet write = { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = sets[i],
            .descriptorCount = 1, .descriptorType = type, .pBufferInfo = &data };
        vkUpdateDescriptorSets(device, 1, &write, 0, 0);
    }
    const VkPushConstantRange push = { VK_SHADER_STAGE_COMPUTE_BIT, 0, 16 };
    const VkPipelineLayoutCreateInfo layout_info = { .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO,
        .setLayoutCount = 1, .pSetLayouts = &set_layout, .pushConstantRangeCount = 1, .pPushConstantRanges = &push };
    VkPipelineLayout layout;
    CHECK(vkCreatePipelineLayout(device, &layout_info, 0, &layout));
    const VkShaderModule cs = shader(SPV_address_ssbo_alias_comp, sizeof SPV_address_ssbo_alias_comp);
    const VkComputePipelineCreateInfo pipeline_info = { .sType = VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO, .layout = layout,
        .stage = { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_COMPUTE_BIT,
            .module = cs, .pName = "main" } };
    VkPipeline pipeline;
    CHECK(vkCreateComputePipelines(device, 0, 1, &pipeline_info, 0, &pipeline));
    vkDestroyShaderModule(device, cs, 0);

    VkCommandBuffer cb = begin();
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_COMPUTE, pipeline);
    for(unsigned i = 0; i < cases; i++)
    {
        const unsigned separate = i == 2;
        const uint32_t offset = i == 1 ? 256 : 0;
        const uint32_t physical_offset = separate ? 128 : offset;
        const struct { VkDeviceAddress address; uint32_t seed, padding; } args = { base + physical_offset, 0x1020 + 16 * i, 0 };
        vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_COMPUTE, layout, 0, 1, &sets[separate], 1, &offset);
        vkCmdPushConstants(cb, layout, VK_SHADER_STAGE_COMPUTE_BIT, 0, sizeof args, &args);
        vkCmdDispatch(cb, 1, 1, 1);
        barrier(cb);
        const VkBufferCopy first = { .dstOffset = i * 2 * bytes, .size = bytes };
        const VkBufferCopy second = { .dstOffset = first.dstOffset + bytes, .size = bytes };
        vkCmdCopyBuffer(cb, addressed.buffer, capture.buffer, 1, &first);
        vkCmdCopyBuffer(cb, ordinary.buffer, capture.buffer, 1, &second);
        barrier(cb);

        uint32_t *from_ssbo = &contents[separate][offset / 4], *from_address = &contents[0][physical_offset / 4];
        from_ssbo[0] = args.seed;
        const uint32_t observed_bda = from_address[0];
        from_address[0] = observed_bda + 3;
        from_address[2] = from_ssbo[0];
        from_ssbo[1] = observed_bda;
        from_ssbo[3] = 4;
        memcpy(expected[i], contents, sizeof contents);
    }
    CHECK(run(cb));
    for(unsigned i = 0; i < cases; i++)
    {
        if(memcmp(capture.map + i * 2 * bytes, expected[i], sizeof contents))
        {
            const uint32_t *actual = (const uint32_t *)capture.map + i * 2 * words;
            for(unsigned k = 0; k < 2 * words; k++)
            {
                if(actual[k] != expected[i][k / words][k % words])
                {
                    printf("VKTEST address-ssbo-alias case=%u word=%u got=%08x expected=%08x\n", i, k, actual[k], expected[i][k / words][k % words]);
                    break;
                }
            }
            return 1;
        }
    }
    printf("VKTEST address-ssbo-alias ok aliasDispatches=3 separateDispatches=1 dynamicOffset=256 verifiedWords=1024\n");
    vkDestroyPipeline(device, pipeline, 0);
    vkDestroyPipelineLayout(device, layout, 0);
    vkDestroyDescriptorPool(device, descriptors, 0);
    vkDestroyDescriptorSetLayout(device, set_layout, 0);
    vkDestroyBuffer(device, alias, 0);
    buffer_free(&capture);
    buffer_free(&ordinary);
    buffer_free(&addressed);
    vkDestroyCommandPool(device, pool, 0);
    vkDestroyDevice(device, 0);
    vkDestroyInstance(instance, 0);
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
