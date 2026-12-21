// Keep the acquired image live across a VM restore, then retire the old
// swapchain through oldSwapchain when changing the headless surface extent.
static int wsi_snapshot(void)
{
    wsi_probe = 1;
    if(setup()) return 1;
    PFN_vkCreateHeadlessSurfaceEXT create = (PFN_vkCreateHeadlessSurfaceEXT)
        vkGetInstanceProcAddr(instance, "vkCreateHeadlessSurfaceEXT");
    if(!create || driver_id != VK_DRIVER_ID_MESA_VENUS) return 1;
    VkSurfaceKHR surface;
    VkHeadlessSurfaceCreateInfoEXT headless = { .sType = VK_STRUCTURE_TYPE_HEADLESS_SURFACE_CREATE_INFO_EXT };
    CHECK(create(instance, &headless, 0, &surface));
    VkBool32 supported;
    CHECK(vkGetPhysicalDeviceSurfaceSupportKHR(physical, 0, surface, &supported));
    if(!supported) return 1;
    VkSwapchainKHR swap = VK_NULL_HANDLE;
    const VkExtent2D sizes[] = { {64, 48}, {96, 64} };
    for(unsigned i = 0; i < 2; i++)
    {
        VkSurfaceCapabilitiesKHR caps;
        CHECK(vkGetPhysicalDeviceSurfaceCapabilitiesKHR(physical, surface, &caps));
        VkSwapchainCreateInfoKHR info = { .sType = VK_STRUCTURE_TYPE_SWAPCHAIN_CREATE_INFO_KHR,
            .surface = surface, .minImageCount = caps.minImageCount, .imageFormat = VK_FORMAT_B8G8R8A8_UNORM,
            .imageColorSpace = VK_COLOR_SPACE_SRGB_NONLINEAR_KHR, .imageExtent = sizes[i], .imageArrayLayers = 1,
            .imageUsage = VK_IMAGE_USAGE_TRANSFER_DST_BIT, .preTransform = caps.currentTransform,
            .compositeAlpha = VK_COMPOSITE_ALPHA_OPAQUE_BIT_KHR, .presentMode = VK_PRESENT_MODE_FIFO_KHR,
            .oldSwapchain = swap };
        CHECK(vkCreateSwapchainKHR(device, &info, 0, &swap));
        if(info.oldSwapchain) vkDestroySwapchainKHR(device, info.oldSwapchain, 0);
        VkImage images[16];
        uint32_t count = 16, index;
        CHECK(vkGetSwapchainImagesKHR(device, swap, &count, images));
        VkFence fence;
        VkFenceCreateInfo fi = { .sType = VK_STRUCTURE_TYPE_FENCE_CREATE_INFO };
        CHECK(vkCreateFence(device, &fi, 0, &fence));
        CHECK(vkAcquireNextImageKHR(device, swap, 30000000000ull, VK_NULL_HANDLE, fence, &index));
        CHECK(vkWaitForFences(device, 1, &fence, VK_TRUE, 30000000000ull));
        vkDestroyFence(device, fence, 0);
        if(index >= count) return 1;
        if(!i)
        {
            printf("VKTEST WSI acquired\n");
            fflush(stdout);
            while(access("/tmp/venus-wsi-resume", 0)) usleep(50000);
        }
        VkCommandBuffer cb = begin();
        VkImageSubresourceRange range = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1 };
        VkClearColorValue color = { .float32 = { i, 1-i, 0, 1 } };
        layout(cb, images[index], range.aspectMask, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL);
        vkCmdClearColorImage(cb, images[index], VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, &color, 1, &range);
        layout(cb, images[index], range.aspectMask, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, VK_IMAGE_LAYOUT_PRESENT_SRC_KHR);
        CHECK(run(cb));
        VkPresentInfoKHR present = { .sType = VK_STRUCTURE_TYPE_PRESENT_INFO_KHR, .swapchainCount = 1,
            .pSwapchains = &swap, .pImageIndices = &index };
        CHECK(vkQueuePresentKHR(queue, &present));
        CHECK(vkQueueWaitIdle(queue));
        printf("VKTEST WSI presented %ux%u\n", sizes[i].width, sizes[i].height);
    }
    vkDestroySwapchainKHR(device, swap, 0);
    vkDestroySurfaceKHR(instance, surface, 0);
    vkDestroyCommandPool(device, pool, 0);
    vkDestroyDevice(device, 0);
    vkDestroyInstance(instance, 0);
    return 0;
}
