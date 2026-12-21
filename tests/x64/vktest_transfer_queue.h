// Cross-family copies and queue ordering for the Vulkan 1.4 transfer-queue alternative.

static int test_transfer_queue(void)
{
    if(setup()) return 1;
    if(!timeline_semaphores) { printf("MULTIQUEUE timeline semaphores unavailable\n"); return 1; }
    PFN_vkGetSemaphoreCounterValueKHR counter = (PFN_vkGetSemaphoreCounterValueKHR)vkGetDeviceProcAddr(device, "vkGetSemaphoreCounterValueKHR");
    if(!counter) return 1;
    const VkQueue copy_queue = transfer_family ? transfer_queue : queue;
    VkCommandPool copy_pool = pool;
    if(transfer_family)
    {
        const VkCommandPoolCreateInfo info = { .sType = VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO, .queueFamilyIndex = transfer_family };
        CHECK(vkCreateCommandPool(device, &info, 0, &copy_pool));
    }

    VkSemaphore ready, copied, returned;
    const VkSemaphoreTypeCreateInfo timeline = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_TYPE_CREATE_INFO,
        .semaphoreType = VK_SEMAPHORE_TYPE_TIMELINE };
    VkSemaphoreCreateInfo sem = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO, .pNext = &timeline };
    CHECK(vkCreateSemaphore(device, &sem, 0, &ready));
    CHECK(vkCreateSemaphore(device, &sem, 0, &copied));
    sem.pNext = 0;
    CHECK(vkCreateSemaphore(device, &sem, 0, &returned));
    const VkFenceCreateInfo fence_info = { .sType = VK_STRUCTURE_TYPE_FENCE_CREATE_INFO };
    VkFence copy_fence, feedback_fence, tail_fence;
    CHECK(vkCreateFence(device, &fence_info, 0, &copy_fence));
    CHECK(vkCreateFence(device, &fence_info, 0, &feedback_fence));
    CHECK(vkCreateFence(device, &fence_info, 0, &tail_fence));

    const uint32_t source[] = { 0x12345678, 0x89abcdef, 0x33445566, 0xaabbccdd };
    const uint32_t reply[] = { 0xcafebabe, 0xddbb7799, 0x13572468, 0xabcdef12 };
    const uint32_t sentinel = 0xe1e2e3e4, marker = 0x10293847;
    Buffer data = buffer_with_sharing(sizeof source, 0, transfer_family);
    Buffer middle = buffer_with_sharing(sizeof source, 0, transfer_family);
    Buffer host = buffer_with_sharing(4 * sizeof source, 1, transfer_family);
    if(!data.buffer || !middle.buffer || !host.map) return 1;
    uint32_t *words = (uint32_t *)host.map;
    for(size_t i = 0; i < host.size / 4; i++) words[i] = sentinel;

    VkCommandBuffer producer = begin();
    vkCmdUpdateBuffer(producer, data.buffer, 0, sizeof source, source);
    CHECK(vkEndCommandBuffer(producer));
    VkCommandBuffer consumer = begin_on(copy_pool);
    const VkBufferCopy forward = { .size = sizeof source };
    const VkBufferCopy observe_copy = { .dstOffset = sizeof source, .size = sizeof source };
    vkCmdCopyBuffer(consumer, data.buffer, middle.buffer, 1, &forward);
    vkCmdCopyBuffer(consumer, data.buffer, host.buffer, 1, &observe_copy);
    CHECK(vkEndCommandBuffer(consumer));
    VkCommandBuffer feedback = begin();
    const VkBufferCopy observe_feedback = { .dstOffset = 2 * sizeof source, .size = sizeof source };
    vkCmdCopyBuffer(feedback, middle.buffer, host.buffer, 1, &observe_feedback);
    vkCmdUpdateBuffer(feedback, data.buffer, 0, sizeof reply, reply);
    CHECK(vkEndCommandBuffer(feedback));
    VkCommandBuffer tail = begin_on(copy_pool);
    const VkBufferCopy observe_tail = { .dstOffset = 3 * sizeof source, .size = sizeof source };
    vkCmdCopyBuffer(tail, data.buffer, host.buffer, 1, &observe_tail);
    CHECK(vkEndCommandBuffer(tail));

    const uint64_t forward_value = 3, copied_value = 7, binary_value = 0;
    const VkPipelineStageFlags wait_stage = VK_PIPELINE_STAGE_TRANSFER_BIT;
    const VkTimelineSemaphoreSubmitInfo produce_sync = { .sType = VK_STRUCTURE_TYPE_TIMELINE_SEMAPHORE_SUBMIT_INFO,
        .signalSemaphoreValueCount = 1, .pSignalSemaphoreValues = &forward_value };
    const VkTimelineSemaphoreSubmitInfo consume_sync = { .sType = VK_STRUCTURE_TYPE_TIMELINE_SEMAPHORE_SUBMIT_INFO,
        .waitSemaphoreValueCount = 1, .pWaitSemaphoreValues = &forward_value,
        .signalSemaphoreValueCount = 1, .pSignalSemaphoreValues = &copied_value };
    const VkTimelineSemaphoreSubmitInfo feedback_sync = { .sType = VK_STRUCTURE_TYPE_TIMELINE_SEMAPHORE_SUBMIT_INFO,
        .waitSemaphoreValueCount = 1, .pWaitSemaphoreValues = &copied_value,
        .signalSemaphoreValueCount = 1, .pSignalSemaphoreValues = &binary_value };
    const VkSubmitInfo graphics[] = {
        { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .pNext = &produce_sync, .commandBufferCount = 1, .pCommandBuffers = &producer,
          .signalSemaphoreCount = 1, .pSignalSemaphores = &ready },
        { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .pNext = &feedback_sync, .commandBufferCount = 1, .pCommandBuffers = &feedback,
          .waitSemaphoreCount = 1, .pWaitSemaphores = &copied, .pWaitDstStageMask = &wait_stage,
          .signalSemaphoreCount = 1, .pSignalSemaphores = &returned },
    };
    const VkSubmitInfo copy_submit = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .pNext = &consume_sync,
        .waitSemaphoreCount = 1, .pWaitSemaphores = &ready, .pWaitDstStageMask = &wait_stage,
        .commandBufferCount = 1, .pCommandBuffers = &consumer, .signalSemaphoreCount = 1, .pSignalSemaphores = &copied };
    const VkSubmitInfo tail_submit = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO,
        .waitSemaphoreCount = 1, .pWaitSemaphores = &returned, .pWaitDstStageMask = &wait_stage,
        .commandBufferCount = 1, .pCommandBuffers = &tail };

    if(transfer_family) CHECK(vkQueueSubmit(copy_queue, 1, &copy_submit, copy_fence));
    // An unrelated submission on graphics must finish while the transfer
    // queue is waiting for a signal that graphics has yet to submit.
    VkCommandBuffer independent = begin();
    vkCmdFillBuffer(independent, host.buffer, 0, 4, marker);
    CHECK(run(independent));
    if(words[0] != marker || words[4] != sentinel || vkGetFenceStatus(device, copy_fence) != VK_NOT_READY ||
        vkWaitForFences(device, 1, &copy_fence, VK_TRUE, 0) != VK_TIMEOUT)
    { printf("MULTIQUEUE waiting copy became visible early or blocked graphics\n"); return 1; }
    uint64_t value = ~0ull;
    CHECK(counter(device, copied, &value));
    if(value) { printf("MULTIQUEUE timeline signaled before work\n"); return 1; }

    if(transfer_family)
    {
        // Only the first of these batches is initially runnable. It allows
        // the already submitted transfer batch to unblock the second.
        CHECK(vkQueueSubmit(queue, 2, graphics, feedback_fence));
    }
    else
    {
        // A one-queue reference can verify the same bytes and signals in
        // dependency order without putting a wait ahead of its own signal.
        CHECK(vkQueueSubmit(queue, 1, &graphics[0], VK_NULL_HANDLE));
        CHECK(vkQueueSubmit(copy_queue, 1, &copy_submit, copy_fence));
        CHECK(vkQueueSubmit(queue, 1, &graphics[1], feedback_fence));
    }
    CHECK(vkQueueSubmit(copy_queue, 1, &tail_submit, tail_fence));
    const uint64_t timeout = 30ull * 1000 * 1000 * 1000;
    CHECK(vkWaitForFences(device, 1, &copy_fence, VK_TRUE, timeout));
    if(memcmp(words + 4, source, sizeof source)) { printf("MULTIQUEUE copy bytes incorrect\n"); return 1; }
    CHECK(vkWaitForFences(device, 1, &feedback_fence, VK_TRUE, timeout));
    if(memcmp(words + 8, source, sizeof source)) { printf("MULTIQUEUE feedback bytes incorrect\n"); return 1; }
    CHECK(vkWaitForFences(device, 1, &tail_fence, VK_TRUE, timeout));
    if(memcmp(words + 12, reply, sizeof reply) || words[0] != marker || words[1] != sentinel || words[2] != sentinel || words[3] != sentinel)
    { printf("MULTIQUEUE binary semaphore bytes or marker guard incorrect\n"); return 1; }
    CHECK(counter(device, ready, &value));
    if(value != forward_value) return 1;
    CHECK(counter(device, copied, &value));
    if(value != copied_value) return 1;
    CHECK(vkQueueWaitIdle(copy_queue));
    CHECK(vkDeviceWaitIdle(device));
    printf("MULTIQUEUE PASS family=%u wait-before-signal=%u timelines=3,7 binary=1 verified-bytes=64\n", transfer_family, !!transfer_family);

    vkDestroyFence(device, tail_fence, 0);
    vkDestroyFence(device, feedback_fence, 0);
    vkDestroyFence(device, copy_fence, 0);
    vkDestroySemaphore(device, returned, 0);
    vkDestroySemaphore(device, copied, 0);
    vkDestroySemaphore(device, ready, 0);
    buffer_free(&host);
    buffer_free(&middle);
    buffer_free(&data);
    if(transfer_family) vkDestroyCommandPool(device, copy_pool, 0);
    vkDestroyCommandPool(device, pool, 0);
    vkDestroyDevice(device, 0);
    vkDestroyInstance(instance, 0);
    return 0;
}
