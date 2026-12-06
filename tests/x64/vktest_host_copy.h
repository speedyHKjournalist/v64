// Single-queue host image copy through the Mesa Vulkan entry points.

static int host_copy_image(Image *out)
{
    VkImageCreateInfo info = {
        .sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO, .imageType = VK_IMAGE_TYPE_2D,
        .format = VK_FORMAT_R8G8B8A8_UNORM, .extent = { 8, 8, 1 }, .mipLevels = 2, .arrayLayers = 3,
        .samples = VK_SAMPLE_COUNT_1_BIT, .tiling = VK_IMAGE_TILING_OPTIMAL, .initialLayout = VK_IMAGE_LAYOUT_UNDEFINED,
        .usage = VK_IMAGE_USAGE_HOST_TRANSFER_BIT_EXT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT,
    };
    CHECK(vkCreateImage(device, &info, 0, &out->image));
    VkMemoryRequirements req;
    vkGetImageMemoryRequirements(device, out->image, &req);
    VkMemoryAllocateInfo alloc = { .sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, .allocationSize = req.size,
        .memoryTypeIndex = memory_type(req.memoryTypeBits, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT) };
    CHECK(vkAllocateMemory(device, &alloc, 0, &out->memory));
    CHECK(vkBindImageMemory(device, out->image, out->memory, 0));
    return 0;
}

static void host_copy_barrier(VkCommandBuffer cb, VkImage image, VkAccessFlags src, VkAccessFlags dst)
{
    VkImageMemoryBarrier info = {
        .sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER, .image = image,
        .srcAccessMask = src, .dstAccessMask = dst,
        .srcQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED, .dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED,
        .oldLayout = VK_IMAGE_LAYOUT_GENERAL, .newLayout = VK_IMAGE_LAYOUT_GENERAL,
        .subresourceRange = { VK_IMAGE_ASPECT_COLOR_BIT, 1, 1, 0, 3 },
    };
    VkPipelineStageFlags src_stage = src == VK_ACCESS_HOST_WRITE_BIT ? VK_PIPELINE_STAGE_HOST_BIT : VK_PIPELINE_STAGE_TRANSFER_BIT;
    VkPipelineStageFlags dst_stage = dst == VK_ACCESS_TRANSFER_READ_BIT ? VK_PIPELINE_STAGE_TRANSFER_BIT : VK_PIPELINE_STAGE_HOST_BIT;
    vkCmdPipelineBarrier(cb, src_stage, dst_stage, 0, 0, 0, 0, 0, 1, &info);
}

