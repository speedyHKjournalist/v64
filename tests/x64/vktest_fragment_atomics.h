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

static int graphics_memory_set(Pipeline *p, Buffer *storage, int ordered, int indexed,
                               VkDescriptorPool *pool, VkDescriptorSet *set)
{
    const VkShaderStageFlags visibility = VK_SHADER_STAGE_FRAGMENT_BIT | (ordered ? VK_SHADER_STAGE_VERTEX_BIT : 0);
    const VkDescriptorSetLayoutBinding bindings[] = {
        { 0, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, indexed ? VK_SHADER_STAGE_VERTEX_BIT : visibility, 0 },
        { 1, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_FRAGMENT_BIT, 0 },
    };
    const uint32_t binding_count = indexed ? 2 : 1;
    const VkDescriptorSetLayoutCreateInfo set_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO,
        .bindingCount = binding_count, .pBindings = bindings };
    CHECK(vkCreateDescriptorSetLayout(device, &set_info, 0, &p->set_layout));
    const VkPipelineLayoutCreateInfo layout_info = { .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO,
        .setLayoutCount = 1, .pSetLayouts = &p->set_layout };
    CHECK(vkCreatePipelineLayout(device, &layout_info, 0, &p->layout));
    const VkDescriptorPoolSize size = { VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, binding_count };
    const VkDescriptorPoolCreateInfo pool_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO,
        .maxSets = 1, .poolSizeCount = 1, .pPoolSizes = &size };
    CHECK(vkCreateDescriptorPool(device, &pool_info, 0, pool));
    const VkDescriptorSetAllocateInfo alloc = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO, .descriptorPool = *pool,
        .descriptorSetCount = 1, .pSetLayouts = &p->set_layout };
    CHECK(vkAllocateDescriptorSets(device, &alloc, set));
    const VkDescriptorBufferInfo views[] = { { storage->buffer, 0, storage->size }, { storage->buffer, 0, 8 } };
    VkWriteDescriptorSet writes[2];
    for(uint32_t i = 0; i < binding_count; i++)
        writes[i] = (VkWriteDescriptorSet){ .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = *set, .dstBinding = i,
            .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &views[i] };
    vkUpdateDescriptorSets(device, binding_count, writes, 0, 0);
    return 0;
}

enum StageDirection { STAGE_FORWARD, STAGE_REVERSE, STAGE_BIDIRECTIONAL, STAGE_SERIAL, STAGE_SERIAL_LINES, STAGE_SERIAL_POINTS };

