typedef struct {
    unsigned allocations, frees;
} PrivateDataAllocator;

static void *private_data_alloc(void *user, size_t size, size_t alignment, VkSystemAllocationScope scope)
{
    PrivateDataAllocator *counts = user;
    void *pointer = 0;
    if(alignment < sizeof pointer) alignment = sizeof pointer;
    if(posix_memalign(&pointer, alignment, size)) return 0;
    counts->allocations++;
    return pointer;
}

static void private_data_free(void *user, void *pointer)
{
    PrivateDataAllocator *counts = user;
    if(pointer) counts->frees++;
    free(pointer);
}

static void *private_data_realloc(void *user, void *original, size_t size, size_t alignment, VkSystemAllocationScope scope)
{
    if(!size) { private_data_free(user, original); return 0; }
    if(!original) return private_data_alloc(user, size, alignment, scope);
    // Refusing a reallocation leaves the existing allocation live.
    return 0;
}

static int test_private_data(void)
{
    const int core = requested_api >= VK_API_VERSION_1_3;
    VkPhysicalDevicePrivateDataFeatures feature = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PRIVATE_DATA_FEATURES };
    VkPhysicalDeviceFeatures2 features = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_FEATURES_2, .pNext = &feature };
    vkGetPhysicalDeviceFeatures2(physical, &features);
    if(!feature.privateData) { EXPECT(0, "privateData required"); return 0; }

    const char *extension = VK_EXT_PRIVATE_DATA_EXTENSION_NAME;
    const float priority = 1;
    const VkDeviceQueueCreateInfo queue_info = { .sType = VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO, .queueCount = 1, .pQueuePriorities = &priority };
    const VkDeviceCreateInfo device_info = { .sType = VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO, .pNext = &feature,
        .queueCreateInfoCount = 1, .pQueueCreateInfos = &queue_info, .enabledExtensionCount = !core, .ppEnabledExtensionNames = &extension };
    VkDevice private_device;
    CHECK(vkCreateDevice(physical, &device_info, 0, &private_device));
    PFN_vkCreatePrivateDataSlot create = (PFN_vkCreatePrivateDataSlot)vkGetDeviceProcAddr(private_device, core ? "vkCreatePrivateDataSlot" : "vkCreatePrivateDataSlotEXT");
    PFN_vkDestroyPrivateDataSlot destroy = (PFN_vkDestroyPrivateDataSlot)vkGetDeviceProcAddr(private_device, core ? "vkDestroyPrivateDataSlot" : "vkDestroyPrivateDataSlotEXT");
    PFN_vkSetPrivateData set = (PFN_vkSetPrivateData)vkGetDeviceProcAddr(private_device, core ? "vkSetPrivateData" : "vkSetPrivateDataEXT");
    PFN_vkGetPrivateData get = (PFN_vkGetPrivateData)vkGetDeviceProcAddr(private_device, core ? "vkGetPrivateData" : "vkGetPrivateDataEXT");
    if(!create || !destroy || !set || !get) { vkDestroyDevice(private_device, 0); EXPECT(0, "private data entry points"); return 0; }

    PrivateDataAllocator counts = { 0 };
    const VkAllocationCallbacks allocator = { .pUserData = &counts, .pfnAllocation = private_data_alloc,
        .pfnReallocation = private_data_realloc, .pfnFree = private_data_free };
    const VkPrivateDataSlotCreateInfo slot_info = { .sType = VK_STRUCTURE_TYPE_PRIVATE_DATA_SLOT_CREATE_INFO };
    VkPrivateDataSlot live, replaced;
    CHECK(create(private_device, &slot_info, &allocator, &live));
    CHECK(create(private_device, &slot_info, &allocator, &replaced));

    VkBuffer object;
    const VkBufferCreateInfo buffer_info = { .sType = VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO, .size = 64, .usage = VK_BUFFER_USAGE_TRANSFER_DST_BIT };
    CHECK(vkCreateBuffer(private_device, &buffer_info, 0, &object));
    const uint64_t handle = (uintptr_t)object;
    const uint64_t payload = 0xfedcba9876543211ull;
    CHECK(set(private_device, VK_OBJECT_TYPE_BUFFER, handle, live, payload));
    CHECK(set(private_device, VK_OBJECT_TYPE_BUFFER, handle, replaced, 37));
    uint64_t value = 99;
    get(private_device, VK_OBJECT_TYPE_BUFFER, handle, live, &value);
    EXPECT(value == payload, "private data holds all 64 bits");
    destroy(private_device, replaced, &allocator);
    CHECK(create(private_device, &slot_info, &allocator, &replaced));
    get(private_device, VK_OBJECT_TYPE_BUFFER, handle, replaced, &value);
    EXPECT(value == 0, "recreated slot starts at zero");
    get(private_device, VK_OBJECT_TYPE_BUFFER, handle, live, &value);
    EXPECT(value == payload, "recreating another slot preserves this slot");
    vkDestroyBuffer(private_device, object, 0);
    CHECK(vkCreateBuffer(private_device, &buffer_info, 0, &object));
    get(private_device, VK_OBJECT_TYPE_BUFFER, (uintptr_t)object, live, &value);
    EXPECT(value == 0, "replacement object has no private data from the old object");
    vkDestroyBuffer(private_device, object, 0);
    destroy(private_device, live, &allocator);
    destroy(private_device, replaced, &allocator);
    EXPECT(counts.allocations >= 3 && counts.allocations == counts.frees, "allocation callbacks are paired across slot lifetimes");
    vkDestroyDevice(private_device, 0);
    return 0;
}
