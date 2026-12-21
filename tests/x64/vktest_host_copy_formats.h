typedef struct {
    PFN_vkTransitionImageLayoutEXT transition;
    PFN_vkCopyMemoryToImageEXT upload;
    PFN_vkCopyImageToMemoryEXT download;
} HostCopyCommands;

typedef struct {
    const char *name;
    VkFormat format;
    VkImageType type;
    VkExtent3D image_extent;
    uint32_t layers;
    VkImageSubresourceLayers subresource;
    VkOffset3D offset;
    VkExtent3D extent;
    uint32_t block_width, block_height, block_bytes;
    uint32_t src_row_length, src_image_height, dst_row_length, dst_image_height;
    int optional;
} HostCopyFormatCase;

static uint32_t host_copy_blocks(uint32_t texels, uint32_t block)
{
    return (texels + block - 1) / block;
}

static void host_copy_memory_barrier(VkCommandBuffer cb, VkPipelineStageFlags from, VkAccessFlags writes,
    VkPipelineStageFlags to, VkAccessFlags reads)
{
    const VkMemoryBarrier barrier = {
        .sType = VK_STRUCTURE_TYPE_MEMORY_BARRIER, .srcAccessMask = writes, .dstAccessMask = reads,
    };
    vkCmdPipelineBarrier(cb, from, to, 0, 1, &barrier, 0, 0, 0, 0);
}

static int host_copy_compare(const char *operation, const uint8_t *data, const uint8_t *expected, size_t size)
{
    for(size_t i = 0; i < size; i++)
    {
        if(data[i] == expected[i]) continue;
        printf("HOSTCOPY FORMAT %s byte=%zu got=%02x expected=%02x\n", operation, i, data[i], expected[i]);
        return 1;
    }
    return 0;
}