static int test_graphics_memory(int ordered, int indexed, enum StageDirection direction, int indirect)
{
    const int reverse = direction != STAGE_FORWARD;
    const int serial = direction >= STAGE_SERIAL;
    const uint32_t vertices_per_primitive = direction == STAGE_SERIAL_POINTS ? 1 : direction == STAGE_SERIAL_LINES ? 2 : 3;
    const unsigned pixels_per_primitive = direction == STAGE_SERIAL_POINTS ? 1 : 2;
    const int bidirectional = direction == STAGE_BIDIRECTIONAL;
    Target color[2] = { target(0, 1, (VkClearColorValue){ 0 }), target(0, 1, (VkClearColorValue){ 0 }) };
    Buffer storage = buffer(ATOMIC_WORDS * 4, 1), capture = buffer(ATOMIC_WORDS * 8, 1), image = buffer(SIZE * SIZE * 4, 1);
    if(!storage.map || !capture.map || !image.map) return 1;
    uint32_t *initial = (uint32_t *)storage.map;
    initial[0] = 0;
    for(unsigned i = 0; i < ATOMIC_PIXELS; i++) initial[1 + i] = 17 + i;
    memset(initial + 1 + ATOMIC_PIXELS, 0xff, 32 * ATOMIC_PIXELS);
    if(serial) memset(initial, 0, 26 * sizeof *initial);
    if(bidirectional) memset(initial, 0, 4 * sizeof *initial);
    Buffer positions = {0}, indices = {0}, args = {0};
    const unsigned indirect_count = indirect && reverse && requested_api >= VK_API_VERSION_1_4 ? 257 : 1;
    if(indirect) args = buffer(4 + 32 * indirect_count, 0);
    if(indexed)
    {
        const float vertices[] = { 0,0, -1,-1, 3,-1, -1,3, -1,-1, 3,-1, -1,3 };
        const uint16_t index16[] = { 99, 31, 32, 33 };
        const uint32_t index32[] = { 99, 34, 35, 36 };
        positions = buffer(sizeof vertices, 1);
        indices = buffer(sizeof index16 + sizeof index32, 1);
        memcpy(positions.map, vertices, sizeof vertices);
        memcpy(indices.map, index16, sizeof index16);
        memcpy(indices.map + sizeof index16, index32, sizeof index32);
    }

    Pipeline p = { 0 };
    VkDescriptorPool dpool;
    VkDescriptorSet set;
    if(graphics_memory_set(&p, &storage, ordered, indexed, &dpool, &set)) return 1;

    const VkShaderModule vs = serial ? shader(SPV_stage_memory_order_serial_vert, sizeof SPV_stage_memory_order_serial_vert) :
        bidirectional ? shader(SPV_stage_memory_order_bidirectional_vert, sizeof SPV_stage_memory_order_bidirectional_vert) :
        reverse ? shader(SPV_stage_memory_order_reverse_vert, sizeof SPV_stage_memory_order_reverse_vert) :
        indexed ? shader(SPV_stage_memory_order_indexed_vert, sizeof SPV_stage_memory_order_indexed_vert) :
        ordered ? shader(SPV_stage_memory_order_vert, sizeof SPV_stage_memory_order_vert) :
        shader(SPV_sample_rate_vert, sizeof SPV_sample_rate_vert);
    const VkShaderModule fs = serial ? shader(SPV_stage_memory_order_serial_frag, sizeof SPV_stage_memory_order_serial_frag) :
        bidirectional ? shader(SPV_stage_memory_order_bidirectional_frag, sizeof SPV_stage_memory_order_bidirectional_frag) :
        reverse ? shader(SPV_stage_memory_order_reverse_frag, sizeof SPV_stage_memory_order_reverse_frag) :
        indexed ? shader(SPV_stage_memory_order_indexed_frag, sizeof SPV_stage_memory_order_indexed_frag) :
        ordered ? shader(SPV_stage_memory_order_frag, sizeof SPV_stage_memory_order_frag) :
        device_scope_probe ? shader(SPV_vulkan_fragment_device_atomics_frag, sizeof SPV_vulkan_fragment_device_atomics_frag) :
        shader(SPV_vulkan_fragment_queue_atomics_frag, sizeof SPV_vulkan_fragment_queue_atomics_frag);
    const VkSpecializationMapEntry operand = { 0, 0, sizeof vertices_per_primitive };
    const VkSpecializationInfo specialize = { 1, &operand, sizeof vertices_per_primitive, &vertices_per_primitive };
    const VkPipelineShaderStageCreateInfo stages[] = {
        { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_VERTEX_BIT, .module = vs, .pName = "main",
          .pSpecializationInfo = serial ? &specialize : 0 },
        { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_FRAGMENT_BIT, .module = fs, .pName = "main" },
    };
    const VkVertexInputBindingDescription vertex_binding = { 0, 8, VK_VERTEX_INPUT_RATE_VERTEX };
    const VkVertexInputAttributeDescription attribute = { 0, 0, VK_FORMAT_R32G32_SFLOAT, 0 };
    const VkPipelineVertexInputStateCreateInfo vertex = { .sType = VK_STRUCTURE_TYPE_PIPELINE_VERTEX_INPUT_STATE_CREATE_INFO,
        .vertexBindingDescriptionCount = indexed, .pVertexBindingDescriptions = &vertex_binding,
        .vertexAttributeDescriptionCount = indexed, .pVertexAttributeDescriptions = &attribute };
    const VkPipelineInputAssemblyStateCreateInfo assembly = { .sType = VK_STRUCTURE_TYPE_PIPELINE_INPUT_ASSEMBLY_STATE_CREATE_INFO,
        .topology = vertices_per_primitive == 1 ? VK_PRIMITIVE_TOPOLOGY_POINT_LIST :
            vertices_per_primitive == 2 ? VK_PRIMITIVE_TOPOLOGY_LINE_LIST : VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST };
    const VkPipelineViewportStateCreateInfo viewport = { .sType = VK_STRUCTURE_TYPE_PIPELINE_VIEWPORT_STATE_CREATE_INFO,
        .viewportCount = 1, .scissorCount = 1 };
    const VkPipelineRasterizationStateCreateInfo raster = { .sType = VK_STRUCTURE_TYPE_PIPELINE_RASTERIZATION_STATE_CREATE_INFO,
        .polygonMode = VK_POLYGON_MODE_FILL, .lineWidth = 1 };
    const VkPipelineMultisampleStateCreateInfo ms = { .sType = VK_STRUCTURE_TYPE_PIPELINE_MULTISAMPLE_STATE_CREATE_INFO,
        .rasterizationSamples = VK_SAMPLE_COUNT_1_BIT };
    const int additive = direction == STAGE_SERIAL && requested_api >= VK_API_VERSION_1_4;
    const VkPipelineColorBlendAttachmentState attachment = { .blendEnable = additive,
        .srcColorBlendFactor = VK_BLEND_FACTOR_ONE, .dstColorBlendFactor = VK_BLEND_FACTOR_ONE,
        .colorBlendOp = VK_BLEND_OP_ADD, .srcAlphaBlendFactor = VK_BLEND_FACTOR_ONE,
        .dstAlphaBlendFactor = VK_BLEND_FACTOR_ZERO, .alphaBlendOp = VK_BLEND_OP_ADD,
        .colorWriteMask = additive ? VK_COLOR_COMPONENT_R_BIT : 0xF };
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
    // A 64x64 scissor with two primitives exceeds the old 4096-pass limit.
    // The two-pixel viewport still determines the exact expected coverage.
    const int wide_scissor = serial && requested_api >= VK_API_VERSION_1_4;
    const VkRect2D tile = { { 0, 0 }, { wide_scissor ? SIZE : serial ? 2 : ATOMIC_TILE,
        wide_scissor ? SIZE : serial ? 1 : ATOMIC_TILE } };
    const unsigned draw_count = reverse ? 1 : 2;
    unsigned received = 0;
    VkCommandBuffer cb = begin();
    for(unsigned draw = 0; draw < draw_count; draw++)
    {
        if(indirect)
        {
            if(indexed)
            {
                const VkDrawIndexedIndirectCommand command = { 3, 1, 1, -31, 0 };
                vkCmdUpdateBuffer(cb, args.buffer, 4, sizeof command, &command);
            }
            else if(indirect_count > 1)
            {
                uint32_t commands[257][8] = { { 0 } };
                const VkDrawIndirectCommand producer = { 3, 1, 0, 0 }, consumer = { 3, 1, 3, 0 };
                memcpy(commands[0], &producer, sizeof producer);
                memcpy(commands[indirect_count - 1], &consumer, sizeof consumer);
                vkCmdUpdateBuffer(cb, args.buffer, 4, sizeof commands, commands);
            }
            else
            {
                const VkDrawIndirectCommand command = { reverse ? 6 : 3, 1, reverse ? 0 : draw * 3, 0 };
                vkCmdUpdateBuffer(cb, args.buffer, 4, sizeof command, &command);
            }
            barrier(cb);
        }
        begin_pass(cb, &color[draw], additive ? 10.0f / 255.0f : 0, additive ? 32.0f / 255.0f : 0, 0);
        vkCmdSetScissor(cb, 0, 1, &tile);
        vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, p.pipeline);
        vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, p.layout, 0, 1, &set, 0, 0);
        if(reverse)
        {
            const VkViewport two_pixels = { 0, 0, 2, 1, 0, 1 };
            vkCmdSetViewport(cb, 0, 1, &two_pixels);
            if(indirect) vkCmdDrawIndirect(cb, args.buffer, 4, indirect_count, indirect_count > 1 ? 32 : 0);
            else vkCmdDraw(cb, 2 * vertices_per_primitive, 1, 0, 0);
        }
        else if(indexed)
        {
            const VkDeviceSize vertex_offset = 8;
            vkCmdBindVertexBuffers(cb, 0, 1, &positions.buffer, &vertex_offset);
            vkCmdBindIndexBuffer(cb, indices.buffer, draw ? 8 : 0, draw ? VK_INDEX_TYPE_UINT32 : VK_INDEX_TYPE_UINT16);
            if(indirect) vkCmdDrawIndexedIndirect(cb, args.buffer, 4, 1, 0);
            else vkCmdDrawIndexed(cb, 3, 1, 1, -31, 0);
        }
        else vkCmdDraw(cb, 3, 1, ordered ? draw * 3 : 0, 0);
        vkCmdEndRenderPass(cb);
        const VkBufferMemoryBarrier written = { .sType = VK_STRUCTURE_TYPE_BUFFER_MEMORY_BARRIER,
            .srcAccessMask = VK_ACCESS_SHADER_WRITE_BIT, .dstAccessMask = VK_ACCESS_SHADER_READ_BIT | VK_ACCESS_SHADER_WRITE_BIT | VK_ACCESS_TRANSFER_READ_BIT,
            .srcQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED, .dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED, .buffer = storage.buffer, .size = storage.size };
        const VkPipelineStageFlags phases = VK_PIPELINE_STAGE_FRAGMENT_SHADER_BIT | (ordered ? VK_PIPELINE_STAGE_VERTEX_SHADER_BIT : 0);
        vkCmdPipelineBarrier(cb, phases, phases | VK_PIPELINE_STAGE_TRANSFER_BIT,
            0, 0, 0, 1, &written, 0, 0);
        const VkBufferCopy copy = { .dstOffset = draw * storage.size, .size = storage.size };
        vkCmdCopyBuffer(cb, storage.buffer, capture.buffer, 1, &copy);
        barrier(cb);
    }
    CHECK(run(cb));
    for(unsigned draw = 0; draw < draw_count; draw++)
    {
        CHECK(read_target(&color[draw], &image));
        const uint32_t *words = (const uint32_t *)capture.map + draw * ATOMIC_WORDS;
        if(serial)
        {
            const unsigned last = 9 + pixels_per_primitive;
            const unsigned per_primitive = vertices_per_primitive + pixels_per_primitive;
            EXPECT((int32_t)words[24] == -(int32_t)(last + 2) && words[25] == 0x80000000u + last, "signed and unsigned cross-stage extrema");
            EXPECT(words[3] >= 2 * per_primitive, "every shader invocation took a ticket");
            unsigned seen[10], count = 0;
            for(unsigned prim = 0; prim < 2; prim++)
            {
                for(unsigned lane = 0; lane < per_primitive; lane++)
                {
                    const int vertex = lane < vertices_per_primitive;
                    const unsigned index = vertex ? prim * vertices_per_primitive + lane : prim * 2 + lane - vertices_per_primitive;
                    const unsigned ticket = words[(vertex ? 4 : 10) + index];
                    const unsigned payload = words[(vertex ? 18 : 14) + index];
                    EXPECT(ticket < words[3], "atomic ticket bounds");
                    for(unsigned j = 0; j < count; j++) EXPECT(ticket != seen[j], "unique vertex and fragment tickets");
                    EXPECT(payload == 0 || payload == 23 || payload == 77, "acquired payload");
                    if(driver_id == VK_DRIVER_ID_MESA_VENUS)
                    {
                        EXPECT(ticket == count, "serialized invocation order");
                        EXPECT(payload == (prim == 0 && (vertex || index == 0) ? 23 : 77), "same-word publication across passes");
                    }
                    seen[count++] = ticket;
                }
            }
            if(driver_id == VK_DRIVER_ID_MESA_VENUS)
            {
                EXPECT(words[3] == count && words[0] == 2, "final ticket count and publication");
                if(!additive) EXPECT(pixel(&image, 0, 0)[0] == 77 && pixel(&image, 1, 0)[0] == (pixels_per_primitive == 2 ? 77 : 0),
                    "final color and coverage");
            }
            if(additive)
            {
                for(unsigned x = 0; x < 2; x++)
                    EXPECT(pixel_is(&image, x, 0, 10 + words[14 + x] + words[16 + x], 32, 0, 0),
                        "overlapping fragment outputs blend once and preserve masked channels");
                EXPECT(pixel_is(&image, 2, 0, 10, 32, 0, 0), "uncovered pixels keep the original color");
            }
            received = words[3];
        }
        else if(bidirectional)
        {
            const unsigned first = pixel(&image, 0, 0)[0];
            received = pixel(&image, 1, 0)[0];
            EXPECT(words[0] == 1 && words[1] == 23 && words[2] == 1 && words[3] == first + 54,
                "each graphics stage releases its flag and payload");
            EXPECT(first == 23 || (driver_id != VK_DRIVER_ID_MESA_VENUS && first == 0), "fragment receives vertex payload");
            EXPECT(received == words[3] || (driver_id != VK_DRIVER_ID_MESA_VENUS && received == 0), "next vertex receives fragment payload");
        }
        else if(reverse)
        {
            received = pixel(&image, 1, 0)[0];
            EXPECT(words[0] == 1 && words[1] == 77, "first primitive's fragment release");
            EXPECT(pixel_is(&image, 0, 0, 11, 0, 0, 0), "first primitive's color");
            EXPECT(received == 77 || (driver_id != VK_DRIVER_ID_MESA_VENUS && received == 0), "second primitive's vertex acquire");
        }
        else if(ordered)
        {
            EXPECT(words[0] == draw + 1 && words[1] == 37 + draw * 3, "vertex release did not publish flag and payload");
            EXPECT(pixel_is(&image, 0, 0, 37 + draw * 3, draw + 1, 0, 0), "fragment acquire did not see published payload");
        }
        else verify_fragment_atomics(words, draw, &image);
    }
    if(!failure[0] && serial) printf("VKTEST stage-order-serial primitives=2 vertices=%u fragments=%u tickets=%u\n",
        2 * vertices_per_primitive, 2 * pixels_per_primitive, received);
    else if(!failure[0] && bidirectional) printf("VKTEST stage-order-bidirectional draws=1 primitives=2 vertexToFragment=%u fragmentToVertex=%u\n",
        pixel(&image, 0, 0)[0], received);
    else if(!failure[0] && indirect) printf("VKTEST stage-order-indirect probe scope=device indexed=%d reverse=%d draws=%u\n",
        indexed, reverse, draw_count);
    else if(!failure[0] && reverse) printf("VKTEST stage-order-reverse probe scope=device draws=1 primitives=2 received=%u\n", received);
    else if(!failure[0] && indexed) printf("VKTEST stage-order-indexed probe scope=device draws=2 widths=16,32 flags=1,2 payloads=37,40\n");
    else if(!failure[0] && ordered) printf("VKTEST stage-order probe scope=device draws=2 flags=1,2 payloads=37,40\n");
    else if(!failure[0]) printf("VKTEST memory-model-fragment-atomics ok scope=%s draws=2 pixels=128 operations=8 tickets=128 storageWords=1154\n",
        device_scope_probe ? "device" : "queue-family");
    else printf("VKTEST memory-model-fragment-atomics %s\n", failure);
    vkDestroyShaderModule(device, fs, 0);
    vkDestroyShaderModule(device, vs, 0);
    vkDestroyDescriptorPool(device, dpool, 0);
    pipeline_free(&p);
    buffer_free(&image);
    buffer_free(&capture);
    buffer_free(&storage);
    if(indexed) { buffer_free(&positions); buffer_free(&indices); }
    if(indirect) buffer_free(&args);
    target_free(&color[1]);
    target_free(&color[0]);
    return !!failure[0];
}

