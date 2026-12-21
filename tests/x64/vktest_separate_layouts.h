typedef struct {
    VkRenderPass pass;
    VkFramebuffer framebuffer;
} DepthStencilPass;

static int depth_stencil_pass(VkCommandBuffer cb, VkFormat format, VkSampleCountFlagBits samples,
    const VkImageView *views, int round, DepthStencilPass *out)
{
    const int multisample = samples != VK_SAMPLE_COUNT_1_BIT;
    const int depth_read = round == 1, stencil_read = round == 2;
    const VkImageLayout depth_layout = depth_read ? VK_IMAGE_LAYOUT_DEPTH_READ_ONLY_OPTIMAL : VK_IMAGE_LAYOUT_DEPTH_ATTACHMENT_OPTIMAL;
    const VkImageLayout stencil_layout = stencil_read ? VK_IMAGE_LAYOUT_STENCIL_READ_ONLY_OPTIMAL : VK_IMAGE_LAYOUT_STENCIL_ATTACHMENT_OPTIMAL;
    const VkAttachmentDescriptionStencilLayout stencil_descriptions[] = {
        { .sType = VK_STRUCTURE_TYPE_ATTACHMENT_DESCRIPTION_STENCIL_LAYOUT,
          .stencilInitialLayout = stencil_layout, .stencilFinalLayout = stencil_layout },
        { .sType = VK_STRUCTURE_TYPE_ATTACHMENT_DESCRIPTION_STENCIL_LAYOUT,
          .stencilInitialLayout = VK_IMAGE_LAYOUT_STENCIL_ATTACHMENT_OPTIMAL, .stencilFinalLayout = VK_IMAGE_LAYOUT_STENCIL_ATTACHMENT_OPTIMAL },
    };
    const VkAttachmentDescription2 descriptions[] = {
        { .sType = VK_STRUCTURE_TYPE_ATTACHMENT_DESCRIPTION_2, .pNext = &stencil_descriptions[0], .format = format, .samples = samples,
          .loadOp = depth_read ? VK_ATTACHMENT_LOAD_OP_LOAD : VK_ATTACHMENT_LOAD_OP_CLEAR, .storeOp = VK_ATTACHMENT_STORE_OP_STORE,
          .stencilLoadOp = stencil_read ? VK_ATTACHMENT_LOAD_OP_LOAD : VK_ATTACHMENT_LOAD_OP_CLEAR, .stencilStoreOp = VK_ATTACHMENT_STORE_OP_STORE,
          .initialLayout = depth_layout, .finalLayout = depth_layout },
        { .sType = VK_STRUCTURE_TYPE_ATTACHMENT_DESCRIPTION_2, .pNext = &stencil_descriptions[1], .format = format, .samples = VK_SAMPLE_COUNT_1_BIT,
          .loadOp = VK_ATTACHMENT_LOAD_OP_DONT_CARE, .storeOp = VK_ATTACHMENT_STORE_OP_STORE,
          .stencilLoadOp = VK_ATTACHMENT_LOAD_OP_DONT_CARE, .stencilStoreOp = VK_ATTACHMENT_STORE_OP_STORE,
          .initialLayout = VK_IMAGE_LAYOUT_DEPTH_ATTACHMENT_OPTIMAL, .finalLayout = VK_IMAGE_LAYOUT_DEPTH_ATTACHMENT_OPTIMAL },
    };
    const VkAttachmentReferenceStencilLayout stencil_refs[] = {
        { .sType = VK_STRUCTURE_TYPE_ATTACHMENT_REFERENCE_STENCIL_LAYOUT, .stencilLayout = stencil_layout },
        { .sType = VK_STRUCTURE_TYPE_ATTACHMENT_REFERENCE_STENCIL_LAYOUT, .stencilLayout = VK_IMAGE_LAYOUT_STENCIL_ATTACHMENT_OPTIMAL },
    };
    const VkImageAspectFlags aspects = VK_IMAGE_ASPECT_DEPTH_BIT | VK_IMAGE_ASPECT_STENCIL_BIT;
    const VkAttachmentReference2 ds = { .sType = VK_STRUCTURE_TYPE_ATTACHMENT_REFERENCE_2,
        .pNext = &stencil_refs[0], .attachment = 0, .layout = depth_layout, .aspectMask = aspects };
    const VkAttachmentReference2 resolved = { .sType = VK_STRUCTURE_TYPE_ATTACHMENT_REFERENCE_2,
        .pNext = &stencil_refs[1], .attachment = 1, .layout = VK_IMAGE_LAYOUT_DEPTH_ATTACHMENT_OPTIMAL, .aspectMask = aspects };
    const VkSubpassDescriptionDepthStencilResolve resolve = { .sType = VK_STRUCTURE_TYPE_SUBPASS_DESCRIPTION_DEPTH_STENCIL_RESOLVE,
        .depthResolveMode = VK_RESOLVE_MODE_SAMPLE_ZERO_BIT, .stencilResolveMode = VK_RESOLVE_MODE_SAMPLE_ZERO_BIT,
        .pDepthStencilResolveAttachment = &resolved };
    const VkSubpassDescription2 subpass = { .sType = VK_STRUCTURE_TYPE_SUBPASS_DESCRIPTION_2, .pNext = multisample ? &resolve : 0,
        .pipelineBindPoint = VK_PIPELINE_BIND_POINT_GRAPHICS, .pDepthStencilAttachment = &ds };
    const VkRenderPassCreateInfo2 info = { .sType = VK_STRUCTURE_TYPE_RENDER_PASS_CREATE_INFO_2,
        .attachmentCount = multisample ? 2 : 1, .pAttachments = descriptions, .subpassCount = 1, .pSubpasses = &subpass };

    const int core = requested_api >= VK_API_VERSION_1_2;
    PFN_vkCreateRenderPass2 create = (PFN_vkCreateRenderPass2)vkGetDeviceProcAddr(device, core ? "vkCreateRenderPass2" : "vkCreateRenderPass2KHR");
    PFN_vkCmdBeginRenderPass2 start = (PFN_vkCmdBeginRenderPass2)vkGetDeviceProcAddr(device, core ? "vkCmdBeginRenderPass2" : "vkCmdBeginRenderPass2KHR");
    PFN_vkCmdEndRenderPass2 end = (PFN_vkCmdEndRenderPass2)vkGetDeviceProcAddr(device, core ? "vkCmdEndRenderPass2" : "vkCmdEndRenderPass2KHR");
    if(!create || !start || !end) return 1;
    CHECK(create(device, &info, 0, &out->pass));
    const VkFramebufferCreateInfo framebuffer = { .sType = VK_STRUCTURE_TYPE_FRAMEBUFFER_CREATE_INFO, .renderPass = out->pass,
        .attachmentCount = multisample ? 2 : 1, .pAttachments = views, .width = 8, .height = 8, .layers = 1 };
    CHECK(vkCreateFramebuffer(device, &framebuffer, 0, &out->framebuffer));
    const VkClearValue clears[] = { { .depthStencil = { round == 2 ? 0.25f : 0.625f, round == 1 ? 0xb2 : 0x3f } }, { 0 } };
    const VkRenderPassBeginInfo pass = { .sType = VK_STRUCTURE_TYPE_RENDER_PASS_BEGIN_INFO, .renderPass = out->pass,
        .framebuffer = out->framebuffer, .renderArea = { { 0, 0 }, { 8, 8 } }, .clearValueCount = 1, .pClearValues = clears };
    const VkSubpassBeginInfo subpass_begin = { .sType = VK_STRUCTURE_TYPE_SUBPASS_BEGIN_INFO };
    const VkSubpassEndInfo subpass_end = { .sType = VK_STRUCTURE_TYPE_SUBPASS_END_INFO };
    start(cb, &pass, &subpass_begin);
    end(cb, &subpass_end);
    return 0;
}