static int host_copy_format(const HostCopyCommands *commands, const HostCopyFormatCase *test, unsigned *passed)
{
    const VkImageSubresourceLayers region = test->subresource;
    const int volume = test->type == VK_IMAGE_TYPE_3D;
    const uint32_t mip = region.mipLevel;
    const unsigned guard = 16;
    // An odd byte address and odd row lengths exercise the R8 host path.
    const unsigned host_guard = guard + (test->format == VK_FORMAT_R8_UNORM);
    const VkImageUsageFlags usage = VK_IMAGE_USAGE_HOST_TRANSFER_BIT_EXT |
        VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT;
    VkFormatProperties3 format3 = { .sType = VK_STRUCTURE_TYPE_FORMAT_PROPERTIES_3 };
    VkFormatProperties2 format2 = { .sType = VK_STRUCTURE_TYPE_FORMAT_PROPERTIES_2, .pNext = &format3 };
    const VkPhysicalDeviceImageFormatInfo2 query = {
        .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_IMAGE_FORMAT_INFO_2, .format = test->format,
        .type = test->type, .tiling = VK_IMAGE_TILING_OPTIMAL, .usage = usage,
    };
    VkImageFormatProperties2 props = { .sType = VK_STRUCTURE_TYPE_IMAGE_FORMAT_PROPERTIES_2 };
    vkGetPhysicalDeviceFormatProperties2(physical, test->format, &format2);
    const VkResult support = vkGetPhysicalDeviceImageFormatProperties2(physical, &query, &props);
    if(!(format3.optimalTilingFeatures & VK_FORMAT_FEATURE_2_HOST_IMAGE_TRANSFER_BIT_EXT) ||
        support == VK_ERROR_FORMAT_NOT_SUPPORTED)
    {
        printf("HOSTCOPY FORMAT %s %s host-transfer features=0x%llx query=%d\n",
            test->optional ? "SKIP" : "FAIL", test->name, (unsigned long long)format3.optimalTilingFeatures, support);
        return !test->optional;
    }
    CHECK(support);

    const VkImageCreateInfo image_info = {
        .sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO, .imageType = test->type,
        .format = test->format, .extent = test->image_extent, .mipLevels = mip + 1, .arrayLayers = test->layers,
        .samples = VK_SAMPLE_COUNT_1_BIT, .tiling = VK_IMAGE_TILING_OPTIMAL, .usage = usage,
    };
    Image image = {0};
    if(create_aliased_images(&image_info, &image.image, 1, &image.memory)) return 1;
    const VkHostImageLayoutTransitionInfoEXT transition = {
        .sType = VK_STRUCTURE_TYPE_HOST_IMAGE_LAYOUT_TRANSITION_INFO_EXT, .image = image.image,
        .oldLayout = VK_IMAGE_LAYOUT_UNDEFINED, .newLayout = VK_IMAGE_LAYOUT_GENERAL,
        // The COLOR range transitions both planes of the non-disjoint NV12 image.
        .subresourceRange = { VK_IMAGE_ASPECT_COLOR_BIT, mip, 1, 0, test->layers },
    };
    CHECK(commands->transition(device, 1, &transition));

    VkExtent3D whole_extent = { test->image_extent.width >> mip, test->image_extent.height >> mip,
        test->image_extent.depth >> mip };
    if(!volume) whole_extent.depth = 1;
    if(region.aspectMask == VK_IMAGE_ASPECT_PLANE_1_BIT)
    {
        whole_extent.width /= 2;
        whole_extent.height /= 2;
    }
    const uint32_t whole_pitch = host_copy_blocks(whole_extent.width, test->block_width) * test->block_bytes;
    const uint32_t whole_rows = host_copy_blocks(whole_extent.height, test->block_height);
    const uint32_t whole_bytes = whole_pitch * whole_rows * (volume ? whole_extent.depth : test->layers);
    const uint32_t copy_bytes = host_copy_blocks(test->extent.width, test->block_width) * test->block_bytes;
    const uint32_t copy_rows = host_copy_blocks(test->extent.height, test->block_height);
    const uint32_t copy_slices = volume ? test->extent.depth : region.layerCount;
    const uint32_t first_slice = volume ? (uint32_t)test->offset.z : region.baseArrayLayer;
    const uint32_t first_row = test->offset.y / test->block_height;
    const uint32_t first_byte = test->offset.x / test->block_width * test->block_bytes;
    const uint32_t src_pitch = host_copy_blocks(test->src_row_length, test->block_width) * test->block_bytes;
    const uint32_t src_rows = host_copy_blocks(test->src_image_height, test->block_height);
    const uint32_t dst_pitch = host_copy_blocks(test->dst_row_length, test->block_width) * test->block_bytes;
    const uint32_t dst_rows = host_copy_blocks(test->dst_image_height, test->block_height);
    const size_t src_size = host_guard + src_pitch * src_rows * copy_slices + guard;
    const size_t dst_size = host_guard + dst_pitch * dst_rows * copy_slices + guard;
    const size_t staging_size = whole_bytes + 2 * guard;
    const VkBufferImageCopy whole = {
        .bufferOffset = guard, .imageSubresource = { region.aspectMask, mip, 0, test->layers }, .imageExtent = whole_extent,
    };

    Buffer staging = buffer(staging_size, 1);
    uint8_t *data = malloc(src_size + 2 * guard + 2 * dst_size + staging_size);
    if(!staging.map || !data) return 1;
    uint8_t *source = data;
    uint8_t *output = data + (src_size + guard - 1) / guard * guard;
    uint8_t *expected_image = output + dst_size;
    uint8_t *expected_output = expected_image + staging_size;

    memset(expected_image, 0xd4, staging_size);
    for(uint32_t i = 0; i < whole_bytes; i++) expected_image[guard + i] = 13 + i * 29;
    memcpy(staging.map, expected_image, staging_size);
    VkCommandBuffer cb = begin();
    vkCmdCopyBufferToImage(cb, staging.buffer, image.image, VK_IMAGE_LAYOUT_GENERAL, 1, &whole);
    host_copy_memory_barrier(cb, VK_PIPELINE_STAGE_TRANSFER_BIT, VK_ACCESS_TRANSFER_WRITE_BIT,
        VK_PIPELINE_STAGE_HOST_BIT, VK_ACCESS_HOST_WRITE_BIT);
    CHECK(run(cb));

    memset(source, 0x7c, src_size);
    for(uint32_t slice = 0; slice < copy_slices; slice++)
        for(uint32_t row = 0; row < copy_rows; row++)
        {
            uint8_t *src = source + host_guard + (slice * src_rows + row) * src_pitch;
            for(uint32_t i = 0; i < copy_bytes; i++) src[i] = 17 + slice * 53 + row * 37 + i * 11;
            const uint32_t pixel_row = (first_slice + slice) * whole_rows + first_row + row;
            memcpy(expected_image + guard + pixel_row * whole_pitch + first_byte, src, copy_bytes);
        }
    const VkMemoryToImageCopyEXT upload_region = {
        .sType = VK_STRUCTURE_TYPE_MEMORY_TO_IMAGE_COPY_EXT, .pHostPointer = source + host_guard,
        .memoryRowLength = test->src_row_length, .memoryImageHeight = test->src_image_height,
        .imageSubresource = region, .imageOffset = test->offset, .imageExtent = test->extent,
    };
    const VkCopyMemoryToImageInfoEXT upload = {
        .sType = VK_STRUCTURE_TYPE_COPY_MEMORY_TO_IMAGE_INFO_EXT, .dstImage = image.image,
        .dstImageLayout = VK_IMAGE_LAYOUT_GENERAL, .regionCount = 1, .pRegions = &upload_region,
    };
    CHECK(commands->upload(device, &upload));

    memset(staging.map + guard, 0, whole_bytes);
    cb = begin();
    host_copy_memory_barrier(cb, VK_PIPELINE_STAGE_HOST_BIT, VK_ACCESS_HOST_WRITE_BIT,
        VK_PIPELINE_STAGE_TRANSFER_BIT, VK_ACCESS_TRANSFER_READ_BIT);
    vkCmdCopyImageToBuffer(cb, image.image, VK_IMAGE_LAYOUT_GENERAL, staging.buffer, 1, &whole);
    host_copy_memory_barrier(cb, VK_PIPELINE_STAGE_TRANSFER_BIT, VK_ACCESS_TRANSFER_WRITE_BIT,
        VK_PIPELINE_STAGE_HOST_BIT, VK_ACCESS_HOST_READ_BIT);
    CHECK(run(cb));
    if(host_copy_compare("host-to-image then GPU full-mip readback", staging.map, expected_image, staging_size)) return 1;

    const VkImageToMemoryCopyEXT download_region = {
        .sType = VK_STRUCTURE_TYPE_IMAGE_TO_MEMORY_COPY_EXT, .pHostPointer = output + host_guard,
        .memoryRowLength = test->dst_row_length, .memoryImageHeight = test->dst_image_height,
        .imageSubresource = region, .imageOffset = test->offset, .imageExtent = test->extent,
    };
    const VkCopyImageToMemoryInfoEXT download = {
        .sType = VK_STRUCTURE_TYPE_COPY_IMAGE_TO_MEMORY_INFO_EXT, .srcImage = image.image,
        .srcImageLayout = VK_IMAGE_LAYOUT_GENERAL, .regionCount = 1, .pRegions = &download_region,
    };
    for(unsigned gpu_upload = 0; gpu_upload <= 1; gpu_upload++)
    {
        if(gpu_upload)
        {
            for(uint32_t i = 0; i < whole_bytes; i++) expected_image[guard + i] = 233 - i * 19;
            memcpy(staging.map, expected_image, staging_size);
            cb = begin();
            vkCmdCopyBufferToImage(cb, staging.buffer, image.image, VK_IMAGE_LAYOUT_GENERAL, 1, &whole);
            host_copy_memory_barrier(cb, VK_PIPELINE_STAGE_TRANSFER_BIT, VK_ACCESS_TRANSFER_WRITE_BIT,
                VK_PIPELINE_STAGE_HOST_BIT, VK_ACCESS_HOST_READ_BIT);
            CHECK(run(cb));
        }
        memset(output, 0x9b, dst_size);
        memset(expected_output, 0x9b, dst_size);
        for(uint32_t slice = 0; slice < copy_slices; slice++)
            for(uint32_t row = 0; row < copy_rows; row++)
            {
                const uint32_t pixel_row = (first_slice + slice) * whole_rows + first_row + row;
                uint8_t *dst = expected_output + host_guard + (slice * dst_rows + row) * dst_pitch;
                memcpy(dst, expected_image + guard + pixel_row * whole_pitch + first_byte, copy_bytes);
            }
        CHECK(commands->download(device, &download));
        if(host_copy_compare(gpu_upload ? "GPU-to-image then host readback" : "pitched host round-trip",
            output, expected_output, dst_size)) return 1;
    }
    free(data);
    buffer_free(&staging);
    image_free(&image);
    (*passed)++;
    printf("HOSTCOPY FORMAT PASS %s mip=%u layer=%u slices=%u copied=%u full=%u untouched=%zu\n",
        test->name, mip, region.baseArrayLayer, copy_slices, copy_bytes * copy_rows * copy_slices, whole_bytes,
        dst_size - copy_bytes * copy_rows * copy_slices);
    return 0;
}