static int test_fragment_atomics(void)
{
    return test_graphics_memory(0, 0, STAGE_FORWARD, 0);
}

static int test_stage_ordering(void)
{
    return test_graphics_memory(1, 0, STAGE_FORWARD, 0);
}

static int test_stage_ordering_indexed(void)
{
    return test_graphics_memory(1, 1, STAGE_FORWARD, 0);
}

static int test_stage_ordering_reverse(void)
{
    return test_graphics_memory(1, 0, STAGE_REVERSE, 0);
}

static int test_stage_ordering_indirect(void)
{
    return test_graphics_memory(1, 1, STAGE_FORWARD, 1) || test_graphics_memory(1, 0, STAGE_REVERSE, 1);
}

static int test_stage_ordering_bidirectional(void)
{
    return test_graphics_memory(1, 0, STAGE_BIDIRECTIONAL, 0);
}

static int test_stage_ordering_serial(void)
{
    return test_graphics_memory(1, 0, STAGE_SERIAL, 0) || test_graphics_memory(1, 0, STAGE_SERIAL_LINES, 0) ||
        test_graphics_memory(1, 0, STAGE_SERIAL_POINTS, 0);
}

static int verify_stage_ordering_connected(VkBool32 fan, VkBool32 last, VkBool32 restart, VkBool32 dynamic_topology)
{
    struct Connected {
        uint32_t vertices, fragments, tokens[8], guard[4], payload[4];
        uint32_t observed[8], sources[8], facing[8], tickets[8];
    };
    Target color = target(0, 1, (VkClearColorValue){ 0 });
    Buffer storage = buffer(sizeof(struct Connected), 1), copy = buffer(sizeof(struct Connected), 1);
    Buffer image = buffer(SIZE * SIZE * 4, 1), indices = { 0 };
    if(!storage.map || !copy.map || !image.map) return 1;
    memset(storage.map, 0, storage.size);
    const uint16_t ordinary_indices[] = { 99, 5, 6, 7, 8 };
    // The first run has odd primitive parity and ends in a degenerate.
    const uint16_t restart_indices[] = { 99, 0xffff, 5, 6, 7, 8, 9, 0xffff, 0xffff, 10, 11, 12, 13, 0xffff };
    if(fan || restart)
    {
        const size_t bytes = restart ? sizeof restart_indices : sizeof ordinary_indices;
        indices = buffer(bytes, 1);
        if(!indices.map) return 1;
        memcpy(indices.map, restart ? restart_indices : ordinary_indices, bytes);
    }
    Pipeline p = { 0 };
    VkDescriptorPool pool;
    VkDescriptorSet set;
    if(graphics_memory_set(&p, &storage, 1, 0, &pool, &set)) return 1;
    const VkShaderModule vs = shader(SPV_stage_memory_order_connected_vert, sizeof SPV_stage_memory_order_connected_vert);
    const VkShaderModule fs = shader(SPV_stage_memory_order_connected_frag, sizeof SPV_stage_memory_order_connected_frag);
    const VkBool32 constants[] = { fan, last, restart };
    const VkSpecializationMapEntry vs_entries[] = { { 0, 0, sizeof fan }, { 2, 2 * sizeof fan, sizeof restart } };
    const VkSpecializationMapEntry fs_entries[] = { { 0, 0, sizeof fan }, { 1, sizeof fan, sizeof last },
        { 2, 2 * sizeof fan, sizeof restart } };
    const VkSpecializationInfo vs_special = { 2, vs_entries, sizeof constants, constants };
    const VkSpecializationInfo fs_special = { 3, fs_entries, sizeof constants, constants };
    const VkPipelineShaderStageCreateInfo stages[] = {
        { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_VERTEX_BIT, .module = vs,
          .pName = "main", .pSpecializationInfo = &vs_special },
        { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_FRAGMENT_BIT, .module = fs,
          .pName = "main", .pSpecializationInfo = &fs_special },
    };
    const VkPipelineVertexInputStateCreateInfo vertex = { .sType = VK_STRUCTURE_TYPE_PIPELINE_VERTEX_INPUT_STATE_CREATE_INFO };
    const VkPipelineInputAssemblyStateCreateInfo assembly = { .sType = VK_STRUCTURE_TYPE_PIPELINE_INPUT_ASSEMBLY_STATE_CREATE_INFO,
        .topology = dynamic_topology ? VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST :
            fan ? VK_PRIMITIVE_TOPOLOGY_TRIANGLE_FAN : VK_PRIMITIVE_TOPOLOGY_TRIANGLE_STRIP,
        .primitiveRestartEnable = restart };
    const VkPipelineViewportStateCreateInfo viewport = { .sType = VK_STRUCTURE_TYPE_PIPELINE_VIEWPORT_STATE_CREATE_INFO,
        .viewportCount = 1, .scissorCount = 1 };
    const VkPipelineRasterizationProvokingVertexStateCreateInfoEXT provoking = {
        .sType = VK_STRUCTURE_TYPE_PIPELINE_RASTERIZATION_PROVOKING_VERTEX_STATE_CREATE_INFO_EXT,
        .provokingVertexMode = VK_PROVOKING_VERTEX_MODE_LAST_VERTEX_EXT };
    const VkPipelineRasterizationStateCreateInfo raster = { .sType = VK_STRUCTURE_TYPE_PIPELINE_RASTERIZATION_STATE_CREATE_INFO,
        .pNext = last ? &provoking : 0,
        .polygonMode = VK_POLYGON_MODE_FILL, .frontFace = VK_FRONT_FACE_COUNTER_CLOCKWISE, .lineWidth = 1 };
    const VkPipelineMultisampleStateCreateInfo ms = { .sType = VK_STRUCTURE_TYPE_PIPELINE_MULTISAMPLE_STATE_CREATE_INFO,
        .rasterizationSamples = VK_SAMPLE_COUNT_1_BIT };
    const VkPipelineColorBlendAttachmentState attachment = { .blendEnable = VK_TRUE,
        .srcColorBlendFactor = VK_BLEND_FACTOR_ONE, .dstColorBlendFactor = VK_BLEND_FACTOR_ONE, .colorBlendOp = VK_BLEND_OP_ADD,
        .colorWriteMask = VK_COLOR_COMPONENT_R_BIT };
    const VkPipelineColorBlendStateCreateInfo blend = { .sType = VK_STRUCTURE_TYPE_PIPELINE_COLOR_BLEND_STATE_CREATE_INFO,
        .attachmentCount = 1, .pAttachments = &attachment };
    const VkDynamicState states[] = { VK_DYNAMIC_STATE_VIEWPORT, VK_DYNAMIC_STATE_SCISSOR, VK_DYNAMIC_STATE_PRIMITIVE_TOPOLOGY };
    const VkPipelineDynamicStateCreateInfo dynamic = { .sType = VK_STRUCTURE_TYPE_PIPELINE_DYNAMIC_STATE_CREATE_INFO,
        .dynamicStateCount = dynamic_topology ? 3 : 2, .pDynamicStates = states };
    const VkGraphicsPipelineCreateInfo info = { .sType = VK_STRUCTURE_TYPE_GRAPHICS_PIPELINE_CREATE_INFO,
        .stageCount = 2, .pStages = stages, .pVertexInputState = &vertex, .pInputAssemblyState = &assembly,
        .pViewportState = &viewport, .pRasterizationState = &raster, .pMultisampleState = &ms, .pColorBlendState = &blend,
        .pDynamicState = &dynamic, .layout = p.layout, .renderPass = color.pass };
    CHECK(vkCreateGraphicsPipelines(device, VK_NULL_HANDLE, 1, &info, 0, &p.pipeline));
    VkCommandBuffer cb = begin();
    const VkViewport tile = { 0, restart ? 1 : 0, restart ? 4 : 2, 1, 0, 1 };
    const VkRect2D scissor = { { restart, restart }, { 2, 1 } };
    begin_pass(cb, &color, 10.0f / 255.0f, 32.0f / 255.0f, 7.0f / 255.0f);
    vkCmdSetViewport(cb, 0, 1, &tile);
    vkCmdSetScissor(cb, 0, 1, &scissor);
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, p.pipeline);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, p.layout, 0, 1, &set, 0, 0);
    if(dynamic_topology)
    {
        vkDestroyShaderModule(device, vs, 0);
        vkDestroyShaderModule(device, fs, 0);
        vkCmdSetPrimitiveTopology(cb, VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST);
        vkCmdDraw(cb, 0, 1, 0, 0);
        vkCmdSetPrimitiveTopology(cb, fan ? VK_PRIMITIVE_TOPOLOGY_TRIANGLE_FAN : VK_PRIMITIVE_TOPOLOGY_TRIANGLE_STRIP);
    }
    if(fan || restart)
    {
        vkCmdBindIndexBuffer(cb, indices.buffer, 0, VK_INDEX_TYPE_UINT16);
        vkCmdDrawIndexed(cb, restart ? sizeof restart_indices / sizeof restart_indices[0] - 1 : 4, restart ? 1 : 2, 1, -2, 7);
    }
    else vkCmdDraw(cb, 4, 2, 3, 7);
    vkCmdEndRenderPass(cb);
    barrier(cb);
    const VkBufferCopy region = { .size = storage.size };
    vkCmdCopyBuffer(cb, storage.buffer, copy.buffer, 1, &region);
    barrier(cb);
    CHECK(run(cb));
    CHECK(read_target(&color, &image));
    const struct Connected *data = (const struct Connected *)copy.map;
    const int ordered = driver_id == VK_DRIVER_ID_MESA_VENUS;
    EXPECT(data->vertices == 8 + restart && data->fragments == 8, "connected draw counts %u vertices %u fragments", data->vertices, data->fragments);
    unsigned acquired = 0;
    for(unsigned slot = 0; slot < 8; slot++)
    {
        const unsigned instance = slot / 4, primitive = slot / 2 % 2, x = slot % 2;
        const unsigned expected = 3 + (last ? 2 : fan) + primitive + (restart ? 7 * 16 + 5 * instance : (7 + instance) * 16);
        EXPECT(data->sources[slot] == expected || (!ordered && data->sources[slot] == 0), "provoking vertex at slot %u", slot);
        EXPECT(data->facing[slot] == (primitive ? 1u : 2u), "connected winding at slot %u: %u", slot, data->facing[slot]);
        if(ordered) EXPECT(data->tickets[slot] == slot, "connected replay order at slot %u: %u", slot, data->tickets[slot]);
        if(primitive)
        {
            const unsigned payload = 17 + 16 * instance + x;
            EXPECT(data->observed[slot] == payload || (!ordered && data->observed[slot] == 0), "device-scope payload at slot %u", slot);
            acquired += data->observed[slot] == payload;
        }
    }
    for(unsigned x = 0; x < 2; x++)
        EXPECT(pixel_is(&image, x + restart, restart, 17 + data->observed[2 + x] + data->observed[6 + x], 32, 7, 0) &&
            pixel(&image, x + restart, restart)[3] == 255,
            "overlapping colors blend once per primitive with the guest write mask");
    EXPECT(pixel_is(&image, 2 + restart, restart, 10, 32, 7, 0), "uncovered pixel retains the clear color");
    if(restart) EXPECT(pixel_is(&image, 0, 1, 10, 32, 7, 0) && pixel_is(&image, 1, 0, 10, 32, 7, 0), "shifted scissor mask");
    if(!failure[0]) printf("VKTEST stage-order-connected topology=%s provoking=%s restart=%u vertices=%u fragments=8 acquired=%u\n",
        fan ? "fan" : "strip", last ? "last" : "first", restart, data->vertices, acquired);
    if(!dynamic_topology)
    {
        vkDestroyShaderModule(device, fs, 0);
        vkDestroyShaderModule(device, vs, 0);
    }
    vkDestroyDescriptorPool(device, pool, 0);
    pipeline_free(&p);
    buffer_free(&image);
    buffer_free(&copy);
    buffer_free(&storage);
    if(fan || restart) buffer_free(&indices);
    target_free(&color);
    return !!failure[0];
}