static int host_image_copy(void)
{
    if(setup()) return 1;
    PFN_vkTransitionImageLayoutEXT transition = (PFN_vkTransitionImageLayoutEXT)vkGetDeviceProcAddr(device, "vkTransitionImageLayoutEXT");
    PFN_vkCopyMemoryToImageEXT upload = (PFN_vkCopyMemoryToImageEXT)vkGetDeviceProcAddr(device, "vkCopyMemoryToImageEXT");
    PFN_vkCopyImageToImageEXT copy = (PFN_vkCopyImageToImageEXT)vkGetDeviceProcAddr(device, "vkCopyImageToImageEXT");
    PFN_vkCopyImageToMemoryEXT download = (PFN_vkCopyImageToMemoryEXT)vkGetDeviceProcAddr(device, "vkCopyImageToMemoryEXT");
    PFN_vkGetImageSubresourceLayout2EXT query_layout = (PFN_vkGetImageSubresourceLayout2EXT)vkGetDeviceProcAddr(device, "vkGetImageSubresourceLayout2EXT");
    if(!transition || !upload || !copy || !download || !query_layout) { printf("HOSTCOPY missing entry point\n"); return 1; }

    VkPhysicalDeviceHostImageCopyPropertiesEXT layouts = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_HOST_IMAGE_COPY_PROPERTIES_EXT };
    VkPhysicalDeviceProperties2 props = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PROPERTIES_2, .pNext = &layouts };
    vkGetPhysicalDeviceProperties2(physical, &props);
    VkImageLayout src_layouts[64], dst_layouts[64];
    if(!layouts.copySrcLayoutCount || !layouts.copyDstLayoutCount || layouts.copySrcLayoutCount > 64 || layouts.copyDstLayoutCount > 64)
    { printf("HOSTCOPY bad layout counts %u %u\n", layouts.copySrcLayoutCount, layouts.copyDstLayoutCount); return 1; }
    layouts.pCopySrcLayouts = src_layouts;
    layouts.pCopyDstLayouts = dst_layouts;
    vkGetPhysicalDeviceProperties2(physical, &props);
    int src_general = 0, dst_general = 0;
    for(uint32_t i = 0; i < layouts.copySrcLayoutCount; i++) src_general |= src_layouts[i] == VK_IMAGE_LAYOUT_GENERAL;
    for(uint32_t i = 0; i < layouts.copyDstLayoutCount; i++) dst_general |= dst_layouts[i] == VK_IMAGE_LAYOUT_GENERAL;
    VkFormatProperties3 format3 = { .sType = VK_STRUCTURE_TYPE_FORMAT_PROPERTIES_3 };
    VkFormatProperties2 format2 = { .sType = VK_STRUCTURE_TYPE_FORMAT_PROPERTIES_2, .pNext = &format3 };
    vkGetPhysicalDeviceFormatProperties2(physical, VK_FORMAT_R8G8B8A8_UNORM, &format2);
    if(!src_general || !dst_general || !(format3.optimalTilingFeatures & VK_FORMAT_FEATURE_2_HOST_IMAGE_TRANSFER_BIT_EXT))
    { printf("HOSTCOPY missing GENERAL or RGBA8 transfer support\n"); return 1; }

    Image src = {0}, dst = {0};
    if(host_copy_image(&src) || host_copy_image(&dst)) return 1;
    const VkImageSubresourceRange mip = { VK_IMAGE_ASPECT_COLOR_BIT, 1, 1, 0, 3 };
    const VkImageSubresourceLayers region = { VK_IMAGE_ASPECT_COLOR_BIT, 1, 1, 2 };
    const VkOffset3D src_offset = { 1, 1, 0 }, dst_offset = { 0, 0, 0 };
    const VkExtent3D extent = { 2, 2, 1 };
    const VkHostImageLayoutTransitionInfoEXT transitions[] = {
        { VK_STRUCTURE_TYPE_HOST_IMAGE_LAYOUT_TRANSITION_INFO_EXT, 0, src.image, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL, mip },
        { VK_STRUCTURE_TYPE_HOST_IMAGE_LAYOUT_TRANSITION_INFO_EXT, 0, dst.image, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL, mip },
    };
    CHECK(transition(device, 2, transitions));
    const VkClearColorValue zero = { .uint32 = { 0 } };
    VkCommandBuffer cb = begin();
    vkCmdClearColorImage(cb, src.image, VK_IMAGE_LAYOUT_GENERAL, &zero, 1, &mip);
    vkCmdClearColorImage(cb, dst.image, VK_IMAGE_LAYOUT_GENERAL, &zero, 1, &mip);
    host_copy_barrier(cb, src.image, VK_ACCESS_TRANSFER_WRITE_BIT, VK_ACCESS_HOST_WRITE_BIT);
    host_copy_barrier(cb, dst.image, VK_ACCESS_TRANSFER_WRITE_BIT, VK_ACCESS_HOST_WRITE_BIT);
    CHECK(run(cb));

    uint8_t source[108], expected_mip[192] = {0};
    const size_t source_rows[] = { 0, 20, 80, 100 }, mip_rows[] = { 84, 100, 148, 164 }, dest_rows[] = { 0, 28, 84, 112 };
    memset(source, 0xa5, sizeof source);
    for(size_t row = 0; row < 4; row++)
    {
        for(size_t i = 0; i < 8; i++) source[source_rows[row] + i] = 11 + row * 37 + i * 3;
        memcpy(expected_mip + mip_rows[row], source + source_rows[row], 8);
    }
    const VkMemoryToImageCopyEXT upload_region = {
        .sType = VK_STRUCTURE_TYPE_MEMORY_TO_IMAGE_COPY_EXT, .pHostPointer = source, .memoryRowLength = 5, .memoryImageHeight = 4,
        .imageOffset = src_offset, .imageSubresource = region, .imageExtent = extent,
    };
    const VkCopyMemoryToImageInfoEXT upload_info = {
        .sType = VK_STRUCTURE_TYPE_COPY_MEMORY_TO_IMAGE_INFO_EXT, .dstImage = src.image, .dstImageLayout = VK_IMAGE_LAYOUT_GENERAL,
        .regionCount = 1, .pRegions = &upload_region,
    };
    CHECK(upload(device, &upload_info));

    Buffer staging = buffer(sizeof expected_mip, 1);
    if(!staging.map) return 1;
    const VkBufferImageCopy whole_mip = {
        .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 1, 0, 3 }, .imageExtent = { 4, 4, 1 },
    };
    cb = begin();
    host_copy_barrier(cb, src.image, VK_ACCESS_HOST_WRITE_BIT, VK_ACCESS_TRANSFER_READ_BIT);
    vkCmdCopyImageToBuffer(cb, src.image, VK_IMAGE_LAYOUT_GENERAL, staging.buffer, 1, &whole_mip);
    CHECK(run(cb));
    if(memcmp(staging.map, expected_mip, sizeof expected_mip)) { printf("HOSTCOPY uploaded full mip mismatch\n"); return 1; }

    const VkImageCopy2 image_copy_region = {
        .sType = VK_STRUCTURE_TYPE_IMAGE_COPY_2, .srcSubresource = region, .dstSubresource = region,
        .srcOffset = src_offset, .dstOffset = dst_offset, .extent = extent,
    };
    const VkCopyImageToImageInfoEXT image_copy_info = {
        .sType = VK_STRUCTURE_TYPE_COPY_IMAGE_TO_IMAGE_INFO_EXT, .srcImage = src.image, .dstImage = dst.image,
        .srcImageLayout = VK_IMAGE_LAYOUT_GENERAL, .dstImageLayout = VK_IMAGE_LAYOUT_GENERAL, .regionCount = 1, .pRegions = &image_copy_region,
    };
    CHECK(copy(device, &image_copy_info));

    uint8_t padded[124], is_texel[120] = {0};
    memset(padded, 0x6d, sizeof padded);
    VkImageToMemoryCopyEXT download_region = {
        .sType = VK_STRUCTURE_TYPE_IMAGE_TO_MEMORY_COPY_EXT, .pHostPointer = padded, .memoryRowLength = 7, .memoryImageHeight = 3,
        .imageOffset = dst_offset, .imageSubresource = region, .imageExtent = extent,
    };
    VkCopyImageToMemoryInfoEXT download_info = {
        .sType = VK_STRUCTURE_TYPE_COPY_IMAGE_TO_MEMORY_INFO_EXT, .srcImage = dst.image, .srcImageLayout = VK_IMAGE_LAYOUT_GENERAL,
        .regionCount = 1, .pRegions = &download_region,
    };
    CHECK(download(device, &download_info));
    for(size_t row = 0; row < 4; row++)
    {
        if(memcmp(padded + dest_rows[row], source + source_rows[row], 8)) { printf("HOSTCOPY pitched texel mismatch at row %zu\n", row); return 1; }
        memset(is_texel + dest_rows[row], 1, 8);
    }
    unsigned preserved = 0;
    for(size_t i = 0; i < sizeof is_texel; i++)
    {
        if(is_texel[i]) continue;
        if(padded[i] != 0x6d && padded[i] != 0) { printf("HOSTCOPY unexpected padding at %zu\n", i); return 1; }
        preserved += padded[i] == 0x6d;
    }
    for(size_t i = sizeof is_texel; i < sizeof padded; i++)
    {
        if(padded[i] != 0x6d) { printf("HOSTCOPY wrote past final requested texel\n"); return 1; }
    }

    const VkBufferImageCopy gpu_region = { .imageOffset = { 2, 2, 0 }, .imageExtent = { 2, 2, 1 },
        .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 1, 2, 1 } };
    uint8_t tight[16], generated[16];
    for(size_t i = 0; i < sizeof generated; i++) staging.map[i] = generated[i] = 0xf0 - i;
    cb = begin();
    vkCmdCopyBufferToImage(cb, staging.buffer, dst.image, VK_IMAGE_LAYOUT_GENERAL, 1, &gpu_region);
    host_copy_barrier(cb, dst.image, VK_ACCESS_TRANSFER_WRITE_BIT, VK_ACCESS_HOST_READ_BIT);
    CHECK(run(cb));
    download_region.pHostPointer = tight;
    download_region.memoryRowLength = download_region.memoryImageHeight = 0;
    download_region.imageSubresource = gpu_region.imageSubresource;
    download_region.imageOffset = gpu_region.imageOffset;
    CHECK(download(device, &download_info));
    if(memcmp(tight, generated, sizeof tight)) { printf("HOSTCOPY submitted texels mismatch\n"); return 1; }

    // MEMCPY bytes are layout-specific. Compare the raw image after a raw
    // copy to another image with the same format and geometry.
    VkImageSubresource2EXT subresource = { .sType = VK_STRUCTURE_TYPE_IMAGE_SUBRESOURCE_2_EXT,
        .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 1, 2 } };
    VkSubresourceHostMemcpySizeEXT memcpy_size = { .sType = VK_STRUCTURE_TYPE_SUBRESOURCE_HOST_MEMCPY_SIZE_EXT };
    VkSubresourceLayout2EXT subresource_layout = { .sType = VK_STRUCTURE_TYPE_SUBRESOURCE_LAYOUT_2_EXT, .pNext = &memcpy_size };
    query_layout(device, dst.image, &subresource, &subresource_layout);
    if(!memcpy_size.size || memcpy_size.size > (1u << 20)) { printf("HOSTCOPY bad memcpy size: %llu\n", (unsigned long long)memcpy_size.size); return 1; }
    uint8_t *raw = malloc(memcpy_size.size);
    if(!raw) return 1;
    download_info.flags = VK_HOST_IMAGE_COPY_MEMCPY_BIT_EXT;
    download_region.pHostPointer = raw;
    download_region.imageOffset = (VkOffset3D){0};
    download_region.imageExtent = (VkExtent3D){4, 4, 1};
    CHECK(download(device, &download_info));
    VkMemoryToImageCopyEXT raw_region = upload_region;
    raw_region.pHostPointer = raw;
    raw_region.memoryRowLength = raw_region.memoryImageHeight = 0;
    raw_region.imageSubresource = gpu_region.imageSubresource;
    raw_region.imageOffset = (VkOffset3D){0};
    raw_region.imageExtent = download_region.imageExtent;
    VkCopyMemoryToImageInfoEXT raw_upload = upload_info;
    raw_upload.flags = VK_HOST_IMAGE_COPY_MEMCPY_BIT_EXT;
    raw_upload.pRegions = &raw_region;
    CHECK(upload(device, &raw_upload));
    free(raw);
    download_info.flags = 0;
    download_info.srcImage = src.image;
    download_region.pHostPointer = tight;
    download_region.imageOffset = gpu_region.imageOffset;
    download_region.imageExtent = extent;
    CHECK(download(device, &download_info));
    if(memcmp(tight, generated, sizeof tight)) { printf("HOSTCOPY raw copy texels mismatch\n"); return 1; }

    printf("HOSTCOPY PASS mip=1 layers=1,2 full-mip=192 upload=108 pitched-download=120 tight-download=16 raw=%llu padding=%u/88\n",
        (unsigned long long)memcpy_size.size, preserved);
    buffer_free(&staging);
    image_free(&dst);
    image_free(&src);
    vkDestroyCommandPool(device, pool, 0);
    vkDestroyDevice(device, 0);
    vkDestroyInstance(instance, 0);
    return 0;
}