static int test_host_image_copy_formats(void)
{
    const int core = requested_api >= VK_API_VERSION_1_4;
    const HostCopyCommands commands = {
        (PFN_vkTransitionImageLayoutEXT)vkGetDeviceProcAddr(device, core ? "vkTransitionImageLayout" : "vkTransitionImageLayoutEXT"),
        (PFN_vkCopyMemoryToImageEXT)vkGetDeviceProcAddr(device, core ? "vkCopyMemoryToImage" : "vkCopyMemoryToImageEXT"),
        (PFN_vkCopyImageToMemoryEXT)vkGetDeviceProcAddr(device, core ? "vkCopyImageToMemory" : "vkCopyImageToMemoryEXT"),
    };
    if(!commands.transition || !commands.upload || !commands.download)
    {
        printf("HOSTCOPY FORMATS missing entry point\n");
        return 1;
    }
    static const HostCopyFormatCase cases[] = {
        { "r8", VK_FORMAT_R8_UNORM, VK_IMAGE_TYPE_2D, { 14, 10, 1 }, 3,
            { VK_IMAGE_ASPECT_COLOR_BIT, 1, 1, 2 }, { 2, 1, 0 }, { 5, 3, 1 }, 1, 1, 1, 7, 5, 9, 4, 0 },
        { "rg16", VK_FORMAT_R16G16_UINT, VK_IMAGE_TYPE_2D, { 12, 10, 1 }, 3,
            { VK_IMAGE_ASPECT_COLOR_BIT, 1, 1, 2 }, { 1, 1, 0 }, { 3, 2, 1 }, 1, 1, 4, 5, 4, 6, 3, 0 },
        { "b4", VK_FORMAT_B4G4R4A4_UNORM_PACK16, VK_IMAGE_TYPE_2D, { 8, 8, 1 }, 3,
            { VK_IMAGE_ASPECT_COLOR_BIT, 1, 1, 2 }, { 1, 0, 0 }, { 3, 3, 1 }, 1, 1, 2, 5, 5, 7, 4, 0 },
        { "bc1", VK_FORMAT_BC1_RGBA_UNORM_BLOCK, VK_IMAGE_TYPE_2D, { 18, 10, 1 }, 3,
            { VK_IMAGE_ASPECT_COLOR_BIT, 1, 1, 2 }, { 4, 0, 0 }, { 5, 5, 1 }, 4, 4, 8, 12, 8, 16, 12, 0 },
        { "bc3", VK_FORMAT_BC3_UNORM_BLOCK, VK_IMAGE_TYPE_2D, { 18, 10, 1 }, 3,
            { VK_IMAGE_ASPECT_COLOR_BIT, 1, 1, 2 }, { 4, 4, 0 }, { 5, 1, 1 }, 4, 4, 16, 12, 8, 16, 12, 0 },
        { "r8-3d", VK_FORMAT_R8_UNORM, VK_IMAGE_TYPE_3D, { 14, 10, 8 }, 1,
            { VK_IMAGE_ASPECT_COLOR_BIT, 1, 0, 1 }, { 2, 1, 1 }, { 5, 3, 2 }, 1, 1, 1, 7, 5, 9, 4, 0 },
        { "r8-large", VK_FORMAT_R8_UNORM, VK_IMAGE_TYPE_2D, { 2064, 2088, 1 }, 1,
            { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, { 3, 2, 0 }, { 2051, 2061, 1 }, 1, 1, 1, 2071, 2073, 2101, 2079, 0 },
        { "bc3-3d", VK_FORMAT_BC3_UNORM_BLOCK, VK_IMAGE_TYPE_3D, { 18, 10, 6 }, 1,
            { VK_IMAGE_ASPECT_COLOR_BIT, 1, 0, 1 }, { 4, 4, 1 }, { 5, 1, 2 }, 4, 4, 16, 12, 8, 16, 12, 1 },
        { "nv12-luma", VK_FORMAT_G8_B8R8_2PLANE_420_UNORM, VK_IMAGE_TYPE_2D, { 8, 8, 1 }, 1,
            { VK_IMAGE_ASPECT_PLANE_0_BIT, 0, 0, 1 }, { 1, 1, 0 }, { 5, 3, 1 }, 1, 1, 1, 7, 5, 9, 4, 1 },
        { "nv12-chroma", VK_FORMAT_G8_B8R8_2PLANE_420_UNORM, VK_IMAGE_TYPE_2D, { 8, 8, 1 }, 1,
            { VK_IMAGE_ASPECT_PLANE_1_BIT, 0, 0, 1 }, { 1, 1, 0 }, { 3, 3, 1 }, 1, 1, 2, 5, 5, 7, 4, 1 },
    };
    unsigned passed = 0, failed = 0;
    const unsigned count = sizeof cases / sizeof cases[0];
    for(unsigned i = 0; i < count; i++)
    {
        if(!host_copy_format(&commands, &cases[i], &passed)) continue;
        printf("HOSTCOPY FORMAT FAIL %s\n", cases[i].name);
        failed++;
    }
    printf("HOSTCOPY FORMATS %s passed=%u skipped=%u failed=%u\n",
        failed ? "FAIL" : "PASS", passed, count - passed - failed, failed);
    return failed != 0;
}