static int test_stage_ordering_connected(void)
{
    for(VkBool32 last = 0; last < 2; last++)
        for(VkBool32 fan = 0; fan < 2; fan++)
            if(verify_stage_ordering_connected(fan, last, VK_FALSE, VK_FALSE)) return 1;
    for(VkBool32 fan = 0; fan < 2; fan++)
        if(verify_stage_ordering_connected(fan, VK_FALSE, VK_TRUE, VK_FALSE)) return 1;
    return 0;
}

static int test_stage_ordering_dynamic_topology(void)
{
    return verify_stage_ordering_connected(VK_FALSE, VK_FALSE, VK_FALSE, VK_TRUE) ||
        verify_stage_ordering_connected(VK_TRUE, VK_FALSE, VK_FALSE, VK_TRUE);
}

// A permitted all-zero outcome in a memory litmus cannot detect skipped
// shaders. Two overlapping instances must publish a ticket for every sample.
enum CoverageDraw { FRAGMENT_STRIP, SHARED_LIST, SHARED_STRIP, SHARED_LARGE_LIST, FRAGMENT_FENCES };
static int verify_stage_coverage(enum CoverageDraw mode)
{
    enum { W = 16, H = 12 };
    const int fences = mode == FRAGMENT_FENCES;
    const int vertex_stores = !fences && mode != FRAGMENT_STRIP;
    const VkBool32 list = mode == SHARED_LIST || mode == SHARED_LARGE_LIST;
    // Only the first two instances rasterize inside the viewport.
    const uint32_t instances = mode == SHARED_LARGE_LIST ? 130 : fences ? 1 : 2;
    Buffer storage = buffer((1 + 3 * W * H) * sizeof(uint32_t), 1);
    Buffer copy = buffer(storage.size, 1);
    if(!storage.map || !copy.map) return 1;
    memset(storage.map, 0, storage.size);
    Pipeline p = { 0 };
    VkDescriptorPool pool;
    VkDescriptorSet set;
    if(graphics_memory_set(&p, &storage, vertex_stores, 0, &pool, &set)) return 1;
    VkShaderModule vs = vertex_stores ? shader(SPV_fragment_coverage_stores_vert, sizeof SPV_fragment_coverage_stores_vert) :
        shader(SPV_fragment_coverage_vert, sizeof SPV_fragment_coverage_vert);
    VkShaderModule fs = fences ? shader(SPV_fragment_coverage_fences_frag, sizeof SPV_fragment_coverage_fences_frag) :
        shader(SPV_fragment_coverage_frag, sizeof SPV_fragment_coverage_frag);
    const VkSpecializationMapEntry entry = { 0, 0, sizeof list };
    const VkSpecializationInfo specialization = { 1, &entry, sizeof list, &list };
    const VkPipelineShaderStageCreateInfo stages[] = {
        { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_VERTEX_BIT, .module = vs, .pName = "main",
          .pSpecializationInfo = vertex_stores ? &specialization : 0 },
        { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_FRAGMENT_BIT, .module = fs, .pName = "main" },
    };
    const VkPipelineVertexInputStateCreateInfo vertex = { .sType = VK_STRUCTURE_TYPE_PIPELINE_VERTEX_INPUT_STATE_CREATE_INFO };
    const VkPipelineInputAssemblyStateCreateInfo assembly = { .sType = VK_STRUCTURE_TYPE_PIPELINE_INPUT_ASSEMBLY_STATE_CREATE_INFO,
        .topology = list ? VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST : VK_PRIMITIVE_TOPOLOGY_TRIANGLE_STRIP };
    const VkViewport viewport = { 0, 0, W, H, 0, 1 };
    const VkRect2D scissor = { { 2, 1 }, { 13, 9 } };
    const VkPipelineViewportStateCreateInfo view = { .sType = VK_STRUCTURE_TYPE_PIPELINE_VIEWPORT_STATE_CREATE_INFO,
        .viewportCount = 1, .pViewports = &viewport, .scissorCount = 1, .pScissors = &scissor };
    const VkPipelineRasterizationStateCreateInfo raster = { .sType = VK_STRUCTURE_TYPE_PIPELINE_RASTERIZATION_STATE_CREATE_INFO,
        .polygonMode = VK_POLYGON_MODE_FILL, .lineWidth = 1 };
    const VkPipelineMultisampleStateCreateInfo ms = { .sType = VK_STRUCTURE_TYPE_PIPELINE_MULTISAMPLE_STATE_CREATE_INFO,
        .rasterizationSamples = VK_SAMPLE_COUNT_1_BIT };
    const VkPipelineColorBlendStateCreateInfo blend = { .sType = VK_STRUCTURE_TYPE_PIPELINE_COLOR_BLEND_STATE_CREATE_INFO };
    const VkPipelineRenderingCreateInfo rendering = { .sType = VK_STRUCTURE_TYPE_PIPELINE_RENDERING_CREATE_INFO };
    const VkGraphicsPipelineCreateInfo info = { .sType = VK_STRUCTURE_TYPE_GRAPHICS_PIPELINE_CREATE_INFO, .pNext = &rendering,
        .stageCount = 2, .pStages = stages, .pVertexInputState = &vertex, .pInputAssemblyState = &assembly,
        .pViewportState = &view, .pRasterizationState = &raster, .pMultisampleState = &ms, .pColorBlendState = &blend,
        .layout = p.layout };
    CHECK(vkCreateGraphicsPipelines(device, VK_NULL_HANDLE, 1, &info, 0, &p.pipeline));
    VkCommandBuffer cb = begin();
    const VkRenderingInfo area = { .sType = VK_STRUCTURE_TYPE_RENDERING_INFO, .renderArea = { { 0, 0 }, { W, H } }, .layerCount = 1 };
    vkCmdBeginRendering(cb, &area);
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, p.pipeline);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, p.layout, 0, 1, &set, 0, 0);
    vkCmdDraw(cb, list ? 6 : 4, instances, 0, 0);
    vkCmdEndRendering(cb);
    barrier(cb);
    const VkBufferCopy region = { .size = storage.size };
    vkCmdCopyBuffer(cb, storage.buffer, copy.buffer, 1, &region);
    barrier(cb);
    CHECK(run(cb));
    const uint32_t *counts = (const uint32_t *)copy.map;
    const unsigned tickets = fences ? 0 : 234 + (vertex_stores ? instances * (list ? 6 : 4) : 0);
    EXPECT(counts[0] == tickets, "covered shader count %u", counts[0]);
    for(unsigned y = 0; y < H; y++) for(unsigned x = 0; x < W; x++)
    {
        const unsigned i = 1 + W * y + x, covered = x >= 2 && x < 15 && y >= 1 && y < 10;
        if(fences)
        {
            EXPECT(counts[i] == i * covered && counts[i + W * H] == (i + 47) * covered && counts[i + 2 * W * H] == covered,
                "fenced read or write at %u,%u", x, y);
            continue;
        }
        EXPECT(counts[i] == 2 * covered && counts[i + W * H] == 3 * covered && counts[i + 2 * W * H] == covered,
            "fragment coverage or varying at %u,%u: %u/%u/%u", x, y, counts[i], counts[i + W * H], counts[i + 2 * W * H]);
    }
    if(!failure[0] && fences) printf("VKTEST stage-order-fences pixels=117\n");
    else if(!failure[0]) printf("VKTEST stage-order-coverage tickets=%u fragments=234 pixels=117 instances=%u\n", counts[0], instances);
    vkDestroyShaderModule(device, fs, 0);
    vkDestroyShaderModule(device, vs, 0);
    vkDestroyDescriptorPool(device, pool, 0);
    pipeline_free(&p);
    buffer_free(&copy);
    buffer_free(&storage);
    return !!failure[0];
}

static int test_stage_coverage(void) { return verify_stage_coverage(FRAGMENT_STRIP); }
static int test_stage_coverage_shared(void) { return verify_stage_coverage(SHARED_LIST) || verify_stage_coverage(SHARED_STRIP); }

static int test_stage_coverage_large(void) { return verify_stage_coverage(SHARED_LARGE_LIST); }
static int test_stage_coverage_fences(void) { return verify_stage_coverage(FRAGMENT_FENCES); }
