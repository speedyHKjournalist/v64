/** Compute writes, graphics reads, and copies reach mapped memory before the fence. */
static int test_sync2(void)
{
    const int core = requested_api >= VK_API_VERSION_1_3;
    const int core_timeline = requested_api >= VK_API_VERSION_1_2;
    PFN_vkQueueSubmit2 submit = (PFN_vkQueueSubmit2)vkGetDeviceProcAddr(device, core ? "vkQueueSubmit2" : "vkQueueSubmit2KHR");
    PFN_vkCmdPipelineBarrier2 barrier2 = (PFN_vkCmdPipelineBarrier2)vkGetDeviceProcAddr(device, core ? "vkCmdPipelineBarrier2" : "vkCmdPipelineBarrier2KHR");
    PFN_vkCmdSetEvent2 set_event = (PFN_vkCmdSetEvent2)vkGetDeviceProcAddr(device, core ? "vkCmdSetEvent2" : "vkCmdSetEvent2KHR");
    PFN_vkCmdWaitEvents2 wait_event = (PFN_vkCmdWaitEvents2)vkGetDeviceProcAddr(device, core ? "vkCmdWaitEvents2" : "vkCmdWaitEvents2KHR");
    PFN_vkCmdResetEvent2 reset_event = (PFN_vkCmdResetEvent2)vkGetDeviceProcAddr(device, core ? "vkCmdResetEvent2" : "vkCmdResetEvent2KHR");
    PFN_vkCmdCopyBuffer2 copy_buffer = (PFN_vkCmdCopyBuffer2)vkGetDeviceProcAddr(device, core ? "vkCmdCopyBuffer2" : "vkCmdCopyBuffer2KHR");
    PFN_vkCmdCopyImageToBuffer2 copy_image = (PFN_vkCmdCopyImageToBuffer2)vkGetDeviceProcAddr(device, core ? "vkCmdCopyImageToBuffer2" : "vkCmdCopyImageToBuffer2KHR");
    PFN_vkSignalSemaphore signal = (PFN_vkSignalSemaphore)vkGetDeviceProcAddr(device, core_timeline ? "vkSignalSemaphore" : "vkSignalSemaphoreKHR");
    PFN_vkWaitSemaphores wait = (PFN_vkWaitSemaphores)vkGetDeviceProcAddr(device, core_timeline ? "vkWaitSemaphores" : "vkWaitSemaphoresKHR");
    if(!submit || !barrier2 || !set_event || !wait_event || !reset_event || !copy_buffer || !copy_image || !signal || !wait)
    {
        EXPECT(0, "missing synchronization2, timeline, or copy_commands2 entry point");
        return 0;
    }

    Buffer written = buffer(256 * 4, 0), copied = buffer(written.size, 1);
    Buffer vb = buffer(6 * 28, 1), pixels = buffer(SIZE * SIZE * 4, 1);
    memset(copied.map, 0x5a, copied.size);
    memset(pixels.map, 0x5a, pixels.size);
    rectangle((float *)vb.map, -0.5f, -0.5f, 0.5f, 0.5f, 0.5f, 1, 0, 0, 1);

    VkDescriptorPool compute_pool, graphics_pool;
    VkDescriptorSet compute_set;
    Pipeline compute = fill_pipeline(&written, &compute_pool, &compute_set);
    Target t = target(0, 1, (VkClearColorValue){ 0 });
    Pipeline graphics = flat_pipeline(&t, VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST, 0, 0);
    VkDescriptorSet graphics_set = uniform_set(&graphics, &graphics_pool, &written);
    VkEvent event;
    VkEventCreateInfo event_info = { .sType = VK_STRUCTURE_TYPE_EVENT_CREATE_INFO };
    CHECK(vkCreateEvent(device, &event_info, 0, &event));

    const VkBufferMemoryBarrier2 storage = { .sType = VK_STRUCTURE_TYPE_BUFFER_MEMORY_BARRIER_2,
        .srcStageMask = VK_PIPELINE_STAGE_2_COMPUTE_SHADER_BIT, .srcAccessMask = VK_ACCESS_2_SHADER_STORAGE_WRITE_BIT,
        .dstStageMask = VK_PIPELINE_STAGE_2_VERTEX_SHADER_BIT | VK_PIPELINE_STAGE_2_COPY_BIT,
        .dstAccessMask = VK_ACCESS_2_UNIFORM_READ_BIT | VK_ACCESS_2_TRANSFER_READ_BIT,
        .srcQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED, .dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED,
        .buffer = written.buffer, .size = VK_WHOLE_SIZE };
    const VkDependencyInfo handoff = { .sType = VK_STRUCTURE_TYPE_DEPENDENCY_INFO, .bufferMemoryBarrierCount = 1, .pBufferMemoryBarriers = &storage };
    VkCommandBuffer cb[] = { begin(), begin() };
    vkCmdBindPipeline(cb[0], VK_PIPELINE_BIND_POINT_COMPUTE, compute.pipeline);
    vkCmdBindDescriptorSets(cb[0], VK_PIPELINE_BIND_POINT_COMPUTE, compute.layout, 0, 1, &compute_set, 0, 0);
    const uint32_t base = 0x3f800000; // 1.0f, followed by 255 distinct bit patterns
    vkCmdPushConstants(cb[0], compute.layout, VK_SHADER_STAGE_COMPUTE_BIT, 0, 4, &base);
    vkCmdDispatch(cb[0], 4, 1, 1);
    set_event(cb[0], event, &handoff);
    CHECK(vkEndCommandBuffer(cb[0]));

    wait_event(cb[1], 1, &event, &handoff);
    begin_pass(cb[1], &t, 0, 0, 0);
    vkCmdBindPipeline(cb[1], VK_PIPELINE_BIND_POINT_GRAPHICS, graphics.pipeline);
    vkCmdBindDescriptorSets(cb[1], VK_PIPELINE_BIND_POINT_GRAPHICS, graphics.layout, 0, 1, &graphics_set, 0, 0);
    const VkDeviceSize offset = 0;
    vkCmdBindVertexBuffers(cb[1], 0, 1, &vb.buffer, &offset);
    const float transform[] = { 0, 0, 1, 0 };
    vkCmdPushConstants(cb[1], graphics.layout, VK_SHADER_STAGE_VERTEX_BIT, 0, 16, transform);
    vkCmdDraw(cb[1], 6, 1, 0, 0);
    vkCmdEndRenderPass(cb[1]);
    const VkMemoryBarrier2 color = { .sType = VK_STRUCTURE_TYPE_MEMORY_BARRIER_2,
        .srcStageMask = VK_PIPELINE_STAGE_2_COLOR_ATTACHMENT_OUTPUT_BIT, .srcAccessMask = VK_ACCESS_2_COLOR_ATTACHMENT_WRITE_BIT,
        .dstStageMask = VK_PIPELINE_STAGE_2_COPY_BIT, .dstAccessMask = VK_ACCESS_2_TRANSFER_READ_BIT };
    const VkDependencyInfo read_color = { .sType = VK_STRUCTURE_TYPE_DEPENDENCY_INFO, .memoryBarrierCount = 1, .pMemoryBarriers = &color };
    barrier2(cb[1], &read_color);
    const VkBufferCopy2 data_region = { .sType = VK_STRUCTURE_TYPE_BUFFER_COPY_2, .size = copied.size };
    const VkCopyBufferInfo2 data_copy = { .sType = VK_STRUCTURE_TYPE_COPY_BUFFER_INFO_2,
        .srcBuffer = written.buffer, .dstBuffer = copied.buffer, .regionCount = 1, .pRegions = &data_region };
    copy_buffer(cb[1], &data_copy);
    const VkBufferImageCopy2 pixels_region = { .sType = VK_STRUCTURE_TYPE_BUFFER_IMAGE_COPY_2,
        .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .imageExtent = { SIZE, SIZE, 1 } };
    const VkCopyImageToBufferInfo2 pixels_copy = { .sType = VK_STRUCTURE_TYPE_COPY_IMAGE_TO_BUFFER_INFO_2,
        .srcImage = t.color.image, .srcImageLayout = VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL,
        .dstBuffer = pixels.buffer, .regionCount = 1, .pRegions = &pixels_region };
    copy_image(cb[1], &pixels_copy);
    const VkMemoryBarrier2 host = { .sType = VK_STRUCTURE_TYPE_MEMORY_BARRIER_2,
        .srcStageMask = VK_PIPELINE_STAGE_2_COPY_BIT, .srcAccessMask = VK_ACCESS_2_TRANSFER_WRITE_BIT,
        .dstStageMask = VK_PIPELINE_STAGE_2_HOST_BIT, .dstAccessMask = VK_ACCESS_2_HOST_READ_BIT };
    const VkDependencyInfo read_host = { .sType = VK_STRUCTURE_TYPE_DEPENDENCY_INFO, .memoryBarrierCount = 1, .pMemoryBarriers = &host };
    barrier2(cb[1], &read_host);
    CHECK(vkEndCommandBuffer(cb[1]));

    const uint64_t initial = 0x0020000000000011ull;
    VkSemaphore timeline;
    const VkSemaphoreTypeCreateInfo type = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_TYPE_CREATE_INFO,
        .semaphoreType = VK_SEMAPHORE_TYPE_TIMELINE, .initialValue = initial };
    const VkSemaphoreCreateInfo sem = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO, .pNext = &type };
    CHECK(vkCreateSemaphore(device, &sem, 0, &timeline));
    VkFence fence;
    const VkFenceCreateInfo fence_info = { .sType = VK_STRUCTURE_TYPE_FENCE_CREATE_INFO };
    CHECK(vkCreateFence(device, &fence_info, 0, &fence));
    VkSemaphoreSubmitInfo semaphores[3];
    for(unsigned i = 0; i < 3; i++)
        semaphores[i] = (VkSemaphoreSubmitInfo){ .sType = VK_STRUCTURE_TYPE_SEMAPHORE_SUBMIT_INFO, .semaphore = timeline,
            .value = initial + i + 1, .stageMask = VK_PIPELINE_STAGE_2_ALL_COMMANDS_BIT };
    VkCommandBufferSubmitInfo buffers[2];
    VkSubmitInfo2 submits[2];
    for(unsigned i = 0; i < 2; i++)
    {
        buffers[i] = (VkCommandBufferSubmitInfo){ .sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_SUBMIT_INFO, .commandBuffer = cb[i], .deviceMask = 1 };
        submits[i] = (VkSubmitInfo2){ .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO_2,
            .waitSemaphoreInfoCount = 1, .pWaitSemaphoreInfos = &semaphores[i],
            .commandBufferInfoCount = 1, .pCommandBufferInfos = &buffers[i],
            .signalSemaphoreInfoCount = 1, .pSignalSemaphoreInfos = &semaphores[i + 1] };
    }
    CHECK(submit(queue, 2, submits, fence));
    EXPECT(vkWaitForFences(device, 1, &fence, VK_TRUE, 0) == VK_TIMEOUT, "fence must wait for the host signal");
    EXPECT(vkGetEventStatus(device, event) == VK_EVENT_RESET, "the blocked dispatch has not set its event");
    const uint64_t finished = initial + 3;
    const VkSemaphoreWaitInfo host_wait = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_WAIT_INFO,
        .semaphoreCount = 1, .pSemaphores = &timeline, .pValues = &finished };
    EXPECT(wait(device, &host_wait, 0) == VK_TIMEOUT, "final timeline value must wait for both batches");
    const VkSemaphoreSignalInfo release = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_SIGNAL_INFO, .semaphore = timeline, .value = initial + 1 };
    CHECK(signal(device, &release));
    CHECK(vkWaitForFences(device, 1, &fence, VK_TRUE, 30000000000ull));
    CHECK(wait(device, &host_wait, 30000000000ull));
    const uint32_t *results = (const uint32_t *)copied.map;
    for(uint32_t i = 0; i < 256; i++) EXPECT(results[i] == base + 2 * i, "compute data after CopyBuffer2 and fence");
    EXPECT(pixel_is(&pixels, 32, 32, 255, 0, 0, 0), "the draw uses the compute-generated tint");
    EXPECT(pixel_is(&pixels, 0, 0, 0, 0, 0, 0), "the pixels outside the draw remain clear");
    EXPECT(vkGetEventStatus(device, event) == VK_EVENT_SET, "the compute event is set after the fence");

    VkCommandBuffer reset = begin();
    reset_event(reset, event, VK_PIPELINE_STAGE_2_ALL_COMMANDS_BIT);
    CHECK(run(reset));
    EXPECT(vkGetEventStatus(device, event) == VK_EVENT_RESET, "ResetEvent2 resets the event before its fence");

    vkDestroyFence(device, fence, 0);
    vkDestroySemaphore(device, timeline, 0);
    vkDestroyEvent(device, event, 0);
    vkFreeCommandBuffers(device, pool, 2, cb);
    vkDestroyDescriptorPool(device, compute_pool, 0);
    vkDestroyDescriptorPool(device, graphics_pool, 0);
    pipeline_free(&compute);
    pipeline_free(&graphics);
    target_free(&t);
    buffer_free(&written);
    buffer_free(&copied);
    buffer_free(&vb);
    buffer_free(&pixels);
    return 0;
}
