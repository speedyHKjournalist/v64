static int test_sample_rate_shading(void)
{
    Target t = target(0, 4, (VkClearColorValue){ 0 });
    Buffer out = buffer(SIZE * SIZE * 4, 1);
    VkShaderModule vs = shader(SPV_sample_rate_vert, sizeof SPV_sample_rate_vert);
    VkShaderModule fs = shader(SPV_sample_rate_mask_frag, sizeof SPV_sample_rate_mask_frag);
    VkPipelineShaderStageCreateInfo stages[] = {
        { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_VERTEX_BIT, .module = vs, .pName = "main" },
        { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_FRAGMENT_BIT, .module = fs, .pName = "main" },
    };
    VkPushConstantRange push = { VK_SHADER_STAGE_FRAGMENT_BIT, 0, 8 };
    VkPipelineLayoutCreateInfo layout_info = { .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO,
        .pushConstantRangeCount = 1, .pPushConstantRanges = &push };
    VkPipelineLayout layout;
    CHECK(vkCreatePipelineLayout(device, &layout_info, 0, &layout));
    VkPipelineVertexInputStateCreateInfo vertex = { .sType = VK_STRUCTURE_TYPE_PIPELINE_VERTEX_INPUT_STATE_CREATE_INFO };
    VkPipelineInputAssemblyStateCreateInfo assembly = { .sType = VK_STRUCTURE_TYPE_PIPELINE_INPUT_ASSEMBLY_STATE_CREATE_INFO,
        .topology = VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST };
    VkPipelineViewportStateCreateInfo viewport = { .sType = VK_STRUCTURE_TYPE_PIPELINE_VIEWPORT_STATE_CREATE_INFO,
        .viewportCount = 1, .scissorCount = 1 };
    VkPipelineRasterizationStateCreateInfo raster = { .sType = VK_STRUCTURE_TYPE_PIPELINE_RASTERIZATION_STATE_CREATE_INFO,
        .polygonMode = VK_POLYGON_MODE_FILL, .lineWidth = 1 };
    VkSampleMask pipeline_mask;
    VkPipelineMultisampleStateCreateInfo ms = { .sType = VK_STRUCTURE_TYPE_PIPELINE_MULTISAMPLE_STATE_CREATE_INFO,
        .rasterizationSamples = VK_SAMPLE_COUNT_4_BIT, .sampleShadingEnable = VK_TRUE, .minSampleShading = 1,
        .pSampleMask = &pipeline_mask };
    VkPipelineColorBlendAttachmentState attachment = { .colorWriteMask = 0xF };
    VkPipelineColorBlendStateCreateInfo blend = { .sType = VK_STRUCTURE_TYPE_PIPELINE_COLOR_BLEND_STATE_CREATE_INFO,
        .attachmentCount = 1, .pAttachments = &attachment };
    VkDynamicState states[] = { VK_DYNAMIC_STATE_VIEWPORT, VK_DYNAMIC_STATE_SCISSOR };
    VkPipelineDynamicStateCreateInfo dynamic = { .sType = VK_STRUCTURE_TYPE_PIPELINE_DYNAMIC_STATE_CREATE_INFO,
        .dynamicStateCount = 2, .pDynamicStates = states };
    VkGraphicsPipelineCreateInfo info = { .sType = VK_STRUCTURE_TYPE_GRAPHICS_PIPELINE_CREATE_INFO,
        .stageCount = 2, .pStages = stages, .pVertexInputState = &vertex, .pInputAssemblyState = &assembly,
        .pViewportState = &viewport, .pRasterizationState = &raster, .pMultisampleState = &ms,
        .pColorBlendState = &blend, .pDynamicState = &dynamic, .layout = layout, .renderPass = t.pass };
    const struct {
        VkSampleMask shader_mask, pipeline_mask;
        VkBool32 coverage;
        float alpha;
        int red, green;
    } cases[] = {
        { 0xF, 0xF, 0, 1, 120, 255 },
        { 0x5, 0xF, 0, 1, 40, 128 },
        { 0x5, 0x6, 0, 1, 32, 64 },
        { 0x5, 0xF, 1, 0, 0, 0 },
        { 0x5, 0xF, 1, 1, 40, 128 },
        { 0xF, 0xF, 1, 0.5f, 24, 128 },
    };
    for(unsigned i = 0; i < sizeof cases / sizeof cases[0]; i++)
    {
        pipeline_mask = cases[i].pipeline_mask;
        ms.alphaToCoverageEnable = cases[i].coverage;
        VkPipeline pipeline;
        CHECK(vkCreateGraphicsPipelines(device, VK_NULL_HANDLE, 1, &info, 0, &pipeline));
        VkCommandBuffer cb = begin();
        begin_pass(cb, &t, 0, 0, 0);
        vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, pipeline);
        const struct { uint32_t mask; float alpha; } args = { cases[i].shader_mask, cases[i].alpha };
        vkCmdPushConstants(cb, layout, VK_SHADER_STAGE_FRAGMENT_BIT, 0, sizeof args, &args);
        vkCmdDraw(cb, 3, 1, 0, 0);
        vkCmdEndRenderPass(cb);
        CHECK(run(cb));
        CHECK(read_target(&t, &out));
        const uint8_t *p = pixel(&out, 30, 28);
        printf("SAMPLE-RATE %u resolved RGB=%u,%u,%u\n", i, p[0], p[1], p[2]);
        // The alpha-to-coverage pattern for interior alpha values is implementation-defined.
        const int native_partial_alpha = driver_id != VK_DRIVER_ID_MESA_VENUS && cases[i].coverage && cases[i].alpha > 0 && cases[i].alpha < 1;
        EXPECT(p[2] == 0 && (native_partial_alpha || (near(p[0], cases[i].red, 1) && near(p[1], cases[i].green, 1))),
            "sample colors or coverage disagree with the 4x resolve");
        vkDestroyPipeline(device, pipeline, 0);
    }
    vkDestroyPipelineLayout(device, layout, 0);
    vkDestroyShaderModule(device, vs, 0);
    vkDestroyShaderModule(device, fs, 0);
    buffer_free(&out);
    target_free(&t);
    return 0;
}