/** Clear one aspect while loading the other, then read both, including after 4x sample-zero resolve. */
static int depth_stencil_layouts(VkFormat format, VkSampleCountFlagBits samples)
{
    const int multisample = samples != VK_SAMPLE_COUNT_1_BIT;
    const VkImageUsageFlags usage = VK_IMAGE_USAGE_DEPTH_STENCIL_ATTACHMENT_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT;
    Image attachment = image(format, 8, 8, 1, samples, usage), resolve = { 0 };
    const VkImageAspectFlags aspects = VK_IMAGE_ASPECT_DEPTH_BIT | VK_IMAGE_ASPECT_STENCIL_BIT;
    VkImageView views[] = { view_of(&attachment, aspects), VK_NULL_HANDLE };
    if(multisample)
    {
        resolve = image(format, 8, 8, 1, VK_SAMPLE_COUNT_1_BIT, usage);
        views[1] = view_of(&resolve, aspects);
    }
    enum { pixels = 64, bytes = pixels * 5 };
    Buffer results = buffer(bytes * 3, 1);
    DepthStencilPass passes[3] = { 0 };
    VkCommandBuffer cb = begin();
    const VkImageLayout write_depth = VK_IMAGE_LAYOUT_DEPTH_ATTACHMENT_OPTIMAL, write_stencil = VK_IMAGE_LAYOUT_STENCIL_ATTACHMENT_OPTIMAL;
    const VkImageLayout transfer = VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL;
    VkImageLayout old_depth = VK_IMAGE_LAYOUT_UNDEFINED, old_stencil = VK_IMAGE_LAYOUT_UNDEFINED;
    for(int round = 0; round < 3; round++)
    {
        const VkImageLayout depth_layout = round == 1 ? VK_IMAGE_LAYOUT_DEPTH_READ_ONLY_OPTIMAL : write_depth;
        const VkImageLayout stencil_layout = round == 2 ? VK_IMAGE_LAYOUT_STENCIL_READ_ONLY_OPTIMAL : write_stencil;
        layout(cb, attachment.image, VK_IMAGE_ASPECT_DEPTH_BIT, old_depth, depth_layout);
        layout(cb, attachment.image, VK_IMAGE_ASPECT_STENCIL_BIT, old_stencil, stencil_layout);
        if(multisample)
        {
            const VkImageLayout old_resolve = round ? transfer : VK_IMAGE_LAYOUT_UNDEFINED;
            layout(cb, resolve.image, VK_IMAGE_ASPECT_DEPTH_BIT, old_resolve, write_depth);
            layout(cb, resolve.image, VK_IMAGE_ASPECT_STENCIL_BIT, old_resolve, write_stencil);
        }
        if(depth_stencil_pass(cb, format, samples, views, round, &passes[round])) return 1;
        const VkImage source = multisample ? resolve.image : attachment.image;
        layout(cb, source, VK_IMAGE_ASPECT_DEPTH_BIT, multisample ? write_depth : depth_layout, transfer);
        layout(cb, source, VK_IMAGE_ASPECT_STENCIL_BIT, multisample ? write_stencil : stencil_layout, transfer);
        const VkBufferImageCopy copies[] = {
            { .bufferOffset = round * bytes, .imageSubresource = { VK_IMAGE_ASPECT_DEPTH_BIT, 0, 0, 1 }, .imageExtent = { 8, 8, 1 } },
            { .bufferOffset = round * bytes + pixels * 4, .imageSubresource = { VK_IMAGE_ASPECT_STENCIL_BIT, 0, 0, 1 }, .imageExtent = { 8, 8, 1 } },
        };
        vkCmdCopyImageToBuffer(cb, source, transfer, results.buffer, 2, copies);
        old_depth = multisample ? depth_layout : transfer;
        old_stencil = multisample ? stencil_layout : transfer;
    }
    CHECK(run(cb));
    for(int round = 0; round < 3; round++)
    {
        const uint8_t *row = results.map + round * bytes;
        for(int i = 0; i < pixels; i++)
        {
            if(format == VK_FORMAT_D24_UNORM_S8_UINT)
            {
                const int expected = round == 2 ? 0x400000 : 0x9fffff;
                EXPECT(near(((const uint32_t *)row)[i] & 0xffffff, expected, 1), "clear/resolve preserves independent D24 depth");
            }
            else EXPECT(((const float *)row)[i] == (round == 2 ? 0.25f : 0.625f), "clear/resolve preserves independent D32 depth");
            EXPECT(row[pixels * 4 + i] == (round ? 0xb2 : 0x3f), "clear/resolve preserves independent stencil");
        }
    }

    for(int round = 0; round < 3; round++)
    {
        vkDestroyFramebuffer(device, passes[round].framebuffer, 0);
        vkDestroyRenderPass(device, passes[round].pass, 0);
    }
    vkDestroyImageView(device, views[0], 0);
    image_free(&attachment);
    if(multisample)
    {
        vkDestroyImageView(device, views[1], 0);
        image_free(&resolve);
    }
    buffer_free(&results);
    return 0;
}

static int test_separate_layouts(void)
{
    const VkFormat formats[] = { VK_FORMAT_D24_UNORM_S8_UINT, VK_FORMAT_D32_SFLOAT_S8_UINT };
    for(unsigned i = 0; i < sizeof formats / sizeof formats[0]; i++)
    {
        if(depth_stencil_layouts(formats[i], VK_SAMPLE_COUNT_1_BIT) || depth_stencil_layouts(formats[i], VK_SAMPLE_COUNT_4_BIT)) return 1;
    }
    return 0;
}
