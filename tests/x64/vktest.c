// Vulkan tests for the x86_64 Linux guest's Vulkan drivers (tests/x64/
// linux_gpu.mjs, scenario venus): virtio-gpu's Venus and, as the reference,
// lavapipe. Each test checks its results against what they must be:
//
//     VK_DRIVER_FILES=<icd> vktest [--api 1.1|1.2|1.3|1.4] [test...]
//
// prints "VKTEST <name> ok" or "VKTEST <name> FAIL <what>", then
// "VKTEST done <n> failures".
//
// Built without the C library's headers (the host has none for musl; the
// two the Vulkan headers include are in tests/x64/include), with
// third_party/vulkan's; it links against musl's libc and the Vulkan loader
// from the guest's Alpine packages.

#include "vulkan_core.h"
// the shaders: tests/x64/vktest_shaders/ compiled by naga, and vkcube's
// (glslang's SPIR-V, from the guest's vulkan-tools), by tests/x64/linux_gpu.mjs
#include "vktest_shaders.h"

int printf(const char *, ...);
int access(const char *, int);
int usleep(unsigned);
void *malloc(size_t);
void *calloc(size_t, size_t);
void free(void *);
void *memset(void *, int, size_t);
void *memcpy(void *, const void *, size_t);
int memcmp(const void *, const void *, size_t);
int strcmp(const char *, const char *);
int fflush(void *);
_Noreturn void _Exit(int);
int setvbuf(void *, char *, int, size_t);
int posix_memalign(void **, size_t, size_t);
extern void *stdout;

// the start: what musl's crt1 does
int __libc_start_main(int (*)(int, char **, char **), int, char **, void (*)(void), void (*)(void), void (*)(void));
int main(int, char **, char **);
#if defined(__aarch64__)
// (the arm64 guest's, tests/a64/linux_gpu.mjs: the stack is 16-byte aligned at entry)
__asm__(".text\n.global _start\n_start:\n mov x29, #0\n mov x30, #0\n mov x0, sp\n bl start_c\n brk #0\n");
#else
__asm__(".text\n.global _start\n_start:\n xor %rbp, %rbp\n mov %rsp, %rdi\n andq $-16, %rsp\n call start_c\n hlt\n");
#endif
__attribute__((used)) void start_c(long *p)
{
    __libc_start_main(main, (int)p[0], (char **)(p + 1), 0, 0, 0);
}

// ---------------------------------------------------------------------------
// The device

static VkInstance instance;
static VkPhysicalDevice physical;
static VkDriverId driver_id;
static VkDevice device;
static VkQueue queue;
static VkCommandPool pool;
static int dynamic_rendering, wsi_probe;
/** flat_pipeline's for dynamic rendering: VkPipelineRenderingCreateInfo, no render pass */
static const void *flat_next;
static VkPolygonMode flat_polygon = VK_POLYGON_MODE_FILL;
static VkPhysicalDeviceMemoryProperties memory_properties;
static int failures;
static int timeline_semaphores, address_probe, host_copy_probe, transfer_queue_probe;
static int memory_model_probe, device_scope_probe, fragment_atomic_probe, stage_ordering_probe;
static int multi_draw_probe;
static int connected_color_probe;
static int sample_rate_probe;
static int non_solid_index_probe;
static int compute_image_atomic_probe;
static int storage_sampling_probe;
static int sync2_probe, separate_layouts_probe, maintenance4_probe;
static uint32_t transfer_family;
static VkQueue transfer_queue;
static uint32_t requested_api = VK_API_VERSION_1_1;
static char failure[256];

#define CHECK(x) do { VkResult r_ = (x); if(r_ != VK_SUCCESS) { printf("VKTEST error %s: %d\n", #x, r_); return 1; } } while(0)
#define EXPECT(cond, ...) do { if(!(cond)) { if(!failure[0]) { char *f_ = failure; (void)f_; sprintf_like(failure, __VA_ARGS__); } } } while(0)

static void sprintf_like(char *out, const char *text, ...)
{
    // (a fixed message: enough to say which check)
    int i = 0;
    for(; text[i] && i < 255; i++) out[i] = text[i];
    out[i] = 0;
}

// Report Vulkan 1.4 requirements that a 1.2+ candidate can already query.
// Keep these separate from the API check: both the version and the features
// must be present on the selected physical device.
static int check_core14_shader_features(void)
{
    VkPhysicalDeviceVulkan12Features f12 = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_2_FEATURES };
    VkPhysicalDeviceVulkan11Features f11 = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_1_FEATURES, .pNext = &f12 };
    VkPhysicalDeviceFeatures2 f = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_FEATURES_2, .pNext = &f11 };
    vkGetPhysicalDeviceFeatures2(physical, &f);
    const struct { const char *name; VkBool32 enabled; } required[] = {
        { "shaderInt16", f.features.shaderInt16 },
        { "shaderInt8", f12.shaderInt8 },
        { "storageBuffer8BitAccess", f12.storageBuffer8BitAccess },
        { "storageBuffer16BitAccess", f11.storageBuffer16BitAccess },
        { "variablePointers", f11.variablePointers },
        { "scalarBlockLayout", f12.scalarBlockLayout },
        { "shaderStorageImageExtendedFormats", f.features.shaderStorageImageExtendedFormats },
        { "shaderUniformBufferArrayDynamicIndexing", f.features.shaderUniformBufferArrayDynamicIndexing },
        { "shaderSampledImageArrayDynamicIndexing", f.features.shaderSampledImageArrayDynamicIndexing },
        { "shaderStorageBufferArrayDynamicIndexing", f.features.shaderStorageBufferArrayDynamicIndexing },
        { "shaderStorageImageArrayDynamicIndexing", f.features.shaderStorageImageArrayDynamicIndexing },
        { "shaderUniformTexelBufferArrayDynamicIndexing", f12.shaderUniformTexelBufferArrayDynamicIndexing },
        { "shaderStorageTexelBufferArrayDynamicIndexing", f12.shaderStorageTexelBufferArrayDynamicIndexing },
    };
    int missing = 0;
    for(size_t i = 0; i < sizeof required / sizeof required[0]; i++)
        if(!required[i].enabled) { printf("VKTEST missing core14 feature %s\n", required[i].name); missing++; }
    return missing;
}

static int setup(void)
{
    VkApplicationInfo app = { .sType = VK_STRUCTURE_TYPE_APPLICATION_INFO, .pApplicationName = "vktest", .apiVersion = requested_api };
    VkInstanceCreateInfo info = { .sType = VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO, .pApplicationInfo = &app };
    const char *surface_extensions[] = { "VK_KHR_surface", "VK_EXT_headless_surface" };
    if(wsi_probe)
    {
        info.enabledExtensionCount = 2;
        info.ppEnabledExtensionNames = surface_extensions;
    }
    CHECK(vkCreateInstance(&info, 0, &instance));
    uint32_t count = 1;
    VkResult r = vkEnumeratePhysicalDevices(instance, &count, &physical);
    if((r != VK_SUCCESS && r != VK_INCOMPLETE) || !count) { printf("VKTEST error: no physical device\n"); return 1; }
    VkPhysicalDeviceProperties props;
    vkGetPhysicalDeviceProperties(physical, &props);
    printf("VKTEST device %s, Vulkan %u.%u.%u\n", props.deviceName,
        VK_API_VERSION_MAJOR(props.apiVersion), VK_API_VERSION_MINOR(props.apiVersion), VK_API_VERSION_PATCH(props.apiVersion));
    const int missing = requested_api >= VK_API_VERSION_1_4 && props.apiVersion >= VK_API_VERSION_1_2 && check_core14_shader_features();
    if(props.apiVersion < requested_api)
    {
        printf("VKTEST error: device API is below requested Vulkan 1.%u\n", VK_API_VERSION_MINOR(requested_api));
        return 1;
    }
    if(missing) return 1;
    vkGetPhysicalDeviceMemoryProperties(physical, &memory_properties);
    float priority = 1;
    VkDeviceQueueCreateInfo queue_info[2] = {{ .sType = VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO, .queueFamilyIndex = 0,
        .queueCount = 1, .pQueuePriorities = &priority }};
    if(transfer_queue_probe)
    {
        uint32_t families = 0;
        vkGetPhysicalDeviceQueueFamilyProperties2(physical, &families, 0);
        VkQueueFamilyProperties2 *properties = calloc(families, sizeof *properties);
        if(!properties || !families) return 1;
        for(uint32_t i = 0; i < families; i++) properties[i].sType = VK_STRUCTURE_TYPE_QUEUE_FAMILY_PROPERTIES_2;
        vkGetPhysicalDeviceQueueFamilyProperties2(physical, &families, properties);
        const VkQueueFlags graphics_transfer = VK_QUEUE_GRAPHICS_BIT | VK_QUEUE_TRANSFER_BIT;
        if((properties[0].queueFamilyProperties.queueFlags & graphics_transfer) != graphics_transfer)
        { printf("MULTIQUEUE missing graphics and transfer family\n"); free(properties); return 1; }
        for(uint32_t i = 1; i < families; i++)
        {
            if(properties[i].queueFamilyProperties.queueCount && properties[i].queueFamilyProperties.queueFlags & VK_QUEUE_TRANSFER_BIT)
            {
                transfer_family = i;
                break;
            }
        }
        free(properties);
        if(transfer_family)
        {
            queue_info[1] = queue_info[0];
            queue_info[1].queueFamilyIndex = transfer_family;
        }
    }
    const int core_timeline = requested_api >= VK_API_VERSION_1_2;
    const int core_dynamic = requested_api >= VK_API_VERSION_1_3;
    uint32_t extension_count = 0;
    CHECK(vkEnumerateDeviceExtensionProperties(physical, 0, &extension_count, 0));
    VkExtensionProperties *extensions = calloc(extension_count + 1, sizeof *extensions);
    if(!extensions) return 1;
    r = vkEnumerateDeviceExtensionProperties(physical, 0, &extension_count, extensions);
    int driver_properties = props.apiVersion >= VK_API_VERSION_1_2;
    int sync2_extension = 0, copy2_extension = 0, provoking_vertex_extension = 0;
    for(uint32_t i = 0; i < extension_count; i++)
    {
        if(!strcmp(extensions[i].extensionName, "VK_KHR_timeline_semaphore")) timeline_semaphores = 1;
        if(!strcmp(extensions[i].extensionName, "VK_KHR_dynamic_rendering")) dynamic_rendering = 1;
        if(!strcmp(extensions[i].extensionName, "VK_KHR_driver_properties")) driver_properties = 1;
        if(!strcmp(extensions[i].extensionName, VK_KHR_SYNCHRONIZATION_2_EXTENSION_NAME)) sync2_extension = 1;
        if(!strcmp(extensions[i].extensionName, VK_KHR_COPY_COMMANDS_2_EXTENSION_NAME)) copy2_extension = 1;
        if(!strcmp(extensions[i].extensionName, VK_EXT_PROVOKING_VERTEX_EXTENSION_NAME)) provoking_vertex_extension = 1;
    }
    free(extensions);
    CHECK(r);
    if(driver_properties)
    {
        VkPhysicalDeviceDriverProperties driver = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_DRIVER_PROPERTIES };
        VkPhysicalDeviceProperties2 props2 = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PROPERTIES_2, .pNext = &driver };
        vkGetPhysicalDeviceProperties2(physical, &props2);
        driver_id = driver.driverID;
        printf("VKTEST driver %u %s\n", (unsigned)driver.driverID, driver.driverName);
    }

    // Promoted features still have to be explicitly enabled on the device.
    const char *enabled[11];
    uint32_t enabled_count = 0;
    void *chain = 0;
    VkPhysicalDeviceDynamicRenderingFeatures dynamic_features = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_DYNAMIC_RENDERING_FEATURES };
    VkPhysicalDeviceTimelineSemaphoreFeatures timeline_features = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_TIMELINE_SEMAPHORE_FEATURES };
    VkPhysicalDeviceSynchronization2Features sync2 = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_SYNCHRONIZATION_2_FEATURES };
    VkPhysicalDeviceSeparateDepthStencilLayoutsFeatures separate_layouts = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_SEPARATE_DEPTH_STENCIL_LAYOUTS_FEATURES };
    VkPhysicalDeviceVulkan12Features core12_features = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_2_FEATURES,
        .subgroupBroadcastDynamicId = VK_TRUE, .imagelessFramebuffer = VK_TRUE, .uniformBufferStandardLayout = VK_TRUE,
        .shaderSubgroupExtendedTypes = VK_TRUE, .separateDepthStencilLayouts = VK_TRUE, .hostQueryReset = VK_TRUE, .timelineSemaphore = VK_TRUE };
    VkPhysicalDeviceVulkan11Features core11_features = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_1_FEATURES,
        .multiview = VK_TRUE };
    VkPhysicalDeviceMaintenance4Features maintenance4 = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_MAINTENANCE_4_FEATURES };
    if(maintenance4_probe)
    {
        maintenance4.pNext = chain;
        chain = &maintenance4;
    }
    if(separate_layouts_probe)
    {
        separate_layouts.pNext = chain;
        chain = &separate_layouts;
    }
    if(sync2_probe)
    {
        if(!core_dynamic && (!sync2_extension || !copy2_extension))
        {
            printf("VKTEST synchronization2 and copy_commands2 extensions required\n");
            return 1;
        }
        sync2.pNext = chain;
        chain = &sync2;
    }
    if(dynamic_rendering || core_dynamic)
    {
        dynamic_features.pNext = chain;
        chain = &dynamic_features;
    }
    if(timeline_semaphores || core_timeline)
    {
        timeline_features.pNext = chain;
        chain = &timeline_features;
    }
    VkPhysicalDeviceBufferDeviceAddressFeatures addr = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_BUFFER_DEVICE_ADDRESS_FEATURES };
    if(address_probe) { addr.pNext = chain; chain = &addr; }
    VkPhysicalDeviceVulkanMemoryModelFeatures memory_model = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_MEMORY_MODEL_FEATURES };
    if(memory_model_probe) { memory_model.pNext = chain; chain = &memory_model; }
    VkPhysicalDeviceProvokingVertexFeaturesEXT provoking = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PROVOKING_VERTEX_FEATURES_EXT };
    if(connected_color_probe && provoking_vertex_extension) { provoking.pNext = chain; chain = &provoking; }
    VkPhysicalDeviceHostImageCopyFeaturesEXT host_copy = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_HOST_IMAGE_COPY_FEATURES_EXT };
    if(host_copy_probe) { host_copy.pNext = chain; chain = &host_copy; }
    VkPhysicalDeviceFeatures2 features = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_FEATURES_2, .pNext = chain };
    vkGetPhysicalDeviceFeatures2(physical, &features);
    dynamic_rendering = dynamic_features.dynamicRendering;
    timeline_semaphores = timeline_features.timelineSemaphore;
    chain = 0;
    if(maintenance4_probe)
    {
        if(!maintenance4.maintenance4)
        {
            printf("VKTEST maintenance4 feature required\n");
            return 1;
        }
        if(!core_dynamic) enabled[enabled_count++] = VK_KHR_MAINTENANCE_4_EXTENSION_NAME;
        maintenance4.pNext = chain;
        chain = &maintenance4;
    }
    if(separate_layouts_probe)
    {
        if(!separate_layouts.separateDepthStencilLayouts)
        {
            printf("VKTEST separateDepthStencilLayouts feature required\n");
            return 1;
        }
        if(!core_timeline)
        {
            enabled[enabled_count++] = VK_KHR_SEPARATE_DEPTH_STENCIL_LAYOUTS_EXTENSION_NAME;
            if(!dynamic_rendering)
            {
                enabled[enabled_count++] = VK_KHR_DEPTH_STENCIL_RESOLVE_EXTENSION_NAME;
                enabled[enabled_count++] = VK_KHR_CREATE_RENDERPASS_2_EXTENSION_NAME;
            }
            separate_layouts.pNext = chain;
            chain = &separate_layouts;
        }
    }
    if(sync2_probe)
    {
        if(!sync2.synchronization2 || !timeline_semaphores)
        {
            printf("VKTEST synchronization2 and timelineSemaphore features required\n");
            return 1;
        }
        if(!core_dynamic)
        {
            enabled[enabled_count++] = VK_KHR_SYNCHRONIZATION_2_EXTENSION_NAME;
            enabled[enabled_count++] = VK_KHR_COPY_COMMANDS_2_EXTENSION_NAME;
        }
        sync2.pNext = chain;
        chain = &sync2;
    }
    if(dynamic_rendering)
    {
        if(!core_dynamic) enabled[enabled_count++] = "VK_KHR_dynamic_rendering";
        if(!core_timeline)
        {
            enabled[enabled_count++] = "VK_KHR_depth_stencil_resolve";
            enabled[enabled_count++] = "VK_KHR_create_renderpass2";
        }
        dynamic_features.pNext = chain;
        chain = &dynamic_features;
    }
    if(core_timeline)
    {
        core12_features.pNext = chain;
        core11_features.pNext = &core12_features;
        chain = &core11_features;
    }
    else if(timeline_semaphores)
    {
        if(!core_timeline) enabled[enabled_count++] = "VK_KHR_timeline_semaphore";
        timeline_features.pNext = chain;
        chain = &timeline_features;
    }
    if(address_probe)
    {
        if(!addr.bufferDeviceAddress) { printf("VKTEST bufferDeviceAddress unavailable\n"); return 1; }
        addr.bufferDeviceAddressCaptureReplay = addr.bufferDeviceAddressMultiDevice = 0;
        addr.pNext = chain;
        chain = &addr;
        enabled[enabled_count++] = "VK_KHR_buffer_device_address";
    }
    if(memory_model_probe)
    {
        const int want_device_scope = address_probe || device_scope_probe;
        if(!memory_model.vulkanMemoryModel || (want_device_scope && !memory_model.vulkanMemoryModelDeviceScope))
        {
            printf("VKTEST requested Vulkan memory model features unavailable\n");
            return 1;
        }
        memory_model.vulkanMemoryModelDeviceScope = want_device_scope;
        memory_model.vulkanMemoryModelAvailabilityVisibilityChains = VK_FALSE;
        memory_model.pNext = chain;
        chain = &memory_model;
        enabled[enabled_count++] = VK_KHR_VULKAN_MEMORY_MODEL_EXTENSION_NAME;
    }
    if(connected_color_probe)
    {
        if(!provoking.provokingVertexLast) { printf("VKTEST provokingVertexLast unavailable\n"); return 1; }
        provoking.transformFeedbackPreservesProvokingVertex = VK_FALSE;
        provoking.pNext = chain;
        chain = &provoking;
        enabled[enabled_count++] = VK_EXT_PROVOKING_VERTEX_EXTENSION_NAME;
    }
    if(host_copy_probe)
    {
        if(!host_copy.hostImageCopy) { printf("VKTEST hostImageCopy unavailable\n"); return 1; }
        host_copy.pNext = chain;
        chain = &host_copy;
        if(requested_api < VK_API_VERSION_1_3)
        {
            enabled[enabled_count++] = VK_KHR_COPY_COMMANDS_2_EXTENSION_NAME;
            enabled[enabled_count++] = VK_KHR_FORMAT_FEATURE_FLAGS_2_EXTENSION_NAME;
        }
        if(requested_api < VK_API_VERSION_1_4) enabled[enabled_count++] = VK_EXT_HOST_IMAGE_COPY_EXTENSION_NAME;
    }
    VkPhysicalDeviceFeatures enabled_features = { .sampleRateShading = sample_rate_probe,
        .multiDrawIndirect = multi_draw_probe,
        .fragmentStoresAndAtomics = fragment_atomic_probe, .fillModeNonSolid = non_solid_index_probe,
        .shaderStorageImageArrayDynamicIndexing = compute_image_atomic_probe,
        .shaderStorageImageExtendedFormats = storage_sampling_probe,
        .vertexPipelineStoresAndAtomics = stage_ordering_probe };
    if(non_solid_index_probe && !features.features.fillModeNonSolid)
    {
        printf("VKTEST fillModeNonSolid unavailable\n");
        return 1;
    }
    if(sample_rate_probe && !features.features.sampleRateShading)
    {
        printf("VKTEST sampleRateShading unavailable\n");
        return 1;
    }
    if(fragment_atomic_probe && !features.features.fragmentStoresAndAtomics)
    {
        printf("VKTEST fragmentStoresAndAtomics unavailable\n");
        return 1;
    }
    if(stage_ordering_probe && !features.features.vertexPipelineStoresAndAtomics)
    {
        printf("VKTEST vertexPipelineStoresAndAtomics unavailable\n");
        return 1;
    }
    if(compute_image_atomic_probe && !features.features.shaderStorageImageArrayDynamicIndexing)
    {
        printf("VKTEST shaderStorageImageArrayDynamicIndexing unavailable\n");
        return 1;
    }
    if(storage_sampling_probe && !features.features.shaderStorageImageExtendedFormats)
    {
        printf("VKTEST shaderStorageImageExtendedFormats unavailable\n");
        return 1;
    }
    if(wsi_probe) enabled[enabled_count++] = VK_KHR_SWAPCHAIN_EXTENSION_NAME;
    VkDeviceCreateInfo device_info = { .sType = VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO,
        .queueCreateInfoCount = transfer_family ? 2 : 1, .pQueueCreateInfos = queue_info,
        .pNext = chain, .enabledExtensionCount = enabled_count, .ppEnabledExtensionNames = enabled,
        .pEnabledFeatures = sample_rate_probe || fragment_atomic_probe || non_solid_index_probe ||
            compute_image_atomic_probe || storage_sampling_probe || stage_ordering_probe ?
            &enabled_features : 0 };
    CHECK(vkCreateDevice(physical, &device_info, 0, &device));
    vkGetDeviceQueue(device, 0, 0, &queue);
    if(transfer_family)
    {
        VkDeviceQueueInfo2 info = { .sType = VK_STRUCTURE_TYPE_DEVICE_QUEUE_INFO_2, .queueFamilyIndex = transfer_family };
        vkGetDeviceQueue2(device, &info, &transfer_queue);
        if(!transfer_queue || transfer_queue == queue) { printf("MULTIQUEUE missing independent queue handle\n"); return 1; }
    }
    VkCommandPoolCreateInfo pool_info = { .sType = VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO,
        .flags = VK_COMMAND_POOL_CREATE_RESET_COMMAND_BUFFER_BIT };
    CHECK(vkCreateCommandPool(device, &pool_info, 0, &pool));
    return 0;
}

static uint32_t memory_type(uint32_t bits, VkMemoryPropertyFlags want)
{
    for(uint32_t i = 0; i < memory_properties.memoryTypeCount; i++)
    {
        if(bits & 1u << i && (memory_properties.memoryTypes[i].propertyFlags & want) == want) return i;
    }
    return ~0u;
}

typedef struct { VkBuffer buffer; VkDeviceMemory memory; uint8_t *map; VkDeviceSize size; } Buffer;

static Buffer buffer_with_sharing(VkDeviceSize size, int host, uint32_t family)
{
    Buffer b = { .size = size };
    VkBufferCreateInfo info = { .sType = VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO, .size = size,
        .usage = VK_BUFFER_USAGE_TRANSFER_SRC_BIT | VK_BUFFER_USAGE_TRANSFER_DST_BIT | VK_BUFFER_USAGE_STORAGE_BUFFER_BIT |
            VK_BUFFER_USAGE_UNIFORM_BUFFER_BIT | VK_BUFFER_USAGE_VERTEX_BUFFER_BIT | VK_BUFFER_USAGE_INDEX_BUFFER_BIT |
            VK_BUFFER_USAGE_INDIRECT_BUFFER_BIT };
    const uint32_t families[] = { 0, family };
    if(family)
    {
        info.sharingMode = VK_SHARING_MODE_CONCURRENT;
        info.queueFamilyIndexCount = 2;
        info.pQueueFamilyIndices = families;
    }
    vkCreateBuffer(device, &info, 0, &b.buffer);
    VkMemoryRequirements req;
    vkGetBufferMemoryRequirements(device, b.buffer, &req);
    VkMemoryAllocateInfo alloc = { .sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, .allocationSize = req.size,
        .memoryTypeIndex = memory_type(req.memoryTypeBits, host ? VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT :
            VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT) };
    vkAllocateMemory(device, &alloc, 0, &b.memory);
    vkBindBufferMemory(device, b.buffer, b.memory, 0);
    if(host) vkMapMemory(device, b.memory, 0, VK_WHOLE_SIZE, 0, (void **)&b.map);
    return b;
}

static Buffer buffer(VkDeviceSize size, int host)
{
    return buffer_with_sharing(size, host, 0);
}

static void buffer_free(Buffer *b)
{
    if(b->map) vkUnmapMemory(device, b->memory);
    vkDestroyBuffer(device, b->buffer, 0);
    vkFreeMemory(device, b->memory, 0);
}

typedef struct { VkImage image; VkDeviceMemory memory; VkFormat format; uint32_t width, height; } Image;

static Image image_flags(VkFormat format, uint32_t width, uint32_t height, uint32_t mips, VkSampleCountFlagBits samples,
                         VkImageUsageFlags usage, VkImageCreateFlags flags)
{
    Image i = { .format = format, .width = width, .height = height };
    VkImageCreateInfo info = { .sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO, .imageType = VK_IMAGE_TYPE_2D, .format = format,
        .extent = { width, height, 1 }, .mipLevels = mips, .arrayLayers = 1, .samples = samples, .tiling = VK_IMAGE_TILING_OPTIMAL,
        .usage = usage, .flags = flags, .initialLayout = VK_IMAGE_LAYOUT_UNDEFINED };
    vkCreateImage(device, &info, 0, &i.image);
    VkMemoryRequirements req;
    vkGetImageMemoryRequirements(device, i.image, &req);
    VkMemoryAllocateInfo alloc = { .sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, .allocationSize = req.size,
        .memoryTypeIndex = memory_type(req.memoryTypeBits, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT) };
    vkAllocateMemory(device, &alloc, 0, &i.memory);
    vkBindImageMemory(device, i.image, i.memory, 0);
    return i;
}

static Image image(VkFormat format, uint32_t width, uint32_t height, uint32_t mips, VkSampleCountFlagBits samples, VkImageUsageFlags usage)
{
    return image_flags(format, width, height, mips, samples, usage, 0);
}

static void image_free(Image *i)
{
    vkDestroyImage(device, i->image, 0);
    vkFreeMemory(device, i->memory, 0);
}

static VkCommandBuffer begin_on(VkCommandPool command_pool)
{
    VkCommandBuffer cb;
    VkCommandBufferAllocateInfo info = { .sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO, .commandPool = command_pool,
        .level = VK_COMMAND_BUFFER_LEVEL_PRIMARY, .commandBufferCount = 1 };
    vkAllocateCommandBuffers(device, &info, &cb);
    VkCommandBufferBeginInfo begin_info = { .sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO,
        .flags = VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT };
    vkBeginCommandBuffer(cb, &begin_info);
    return cb;
}

static VkCommandBuffer begin(void)
{
    return begin_on(pool);
}

/** end, submit, wait for the fence */
static VkResult run(VkCommandBuffer cb)
{
    VkResult r = vkEndCommandBuffer(cb);
    if(r != VK_SUCCESS) return r;
    VkFence fence;
    VkFenceCreateInfo fence_info = { .sType = VK_STRUCTURE_TYPE_FENCE_CREATE_INFO };
    r = vkCreateFence(device, &fence_info, 0, &fence);
    if(r != VK_SUCCESS) return r;
    VkSubmitInfo submit = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cb };
    r = vkQueueSubmit(queue, 1, &submit, fence);
    // llvmpipe also compiles shaders on the emulated CPU before the first fence.
    const uint64_t seconds = driver_id == VK_DRIVER_ID_MESA_LLVMPIPE ? 120 : 30;
    if(r == VK_SUCCESS) r = vkWaitForFences(device, 1, &fence, VK_TRUE, seconds * 1000000000ull);
    if(r == VK_TIMEOUT)
    {
        // A timeout leaves the submission in flight. The caller cannot safely
        // free its command buffer, fence, or resources and run another case.
        printf("VKTEST error: queue submission timed out\n");
        fflush(stdout);
        _Exit(1);
    }
    vkDestroyFence(device, fence, 0);
    vkFreeCommandBuffers(device, pool, 1, &cb);
    return r;
}

static void barrier(VkCommandBuffer cb)
{
    VkMemoryBarrier b = { .sType = VK_STRUCTURE_TYPE_MEMORY_BARRIER, .srcAccessMask = VK_ACCESS_MEMORY_WRITE_BIT,
        .dstAccessMask = VK_ACCESS_MEMORY_READ_BIT | VK_ACCESS_MEMORY_WRITE_BIT };
    vkCmdPipelineBarrier(cb, VK_PIPELINE_STAGE_ALL_COMMANDS_BIT, VK_PIPELINE_STAGE_ALL_COMMANDS_BIT, 0, 1, &b, 0, 0, 0, 0);
}

static void layout(VkCommandBuffer cb, VkImage image, VkImageAspectFlags aspect, VkImageLayout from, VkImageLayout to)
{
    VkImageMemoryBarrier b = { .sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER, .srcAccessMask = VK_ACCESS_MEMORY_WRITE_BIT,
        .dstAccessMask = VK_ACCESS_MEMORY_READ_BIT | VK_ACCESS_MEMORY_WRITE_BIT, .oldLayout = from, .newLayout = to,
        .srcQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED, .dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED, .image = image,
        .subresourceRange = { aspect, 0, VK_REMAINING_MIP_LEVELS, 0, VK_REMAINING_ARRAY_LAYERS } };
    vkCmdPipelineBarrier(cb, VK_PIPELINE_STAGE_ALL_COMMANDS_BIT, VK_PIPELINE_STAGE_ALL_COMMANDS_BIT, 0, 0, 0, 0, 0, 1, &b);
}

static int near(int a, int b, int tolerance)
{
    return a - b <= tolerance && b - a <= tolerance;
}

// ---------------------------------------------------------------------------
// The tests: each returns nonzero on an error of the API, and puts what it
// found wrong into `failure`

/** copies host -> device local -> host; the guest's writes reach the GPU, the GPU's come back */
static int test_buffer_copy(void)
{
    Buffer src = buffer(4096, 1), mid = buffer(4096, 0), dst = buffer(4096, 1);
    for(int i = 0; i < 4096; i++) src.map[i] = (uint8_t)(i * 7 + 3);
    memset(dst.map, 0x5A, 4096);
    VkCommandBuffer cb = begin();
    VkBufferCopy whole = { 0, 0, 4096 }, part = { 1024, 8, 512 };
    vkCmdCopyBuffer(cb, src.buffer, mid.buffer, 1, &whole);
    barrier(cb);
    vkCmdCopyBuffer(cb, mid.buffer, dst.buffer, 1, &part);
    CHECK(run(cb));
    int bad = 0;
    for(int i = 0; i < 4096; i++)
    {
        uint8_t want = i >= 8 && i < 520 ? (uint8_t)((i - 8 + 1024) * 7 + 3) : 0x5A;
        if(dst.map[i] != want) bad++;
    }
    EXPECT(!bad, "bytes differ after the copies");
    buffer_free(&src); buffer_free(&mid); buffer_free(&dst);
    return 0;
}

static int test_fill_update(void)
{
    Buffer b = buffer(2048, 1);
    memset(b.map, 0x5A, 2048);
    uint32_t words[16];
    for(int i = 0; i < 16; i++) words[i] = 0x01020304u * (i + 1);
    VkCommandBuffer cb = begin();
    vkCmdFillBuffer(cb, b.buffer, 256, 256, 0x11223344);
    vkCmdUpdateBuffer(cb, b.buffer, 1024, sizeof words, words);
    vkCmdFillBuffer(cb, b.buffer, 1536, VK_WHOLE_SIZE, 0);
    CHECK(run(cb));
    uint32_t *w = (uint32_t *)b.map;
    int bad = 0;
    for(int i = 64; i < 128; i++) bad += w[i] != 0x11223344;
    EXPECT(!bad, "vkCmdFillBuffer");
    EXPECT(!memcmp(b.map + 1024, words, sizeof words), "vkCmdUpdateBuffer");
    EXPECT(b.map[255] == 0x5A && b.map[512] == 0x5A && b.map[1023] == 0x5A, "bytes around them changed");
    bad = 0;
    for(int i = 1536; i < 2048; i++) bad += b.map[i] != 0;
    EXPECT(!bad, "vkCmdFillBuffer to VK_WHOLE_SIZE");
    buffer_free(&b);
    return 0;
}

/** buffer -> image -> buffer, the second with a row length and offset of its own */
static int test_image_roundtrip(void)
{
    const uint32_t W = 64, H = 48;
    Buffer src = buffer(W * H * 4, 1), dst = buffer(256 + 70 * H * 4, 1);
    for(uint32_t i = 0; i < W * H * 4; i++) src.map[i] = (uint8_t)(i * 13 + i / 256);
    memset(dst.map, 0, dst.size);
    Image img = image(VK_FORMAT_R8G8B8A8_UNORM, W, H, 1, VK_SAMPLE_COUNT_1_BIT,
        VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT | VK_IMAGE_USAGE_SAMPLED_BIT);
    VkCommandBuffer cb = begin();
    layout(cb, img.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL);
    VkBufferImageCopy in = { .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .imageExtent = { W, H, 1 } };
    vkCmdCopyBufferToImage(cb, src.buffer, img.image, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, 1, &in);
    layout(cb, img.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL);
    VkBufferImageCopy out = { .bufferOffset = 256, .bufferRowLength = 70, .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 },
        .imageExtent = { W, H, 1 } };
    vkCmdCopyImageToBuffer(cb, img.image, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, dst.buffer, 1, &out);
    CHECK(run(cb));
    int bad = 0;
    for(uint32_t y = 0; y < H; y++) bad += memcmp(dst.map + 256 + y * 70 * 4, src.map + y * W * 4, W * 4) != 0;
    EXPECT(!bad, "rows differ");
    image_free(&img); buffer_free(&src); buffer_free(&dst);
    return 0;
}

static const VkImageCreateInfo alias_image = { .sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO, .flags = VK_IMAGE_CREATE_ALIAS_BIT,
    .imageType = VK_IMAGE_TYPE_2D, .format = VK_FORMAT_R8G8B8A8_UNORM, .extent = { 2, 2, 1 }, .mipLevels = 1,
    .arrayLayers = 1, .samples = VK_SAMPLE_COUNT_1_BIT, .tiling = VK_IMAGE_TILING_OPTIMAL,
    .usage = VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT };

static int create_aliased_images(const VkImageCreateInfo *create, VkImage *images, uint32_t count, VkDeviceMemory *memory)
{
    for(uint32_t i = 0; i < count; i++) CHECK(vkCreateImage(device, create, 0, &images[i]));
    VkMemoryRequirements req;
    vkGetImageMemoryRequirements(device, images[0], &req);
    const VkDeviceSize offset = (req.size + req.alignment - 1) / req.alignment * req.alignment;
    const VkMemoryAllocateInfo allocate = { .sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO,
        .allocationSize = count == 3 ? offset + req.size : req.size,
        .memoryTypeIndex = memory_type(req.memoryTypeBits, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT) };
    CHECK(vkAllocateMemory(device, &allocate, 0, memory));
    VkBindImageMemoryInfo binds[3];
    for(uint32_t i = 0; i < count; i++)
        binds[i] = (VkBindImageMemoryInfo){ VK_STRUCTURE_TYPE_BIND_IMAGE_MEMORY_INFO, 0, images[i], *memory, i == 2 ? offset : 0 };
    CHECK(vkBindImageMemory2(device, count, binds));
    return 0;
}

/** Two optimal images at the same offset share contents and lifetime independently. */
static int test_image_memory_alias(void)
{
    VkImage images[3];
    VkDeviceMemory memory;
    if(create_aliased_images(&alias_image, images, 3, &memory)) return 1;
    Buffer data = buffer(32, 1), out = buffer(48, 1);
    for(unsigned i = 0; i < 32; i++) data.map[i] = 11 + i * 7;
    VkBufferImageCopy region = { .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .imageExtent = { 2, 2, 1 } };
    VkCommandBuffer cb = begin();
    for(unsigned i = 0; i < 3; i++)
        layout(cb, images[i], VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    vkCmdCopyBufferToImage(cb, data.buffer, images[0], VK_IMAGE_LAYOUT_GENERAL, 1, &region);
    region.bufferOffset = 16;
    vkCmdCopyBufferToImage(cb, data.buffer, images[2], VK_IMAGE_LAYOUT_GENERAL, 1, &region);
    barrier(cb);
    region.bufferOffset = 0;
    vkCmdCopyImageToBuffer(cb, images[1], VK_IMAGE_LAYOUT_GENERAL, out.buffer, 1, &region);
    barrier(cb);
    const VkImageCopy disjoint = { .srcSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 },
        .dstSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .dstOffset = { 0, 1, 0 }, .extent = { 2, 1, 1 } };
    vkCmdCopyImage(cb, images[0], VK_IMAGE_LAYOUT_GENERAL, images[1], VK_IMAGE_LAYOUT_GENERAL, 1, &disjoint);
    barrier(cb);
    CHECK(run(cb));
    vkDestroyImage(device, images[0], 0);
    cb = begin();
    region.bufferOffset = 16;
    vkCmdCopyImageToBuffer(cb, images[1], VK_IMAGE_LAYOUT_GENERAL, out.buffer, 1, &region);
    region.bufferOffset = 32;
    vkCmdCopyImageToBuffer(cb, images[2], VK_IMAGE_LAYOUT_GENERAL, out.buffer, 1, &region);
    CHECK(run(cb));
    EXPECT(!memcmp(out.map, data.map, 16) && !memcmp(out.map + 16, data.map, 8) &&
        !memcmp(out.map + 24, data.map, 8) && !memcmp(out.map + 32, data.map + 16, 16), "optimal image alias or lifetime differs");
    if(!failure[0]) printf("VKTEST image alias verify shared=2 independent=1 disjoint-copy=1 bytes=48\n");
    buffer_free(&out);
    buffer_free(&data);
    vkDestroyImage(device, images[1], 0);
    vkDestroyImage(device, images[2], 0);
    vkFreeMemory(device, memory, 0);
    return !!failure[0];
}

static int test_mutable_image_alias(void)
{
    VkImageCreateInfo create = alias_image;
    create.flags |= VK_IMAGE_CREATE_MUTABLE_FORMAT_BIT | VK_IMAGE_CREATE_CUBE_COMPATIBLE_BIT;
    create.extent.width = create.extent.height = 4;
    create.mipLevels = 2;
    create.arrayLayers = 6;
    create.usage |= VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT;
    VkImage images[2];
    VkDeviceMemory memory;
    if(create_aliased_images(&create, images, 2, &memory)) return 1;
    const VkImageViewCreateInfo view_info = { .sType = VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO, .image = images[1],
        .viewType = VK_IMAGE_VIEW_TYPE_2D, .format = VK_FORMAT_R8G8B8A8_SRGB,
        .subresourceRange = { VK_IMAGE_ASPECT_COLOR_BIT, 1, 1, 4, 1 } };
    VkImageView view;
    CHECK(vkCreateImageView(device, &view_info, 0, &view));
    const VkAttachmentDescription attachment = { .format = VK_FORMAT_R8G8B8A8_SRGB, .samples = VK_SAMPLE_COUNT_1_BIT,
        .loadOp = VK_ATTACHMENT_LOAD_OP_CLEAR, .storeOp = VK_ATTACHMENT_STORE_OP_STORE,
        .initialLayout = VK_IMAGE_LAYOUT_GENERAL, .finalLayout = VK_IMAGE_LAYOUT_GENERAL };
    const VkAttachmentReference reference = { .attachment = 0, .layout = VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL };
    const VkSubpassDescription subpass = { .pipelineBindPoint = VK_PIPELINE_BIND_POINT_GRAPHICS,
        .colorAttachmentCount = 1, .pColorAttachments = &reference };
    const VkRenderPassCreateInfo pass_info = { .sType = VK_STRUCTURE_TYPE_RENDER_PASS_CREATE_INFO,
        .attachmentCount = 1, .pAttachments = &attachment, .subpassCount = 1, .pSubpasses = &subpass };
    VkRenderPass pass;
    CHECK(vkCreateRenderPass(device, &pass_info, 0, &pass));
    const VkFramebufferCreateInfo framebuffer_info = { .sType = VK_STRUCTURE_TYPE_FRAMEBUFFER_CREATE_INFO,
        .renderPass = pass, .attachmentCount = 1, .pAttachments = &view, .width = 2, .height = 2, .layers = 1 };
    VkFramebuffer framebuffer;
    CHECK(vkCreateFramebuffer(device, &framebuffer_info, 0, &framebuffer));
    const VkImageSubresourceRange all = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 2, 0, 6 };
    const VkImageMemoryBarrier transition[] = {
        { .sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER, .oldLayout = VK_IMAGE_LAYOUT_UNDEFINED,
            .newLayout = VK_IMAGE_LAYOUT_GENERAL, .dstAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT,
            .srcQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED, .dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED,
            .image = images[0], .subresourceRange = all },
        { .sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER, .oldLayout = VK_IMAGE_LAYOUT_UNDEFINED,
            .newLayout = VK_IMAGE_LAYOUT_GENERAL, .dstAccessMask = VK_ACCESS_COLOR_ATTACHMENT_WRITE_BIT,
            .srcQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED, .dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED,
            .image = images[1], .subresourceRange = all },
    };
    VkCommandBuffer cb = begin();
    vkCmdPipelineBarrier(cb, VK_PIPELINE_STAGE_TOP_OF_PIPE_BIT, VK_PIPELINE_STAGE_ALL_COMMANDS_BIT, 0, 0, 0, 0, 0, 2, transition);
    const VkClearColorValue base = { .float32 = { 0, 1, 0, 1 } };
    vkCmdClearColorImage(cb, images[0], VK_IMAGE_LAYOUT_GENERAL, &base, 1, &all);
    const VkMemoryBarrier before_render = { .sType = VK_STRUCTURE_TYPE_MEMORY_BARRIER,
        .srcAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT, .dstAccessMask = VK_ACCESS_COLOR_ATTACHMENT_WRITE_BIT };
    vkCmdPipelineBarrier(cb, VK_PIPELINE_STAGE_TRANSFER_BIT, VK_PIPELINE_STAGE_COLOR_ATTACHMENT_OUTPUT_BIT,
        0, 1, &before_render, 0, 0, 0, 0);
    const VkClearValue srgb = { .color.float32 = { 0.5f, 0, 1, 1 } };
    const VkRenderPassBeginInfo render = { .sType = VK_STRUCTURE_TYPE_RENDER_PASS_BEGIN_INFO,
        .renderPass = pass, .framebuffer = framebuffer, .renderArea = { {0, 0}, {2, 2} },
        .clearValueCount = 1, .pClearValues = &srgb };
    vkCmdBeginRenderPass(cb, &render, VK_SUBPASS_CONTENTS_INLINE);
    vkCmdEndRenderPass(cb);
    const VkMemoryBarrier before_read = { .sType = VK_STRUCTURE_TYPE_MEMORY_BARRIER,
        .srcAccessMask = VK_ACCESS_COLOR_ATTACHMENT_WRITE_BIT | VK_ACCESS_TRANSFER_WRITE_BIT, .dstAccessMask = VK_ACCESS_TRANSFER_READ_BIT };
    vkCmdPipelineBarrier(cb, VK_PIPELINE_STAGE_COLOR_ATTACHMENT_OUTPUT_BIT | VK_PIPELINE_STAGE_TRANSFER_BIT,
        VK_PIPELINE_STAGE_TRANSFER_BIT, 0, 1, &before_read, 0, 0, 0, 0);
    Buffer out = buffer(96, 1);
    const VkBufferImageCopy reads[] = {
        { .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 1, 4, 1 }, .imageExtent = { 2, 2, 1 } },
        { .bufferOffset = 16, .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 1, 3, 1 }, .imageExtent = { 2, 2, 1 } },
        { .bufferOffset = 32, .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 4, 1 }, .imageExtent = { 4, 4, 1 } },
    };
    vkCmdCopyImageToBuffer(cb, images[0], VK_IMAGE_LAYOUT_GENERAL, out.buffer, 3, reads);
    CHECK(run(cb));
    const uint8_t changed[] = { 188, 0, 255, 255 }, unchanged[] = { 0, 255, 0, 255 };
    for(unsigned i = 0; i < 96; i += 4)
        EXPECT(!memcmp(out.map + i, i < 16 ? changed : unchanged, 4), "sRGB alias changed an unexpected mip or layer");
    if(!failure[0]) printf("VKTEST mutable alias ok mips=2 layers=6 srgbMip=1 srgbLayer=4 bytes=96\n");
    buffer_free(&out);
    vkDestroyFramebuffer(device, framebuffer, 0);
    vkDestroyRenderPass(device, pass, 0);
    vkDestroyImageView(device, view, 0);
    vkDestroyImage(device, images[0], 0);
    vkDestroyImage(device, images[1], 0);
    vkFreeMemory(device, memory, 0);
    return !!failure[0];
}

static int test_multisample_image_alias(void)
{
    const VkFormat format = VK_FORMAT_R8G8B8A8_UNORM;
    const VkImageFormatListCreateInfo formats = { .sType = VK_STRUCTURE_TYPE_IMAGE_FORMAT_LIST_CREATE_INFO,
        .viewFormatCount = 1, .pViewFormats = &format };
    VkImageCreateInfo create = alias_image;
    create.pNext = &formats;
    create.samples = VK_SAMPLE_COUNT_4_BIT;
    create.arrayLayers = 2;
    VkImage images[3];
    VkDeviceMemory memory;
    if(create_aliased_images(&create, images, 3, &memory)) return 1;
    Image resolved = {0};
    create.pNext = 0;
    create.flags = 0;
    create.samples = VK_SAMPLE_COUNT_1_BIT;
    if(create_aliased_images(&create, &resolved.image, 1, &resolved.memory)) return 1;
    Buffer out = buffer(64, 1);
    const VkClearColorValue colors[] = { { .float32 = { 1, 0, 0, 1 } }, { .float32 = { 0, 1, 0, 1 } }, { .float32 = { 0, 0, 1, 1 } } };
    const VkImageSubresourceRange ranges[] = { { VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1 },
        { VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 1, 1 }, { VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 2 } };
    VkCommandBuffer cb = begin();
    for(unsigned i = 0; i < 3; i++)
        layout(cb, images[i], VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    layout(cb, resolved.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    vkCmdClearColorImage(cb, images[0], VK_IMAGE_LAYOUT_GENERAL, &colors[0], 1, &ranges[0]);
    vkCmdClearColorImage(cb, images[0], VK_IMAGE_LAYOUT_GENERAL, &colors[1], 1, &ranges[1]);
    vkCmdClearColorImage(cb, images[2], VK_IMAGE_LAYOUT_GENERAL, &colors[2], 1, &ranges[2]);
    const VkImageResolve resolve = { .srcSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 2 },
        .dstSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 2 }, .extent = { 2, 2, 1 } };
    VkBufferImageCopy copy = { .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 2 }, .imageExtent = { 2, 2, 1 } };
    for(unsigned i = 0; i < 2; i++) {
        barrier(cb);
        vkCmdResolveImage(cb, images[1 + i], VK_IMAGE_LAYOUT_GENERAL, resolved.image, VK_IMAGE_LAYOUT_GENERAL, 1, &resolve);
        barrier(cb);
        copy.bufferOffset = 32 * i;
        vkCmdCopyImageToBuffer(cb, resolved.image, VK_IMAGE_LAYOUT_GENERAL, out.buffer, 1, &copy);
    }
    CHECK(run(cb));
    const uint8_t expected[][4] = { { 255, 0, 0, 255 }, { 0, 255, 0, 255 }, { 0, 0, 255, 255 }, { 0, 0, 255, 255 } };
    for(unsigned i = 0; i < 64; i += 4) EXPECT(!memcmp(out.map + i, expected[i / 16], 4), "multisample alias resolve differs");
    if(!failure[0]) printf("VKTEST multisample alias ok samples=4 layers=2 bytes=64\n");
    buffer_free(&out);
    image_free(&resolved);
    for(unsigned i = 0; i < 3; i++) vkDestroyImage(device, images[i], 0);
    vkFreeMemory(device, memory, 0);
    return !!failure[0];
}

static int linear_memory_alias(VkFormat format)
{
    enum { width = 65, height = 2, second = 256, raw = 512 };
    VkImageCreateInfo create = { .sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO, .flags = VK_IMAGE_CREATE_ALIAS_BIT,
        .imageType = VK_IMAGE_TYPE_2D, .format = format, .extent = { width, height, 1 }, .mipLevels = 1,
        .arrayLayers = 1, .samples = VK_SAMPLE_COUNT_1_BIT, .tiling = VK_IMAGE_TILING_LINEAR,
        .usage = VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT };
    VkImage rgba, red;
    CHECK(vkCreateImage(device, &create, 0, &rgba));
    create.format = VK_FORMAT_R8_UNORM;
    CHECK(vkCreateImage(device, &create, 0, &red));
    const VkImageSubresource subresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0 };
    VkSubresourceLayout color_layout, red_layout;
    vkGetImageSubresourceLayout(device, rgba, &subresource, &color_layout);
    vkGetImageSubresourceLayout(device, red, &subresource, &red_layout);
    VkMemoryRequirements color_req, red_req, buffer_req;
    vkGetImageMemoryRequirements(device, rgba, &color_req);
    vkGetImageMemoryRequirements(device, red, &red_req);
    const VkDeviceSize bytes = (color_req.size > red_req.size ? color_req.size : red_req.size) & ~(VkDeviceSize)3;
    uint8_t expected[4096];
    EXPECT(bytes <= sizeof expected && color_layout.rowPitch != red_layout.rowPitch, "linear image pitches");
    if(failure[0]) return 0;
    const VkBufferCreateInfo buffer_info = { .sType = VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO, .size = bytes,
        .usage = VK_BUFFER_USAGE_TRANSFER_SRC_BIT | VK_BUFFER_USAGE_TRANSFER_DST_BIT };
    VkBuffer buffer_alias;
    CHECK(vkCreateBuffer(device, &buffer_info, 0, &buffer_alias));
    vkGetBufferMemoryRequirements(device, buffer_alias, &buffer_req);
    const VkDeviceSize image_size = color_req.size > red_req.size ? color_req.size : red_req.size;
    const VkMemoryAllocateInfo info = { .sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO,
        .allocationSize = image_size > buffer_req.size ? image_size : buffer_req.size,
        .memoryTypeIndex = memory_type(color_req.memoryTypeBits & red_req.memoryTypeBits & buffer_req.memoryTypeBits,
            VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT) };
    VkDeviceMemory memory;
    CHECK(vkAllocateMemory(device, &info, 0, &memory));
    CHECK(vkBindBufferMemory(device, buffer_alias, memory, 0));
    CHECK(vkBindImageMemory(device, rgba, memory, 0));
    CHECK(vkBindImageMemory(device, red, memory, 0));
    Buffer upload = buffer(bytes, 1), out = buffer(raw + bytes, 1);
    for(unsigned i = 0; i < bytes; i++) upload.map[i] = 19 + 13 * i;
    memcpy(expected, upload.map, bytes);

    VkCommandBuffer cb = begin();
    layout(cb, rgba, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    layout(cb, red, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    const VkBufferCopy upload_region = { .size = bytes };
    vkCmdCopyBuffer(cb, upload.buffer, buffer_alias, 1, &upload_region);
    barrier(cb);
    VkBufferImageCopy read = { .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .imageExtent = { width, height, 1 } };
    vkCmdCopyImageToBuffer(cb, red, VK_IMAGE_LAYOUT_GENERAL, out.buffer, 1, &read);
    barrier(cb);
    const VkImageSubresourceRange range = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1 };
    VkClearColorValue clear = { .float32 = { 0, 1, 0, 1 } };
    if(format == VK_FORMAT_R8G8B8A8_UINT)
        clear = (VkClearColorValue){ .uint32 = { 0, 255, 0, 255 } };
    vkCmdClearColorImage(cb, rgba, VK_IMAGE_LAYOUT_GENERAL, &clear, 1, &range);
    barrier(cb);
    const VkBufferImageCopy update = { .bufferOffset = 4, .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 },
        .imageOffset = { 61, 1, 0 }, .imageExtent = { 3, 1, 1 } };
    vkCmdCopyBufferToImage(cb, upload.buffer, red, VK_IMAGE_LAYOUT_GENERAL, 1, &update);
    barrier(cb);
    const VkImageCopy move = { .srcSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .srcOffset = { 61, 1, 0 },
        .dstSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .dstOffset = { 3, 0, 0 }, .extent = { 3, 1, 1 } };
    vkCmdCopyImage(cb, red, VK_IMAGE_LAYOUT_GENERAL, red, VK_IMAGE_LAYOUT_GENERAL, 1, &move);
    barrier(cb);
    read.bufferOffset = second;
    vkCmdCopyImageToBuffer(cb, red, VK_IMAGE_LAYOUT_GENERAL, out.buffer, 1, &read);
    const VkBufferCopy read_raw = { .dstOffset = raw, .size = bytes };
    vkCmdCopyBuffer(cb, buffer_alias, out.buffer, 1, &read_raw);
    CHECK(run(cb));

    for(unsigned y = 0; y < height; y++)
    {
        EXPECT(!memcmp(out.map + y * width, upload.map + red_layout.offset + y * red_layout.rowPitch, width), "buffer writes visible through image");
        for(unsigned x = 0; x < width * 4; x++)
            expected[color_layout.offset + y * color_layout.rowPitch + x] = x & 1 ? 255 : 0;
    }
    memcpy(expected + red_layout.offset + red_layout.rowPitch + 61, upload.map + 4, 3);
    memcpy(expected + red_layout.offset + 3, upload.map + 4, 3);
    for(unsigned y = 0; y < height; y++)
        EXPECT(!memcmp(out.map + second + y * width, expected + red_layout.offset + y * red_layout.rowPitch, width),
            "differently pitched alias reflects image writes");
    EXPECT(!memcmp(out.map + raw, expected, bytes), "image writes visible through buffer with padding intact");
    if(!failure[0]) printf("VKTEST linear alias verify buffer=1 images=2 rowPitch=%llu,%llu bytes=%llu\n",
        (unsigned long long)color_layout.rowPitch, (unsigned long long)red_layout.rowPitch, (unsigned long long)bytes);
    else
    {
        printf("VKTEST linear alias mismatch rowPitch=%llu,%llu: %s\n",
            (unsigned long long)color_layout.rowPitch, (unsigned long long)red_layout.rowPitch, failure);
        for(unsigned i = 0; i < bytes; i++) if(out.map[raw + i] != expected[i])
        {
            printf("VKTEST linear alias first raw mismatch offset=%u observed=%u expected=%u\n", i, out.map[raw + i], expected[i]);
            break;
        }
    }
    buffer_free(&out);
    buffer_free(&upload);
    vkDestroyBuffer(device, buffer_alias, 0);
    vkDestroyImage(device, red, 0);
    vkDestroyImage(device, rgba, 0);
    vkFreeMemory(device, memory, 0);
    return !!failure[0];
}

static int test_linear_memory_alias(void)
{
    return linear_memory_alias(VK_FORMAT_R8G8B8A8_UNORM);
}

static int test_linear_uint_alias(void)
{
    return linear_memory_alias(VK_FORMAT_R8G8B8A8_UINT);
}

static int test_linear_subresource_alias(void)
{
    enum { width = 65, height = 8, layers = 4, raw = 2048 };
    VkImageCreateInfo create = { .sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO, .flags = VK_IMAGE_CREATE_ALIAS_BIT,
        .imageType = VK_IMAGE_TYPE_2D, .format = VK_FORMAT_R8G8B8A8_UNORM, .extent = { width, 4, 1 }, .mipLevels = 2,
        .arrayLayers = 2, .samples = VK_SAMPLE_COUNT_1_BIT, .tiling = VK_IMAGE_TILING_LINEAR,
        .usage = VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT };
    VkImage color, red;
    CHECK(vkCreateImage(device, &create, 0, &color));
    create.format = VK_FORMAT_R8_UNORM;
    create.extent.height = height;
    create.arrayLayers = layers;
    CHECK(vkCreateImage(device, &create, 0, &red));
    const VkImageSubresource selected = { VK_IMAGE_ASPECT_COLOR_BIT, 1, 1 };
    VkSubresourceLayout color_layout, red_layout[layers], red_mips[2];
    vkGetImageSubresourceLayout(device, color, &selected, &color_layout);
    for(unsigned i = 0; i < layers; i++) {
        const VkImageSubresource s = { VK_IMAGE_ASPECT_COLOR_BIT, 0, i };
        vkGetImageSubresourceLayout(device, red, &s, &red_layout[i]);
    }
    for(unsigned i = 0; i < 2; i++) {
        const VkImageSubresource s = { VK_IMAGE_ASPECT_COLOR_BIT, 1, i + 1 };
        vkGetImageSubresourceLayout(device, red, &s, &red_mips[i]);
    }
    VkMemoryRequirements color_req, red_req, buffer_req;
    vkGetImageMemoryRequirements(device, color, &color_req);
    vkGetImageMemoryRequirements(device, red, &red_req);
    const VkDeviceSize bytes = (color_req.size > red_req.size ? color_req.size : red_req.size) & ~(VkDeviceSize)3;
    uint8_t expected[65536];
    EXPECT(bytes <= sizeof expected && color_layout.offset > 0 && red_layout[1].offset != red_layout[2].offset &&
        red_mips[0].offset != red_mips[1].offset, "linear subresources need distinct offsets");
    if(failure[0]) return 1;
    const VkBufferCreateInfo buffer_info = { .sType = VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO, .size = bytes,
        .usage = VK_BUFFER_USAGE_TRANSFER_SRC_BIT | VK_BUFFER_USAGE_TRANSFER_DST_BIT };
    VkBuffer alias;
    CHECK(vkCreateBuffer(device, &buffer_info, 0, &alias));
    vkGetBufferMemoryRequirements(device, alias, &buffer_req);
    const VkDeviceSize image_size = color_req.size > red_req.size ? color_req.size : red_req.size;
    const VkMemoryAllocateInfo info = { .sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO,
        .allocationSize = image_size > buffer_req.size ? image_size : buffer_req.size,
        .memoryTypeIndex = memory_type(color_req.memoryTypeBits & red_req.memoryTypeBits & buffer_req.memoryTypeBits,
            VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT) };
    VkDeviceMemory memory;
    CHECK(vkAllocateMemory(device, &info, 0, &memory));
    CHECK(vkBindBufferMemory(device, alias, memory, 0));
    CHECK(vkBindImageMemory(device, color, memory, 0));
    CHECK(vkBindImageMemory(device, red, memory, 0));
    Buffer upload = buffer(bytes, 1), out = buffer(raw + bytes, 1);
    for(unsigned i = 0; i < bytes; i++) upload.map[i] = 19 + 13 * i;
    memcpy(expected, upload.map, bytes);

    VkCommandBuffer cb = begin();
    layout(cb, color, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    layout(cb, red, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    const VkBufferCopy to_alias = { .size = bytes };
    vkCmdCopyBuffer(cb, upload.buffer, alias, 1, &to_alias);
    barrier(cb);
    const VkImageSubresourceRange clear_range = { VK_IMAGE_ASPECT_COLOR_BIT, 1, 1, 1, 1 };
    const VkClearColorValue green = { .float32 = { 0, 1, 0, 1 } };
    vkCmdClearColorImage(cb, color, VK_IMAGE_LAYOUT_GENERAL, &green, 1, &clear_range);
    barrier(cb);
    const VkBufferImageCopy update = { .bufferOffset = 4, .bufferRowLength = 5, .bufferImageHeight = 3,
        .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 1, 1, 2 }, .imageOffset = { 7, 1, 0 }, .imageExtent = { 3, 2, 1 } };
    vkCmdCopyBufferToImage(cb, upload.buffer, red, VK_IMAGE_LAYOUT_GENERAL, 1, &update);
    barrier(cb);
    const VkImageCopy move = { .srcSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 1, 1, 1 }, .srcOffset = { 7, 1, 0 },
        .dstSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 1, 2, 1 }, .dstOffset = { 9, 0, 0 }, .extent = { 3, 2, 1 } };
    vkCmdCopyImage(cb, red, VK_IMAGE_LAYOUT_GENERAL, red, VK_IMAGE_LAYOUT_GENERAL, 1, &move);
    barrier(cb);
    const VkBufferImageCopy read = { .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, layers - 1 }, .imageExtent = { width, height, 1 } };
    vkCmdCopyImageToBuffer(cb, red, VK_IMAGE_LAYOUT_GENERAL, out.buffer, 1, &read);
    const VkBufferCopy read_raw = { .dstOffset = raw, .size = bytes };
    vkCmdCopyBuffer(cb, alias, out.buffer, 1, &read_raw);
    CHECK(run(cb));

    for(unsigned y = 0; y < 2; y++) for(unsigned x = 0; x < 4 * (width >> 1); x++)
        expected[color_layout.offset + y * color_layout.rowPitch + x] = x & 1 ? 255 : 0;
    for(unsigned i = 0; i < 2; i++) for(unsigned y = 0; y < 2; y++)
        memcpy(expected + red_mips[i].offset + (y + 1) * red_mips[i].rowPitch + 7, upload.map + 4 + i * 15 + y * 5, 3);
    for(unsigned y = 0; y < 2; y++)
        memcpy(expected + red_mips[1].offset + y * red_mips[1].rowPitch + 9, upload.map + 4 + y * 5, 3);
    unsigned visible = 0;
    for(unsigned i = 1; i < layers; i++) for(unsigned y = 0; y < height; y++) {
        const VkDeviceSize offset = red_layout[i].offset + y * red_layout[i].rowPitch;
        visible += memcmp(expected + offset, upload.map + offset, width) != 0;
        EXPECT(!memcmp(out.map + ((i - 1) * height + y) * width, expected + offset, width), "layered alias image readback differs");
    }
    EXPECT(visible > 0, "the cleared mip must overlap an image with a different layout");
    EXPECT(!memcmp(out.map + raw, expected, bytes), "layered alias allocation or padding differs");
    if(!failure[0]) printf("VKTEST linear subresource alias ok layers=3 mips=2 visibleRows=%u bytes=%llu\n", visible, (unsigned long long)bytes);
    buffer_free(&out);
    buffer_free(&upload);
    vkDestroyBuffer(device, alias, 0);
    vkDestroyImage(device, red, 0);
    vkDestroyImage(device, color, 0);
    vkFreeMemory(device, memory, 0);
    return !!failure[0];
}

/** a region of mip 1 */
static int test_image_mip_region(void)
{
    Buffer src = buffer(16 * 16 * 4, 1), dst = buffer(16 * 16 * 4, 1);
    for(int i = 0; i < 16 * 16 * 4; i++) src.map[i] = (uint8_t)(255 - i);
    memset(dst.map, 0, dst.size);
    Image img = image(VK_FORMAT_R8G8B8A8_UINT, 32, 32, 3, VK_SAMPLE_COUNT_1_BIT,
        VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT);
    VkCommandBuffer cb = begin();
    layout(cb, img.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    VkBufferImageCopy in = { .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 1, 0, 1 }, .imageOffset = { 4, 2, 0 }, .imageExtent = { 8, 6, 1 } };
    vkCmdCopyBufferToImage(cb, src.buffer, img.image, VK_IMAGE_LAYOUT_GENERAL, 1, &in);
    barrier(cb);
    VkBufferImageCopy out = { .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 1, 0, 1 }, .imageOffset = { 4, 2, 0 }, .imageExtent = { 8, 6, 1 } };
    vkCmdCopyImageToBuffer(cb, img.image, VK_IMAGE_LAYOUT_GENERAL, dst.buffer, 1, &out);
    CHECK(run(cb));
    EXPECT(!memcmp(dst.map, src.map, 8 * 6 * 4), "the region of mip 1 differs");
    image_free(&img); buffer_free(&src); buffer_free(&dst);
    return 0;
}

static int test_large_array_layers(void)
{
    const VkFormat format = VK_FORMAT_R8G8B8A8_UINT;
    const VkImageUsageFlags usage = VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT | VK_IMAGE_USAGE_SAMPLED_BIT;
    const uint32_t layers = 2048;
    VkPhysicalDeviceProperties device_properties;
    vkGetPhysicalDeviceProperties(physical, &device_properties);
    EXPECT(device_properties.limits.maxImageArrayLayers >= layers, "device array layer limit is below 2048");
    VkImageFormatProperties format_properties;
    CHECK(vkGetPhysicalDeviceImageFormatProperties(physical, format, VK_IMAGE_TYPE_2D, VK_IMAGE_TILING_OPTIMAL, usage, 0, &format_properties));
    EXPECT(format_properties.maxArrayLayers >= layers, "format array layer limit is below 2048");

    Image img = {0};
    VkImageCreateInfo create = { .sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO, .imageType = VK_IMAGE_TYPE_2D, .format = format,
        .extent = { 1, 1, 1 }, .mipLevels = 1, .arrayLayers = layers, .samples = VK_SAMPLE_COUNT_1_BIT,
        .tiling = VK_IMAGE_TILING_OPTIMAL, .usage = usage };
    CHECK(vkCreateImage(device, &create, 0, &img.image));
    VkMemoryRequirements requirement;
    vkGetImageMemoryRequirements(device, img.image, &requirement);
    VkMemoryAllocateInfo allocation = { .sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, .allocationSize = requirement.size,
        .memoryTypeIndex = memory_type(requirement.memoryTypeBits, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT) };
    CHECK(vkAllocateMemory(device, &allocation, 0, &img.memory));
    CHECK(vkBindImageMemory(device, img.image, img.memory, 0));
    VkImageView view;
    VkImageViewCreateInfo view_info = { .sType = VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO, .image = img.image,
        .viewType = VK_IMAGE_VIEW_TYPE_2D_ARRAY, .format = format,
        .subresourceRange = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, layers } };
    CHECK(vkCreateImageView(device, &view_info, 0, &view));

    const uint32_t tested[] = { 0, 255, 256, 1023, 1024, 2047 };
    VkBufferImageCopy copies[sizeof(tested) / sizeof(tested[0])];
    const uint32_t count = sizeof(copies) / sizeof(copies[0]);
    Buffer src = buffer(count * 4, 1), dst = buffer(count * 4, 1);
    for(uint32_t i = 0; i < count; i++)
    {
        const uint32_t texel = 0xabc00000 ^ tested[i];
        memcpy(src.map + i * 4, &texel, 4);
        copies[i] = (VkBufferImageCopy){ .bufferOffset = i * 4,
            .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, tested[i], 1 }, .imageExtent = { 1, 1, 1 } };
    }
    memset(dst.map, 0, dst.size);
    VkCommandBuffer cb = begin();
    layout(cb, img.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL);
    vkCmdCopyBufferToImage(cb, src.buffer, img.image, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, count, copies);
    layout(cb, img.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL);
    vkCmdCopyImageToBuffer(cb, img.image, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, dst.buffer, count, copies);
    CHECK(run(cb));
    const int bad = memcmp(src.map, dst.map, count * 4);
    vkDestroyImageView(device, view, 0);
    image_free(&img);
    buffer_free(&src);
    buffer_free(&dst);
    EXPECT(!bad, "image array layer bytes differ");
    return 0;
}

static int read_color(Image *img, uint32_t mip, Buffer *out)
{
    VkCommandBuffer cb = begin();
    layout(cb, img->image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_GENERAL, VK_IMAGE_LAYOUT_GENERAL);
    VkBufferImageCopy copy = { .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, mip, 0, 1 },
        .imageExtent = { img->width >> mip, img->height >> mip, 1 } };
    vkCmdCopyImageToBuffer(cb, img->image, VK_IMAGE_LAYOUT_GENERAL, out->buffer, 1, &copy);
    return run(cb);
}

static int test_clear_color(void)
{
    Buffer out = buffer(16 * 16 * 16, 1);
    VkImageSubresourceRange all = { VK_IMAGE_ASPECT_COLOR_BIT, 0, VK_REMAINING_MIP_LEVELS, 0, 1 };
    // UNORM: (0.25, 0.5, 0.75, 1)
    Image unorm = image(VK_FORMAT_R8G8B8A8_UNORM, 16, 16, 2, VK_SAMPLE_COUNT_1_BIT, VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT);
    VkCommandBuffer cb = begin();
    layout(cb, unorm.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    VkClearColorValue c1 = { .float32 = { 0.25f, 0.5f, 0.75f, 1.0f } };
    vkCmdClearColorImage(cb, unorm.image, VK_IMAGE_LAYOUT_GENERAL, &c1, 1, &all);
    CHECK(run(cb));
    CHECK(read_color(&unorm, 1, &out));
    EXPECT(near(out.map[0], 64, 1) && near(out.map[1], 128, 1) && near(out.map[2], 191, 1) && out.map[3] == 255 &&
        !memcmp(out.map, out.map + 4 * 63, 4), "R8G8B8A8_UNORM's mip 1");
    // UINT, exact
    Image uint = image(VK_FORMAT_R32G32B32A32_UINT, 8, 8, 1, VK_SAMPLE_COUNT_1_BIT, VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT);
    cb = begin();
    layout(cb, uint.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    VkClearColorValue c2 = { .uint32 = { 1, 2, 0x80000000u, 0xFFFFFFFFu } };
    vkCmdClearColorImage(cb, uint.image, VK_IMAGE_LAYOUT_GENERAL, &c2, 1, &all);
    CHECK(run(cb));
    CHECK(read_color(&uint, 0, &out));
    uint32_t *u = (uint32_t *)out.map;
    EXPECT(u[0] == 1 && u[1] == 2 && u[2] == 0x80000000u && u[3] == 0xFFFFFFFFu && u[255] == 0xFFFFFFFFu, "R32G32B32A32_UINT");
    // half floats
    Image half = image(VK_FORMAT_R16G16B16A16_SFLOAT, 8, 8, 1, VK_SAMPLE_COUNT_1_BIT, VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT);
    cb = begin();
    layout(cb, half.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    VkClearColorValue c3 = { .float32 = { 0.5f, -2.0f, 0.0f, 1.0f } };
    vkCmdClearColorImage(cb, half.image, VK_IMAGE_LAYOUT_GENERAL, &c3, 1, &all);
    CHECK(run(cb));
    CHECK(read_color(&half, 0, &out));
    uint16_t *h = (uint16_t *)out.map;
    EXPECT(h[0] == 0x3800 && h[1] == 0xC000 && h[2] == 0 && h[3] == 0x3C00, "R16G16B16A16_SFLOAT");
    image_free(&unorm); image_free(&uint); image_free(&half); buffer_free(&out);
    return 0;
}

static int test_clear_depth(void)
{
    Buffer out = buffer(16 * 16 * 4, 1);
    Image d32 = image(VK_FORMAT_D32_SFLOAT, 16, 16, 1, VK_SAMPLE_COUNT_1_BIT, VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT);
    Image d16 = image(VK_FORMAT_D16_UNORM, 16, 16, 1, VK_SAMPLE_COUNT_1_BIT, VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT);
    VkImageSubresourceRange depth = { VK_IMAGE_ASPECT_DEPTH_BIT, 0, 1, 0, 1 };
    VkClearDepthStencilValue v = { 0.375f, 0 };
    VkCommandBuffer cb = begin();
    layout(cb, d32.image, VK_IMAGE_ASPECT_DEPTH_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    layout(cb, d16.image, VK_IMAGE_ASPECT_DEPTH_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    vkCmdClearDepthStencilImage(cb, d32.image, VK_IMAGE_LAYOUT_GENERAL, &v, 1, &depth);
    v.depth = 0.5f;
    vkCmdClearDepthStencilImage(cb, d16.image, VK_IMAGE_LAYOUT_GENERAL, &v, 1, &depth);
    barrier(cb);
    VkBufferImageCopy copy = { .imageSubresource = { VK_IMAGE_ASPECT_DEPTH_BIT, 0, 0, 1 }, .imageExtent = { 16, 16, 1 } };
    vkCmdCopyImageToBuffer(cb, d32.image, VK_IMAGE_LAYOUT_GENERAL, out.buffer, 1, &copy);
    CHECK(run(cb));
    float *f = (float *)out.map;
    EXPECT(f[0] == 0.375f && f[255] == 0.375f, "D32_SFLOAT");
    cb = begin();
    vkCmdCopyImageToBuffer(cb, d16.image, VK_IMAGE_LAYOUT_GENERAL, out.buffer, 1, &copy);
    CHECK(run(cb));
    uint16_t *s = (uint16_t *)out.map;
    EXPECT(near(s[0], 32768, 1), "D16_UNORM");
    image_free(&d32); image_free(&d16); buffer_free(&out);
    return 0;
}

static int test_copy_image(void)
{
    Buffer src = buffer(32 * 32 * 4, 1), out = buffer(32 * 32 * 4, 1);
    for(int i = 0; i < 32 * 32 * 4; i++) src.map[i] = (uint8_t)(i ^ i >> 8);
    Image a = image(VK_FORMAT_R8G8B8A8_UNORM, 32, 32, 1, VK_SAMPLE_COUNT_1_BIT, VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT);
    Image b = image(VK_FORMAT_R8G8B8A8_UNORM, 32, 32, 1, VK_SAMPLE_COUNT_1_BIT, VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT);
    VkCommandBuffer cb = begin();
    layout(cb, a.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    layout(cb, b.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    VkBufferImageCopy in = { .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .imageExtent = { 32, 32, 1 } };
    vkCmdCopyBufferToImage(cb, src.buffer, a.image, VK_IMAGE_LAYOUT_GENERAL, 1, &in);
    VkClearColorValue zero = { 0 };
    VkImageSubresourceRange range = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1 };
    vkCmdClearColorImage(cb, b.image, VK_IMAGE_LAYOUT_GENERAL, &zero, 1, &range);
    barrier(cb);
    VkImageCopy region = { .srcSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .srcOffset = { 8, 4, 0 },
        .dstSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .dstOffset = { 1, 2, 0 }, .extent = { 16, 8, 1 } };
    vkCmdCopyImage(cb, a.image, VK_IMAGE_LAYOUT_GENERAL, b.image, VK_IMAGE_LAYOUT_GENERAL, 1, &region);
    CHECK(run(cb));
    CHECK(read_color(&b, 0, &out));
    int bad = 0;
    for(int y = 0; y < 32; y++) for(int x = 0; x < 32; x++)
    {
        const uint8_t *got = out.map + (y * 32 + x) * 4;
        int inside = x >= 1 && x < 17 && y >= 2 && y < 10;
        const uint8_t *want = src.map + ((y - 2 + 4) * 32 + x - 1 + 8) * 4;
        bad += inside ? memcmp(got, want, 4) != 0 : got[0] | got[1] | got[2] | got[3];
    }
    EXPECT(!bad, "the copied region (or what is around it) differs");
    image_free(&a); image_free(&b); buffer_free(&src); buffer_free(&out);
    return 0;
}

static int test_storage_blit(void)
{
    const VkImageUsageFlags usage = VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT | VK_IMAGE_USAGE_STORAGE_BIT;
    const VkImageLayout general = VK_IMAGE_LAYOUT_GENERAL;
    const VkImageSubresourceLayers layer = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 };
    Image rg = image(VK_FORMAT_R8G8_UNORM, 4, 1, 1, VK_SAMPLE_COUNT_1_BIT, usage);
    Image half = image(VK_FORMAT_R16G16_SFLOAT, 4, 1, 1, VK_SAMPLE_COUNT_1_BIT, usage);
    Buffer src = buffer(24, 1), out = buffer(24, 1);
    const uint8_t ramp[] = { 0, 0, 0, 255, 255, 0, 255, 255 };
    const uint16_t original[] = { 0x3400, 0xbc00, 0x3400, 0xbc00, 0x3400, 0xbc00, 0x3400, 0xbc00 };

    memcpy(src.map, ramp, sizeof ramp);
    memcpy(src.map + 8, original, sizeof original);
    VkCommandBuffer cb = begin();
    layout(cb, rg.image, layer.aspectMask, VK_IMAGE_LAYOUT_UNDEFINED, general);
    layout(cb, half.image, layer.aspectMask, VK_IMAGE_LAYOUT_UNDEFINED, general);
    VkBufferImageCopy copy = { .imageSubresource = layer, .imageExtent = { 4, 1, 1 } };
    vkCmdCopyBufferToImage(cb, src.buffer, rg.image, general, 1, &copy);
    copy.bufferOffset = 8;
    vkCmdCopyBufferToImage(cb, src.buffer, half.image, general, 1, &copy);
    barrier(cb);
    VkImageBlit blit = { .srcSubresource = layer, .srcOffsets = { { 0, 0, 0 }, { 4, 1, 1 } },
        .dstSubresource = layer, .dstOffsets = { { 1, 0, 0 }, { 3, 1, 1 } } };
    vkCmdBlitImage(cb, rg.image, general, half.image, general, 1, &blit, VK_FILTER_LINEAR);
    barrier(cb);
    vkCmdCopyImageToBuffer(cb, half.image, general, out.buffer, 1, &copy);
    blit.srcOffsets[0].x = 1;
    blit.srcOffsets[1].x = 3;
    vkCmdBlitImage(cb, half.image, general, rg.image, general, 1, &blit, VK_FILTER_NEAREST);
    barrier(cb);
    copy.bufferOffset = 0;
    vkCmdCopyImageToBuffer(cb, rg.image, general, out.buffer, 1, &copy);
    barrier(cb);
    CHECK(run(cb));
    const uint16_t *result = (const uint16_t *)(out.map + 8);
    printf("VKTEST storage-blit half %04x,%04x %04x,%04x normalized %u,%u %u,%u\n",
        result[2], result[3], result[4], result[5], out.map[2], out.map[3], out.map[4], out.map[5]);
    EXPECT(!memcmp(result, original, 4) && !memcmp(result + 6, original + 6, 4), "untouched half-float margins");
    // Half precision encodings of the midpoint rounded to R8 (127/255 and 128/255).
    EXPECT(result[2] == 0 && result[4] == 0x3c00 && result[3] >= 0x37f8 && result[3] <= 0x3804 &&
        result[5] >= 0x37f8 && result[5] <= 0x3804, "filtered normalized channels converted to half float");
    EXPECT(out.map[0] == 0 && out.map[1] == 0 && out.map[2] == 0 && near(out.map[3], 128, 1) &&
        out.map[4] == 255 && near(out.map[5], 128, 1) && out.map[6] == 255 && out.map[7] == 255,
        "half-float to normalized storage blit and untouched margins");
    image_free(&half); image_free(&rg); buffer_free(&out); buffer_free(&src);
    return !!failure[0];
}

/** 4x4 -> 2x2, linear: each texel the average of 4 */
static int test_blit(void)
{
    Buffer src = buffer(4 * 4 * 4, 1), out = buffer(2 * 2 * 4, 1);
    for(int i = 0; i < 16; i++) { src.map[i * 4] = (uint8_t)(i * 16); src.map[i * 4 + 1] = 100; src.map[i * 4 + 2] = (uint8_t)(i & 1 ? 200 : 0); src.map[i * 4 + 3] = 255; }
    Image a = image(VK_FORMAT_R8G8B8A8_UNORM, 4, 4, 1, VK_SAMPLE_COUNT_1_BIT, VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT);
    Image b = image(VK_FORMAT_R8G8B8A8_UNORM, 2, 2, 1, VK_SAMPLE_COUNT_1_BIT, VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT);
    VkCommandBuffer cb = begin();
    layout(cb, a.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    layout(cb, b.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    VkBufferImageCopy in = { .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .imageExtent = { 4, 4, 1 } };
    vkCmdCopyBufferToImage(cb, src.buffer, a.image, VK_IMAGE_LAYOUT_GENERAL, 1, &in);
    barrier(cb);
    VkImageBlit blit = { .srcSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .srcOffsets = { { 0, 0, 0 }, { 4, 4, 1 } },
        .dstSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .dstOffsets = { { 0, 0, 0 }, { 2, 2, 1 } } };
    vkCmdBlitImage(cb, a.image, VK_IMAGE_LAYOUT_GENERAL, b.image, VK_IMAGE_LAYOUT_GENERAL, 1, &blit, VK_FILTER_LINEAR);
    CHECK(run(cb));
    CHECK(read_color(&b, 0, &out));
    // texel (0, 0) averages source texels 0, 1, 4, 5: red (0 + 16 + 64 + 80) / 4 = 40, blue (0 + 200 + 0 + 200) / 4 = 100
    EXPECT(near(out.map[0], 40, 2) && out.map[1] == 100 && near(out.map[2], 100, 2) && out.map[3] == 255, "the linear blit's average");
    image_free(&a); image_free(&b); buffer_free(&src); buffer_free(&out);
    return 0;
}

static int test_resolve(void)
{
    Buffer out = buffer(8 * 8 * 4, 1);
    Image ms = image(VK_FORMAT_R8G8B8A8_UNORM, 8, 8, 1, VK_SAMPLE_COUNT_4_BIT, VK_IMAGE_USAGE_TRANSFER_DST_BIT | VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT);
    Image one = image(VK_FORMAT_R8G8B8A8_UNORM, 8, 8, 1, VK_SAMPLE_COUNT_1_BIT, VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT);
    VkCommandBuffer cb = begin();
    layout(cb, ms.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    layout(cb, one.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    VkClearColorValue c = { .float32 = { 0, 1, 0.5f, 1 } };
    VkImageSubresourceRange range = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1 };
    vkCmdClearColorImage(cb, ms.image, VK_IMAGE_LAYOUT_GENERAL, &c, 1, &range);
    barrier(cb);
    VkImageResolve resolve = { .srcSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .dstSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 },
        .extent = { 8, 8, 1 } };
    vkCmdResolveImage(cb, ms.image, VK_IMAGE_LAYOUT_GENERAL, one.image, VK_IMAGE_LAYOUT_GENERAL, 1, &resolve);
    CHECK(run(cb));
    CHECK(read_color(&one, 0, &out));
    EXPECT(out.map[0] == 0 && out.map[1] == 255 && near(out.map[2], 128, 1) && out.map[3] == 255, "the resolved color");
    image_free(&ms); image_free(&one); buffer_free(&out);
    return 0;
}

static int test_fence(void)
{
    VkFence fence;
    VkFenceCreateInfo info = { .sType = VK_STRUCTURE_TYPE_FENCE_CREATE_INFO, .flags = VK_FENCE_CREATE_SIGNALED_BIT };
    CHECK(vkCreateFence(device, &info, 0, &fence));
    EXPECT(vkGetFenceStatus(device, fence) == VK_SUCCESS, "created signaled");
    vkResetFences(device, 1, &fence);
    EXPECT(vkGetFenceStatus(device, fence) == VK_NOT_READY, "reset: not ready");
    EXPECT(vkWaitForFences(device, 1, &fence, VK_TRUE, 0) == VK_TIMEOUT, "a wait of 0 on an unsignaled fence times out");
    EXPECT(vkWaitForFences(device, 1, &fence, VK_TRUE, 1000 * 1000) == VK_TIMEOUT, "a wait of 1 ms times out");
    Buffer b = buffer(256, 1);
    VkCommandBuffer cb = begin();
    vkCmdFillBuffer(cb, b.buffer, 0, 256, 0xCAFEF00D);
    vkEndCommandBuffer(cb);
    VkSubmitInfo submit = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cb };
    CHECK(vkQueueSubmit(queue, 1, &submit, fence));
    CHECK(vkWaitForFences(device, 1, &fence, VK_TRUE, 30ull * 1000 * 1000 * 1000));
    EXPECT(vkGetFenceStatus(device, fence) == VK_SUCCESS, "signaled by the submission");
    EXPECT(((uint32_t *)b.map)[63] == 0xCAFEF00D, "the submission's work is done when its fence is");
    vkFreeCommandBuffers(device, pool, 1, &cb);
    vkDestroyFence(device, fence, 0);
    buffer_free(&b);
    return 0;
}

/** a submission waits for a timeline value the host signals, and signals the next */
static int test_timeline(void)
{
    if(!timeline_semaphores) { EXPECT(0, "VK_KHR_timeline_semaphore is not there"); return 0; }
    const uint64_t initial = 0x0020000000000011ull;
    VkSemaphoreTypeCreateInfo type = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_TYPE_CREATE_INFO, .semaphoreType = VK_SEMAPHORE_TYPE_TIMELINE,
        .initialValue = initial };
    VkSemaphoreCreateInfo info = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO, .pNext = &type };
    VkSemaphore timeline;
    CHECK(vkCreateSemaphore(device, &info, 0, &timeline));
    Buffer b = buffer(256, 1);
    memset(b.map, 0, 256);
    VkCommandBuffer cb = begin();
    vkCmdFillBuffer(cb, b.buffer, 0, 256, 0x12345678);
    vkEndCommandBuffer(cb);
    uint64_t wait = initial + 1, signal = initial + 2;
    VkTimelineSemaphoreSubmitInfo values = { .sType = VK_STRUCTURE_TYPE_TIMELINE_SEMAPHORE_SUBMIT_INFO,
        .waitSemaphoreValueCount = 1, .pWaitSemaphoreValues = &wait, .signalSemaphoreValueCount = 1, .pSignalSemaphoreValues = &signal };
    VkPipelineStageFlags stage = VK_PIPELINE_STAGE_TRANSFER_BIT;
    VkSubmitInfo submit = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .pNext = &values, .waitSemaphoreCount = 1, .pWaitSemaphores = &timeline,
        .pWaitDstStageMask = &stage, .commandBufferCount = 1, .pCommandBuffers = &cb, .signalSemaphoreCount = 1, .pSignalSemaphores = &timeline };
    const int core = requested_api >= VK_API_VERSION_1_2;
    PFN_vkGetSemaphoreCounterValue get = (PFN_vkGetSemaphoreCounterValue)vkGetDeviceProcAddr(device, core ? "vkGetSemaphoreCounterValue" : "vkGetSemaphoreCounterValueKHR");
    PFN_vkSignalSemaphore host_signal = (PFN_vkSignalSemaphore)vkGetDeviceProcAddr(device, core ? "vkSignalSemaphore" : "vkSignalSemaphoreKHR");
    PFN_vkWaitSemaphores host_wait = (PFN_vkWaitSemaphores)vkGetDeviceProcAddr(device, core ? "vkWaitSemaphores" : "vkWaitSemaphoresKHR");
    if(!get || !host_signal || !host_wait) { EXPECT(0, "no timeline semaphore functions"); return 0; }
    CHECK(vkQueueSubmit(queue, 1, &submit, VK_NULL_HANDLE));
    uint64_t value = 99;
    CHECK(get(device, timeline, &value));
    EXPECT(value == initial, "nothing signaled yet and initial timeline value is exact");
    VkSemaphoreWaitInfo wait_info = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_WAIT_INFO, .semaphoreCount = 1, .pSemaphores = &timeline, .pValues = &signal };
    EXPECT(host_wait(device, &wait_info, 1000 * 1000) == VK_TIMEOUT, "the submission waits for the host");
    EXPECT(((uint32_t *)b.map)[0] == 0, "and its work is not done");
    VkSemaphoreSignalInfo signal_info = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_SIGNAL_INFO, .semaphore = timeline, .value = wait };
    CHECK(host_signal(device, &signal_info));
    CHECK(host_wait(device, &wait_info, 30ull * 1000 * 1000 * 1000));
    CHECK(get(device, timeline, &value));
    EXPECT(value == signal, "the submission's signal value is exact");
    EXPECT(((uint32_t *)b.map)[63] == 0x12345678, "after the host's signal, the work is done");
    vkFreeCommandBuffers(device, pool, 1, &cb);
    vkDestroySemaphore(device, timeline, 0);
    buffer_free(&b);
    return 0;
}

/** two submissions in order through a binary semaphore; vkQueueWaitIdle */
static int test_semaphores(void)
{
    VkSemaphoreCreateInfo info = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO };
    VkSemaphore semaphore;
    CHECK(vkCreateSemaphore(device, &info, 0, &semaphore));
    Buffer a = buffer(256, 1), b = buffer(256, 1);
    memset(b.map, 0, 256);
    VkCommandBuffer first = begin();
    vkCmdFillBuffer(first, a.buffer, 0, 256, 0x0BADBEEF);
    vkEndCommandBuffer(first);
    VkCommandBuffer second = begin();
    VkBufferCopy copy = { 0, 0, 256 };
    vkCmdCopyBuffer(second, a.buffer, b.buffer, 1, &copy);
    vkEndCommandBuffer(second);
    VkPipelineStageFlags stage = VK_PIPELINE_STAGE_TRANSFER_BIT;
    VkSubmitInfo submits[2] = {
        { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &first, .signalSemaphoreCount = 1, .pSignalSemaphores = &semaphore },
        { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .waitSemaphoreCount = 1, .pWaitSemaphores = &semaphore, .pWaitDstStageMask = &stage,
          .commandBufferCount = 1, .pCommandBuffers = &second },
    };
    CHECK(vkQueueSubmit(queue, 1, &submits[0], VK_NULL_HANDLE));
    CHECK(vkQueueSubmit(queue, 1, &submits[1], VK_NULL_HANDLE));
    CHECK(vkQueueWaitIdle(queue));
    EXPECT(((uint32_t *)b.map)[0] == 0x0BADBEEF && ((uint32_t *)b.map)[63] == 0x0BADBEEF, "the second saw the first's work");
    VkCommandBuffer cbs[2] = { first, second };
    vkFreeCommandBuffers(device, pool, 2, cbs);
    vkDestroySemaphore(device, semaphore, 0);
    buffer_free(&a); buffer_free(&b);
    return 0;
}

static int test_events(void)
{
    VkEventCreateInfo info = { .sType = VK_STRUCTURE_TYPE_EVENT_CREATE_INFO };
    VkEvent event;
    CHECK(vkCreateEvent(device, &info, 0, &event));
    EXPECT(vkGetEventStatus(device, event) == VK_EVENT_RESET, "created reset");
    vkSetEvent(device, event);
    EXPECT(vkGetEventStatus(device, event) == VK_EVENT_SET, "set by the host");
    vkResetEvent(device, event);
    VkCommandBuffer cb = begin();
    vkCmdSetEvent(cb, event, VK_PIPELINE_STAGE_ALL_COMMANDS_BIT);
    CHECK(run(cb));
    EXPECT(vkGetEventStatus(device, event) == VK_EVENT_SET, "set by a command buffer");
    vkDestroyEvent(device, event, 0);
    return 0;
}

/** memory the GPU writes, mapped again later: the GPU's bytes */
static int test_remap(void)
{
    Buffer b = buffer(8192, 1);
    vkUnmapMemory(device, b.memory);
    b.map = 0;
    VkCommandBuffer cb = begin();
    vkCmdFillBuffer(cb, b.buffer, 4096, 4096, 0x55AA55AA);
    CHECK(run(cb));
    uint32_t *w;
    CHECK(vkMapMemory(device, b.memory, 0, VK_WHOLE_SIZE, 0, (void **)&w));
    EXPECT(w[1024] == 0x55AA55AA && w[2047] == 0x55AA55AA, "the GPU's writes, in a later mapping");
    w[0] = 0x600DF00D;
    vkUnmapMemory(device, b.memory);
    Buffer out = buffer(256, 1);
    cb = begin();
    VkBufferCopy copy = { 0, 0, 4 };
    vkCmdCopyBuffer(cb, b.buffer, out.buffer, 1, &copy);
    CHECK(run(cb));
    EXPECT(((uint32_t *)out.map)[0] == 0x600DF00D, "the guest's write before an unmap reaches the GPU");
    vkDestroyBuffer(device, b.buffer, 0);
    vkFreeMemory(device, b.memory, 0);
    buffer_free(&out);
    return 0;
}


// ---------------------------------------------------------------------------
// Drawing: 64x64 targets, read back as RGBA8

#define SIZE 64

static VkShaderModule shader(const uint32_t *code, size_t size)
{
    VkShaderModuleCreateInfo info = { .sType = VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO, .codeSize = size, .pCode = code };
    VkShaderModule module = VK_NULL_HANDLE;
    vkCreateShaderModule(device, &info, 0, &module);
    return module;
}

typedef struct {
    VkRenderPass pass;
    VkFramebuffer framebuffer;
    Image color, resolve, depth, extra_color;
    VkImageView views[4];
    int has_depth, samples;
} Target;

static VkImageView view_of(Image *img, VkImageAspectFlags aspect)
{
    VkImageViewCreateInfo info = { .sType = VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO, .image = img->image, .viewType = VK_IMAGE_VIEW_TYPE_2D,
        .format = img->format, .subresourceRange = { aspect, 0, 1, 0, 1 } };
    VkImageView view = VK_NULL_HANDLE;
    vkCreateImageView(device, &info, 0, &view);
    return view;
}

/** a render pass of a color attachment (cleared), maybe a depth one (cleared to 1), maybe 4x with a resolve */
static Target make_target(int depth, int samples, VkFormat extra_color)
{
    Target t = { .has_depth = depth, .samples = samples };
    VkSampleCountFlagBits count = samples > 1 ? VK_SAMPLE_COUNT_4_BIT : VK_SAMPLE_COUNT_1_BIT;
    t.color = image(VK_FORMAT_R8G8B8A8_UNORM, SIZE, SIZE, 1, count, VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT);
    VkAttachmentDescription attachments[4] = {
        { .format = VK_FORMAT_R8G8B8A8_UNORM, .samples = count, .loadOp = VK_ATTACHMENT_LOAD_OP_CLEAR, .storeOp = VK_ATTACHMENT_STORE_OP_STORE,
          .stencilLoadOp = VK_ATTACHMENT_LOAD_OP_DONT_CARE, .stencilStoreOp = VK_ATTACHMENT_STORE_OP_DONT_CARE,
          .initialLayout = VK_IMAGE_LAYOUT_UNDEFINED, .finalLayout = VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL },
    };
    uint32_t n = 1;
    VkAttachmentReference color_ref = { 0, VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL }, resolve_ref = { 0, 0 }, depth_ref = { 0, 0 };
    t.views[0] = view_of(&t.color, VK_IMAGE_ASPECT_COLOR_BIT);
    if(samples > 1)
    {
        t.resolve = image(VK_FORMAT_R8G8B8A8_UNORM, SIZE, SIZE, 1, VK_SAMPLE_COUNT_1_BIT, VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT);
        attachments[n] = attachments[0];
        attachments[n].samples = VK_SAMPLE_COUNT_1_BIT;
        attachments[n].loadOp = VK_ATTACHMENT_LOAD_OP_DONT_CARE;
        resolve_ref = (VkAttachmentReference){ n, VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL };
        t.views[n++] = view_of(&t.resolve, VK_IMAGE_ASPECT_COLOR_BIT);
    }
    if(depth)
    {
        t.depth = image(VK_FORMAT_D32_SFLOAT, SIZE, SIZE, 1, count, VK_IMAGE_USAGE_DEPTH_STENCIL_ATTACHMENT_BIT);
        attachments[n] = (VkAttachmentDescription){ .format = VK_FORMAT_D32_SFLOAT, .samples = count, .loadOp = VK_ATTACHMENT_LOAD_OP_CLEAR,
            .storeOp = VK_ATTACHMENT_STORE_OP_DONT_CARE, .stencilLoadOp = VK_ATTACHMENT_LOAD_OP_DONT_CARE,
            .stencilStoreOp = VK_ATTACHMENT_STORE_OP_DONT_CARE, .initialLayout = VK_IMAGE_LAYOUT_UNDEFINED,
            .finalLayout = VK_IMAGE_LAYOUT_DEPTH_STENCIL_ATTACHMENT_OPTIMAL };
        depth_ref = (VkAttachmentReference){ n, VK_IMAGE_LAYOUT_DEPTH_STENCIL_ATTACHMENT_OPTIMAL };
        t.views[n++] = view_of(&t.depth, VK_IMAGE_ASPECT_DEPTH_BIT);
    }
    VkAttachmentReference colors[2] = { color_ref };
    if(extra_color)
    {
        t.extra_color = image(extra_color, SIZE, SIZE, 1, count, VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT);
        attachments[n] = attachments[0];
        attachments[n].format = extra_color;
        colors[1] = (VkAttachmentReference){ n, VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL };
        t.views[n++] = view_of(&t.extra_color, VK_IMAGE_ASPECT_COLOR_BIT);
    }
    const VkAttachmentReference resolves[] = { resolve_ref, { VK_ATTACHMENT_UNUSED, VK_IMAGE_LAYOUT_UNDEFINED } };
    VkSubpassDescription subpass = { .pipelineBindPoint = VK_PIPELINE_BIND_POINT_GRAPHICS, .colorAttachmentCount = extra_color ? 2 : 1,
        .pColorAttachments = colors, .pResolveAttachments = samples > 1 ? resolves : 0, .pDepthStencilAttachment = depth ? &depth_ref : 0 };
    VkRenderPassCreateInfo info = { .sType = VK_STRUCTURE_TYPE_RENDER_PASS_CREATE_INFO, .attachmentCount = n, .pAttachments = attachments,
        .subpassCount = 1, .pSubpasses = &subpass };
    vkCreateRenderPass(device, &info, 0, &t.pass);
    VkFramebufferCreateInfo fb = { .sType = VK_STRUCTURE_TYPE_FRAMEBUFFER_CREATE_INFO, .renderPass = t.pass, .attachmentCount = n,
        .pAttachments = t.views, .width = SIZE, .height = SIZE, .layers = 1 };
    vkCreateFramebuffer(device, &fb, 0, &t.framebuffer);
    return t;
}

static Target target(int depth, int samples, VkClearColorValue unused)
{
    return make_target(depth, samples, VK_FORMAT_UNDEFINED);
}

static void target_free(Target *t)
{
    vkDestroyFramebuffer(device, t->framebuffer, 0);
    vkDestroyRenderPass(device, t->pass, 0);
    int n = 1 + (t->samples > 1) + t->has_depth + !!t->extra_color.image;
    for(int i = 0; i < n; i++) vkDestroyImageView(device, t->views[i], 0);
    image_free(&t->color);
    if(t->samples > 1) image_free(&t->resolve);
    if(t->has_depth) image_free(&t->depth);
    if(t->extra_color.image) image_free(&t->extra_color);
}

static void begin_pass(VkCommandBuffer cb, Target *t, float r, float g, float b)
{
    VkClearValue clears[4] = { { .color = { .float32 = { r, g, b, 1 } } } };
    int n = 1;
    if(t->samples > 1) clears[n++].color = clears[0].color;
    if(t->has_depth) clears[n++].depthStencil = (VkClearDepthStencilValue){ 1, 0 };
    if(t->extra_color.image) n++;
    VkRenderPassBeginInfo info = { .sType = VK_STRUCTURE_TYPE_RENDER_PASS_BEGIN_INFO, .renderPass = t->pass, .framebuffer = t->framebuffer,
        .renderArea = { { 0, 0 }, { SIZE, SIZE } }, .clearValueCount = n, .pClearValues = clears };
    vkCmdBeginRenderPass(cb, &info, VK_SUBPASS_CONTENTS_INLINE);
    VkViewport viewport = { 0, 0, SIZE, SIZE, 0, 1 };
    VkRect2D scissor = { { 0, 0 }, { SIZE, SIZE } };
    vkCmdSetViewport(cb, 0, 1, &viewport);
    vkCmdSetScissor(cb, 0, 1, &scissor);
}

/** the target's picture (the resolved one when there is one) into `out` */
static int read_target(Target *t, Buffer *out)
{
    VkCommandBuffer cb = begin();
    VkBufferImageCopy copy = { .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .imageExtent = { SIZE, SIZE, 1 } };
    vkCmdCopyImageToBuffer(cb, t->samples > 1 ? t->resolve.image : t->color.image, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, out->buffer, 1, &copy);
    return run(cb);
}

static const uint8_t *pixel(Buffer *b, int x, int y)
{
    return b->map + (y * SIZE + x) * 4;
}

static int pixel_is(Buffer *b, int x, int y, int r, int g, int bl, int tolerance)
{
    const uint8_t *p = pixel(b, x, y);
    return near(p[0], r, tolerance) && near(p[1], g, tolerance) && near(p[2], bl, tolerance);
}

typedef struct {
    VkPipeline pipeline;
    VkPipelineLayout layout;
    VkDescriptorSetLayout set_layout;
} Pipeline;

/**
 * flat.vert/flat.frag: vertex buffer 0 (position vec3, color vec4: 28
 * bytes), push constants, the uniform buffer at set 0 binding 0
 */
static Pipeline flat_pipeline(Target *t, VkPrimitiveTopology topology, int depth_test, int blend)
{
    Pipeline p = { 0 };
    VkDescriptorSetLayoutBinding binding = { 0, VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER, 1, VK_SHADER_STAGE_VERTEX_BIT, 0 };
    VkDescriptorSetLayoutCreateInfo set_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO, .bindingCount = 1, .pBindings = &binding };
    vkCreateDescriptorSetLayout(device, &set_info, 0, &p.set_layout);
    VkPushConstantRange push = { VK_SHADER_STAGE_VERTEX_BIT, 0, 16 };
    VkPipelineLayoutCreateInfo layout_info = { .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO, .setLayoutCount = 1, .pSetLayouts = &p.set_layout,
        .pushConstantRangeCount = 1, .pPushConstantRanges = &push };
    vkCreatePipelineLayout(device, &layout_info, 0, &p.layout);
    VkShaderModule vs = shader(SPV_flat_vert, sizeof SPV_flat_vert);
    VkShaderModule fs = memory_model_probe ? shader(SPV_vulkan_memory_model_frag, sizeof SPV_vulkan_memory_model_frag) :
        shader(SPV_flat_frag, sizeof SPV_flat_frag);
    VkPipelineShaderStageCreateInfo stages[2] = {
        { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_VERTEX_BIT, .module = vs, .pName = "main" },
        { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_FRAGMENT_BIT, .module = fs, .pName = "main" },
    };
    VkVertexInputBindingDescription vb = { 0, 28, VK_VERTEX_INPUT_RATE_VERTEX };
    VkVertexInputAttributeDescription attributes[2] = { { 0, 0, VK_FORMAT_R32G32B32_SFLOAT, 0 }, { 1, 0, VK_FORMAT_R32G32B32A32_SFLOAT, 12 } };
    VkPipelineVertexInputStateCreateInfo vertex = { .sType = VK_STRUCTURE_TYPE_PIPELINE_VERTEX_INPUT_STATE_CREATE_INFO,
        .vertexBindingDescriptionCount = 1, .pVertexBindingDescriptions = &vb, .vertexAttributeDescriptionCount = 2, .pVertexAttributeDescriptions = attributes };
    VkPipelineInputAssemblyStateCreateInfo assembly = { .sType = VK_STRUCTURE_TYPE_PIPELINE_INPUT_ASSEMBLY_STATE_CREATE_INFO, .topology = topology };
    VkPipelineViewportStateCreateInfo viewport = { .sType = VK_STRUCTURE_TYPE_PIPELINE_VIEWPORT_STATE_CREATE_INFO, .viewportCount = 1, .scissorCount = 1 };
    VkPipelineRasterizationStateCreateInfo raster = { .sType = VK_STRUCTURE_TYPE_PIPELINE_RASTERIZATION_STATE_CREATE_INFO,
        .polygonMode = flat_polygon, .cullMode = VK_CULL_MODE_NONE, .frontFace = VK_FRONT_FACE_COUNTER_CLOCKWISE, .lineWidth = 1 };
    VkPipelineMultisampleStateCreateInfo ms = { .sType = VK_STRUCTURE_TYPE_PIPELINE_MULTISAMPLE_STATE_CREATE_INFO,
        .rasterizationSamples = t->samples > 1 ? VK_SAMPLE_COUNT_4_BIT : VK_SAMPLE_COUNT_1_BIT };
    VkPipelineDepthStencilStateCreateInfo ds = { .sType = VK_STRUCTURE_TYPE_PIPELINE_DEPTH_STENCIL_STATE_CREATE_INFO,
        .depthTestEnable = depth_test, .depthWriteEnable = depth_test, .depthCompareOp = VK_COMPARE_OP_LESS, .maxDepthBounds = 1 };
    VkPipelineColorBlendAttachmentState attachment = { .blendEnable = blend, .srcColorBlendFactor = VK_BLEND_FACTOR_SRC_ALPHA,
        .dstColorBlendFactor = VK_BLEND_FACTOR_ONE_MINUS_SRC_ALPHA, .colorBlendOp = VK_BLEND_OP_ADD, .srcAlphaBlendFactor = VK_BLEND_FACTOR_ONE,
        .dstAlphaBlendFactor = VK_BLEND_FACTOR_ZERO, .alphaBlendOp = VK_BLEND_OP_ADD, .colorWriteMask = 0xF };
    VkPipelineColorBlendStateCreateInfo blend_state = { .sType = VK_STRUCTURE_TYPE_PIPELINE_COLOR_BLEND_STATE_CREATE_INFO,
        .attachmentCount = 1, .pAttachments = &attachment };
    VkDynamicState dynamic_states[2] = { VK_DYNAMIC_STATE_VIEWPORT, VK_DYNAMIC_STATE_SCISSOR };
    VkPipelineDynamicStateCreateInfo dynamic = { .sType = VK_STRUCTURE_TYPE_PIPELINE_DYNAMIC_STATE_CREATE_INFO, .dynamicStateCount = 2,
        .pDynamicStates = dynamic_states };
    VkGraphicsPipelineCreateInfo info = { .sType = VK_STRUCTURE_TYPE_GRAPHICS_PIPELINE_CREATE_INFO, .stageCount = 2, .pStages = stages,
        .pVertexInputState = &vertex, .pInputAssemblyState = &assembly, .pViewportState = &viewport, .pRasterizationState = &raster,
        .pMultisampleState = &ms, .pDepthStencilState = t->has_depth ? &ds : 0, .pColorBlendState = &blend_state, .pDynamicState = &dynamic,
        .layout = p.layout, .renderPass = flat_next ? VK_NULL_HANDLE : t->pass, .pNext = flat_next };
    vkCreateGraphicsPipelines(device, VK_NULL_HANDLE, 1, &info, 0, &p.pipeline);
    vkDestroyShaderModule(device, vs, 0);
    vkDestroyShaderModule(device, fs, 0);
    return p;
}

static void pipeline_free(Pipeline *p)
{
    vkDestroyPipeline(device, p->pipeline, 0);
    vkDestroyPipelineLayout(device, p->layout, 0);
    vkDestroyDescriptorSetLayout(device, p->set_layout, 0);
}

/** a descriptor set of one uniform buffer for flat.vert */
static VkDescriptorSet uniform_set(Pipeline *p, VkDescriptorPool *pool_out, Buffer *ubo)
{
    VkDescriptorPoolSize size = { VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER, 1 };
    VkDescriptorPoolCreateInfo pool_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO, .maxSets = 1, .poolSizeCount = 1, .pPoolSizes = &size };
    vkCreateDescriptorPool(device, &pool_info, 0, pool_out);
    VkDescriptorSetAllocateInfo alloc = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO, .descriptorPool = *pool_out,
        .descriptorSetCount = 1, .pSetLayouts = &p->set_layout };
    VkDescriptorSet set;
    vkAllocateDescriptorSets(device, &alloc, &set);
    VkDescriptorBufferInfo info = { ubo->buffer, 0, 16 };
    VkWriteDescriptorSet write = { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = set, .dstBinding = 0, .descriptorCount = 1,
        .descriptorType = VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER, .pBufferInfo = &info };
    vkUpdateDescriptorSets(device, 1, &write, 0, 0);
    return set;
}

/** a rectangle of two triangles, at a depth, of a color: 6 vertices of flat.vert's */
static void rectangle(float *v, float x0, float y0, float x1, float y1, float z, float r, float g, float b, float a)
{
    const float corners[6][2] = { { x0, y0 }, { x1, y0 }, { x0, y1 }, { x1, y0 }, { x1, y1 }, { x0, y1 } };
    for(int i = 0; i < 6; i++)
    {
        float *o = v + i * 7;
        o[0] = corners[i][0]; o[1] = corners[i][1]; o[2] = z;
        o[3] = r; o[4] = g; o[5] = b; o[6] = a;
    }
}

/** a rectangle, moved by push constants, tinted by a uniform buffer; Y down as Vulkan's */
static int test_draw(void)
{
    Target t = target(0, 1, (VkClearColorValue){ 0 });
    Pipeline p = flat_pipeline(&t, VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST, 0, 0);
    Buffer vb = buffer(6 * 28, 1), ubo = buffer(256, 1), out = buffer(SIZE * SIZE * 4, 1);
    rectangle((float *)vb.map, -0.5f, -0.75f, 0.5f, 0.25f, 0.5f, 1, 0.5f, 0.25f, 1);
    float tint[4] = { 1, 1, 1, 1 };
    memcpy(ubo.map, tint, sizeof tint);
    VkDescriptorPool dpool;
    VkDescriptorSet set = uniform_set(&p, &dpool, &ubo);
    VkCommandBuffer cb = begin();
    begin_pass(cb, &t, 0, 0, 0);
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, p.pipeline);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, p.layout, 0, 1, &set, 0, 0);
    VkDeviceSize offset = 0;
    vkCmdBindVertexBuffers(cb, 0, 1, &vb.buffer, &offset);
    float push[4] = { 0.25f, 0, 1, 0 };
    vkCmdPushConstants(cb, p.layout, VK_SHADER_STAGE_VERTEX_BIT, 0, 16, push);
    vkCmdDraw(cb, 6, 1, 0, 0);
    vkCmdEndRenderPass(cb);
    CHECK(run(cb));
    CHECK(read_target(&t, &out));
    // x: -0.25 .. 0.75 -> pixels 24 .. 56; y: -0.75 .. 0.25 -> rows 8 .. 40 (Vulkan: -1 is the top)
    EXPECT(pixel_is(&out, 40, 12, 255, 128, 64, 2), "inside the rectangle (moved by the push constants)");
    EXPECT(pixel_is(&out, 40, 44, 0, 0, 0, 0), "below it: Y down");
    EXPECT(pixel_is(&out, 10, 20, 0, 0, 0, 0), "left of it");
    EXPECT(pixel_is(&out, 60, 20, 0, 0, 0, 0), "right of it");
    vkDestroyDescriptorPool(device, dpool, 0);
    pipeline_free(&p);
    target_free(&t);
    buffer_free(&vb); buffer_free(&ubo); buffer_free(&out);
    return 0;
}

/** indexed draws with a depth test: the nearer rectangle wins whatever the order */
static int test_depth(void)
{
    Target t = target(1, 1, (VkClearColorValue){ 0 });
    Pipeline p = flat_pipeline(&t, VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST, 1, 0);
    Buffer vb = buffer(3 * 6 * 28, 1), ib = buffer(64, 1), ubo = buffer(256, 1), out = buffer(SIZE * SIZE * 4, 1);
    float *v = (float *)vb.map;
    rectangle(v, -1, -1, 1, 1, 0.5f, 1, 0, 0, 1);              // red, everywhere, at 0.5
    rectangle(v + 42, -0.5f, -0.5f, 0.5f, 0.5f, 0.25f, 0, 1, 0, 1); // green, the middle, nearer
    rectangle(v + 84, -1, -1, 1, 1, 0.75f, 0, 0, 1, 1);      // blue, everywhere, behind
    uint16_t *indices = (uint16_t *)ib.map;
    for(int i = 0; i < 18; i++) indices[i] = (uint16_t)i;
    float tint[4] = { 1, 1, 1, 1 };
    memcpy(ubo.map, tint, sizeof tint);
    VkDescriptorPool dpool;
    VkDescriptorSet set = uniform_set(&p, &dpool, &ubo);
    VkCommandBuffer cb = begin();
    begin_pass(cb, &t, 0, 0, 0);
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, p.pipeline);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, p.layout, 0, 1, &set, 0, 0);
    VkDeviceSize offset = 0;
    vkCmdBindVertexBuffers(cb, 0, 1, &vb.buffer, &offset);
    vkCmdBindIndexBuffer(cb, ib.buffer, 0, VK_INDEX_TYPE_UINT16);
    float push[4] = { 0, 0, 1, 0 };
    vkCmdPushConstants(cb, p.layout, VK_SHADER_STAGE_VERTEX_BIT, 0, 16, push);
    vkCmdDrawIndexed(cb, 6, 1, 0, 0, 0);
    vkCmdDrawIndexed(cb, 6, 1, 6, 0, 0);
    vkCmdDrawIndexed(cb, 6, 1, 0, 12, 0);
    vkCmdEndRenderPass(cb);
    CHECK(run(cb));
    CHECK(read_target(&t, &out));
    EXPECT(pixel_is(&out, 32, 32, 0, 255, 0, 0), "the middle: the nearest (green)");
    EXPECT(pixel_is(&out, 4, 4, 255, 0, 0, 0), "a corner: red, in front of blue");
    vkDestroyDescriptorPool(device, dpool, 0);
    pipeline_free(&p);
    target_free(&t);
    buffer_free(&vb); buffer_free(&ib); buffer_free(&ubo); buffer_free(&out);
    return 0;
}

static int test_non_solid_index(void)
{
    Target t = target(0, 1, (VkClearColorValue){ 0 });
    flat_polygon = VK_POLYGON_MODE_LINE;
    Pipeline p = flat_pipeline(&t, VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST, 0, 0);
    flat_polygon = VK_POLYGON_MODE_FILL;
    if(!p.pipeline) return 1;
    Buffer vertices = buffer(6 * 28, 1), indices = buffer(64, 1), ubo = buffer(256, 1), out = buffer(SIZE * SIZE * 4, 1);
    const uint16_t indices16[] = { 999, 111, 77, 21, 22, 23 };
    const uint32_t indices32[] = { 80000, 90000, 131106, 131107, 131108 };
    memcpy(indices.map, indices16, sizeof indices16);
    memcpy(indices.map + 32, indices32, sizeof indices32);
    const float tint[4] = { 1, 1, 1, 1 }, push[4] = { 0, 0, 1, 0 };
    memcpy(ubo.map, tint, sizeof tint);
    const int coordinates[6][2] = {{ 8, 8 }, { 24, 8 }, { 8, 24 }, { 40, 32 }, { 56, 32 }, { 40, 48 }};
    float *v = (float *)vertices.map;
    for(int i = 0; i < 6; i++, v += 7)
    {
        v[0] = (2 * coordinates[i][0] + 1) / (float)SIZE - 1;
        v[1] = (2 * coordinates[i][1] + 1) / (float)SIZE - 1;
        v[2] = 0.5f;
        v[3] = i < 3;
        v[4] = i >= 3;
        v[5] = 0;
        v[6] = 1;
    }
    VkDescriptorPool pool;
    VkDescriptorSet set = uniform_set(&p, &pool, &ubo);
    VkCommandBuffer cb = begin();
    begin_pass(cb, &t, 0, 0, 0);
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, p.pipeline);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, p.layout, 0, 1, &set, 0, 0);
    vkCmdPushConstants(cb, p.layout, VK_SHADER_STAGE_VERTEX_BIT, 0, sizeof push, push);
    VkDeviceSize offset = 0;
    vkCmdBindVertexBuffers(cb, 0, 1, &vertices.buffer, &offset);
    vkCmdBindIndexBuffer(cb, indices.buffer, 2, VK_INDEX_TYPE_UINT16);
    vkCmdDrawIndexed(cb, 3, 1, 2, -21, 7);
    vkCmdBindIndexBuffer(cb, indices.buffer, 36, VK_INDEX_TYPE_UINT32);
    vkCmdDrawIndexed(cb, 3, 1, 1, -131103, 7);
    vkCmdEndRenderPass(cb);
    CHECK(run(cb));
    CHECK(read_target(&t, &out));
    EXPECT(pixel_is(&out, 15, 8, 255, 0, 0, 0), "uint16 base vertex and wire edge");
    EXPECT(pixel_is(&out, 47, 32, 0, 255, 0, 0), "uint32 base vertex and wire edge");
    EXPECT(pixel_is(&out, 12, 12, 0, 0, 0, 0) && pixel_is(&out, 44, 36, 0, 0, 0, 0), "wireframe interior");
    vkDestroyDescriptorPool(device, pool, 0);
    pipeline_free(&p);
    target_free(&t);
    buffer_free(&vertices); buffer_free(&indices); buffer_free(&ubo); buffer_free(&out);
    return 0;
}

/** blending: half transparent red over blue; and 4x MSAA, resolved */
static int test_blend_msaa(void)
{
    for(int msaa = 0; msaa < 2; msaa++)
    {
        Target t = target(0, msaa ? 4 : 1, (VkClearColorValue){ 0 });
        Pipeline p = flat_pipeline(&t, VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST, 0, 1);
        Buffer vb = buffer(6 * 28, 1), ubo = buffer(256, 1), out = buffer(SIZE * SIZE * 4, 1);
        rectangle((float *)vb.map, -1, -1, 1, 1, 0, 1, 0, 0, 0.5f);
        float tint[4] = { 1, 1, 1, 1 };
        memcpy(ubo.map, tint, sizeof tint);
        VkDescriptorPool dpool;
        VkDescriptorSet set = uniform_set(&p, &dpool, &ubo);
        VkCommandBuffer cb = begin();
        begin_pass(cb, &t, 0, 0, 1);
        vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, p.pipeline);
        vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, p.layout, 0, 1, &set, 0, 0);
        VkDeviceSize offset = 0;
        vkCmdBindVertexBuffers(cb, 0, 1, &vb.buffer, &offset);
        float push[4] = { 0, 0, 1, 0 };
        vkCmdPushConstants(cb, p.layout, VK_SHADER_STAGE_VERTEX_BIT, 0, 16, push);
        vkCmdDraw(cb, 6, 1, 0, 0);
        vkCmdEndRenderPass(cb);
        CHECK(run(cb));
        CHECK(read_target(&t, &out));
        EXPECT(pixel_is(&out, 32, 32, 128, 0, 128, 2), msaa ? "4x MSAA, resolved: half red over blue" : "half red over blue");
        vkDestroyDescriptorPool(device, dpool, 0);
        pipeline_free(&p);
        target_free(&t);
        buffer_free(&vb); buffer_free(&ubo); buffer_free(&out);
    }
    return 0;
}

/** a 2x2 texture, nearest, through a separate sampler: its texels in the quadrants */
static int test_texture_format(VkFormat format, uint32_t width, const uint8_t *bytes, uint32_t len, int alias)
{
    Target t = target(0, 1, (VkClearColorValue){ 0 });
    Buffer texels = buffer(len, 1), out = buffer(SIZE * SIZE * 4, 1);
    memcpy(texels.map, bytes, len);
    const VkImageUsageFlags usage = VK_IMAGE_USAGE_SAMPLED_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT;
    Image tex = { .format = format };
    VkImage upload_image;
    if(alias)
    {
        VkImageCreateInfo create = alias_image;
        create.format = format;
        create.extent = (VkExtent3D){ width, width, 1 };
        create.usage = usage;
        VkImage images[2];
        if(create_aliased_images(&create, images, 2, &tex.memory)) return 1;
        upload_image = images[0];
        tex.image = images[1];
    }
    else
    {
        tex = image(format, width, width, 1, VK_SAMPLE_COUNT_1_BIT, usage);
        upload_image = tex.image;
    }
    VkImageView view = view_of(&tex, VK_IMAGE_ASPECT_COLOR_BIT);
    VkSamplerCreateInfo sampler_info = { .sType = VK_STRUCTURE_TYPE_SAMPLER_CREATE_INFO, .magFilter = VK_FILTER_NEAREST, .minFilter = VK_FILTER_NEAREST,
        .addressModeU = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE, .addressModeV = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE,
        .addressModeW = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE, .maxLod = 1 };
    VkSampler sampler;
    vkCreateSampler(device, &sampler_info, 0, &sampler);
    VkDescriptorSetLayoutBinding bindings[2] = {
        { 0, VK_DESCRIPTOR_TYPE_SAMPLED_IMAGE, 1, VK_SHADER_STAGE_FRAGMENT_BIT, 0 },
        { 1, VK_DESCRIPTOR_TYPE_SAMPLER, 1, VK_SHADER_STAGE_FRAGMENT_BIT, 0 },
    };
    VkDescriptorSetLayoutCreateInfo set_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO, .bindingCount = 2, .pBindings = bindings };
    VkDescriptorSetLayout set_layout;
    vkCreateDescriptorSetLayout(device, &set_info, 0, &set_layout);
    VkPipelineLayoutCreateInfo layout_info = { .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO, .setLayoutCount = 1, .pSetLayouts = &set_layout };
    VkPipelineLayout pipeline_layout;
    vkCreatePipelineLayout(device, &layout_info, 0, &pipeline_layout);
    VkShaderModule vs = shader(SPV_textured_vert, sizeof SPV_textured_vert), fs = shader(SPV_textured_frag, sizeof SPV_textured_frag);
    VkPipelineShaderStageCreateInfo stages[2] = {
        { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_VERTEX_BIT, .module = vs, .pName = "main" },
        { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_FRAGMENT_BIT, .module = fs, .pName = "main" },
    };
    VkPipelineVertexInputStateCreateInfo vertex = { .sType = VK_STRUCTURE_TYPE_PIPELINE_VERTEX_INPUT_STATE_CREATE_INFO };
    VkPipelineInputAssemblyStateCreateInfo assembly = { .sType = VK_STRUCTURE_TYPE_PIPELINE_INPUT_ASSEMBLY_STATE_CREATE_INFO,
        .topology = VK_PRIMITIVE_TOPOLOGY_TRIANGLE_STRIP };
    VkViewport vp = { 0, 0, SIZE, SIZE, 0, 1 };
    VkRect2D sc = { { 0, 0 }, { SIZE, SIZE } };
    VkPipelineViewportStateCreateInfo viewport = { .sType = VK_STRUCTURE_TYPE_PIPELINE_VIEWPORT_STATE_CREATE_INFO, .viewportCount = 1, .pViewports = &vp,
        .scissorCount = 1, .pScissors = &sc };
    VkPipelineRasterizationStateCreateInfo raster = { .sType = VK_STRUCTURE_TYPE_PIPELINE_RASTERIZATION_STATE_CREATE_INFO, .lineWidth = 1 };
    VkPipelineMultisampleStateCreateInfo ms = { .sType = VK_STRUCTURE_TYPE_PIPELINE_MULTISAMPLE_STATE_CREATE_INFO, .rasterizationSamples = VK_SAMPLE_COUNT_1_BIT };
    VkPipelineColorBlendAttachmentState attachment = { .colorWriteMask = 0xF };
    VkPipelineColorBlendStateCreateInfo blend = { .sType = VK_STRUCTURE_TYPE_PIPELINE_COLOR_BLEND_STATE_CREATE_INFO, .attachmentCount = 1, .pAttachments = &attachment };
    VkGraphicsPipelineCreateInfo info = { .sType = VK_STRUCTURE_TYPE_GRAPHICS_PIPELINE_CREATE_INFO, .stageCount = 2, .pStages = stages,
        .pVertexInputState = &vertex, .pInputAssemblyState = &assembly, .pViewportState = &viewport, .pRasterizationState = &raster,
        .pMultisampleState = &ms, .pColorBlendState = &blend, .layout = pipeline_layout, .renderPass = t.pass };
    VkPipeline pipeline;
    vkCreateGraphicsPipelines(device, VK_NULL_HANDLE, 1, &info, 0, &pipeline);
    VkDescriptorPoolSize sizes[2] = { { VK_DESCRIPTOR_TYPE_SAMPLED_IMAGE, 1 }, { VK_DESCRIPTOR_TYPE_SAMPLER, 1 } };
    VkDescriptorPoolCreateInfo pool_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO, .maxSets = 1, .poolSizeCount = 2, .pPoolSizes = sizes };
    VkDescriptorPool dpool;
    vkCreateDescriptorPool(device, &pool_info, 0, &dpool);
    VkDescriptorSetAllocateInfo alloc = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO, .descriptorPool = dpool, .descriptorSetCount = 1, .pSetLayouts = &set_layout };
    VkDescriptorSet set;
    vkAllocateDescriptorSets(device, &alloc, &set);
    const VkImageLayout sampled_layout = alias ? VK_IMAGE_LAYOUT_GENERAL : VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL;
    VkDescriptorImageInfo image_info = { .imageView = view, .imageLayout = sampled_layout };
    VkDescriptorImageInfo sampler_desc = { .sampler = sampler };
    VkWriteDescriptorSet writes[2] = {
        { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = set, .dstBinding = 0, .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_SAMPLED_IMAGE, .pImageInfo = &image_info },
        { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = set, .dstBinding = 1, .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_SAMPLER, .pImageInfo = &sampler_desc },
    };
    vkUpdateDescriptorSets(device, 2, writes, 0, 0);
    VkCommandBuffer cb = begin();
    const VkImageLayout upload_layout = alias ? VK_IMAGE_LAYOUT_GENERAL : VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL;
    layout(cb, upload_image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, upload_layout);
    if(alias) layout(cb, tex.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, sampled_layout);
    VkBufferImageCopy copy = { .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .imageExtent = { width, width, 1 } };
    vkCmdCopyBufferToImage(cb, texels.buffer, upload_image, upload_layout, 1, &copy);
    if(alias) barrier(cb);
    else layout(cb, tex.image, VK_IMAGE_ASPECT_COLOR_BIT, upload_layout, sampled_layout);
    begin_pass(cb, &t, 0, 0, 0);
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, pipeline);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, pipeline_layout, 0, 1, &set, 0, 0);
    vkCmdDraw(cb, 4, 1, 0, 0);
    vkCmdEndRenderPass(cb);
    CHECK(run(cb));
    CHECK(read_target(&t, &out));
    EXPECT(pixel_is(&out, 16, 16, 255, 0, 0, 0), "top left: texel (0, 0)");
    EXPECT(pixel_is(&out, 48, 16, 0, 255, 0, 0), "top right: texel (1, 0)");
    EXPECT(pixel_is(&out, 16, 48, 0, 0, 255, 0), "bottom left: texel (0, 1)");
    EXPECT(pixel_is(&out, 48, 48, 255, 255, 255, 0), "bottom right: texel (1, 1)");
    vkDestroyPipeline(device, pipeline, 0);
    vkDestroyDescriptorPool(device, dpool, 0);
    vkDestroyPipelineLayout(device, pipeline_layout, 0);
    vkDestroyDescriptorSetLayout(device, set_layout, 0);
    vkDestroyShaderModule(device, vs, 0);
    vkDestroyShaderModule(device, fs, 0);
    vkDestroySampler(device, sampler, 0);
    vkDestroyImageView(device, view, 0);
    if(alias) vkDestroyImage(device, upload_image, 0);
    image_free(&tex);
    target_free(&t);
    buffer_free(&texels); buffer_free(&out);
    return 0;
}

static int test_texture(void)
{
    const uint8_t rgba[] = { 255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255 };
    return test_texture_format(VK_FORMAT_R8G8B8A8_UNORM, 2, rgba, sizeof rgba, 0);
}

static int disjoint_plane_aliases(VkImageCreateInfo create, VkImage *planar, VkImage aliases[2], VkDeviceMemory memories[2])
{
    create.flags |= VK_IMAGE_CREATE_DISJOINT_BIT;
    CHECK(vkCreateImage(device, &create, 0, planar));
    VkBindImagePlaneMemoryInfo binds_plane[2];
    VkBindImageMemoryInfo binds[2];
    const VkFormat formats[2] = { VK_FORMAT_R8_UNORM, VK_FORMAT_R8G8_UNORM };
    for(unsigned i = 0; i < 2; i++)
    {
        const VkImageAspectFlagBits aspect = VK_IMAGE_ASPECT_PLANE_0_BIT << i;
        VkImagePlaneMemoryRequirementsInfo plane_info = { .sType = VK_STRUCTURE_TYPE_IMAGE_PLANE_MEMORY_REQUIREMENTS_INFO,
            .planeAspect = aspect };
        VkImageMemoryRequirementsInfo2 query = { .sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_REQUIREMENTS_INFO_2,
            .pNext = &plane_info, .image = *planar };
        VkMemoryRequirements2 plane = { .sType = VK_STRUCTURE_TYPE_MEMORY_REQUIREMENTS_2 };
        vkGetImageMemoryRequirements2(device, &query, &plane);
        VkMemoryRequirements2 unbound = { .sType = VK_STRUCTURE_TYPE_MEMORY_REQUIREMENTS_2 };
        const VkDeviceImageMemoryRequirements precreate = { .sType = VK_STRUCTURE_TYPE_DEVICE_IMAGE_MEMORY_REQUIREMENTS,
            .pCreateInfo = &create, .planeAspect = aspect };
        vkGetDeviceImageMemoryRequirements(device, &precreate, &unbound);
        EXPECT(plane.memoryRequirements.size && plane.memoryRequirements.size == unbound.memoryRequirements.size &&
            plane.memoryRequirements.alignment == unbound.memoryRequirements.alignment &&
            plane.memoryRequirements.memoryTypeBits == unbound.memoryRequirements.memoryTypeBits, "plane requirements match before and after creation");
        VkImageCreateInfo single = create;
        single.format = formats[i];
        single.extent.width >>= i;
        single.extent.height >>= i;
        CHECK(vkCreateImage(device, &single, 0, &aliases[i]));
        VkMemoryRequirements req;
        vkGetImageMemoryRequirements(device, aliases[i], &req);
        const VkDeviceSize alignment = req.alignment > plane.memoryRequirements.alignment ? req.alignment : plane.memoryRequirements.alignment;
        const VkDeviceSize size = req.size > plane.memoryRequirements.size ? req.size : plane.memoryRequirements.size;
        const uint32_t types = req.memoryTypeBits & plane.memoryRequirements.memoryTypeBits;
        EXPECT(types && alignment, "a plane and its compatible single-plane alias can use the same allocation");
        if(failure[0]) return 1;
        const VkMemoryAllocateInfo allocate = { .sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, .allocationSize = alignment + size,
            .memoryTypeIndex = memory_type(types, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT) };
        CHECK(vkAllocateMemory(device, &allocate, 0, &memories[i]));
        binds_plane[i] = (VkBindImagePlaneMemoryInfo){ .sType = VK_STRUCTURE_TYPE_BIND_IMAGE_PLANE_MEMORY_INFO, .planeAspect = aspect };
        binds[i] = (VkBindImageMemoryInfo){ VK_STRUCTURE_TYPE_BIND_IMAGE_MEMORY_INFO, &binds_plane[i], *planar, memories[i], alignment };
    }
    CHECK(vkBindImageMemory(device, aliases[0], memories[0], binds[0].memoryOffset));
    CHECK(vkBindImageMemory2(device, 2, binds));
    CHECK(vkBindImageMemory(device, aliases[1], memories[1], binds[1].memoryOffset));
    return 0;
}

/** Read both planes through a submission waiting on a timeline at snapshot time. */
static int ycbcr_snapshot(void)
{
    setvbuf(stdout, 0, 2, 0);
    printf("VKTEST requested Vulkan 1.%u\n", VK_API_VERSION_MINOR(requested_api));
    if(setup()) return 1;
    const uint8_t expected[12] = { 9, 64, 110, 217, 235, 72, 131, 19, 156, 32, 98, 210 };
    const struct {
        VkFormat format;
        uint32_t width;
        VkClearColorValue clear;
        uint8_t bytes[4];
    } formats[] = {
        { VK_FORMAT_R8_SNORM, 4, { .float32 = { -0.25f } }, { 224, 224, 224, 224 } },
        { VK_FORMAT_R16_SNORM, 2, { .float32 = { -0.25f } }, { 0, 224, 0, 224 } },
        { VK_FORMAT_R8G8_SNORM, 2, { .float32 = { -0.25f, 0.5f } }, { 224, 64, 224, 64 } },
        { VK_FORMAT_R16G16_SNORM, 1, { .float32 = { -0.25f, 0.5f } }, { 0, 224, 0, 64 } },
        { VK_FORMAT_R8G8_UNORM, 2, { .float32 = { 0.25f, 0.75f } }, { 64, 191, 64, 191 } },
        { VK_FORMAT_R16G16_UNORM, 1, { .float32 = { 0.25f, 0.75f } }, { 0, 64, 255, 191 } },
        { VK_FORMAT_R8G8_UINT, 2, { .uint32 = { 255, 173 } }, { 255, 173, 255, 173 } },
        { VK_FORMAT_R16G16_UINT, 1, { .uint32 = { 1, 65534 } }, { 1, 0, 254, 255 } },
        { VK_FORMAT_R8G8_SINT, 2, { .int32 = { -127, 100 } }, { 129, 100, 129, 100 } },
        { VK_FORMAT_R16G16_SINT, 1, { .int32 = { -30000, 30000 } }, { 208, 138, 48, 117 } },
        { VK_FORMAT_R16G16_SFLOAT, 1, { .float32 = { -0.0f, 0x1p-24f } }, { 0, 128, 1, 0 } },
        { VK_FORMAT_A2B10G10R10_UNORM_PACK32, 1, { .float32 = { 1, 0, 0.5f, 1.0f / 3.0f } }, { 255, 3, 0, 96 } },
        { VK_FORMAT_A2B10G10R10_UINT_PACK32, 1, { .uint32 = { 1, 2, 3, 2 } }, { 1, 8, 48, 128 } },
        { VK_FORMAT_B10G11R11_UFLOAT_PACK32, 1, { .float32 = { 1, 0.5f, 2, 1 } }, { 192, 3, 28, 128 } },
        { VK_FORMAT_R32_UINT, 1, { .uint32 = { 0xaabbccdd } }, { 221, 204, 187, 170 } },
    };
    enum { format_count = sizeof formats / sizeof formats[0] };
    VkImage storage[format_count][2] = {0};
    VkDeviceMemory storage_memory[format_count];
    unsigned singles = 0, pairs = 0, integer_pairs = 0, float_pairs = 0, packed10 = 0, packed_float = 0, common_storage = 0;
    const VkImageUsageFlags transfer = VK_IMAGE_USAGE_TRANSFER_DST_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT;
    for(unsigned i = 0; i < format_count; i++) {
        VkFormatProperties props;
        vkGetPhysicalDeviceFormatProperties(physical, formats[i].format, &props);
        if(!(props.optimalTilingFeatures & VK_FORMAT_FEATURE_STORAGE_IMAGE_BIT)) continue;
        VkImageCreateInfo create = alias_image;
        create.format = formats[i].format;
        create.extent = (VkExtent3D){ formats[i].width, 1, 1 };
        create.usage = transfer | VK_IMAGE_USAGE_STORAGE_BIT;
        if(create_aliased_images(&create, storage[i], 2, &storage_memory[i])) return 1;
        if(i < 2) singles++;
        else if(i < 6) pairs++;
        else if(formats[i].format == VK_FORMAT_R16G16_SFLOAT) float_pairs++;
        else if(formats[i].format == VK_FORMAT_A2B10G10R10_UNORM_PACK32 ||
            formats[i].format == VK_FORMAT_A2B10G10R10_UINT_PACK32) packed10++;
        else if(formats[i].format == VK_FORMAT_B10G11R11_UFLOAT_PACK32) packed_float++;
        else if(formats[i].format == VK_FORMAT_R32_UINT) common_storage++;
        else integer_pairs++;
    }
    VkImage aliases[2];
    VkDeviceMemory alias_memory;
    if(create_aliased_images(&alias_image, aliases, 2, &alias_memory)) return 1;
    const uint8_t alias_expected[16] = { 255, 0, 255, 255, 255, 0, 255, 255, 255, 0, 255, 255, 255, 0, 255, 255 };
    const unsigned alias_offset = sizeof expected + 4 * format_count;
    const VkBufferImageCopy alias_region = { .bufferOffset = alias_offset,
        .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .imageExtent = { 2, 2, 1 } };
    VkImage linear_image = VK_NULL_HANDLE;
    Buffer linear_backing = {0};
    const VkImageSubresource linear_subresource = { VK_IMAGE_ASPECT_COLOR_BIT, 1, 1 };
    VkSubresourceLayout linear_layout = {0};
    VkFormatProperties linear_props;
    vkGetPhysicalDeviceFormatProperties(physical, VK_FORMAT_R8_UNORM, &linear_props);
    if(linear_props.linearTilingFeatures & VK_FORMAT_FEATURE_TRANSFER_SRC_BIT)
    {
        const VkImageCreateInfo create = { .sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO, .format = VK_FORMAT_R8_UNORM,
            .imageType = VK_IMAGE_TYPE_2D, .extent = { 10, 4, 1 }, .mipLevels = 2, .arrayLayers = 2,
            .samples = VK_SAMPLE_COUNT_1_BIT, .tiling = VK_IMAGE_TILING_LINEAR, .usage = VK_IMAGE_USAGE_TRANSFER_SRC_BIT };
        CHECK(vkCreateImage(device, &create, 0, &linear_image));
        VkMemoryRequirements req;
        vkGetImageMemoryRequirements(device, linear_image, &req);
        vkGetImageSubresourceLayout(device, linear_image, &linear_subresource, &linear_layout);
        EXPECT(linear_layout.offset > 0 && (linear_layout.offset | linear_layout.rowPitch) % 4 == 0 &&
            linear_layout.rowPitch >= 8 && linear_layout.offset + linear_layout.rowPitch + 8 <= req.size,
            "linear snapshot subresource lies inside its backing allocation");
        if(failure[0]) return 1;
        linear_backing = buffer(req.size, 0);
        CHECK(vkBindImageMemory(device, linear_image, linear_backing.memory, 0));
    }
    const unsigned linear_offset = alias_offset + sizeof alias_expected;
    const VkBufferImageCopy linear_region = { .bufferOffset = linear_offset,
        .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 1, 1, 1 }, .imageExtent = { 5, 2, 1 } };
    const unsigned planar_offset = linear_offset + 12, luma_offset = planar_offset + sizeof expected;
    VkImage planar_image = VK_NULL_HANDLE;
    Buffer planar_backing = {0};
    VkDeviceSize planar_base = 0;
    VkSubresourceLayout planes[2];
    const VkFormat planar_format = VK_FORMAT_G8_B8R8_2PLANE_420_UNORM;
    VkFormatProperties planar_props;
    vkGetPhysicalDeviceFormatProperties(physical, planar_format, &planar_props);
    if((planar_props.linearTilingFeatures & (VK_FORMAT_FEATURE_TRANSFER_SRC_BIT | VK_FORMAT_FEATURE_TRANSFER_DST_BIT)) ==
        (VK_FORMAT_FEATURE_TRANSFER_SRC_BIT | VK_FORMAT_FEATURE_TRANSFER_DST_BIT))
    {
        const VkImageCreateInfo create = { .sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO, .format = planar_format,
            .imageType = VK_IMAGE_TYPE_2D, .extent = { 4, 2, 1 }, .mipLevels = 1, .arrayLayers = 1,
            .samples = VK_SAMPLE_COUNT_1_BIT, .tiling = VK_IMAGE_TILING_LINEAR, .usage = transfer };
        CHECK(vkCreateImage(device, &create, 0, &planar_image));
        VkMemoryRequirements req;
        vkGetImageMemoryRequirements(device, planar_image, &req);
        planar_base = req.alignment;
        planar_backing = buffer(planar_base + req.size, 1);
        CHECK(vkBindImageMemory(device, planar_image, planar_backing.memory, planar_base));
        for(unsigned i = 0; i < 2; i++)
        {
            const VkImageSubresource subresource = { VK_IMAGE_ASPECT_PLANE_0_BIT << i, 0, 0 };
            vkGetImageSubresourceLayout(device, planar_image, &subresource, &planes[i]);
        }
        EXPECT(planes[0].rowPitch >= 4 && planes[0].offset + planes[0].rowPitch + 4 <= req.size &&
            (planes[1].offset + planar_base) % 4 == 0 && planes[1].offset + 4 <= req.size,
            "linear plane layouts lie inside the shared memory allocation");
        if(failure[0]) return 1;
    }
    const unsigned disjoint_offset = luma_offset + 8;
    Buffer upload = buffer(sizeof expected, 1), output = buffer(disjoint_offset + sizeof expected, 1);
    memcpy(upload.map, expected, sizeof expected);
    memset(output.map, 0, sizeof expected);
    VkImage input[2];
    VkDeviceMemory input_memory;
    VkImageCreateInfo input_create = alias_image;
    input_create.format = planar_format;
    input_create.extent = (VkExtent3D){ 4, 2, 1 };
    uint32_t family_count = 0;
    const uint32_t queue_families[] = { 0, 1 };
    vkGetPhysicalDeviceQueueFamilyProperties(physical, &family_count, 0);
    if(family_count >= 2)
    {
        input_create.sharingMode = VK_SHARING_MODE_CONCURRENT;
        input_create.queueFamilyIndexCount = 2;
        input_create.pQueueFamilyIndices = queue_families;
    }
    if(create_aliased_images(&input_create, input, 2, &input_memory)) return 1;
    VkImage disjoint, single_planes[2];
    VkDeviceMemory plane_memory[2];
    if(disjoint_plane_aliases(input_create, &disjoint, single_planes, plane_memory)) return 1;
    const uint32_t split = 4u * 1024 * 1024 - 16384, large_bytes = split + 65536;
    Buffer large = {0}, large_readback = {0};
    if(requested_api >= VK_API_VERSION_1_4)
    {
        large = buffer(large_bytes, 0);
        large_readback = buffer(large_bytes, 1);
        if(!large.buffer || !large_readback.map) return 1;
    }
    const VkBufferImageCopy regions[] = {
        { .imageSubresource = { VK_IMAGE_ASPECT_PLANE_0_BIT, 0, 0, 1 }, .imageExtent = { 4, 2, 1 } },
        { .bufferOffset = 8, .imageSubresource = { VK_IMAGE_ASPECT_PLANE_1_BIT, 0, 0, 1 }, .imageExtent = { 2, 1, 1 } },
    };
    VkCommandBuffer cb = begin();
    for(unsigned i = 0; i < 2; i++)
        layout(cb, aliases[i], VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    if(large.buffer)
    {
        vkCmdFillBuffer(cb, large.buffer, 0, split, 0x01234567u);
        vkCmdFillBuffer(cb, large.buffer, split, large_bytes - split, 0x89abcdefu);
    }
    const VkImageSubresourceRange alias_subresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1 };
    const VkClearColorValue alias_color = { .float32 = { 1, 0, 1, 1 } };
    vkCmdClearColorImage(cb, aliases[0], VK_IMAGE_LAYOUT_GENERAL, &alias_color, 1, &alias_subresource);
    if(linear_image)
    {
        layout(cb, linear_image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
        vkCmdFillBuffer(cb, linear_backing.buffer, 0, VK_WHOLE_SIZE, 0x7b7b7b7bu);
        barrier(cb);
        for(unsigned row = 0; row < 2; row++)
            vkCmdFillBuffer(cb, linear_backing.buffer, linear_layout.offset + row * linear_layout.rowPitch, 8, 0x39393939u);
        barrier(cb);
    }
    for(unsigned i = 0; i < 2; i++)
        layout(cb, input[i], VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    vkCmdCopyBufferToImage(cb, upload.buffer, input[0], VK_IMAGE_LAYOUT_GENERAL, 2, regions);
    for(unsigned i = 0; i < 2; i++)
        layout(cb, single_planes[i], VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    layout(cb, disjoint, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    VkBufferImageCopy single_copy = regions[0];
    single_copy.imageSubresource.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
    vkCmdCopyBufferToImage(cb, upload.buffer, single_planes[0], VK_IMAGE_LAYOUT_GENERAL, 1, &single_copy);
    vkCmdCopyBufferToImage(cb, upload.buffer, disjoint, VK_IMAGE_LAYOUT_GENERAL, 1, &regions[1]);
    if(planar_image)
    {
        layout(cb, planar_image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
        vkCmdFillBuffer(cb, planar_backing.buffer, 0, VK_WHOLE_SIZE, 0x7b7b7b7bu);
        barrier(cb);
        vkCmdCopyBufferToImage(cb, upload.buffer, planar_image, VK_IMAGE_LAYOUT_GENERAL, 1, regions);
        barrier(cb);
        vkCmdUpdateBuffer(cb, planar_backing.buffer, planar_base + planes[1].offset, 4, expected + 8);
        barrier(cb);
        if(linear_image)
        {
            const VkImageCopy luma = { .srcSubresource = regions[0].imageSubresource,
                .dstSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .extent = { 4, 2, 1 } };
            vkCmdCopyImage(cb, planar_image, VK_IMAGE_LAYOUT_GENERAL, linear_image, VK_IMAGE_LAYOUT_GENERAL, 1, &luma);
        }
    }
    for(unsigned i = 0; i < format_count; i++) {
        if(!storage[i][0]) continue;
        const VkImageSubresourceRange range = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1 };
        for(unsigned j = 0; j < 2; j++)
            layout(cb, storage[i][j], VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
        vkCmdClearColorImage(cb, storage[i][0], VK_IMAGE_LAYOUT_GENERAL, &formats[i].clear, 1, &range);
    }
    CHECK(run(cb));
    vkDestroyImage(device, single_planes[0], 0);
    buffer_free(&upload);

    VkSemaphoreTypeCreateInfo type = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_TYPE_CREATE_INFO,
        .semaphoreType = VK_SEMAPHORE_TYPE_TIMELINE, .initialValue = 1 };
    VkSemaphoreCreateInfo create = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO, .pNext = &type };
    VkSemaphore timeline;
    CHECK(vkCreateSemaphore(device, &create, 0, &timeline));
    VkFenceCreateInfo fence_info = { .sType = VK_STRUCTURE_TYPE_FENCE_CREATE_INFO };
    VkFence fence;
    CHECK(vkCreateFence(device, &fence_info, 0, &fence));
    cb = begin();
    if(large.buffer)
    {
        const VkBufferCopy copy = { .size = large_bytes };
        barrier(cb);
        vkCmdCopyBuffer(cb, large.buffer, large_readback.buffer, 1, &copy);
    }
    vkCmdCopyImageToBuffer(cb, aliases[1], VK_IMAGE_LAYOUT_GENERAL, output.buffer, 1, &alias_region);
    if(linear_image) vkCmdCopyImageToBuffer(cb, linear_image, VK_IMAGE_LAYOUT_GENERAL, output.buffer, 1, &linear_region);
    vkCmdCopyImageToBuffer(cb, input[1], VK_IMAGE_LAYOUT_GENERAL, output.buffer, 2, regions);
    VkBufferImageCopy disjoint_luma = regions[0], disjoint_chroma = regions[1];
    disjoint_luma.bufferOffset += disjoint_offset;
    disjoint_chroma.bufferOffset += disjoint_offset;
    disjoint_chroma.imageSubresource.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
    vkCmdCopyImageToBuffer(cb, disjoint, VK_IMAGE_LAYOUT_GENERAL, output.buffer, 1, &disjoint_luma);
    vkCmdCopyImageToBuffer(cb, single_planes[1], VK_IMAGE_LAYOUT_GENERAL, output.buffer, 1, &disjoint_chroma);
    if(planar_image)
    {
        const VkBufferImageCopy planar_regions[] = {
            { .bufferOffset = planar_offset, .imageSubresource = regions[0].imageSubresource, .imageExtent = { 4, 2, 1 } },
            { .bufferOffset = planar_offset + 8, .imageSubresource = regions[1].imageSubresource, .imageExtent = { 2, 1, 1 } },
        };
        vkCmdCopyImageToBuffer(cb, planar_image, VK_IMAGE_LAYOUT_GENERAL, output.buffer, 2, planar_regions);
        if(linear_image)
        {
            const VkBufferImageCopy luma = { .bufferOffset = luma_offset,
                .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .imageExtent = { 4, 2, 1 } };
            vkCmdCopyImageToBuffer(cb, linear_image, VK_IMAGE_LAYOUT_GENERAL, output.buffer, 1, &luma);
        }
    }
    for(unsigned i = 0; i < format_count; i++) {
        if(!storage[i][0]) continue;
        const VkBufferImageCopy copy = { .bufferOffset = sizeof expected + 4 * i,
            .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .imageExtent = { formats[i].width, 1, 1 } };
        vkCmdCopyImageToBuffer(cb, storage[i][1], VK_IMAGE_LAYOUT_GENERAL, output.buffer, 1, &copy);
    }
    barrier(cb);
    CHECK(vkEndCommandBuffer(cb));
    const uint64_t wait = 2, signal = 3;
    const VkPipelineStageFlags stage = VK_PIPELINE_STAGE_TRANSFER_BIT;
    VkTimelineSemaphoreSubmitInfo values = { .sType = VK_STRUCTURE_TYPE_TIMELINE_SEMAPHORE_SUBMIT_INFO,
        .waitSemaphoreValueCount = 1, .pWaitSemaphoreValues = &wait, .signalSemaphoreValueCount = 1, .pSignalSemaphoreValues = &signal };
    VkSubmitInfo submit = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .pNext = &values, .waitSemaphoreCount = 1,
        .pWaitSemaphores = &timeline, .pWaitDstStageMask = &stage, .commandBufferCount = 1, .pCommandBuffers = &cb,
        .signalSemaphoreCount = 1, .pSignalSemaphores = &timeline };
    CHECK(vkQueueSubmit(queue, 1, &submit, fence));
    EXPECT(vkGetFenceStatus(device, fence) == VK_NOT_READY, "YCbCr copy must wait on the timeline");
    printf("VKTEST ycbcr snapshot waiting\n");
    while(access("/tmp/venus-ycbcr-resume", 0)) usleep(50000);
    VkPhysicalDeviceDriverProperties restored_driver = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_DRIVER_PROPERTIES };
    VkPhysicalDeviceProperties2 restored = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PROPERTIES_2, .pNext = &restored_driver };
    vkGetPhysicalDeviceProperties2(physical, &restored);
    const uint32_t version = restored.properties.apiVersion;
    printf("VKTEST restored driver %u %s, device %s, Vulkan %u.%u.%u\n", (unsigned)restored_driver.driverID,
        restored_driver.driverName, restored.properties.deviceName, VK_API_VERSION_MAJOR(version),
        VK_API_VERSION_MINOR(version), VK_API_VERSION_PATCH(version));
    EXPECT(vkGetFenceStatus(device, fence) == VK_NOT_READY, "restored YCbCr copy must still wait");
    VkSemaphoreSignalInfo host = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_SIGNAL_INFO, .semaphore = timeline, .value = wait };
    PFN_vkSignalSemaphore host_signal = (PFN_vkSignalSemaphore)vkGetDeviceProcAddr(device, "vkSignalSemaphore");
    PFN_vkGetSemaphoreCounterValue get_counter = (PFN_vkGetSemaphoreCounterValue)vkGetDeviceProcAddr(device, "vkGetSemaphoreCounterValue");
    if(!host_signal || !get_counter) return 1;
    CHECK(host_signal(device, &host));
    CHECK(vkWaitForFences(device, 1, &fence, VK_TRUE, 30000000000ull));
    uint64_t counter;
    CHECK(get_counter(device, timeline, &counter));
    EXPECT(counter == signal, "restored timeline has the wrong value");
    EXPECT(!memcmp(output.map, expected, sizeof expected), "restored YCbCr plane bytes differ");
    EXPECT(!memcmp(output.map + disjoint_offset, expected, sizeof expected), "restored independently bound plane aliases differ");
    EXPECT(!memcmp(output.map + alias_offset, alias_expected, sizeof alias_expected), "restored alias image bytes differ");
    if(linear_image) for(unsigned i = 0; i < 10; i++)
        EXPECT(output.map[linear_offset + i] == 0x39, "restored buffer-backed linear image bytes differ");
    if(planar_image)
    {
        const uint8_t *luma = planar_backing.map + planar_base + planes[0].offset;
        EXPECT(!memcmp(output.map + planar_offset, expected, sizeof expected), "restored linear plane bytes differ");
        EXPECT(!memcmp(luma, expected, 4) && !memcmp(luma + planes[0].rowPitch, expected + 4, 4),
            "restored planar alias buffer luma differs");
        if(planes[0].rowPitch > 4) EXPECT(luma[4] == 0x7b, "image copy overwrote the shared row padding");
        if(linear_image) EXPECT(!memcmp(output.map + luma_offset, expected, 8), "restored linear image plane copy differs");
    }
    for(unsigned i = 0; i < format_count; i++) {
        if(!storage[i][0]) continue;
        EXPECT(!memcmp((uint8_t *)output.map + sizeof expected + 4 * i, formats[i].bytes, 4),
            "restored storage image clear bytes differ");
    }
    if(large.buffer)
    {
        const uint32_t *words = (const uint32_t *)large_readback.map;
        for(unsigned i = 0; i < large_bytes / 4; i++)
            if(words[i] != (i < split / 4 ? 0x01234567u : 0x89abcdefu))
            {
                printf("VKTEST restored buffer mismatch at byte %u\n", 4 * i);
                return 1;
            }
        printf("VKTEST restored buffer bytes=%u\n", large_bytes);
        buffer_free(&large_readback);
        buffer_free(&large);
    }
    if(failure[0]) { printf("VKTEST ycbcr snapshot FAIL %s\n", failure); return 1; }
    printf("VKTEST ycbcr snapshot ok planes=2 bytes=12 timeline=3\n");
    printf("VKTEST disjoint plane alias snapshot ok planes=2 bytes=12\n");
    printf("VKTEST optimal plane alias snapshot ok handles=2 families=%u bytes=12\n", family_count >= 2 ? 2 : 1);
    printf("VKTEST storage-format alias snapshot ok formats=%u\n",
        singles + pairs + integer_pairs + float_pairs + packed10 + packed_float + common_storage);
    if(singles) printf("VKTEST snorm snapshot ok formats=%u bytes=%u\n", singles, 4 * singles);
    if(pairs) printf("VKTEST normalized RG snapshot ok formats=%u bytes=%u\n", pairs, 4 * pairs);
    if(integer_pairs) printf("VKTEST integer RG snapshot ok formats=%u bytes=%u\n", integer_pairs, 4 * integer_pairs);
    if(float_pairs) printf("VKTEST float RG snapshot ok formats=%u bytes=%u\n", float_pairs, 4 * float_pairs);
    if(packed10) printf("VKTEST RGB10A2 snapshot ok formats=%u bytes=%u\n", packed10, 4 * packed10);
    if(packed_float) printf("VKTEST R11G11B10 snapshot ok formats=%u bytes=%u\n", packed_float, 4 * packed_float);
    printf("VKTEST image alias snapshot ok views=2 bytes=%zu\n", sizeof alias_expected);
    if(linear_image) printf("VKTEST linear buffer alias snapshot ok mip=1 layer=1 bytes=10\n");
    if(planar_image) printf("VKTEST linear plane alias snapshot ok planes=2 bytes=12 copied=%u\n", linear_image ? 8 : 0);
    vkDestroyFence(device, fence, 0);
    vkDestroySemaphore(device, timeline, 0);
    vkFreeCommandBuffers(device, pool, 1, &cb);
    buffer_free(&output);
    vkDestroyImage(device, input[0], 0);
    vkDestroyImage(device, input[1], 0);
    vkFreeMemory(device, input_memory, 0);
    vkDestroyImage(device, disjoint, 0);
    vkDestroyImage(device, single_planes[1], 0);
    for(unsigned i = 0; i < 2; i++) vkFreeMemory(device, plane_memory[i], 0);
    if(planar_image)
    {
        vkDestroyImage(device, planar_image, 0);
        buffer_free(&planar_backing);
    }
    vkDestroyImage(device, aliases[0], 0);
    vkDestroyImage(device, aliases[1], 0);
    vkFreeMemory(device, alias_memory, 0);
    if(linear_image) { vkDestroyImage(device, linear_image, 0); buffer_free(&linear_backing); }
    for(unsigned i = 0; i < format_count; i++) if(storage[i][0])
    {
        vkDestroyImage(device, storage[i][0], 0);
        vkDestroyImage(device, storage[i][1], 0);
        vkFreeMemory(device, storage_memory[i], 0);
    }
    vkDestroyCommandPool(device, pool, 0);
    vkDestroyDevice(device, 0);
    vkDestroyInstance(instance, 0);
    return 0;
}

static int test_bc_textures(void)
{
    const uint16_t colors[] = { 0xf800, 0x07e0, 0x001f, 0xffff };
    const VkFormat formats[] = { VK_FORMAT_BC1_RGBA_UNORM_BLOCK, VK_FORMAT_BC2_UNORM_BLOCK, VK_FORMAT_BC3_UNORM_BLOCK };
    const VkImageUsageFlags usage = VK_IMAGE_USAGE_SAMPLED_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT;
    for(uint32_t i = 0; i < sizeof formats / sizeof formats[0]; i++)
    {
        VkImageFormatProperties properties;
        CHECK(vkGetPhysicalDeviceImageFormatProperties(physical, formats[i], VK_IMAGE_TYPE_2D, VK_IMAGE_TILING_OPTIMAL, usage,
            VK_IMAGE_CREATE_ALIAS_BIT, &properties));
        uint8_t bytes[64] = { 0 };
        const uint32_t stride = i ? 16 : 8;
        for(uint32_t j = 0; j < 4; j++)
        {
            uint8_t *block = bytes + j * stride;
            if(i == 1) memset(block, 0xff, 8);
            if(i == 2) block[0] = 0xff;
            uint8_t *rgb = block + stride - 8;
            rgb[0] = colors[j] & 0xff;
            rgb[1] = colors[j] >> 8;
        }
        if(test_texture_format(formats[i], 8, bytes, 4 * stride, 1) || failure[0]) return 1;
    }
    printf("VKTEST BC alias ok sampled=3\n");
    return 0;
}

/** fill.comp writes twice the invocation ID plus a push constant. */
static Pipeline fill_pipeline_shader(Buffer *b, VkDescriptorPool *dpool, VkDescriptorSet *set,
                                     VkShaderModule cs, const VkSpecializationInfo *specialization)
{
    Pipeline p = { 0 };
    VkDescriptorSetLayoutBinding binding = { 0, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_COMPUTE_BIT, 0 };
    VkDescriptorSetLayoutCreateInfo set_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO, .bindingCount = 1, .pBindings = &binding };
    vkCreateDescriptorSetLayout(device, &set_info, 0, &p.set_layout);
    VkPushConstantRange push = { VK_SHADER_STAGE_COMPUTE_BIT, 0, 4 };
    VkPipelineLayoutCreateInfo layout_info = { .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO, .setLayoutCount = 1, .pSetLayouts = &p.set_layout,
        .pushConstantRangeCount = 1, .pPushConstantRanges = &push };
    vkCreatePipelineLayout(device, &layout_info, 0, &p.layout);
    VkComputePipelineCreateInfo info = { .sType = VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO,
        .stage = { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_COMPUTE_BIT,
            .module = cs, .pName = "main", .pSpecializationInfo = specialization },
        .layout = p.layout };
    vkCreateComputePipelines(device, VK_NULL_HANDLE, 1, &info, 0, &p.pipeline);
    VkDescriptorPoolSize size = { VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1 };
    VkDescriptorPoolCreateInfo pool_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO, .maxSets = 1, .poolSizeCount = 1, .pPoolSizes = &size };
    vkCreateDescriptorPool(device, &pool_info, 0, dpool);
    VkDescriptorSetAllocateInfo alloc = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO, .descriptorPool = *dpool,
        .descriptorSetCount = 1, .pSetLayouts = &p.set_layout };
    vkAllocateDescriptorSets(device, &alloc, set);
    VkDescriptorBufferInfo buffer_info = { b->buffer, 0, VK_WHOLE_SIZE };
    VkWriteDescriptorSet write = { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = *set, .descriptorCount = 1,
        .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &buffer_info };
    vkUpdateDescriptorSets(device, 1, &write, 0, 0);
    return p;
}

static Pipeline fill_pipeline(Buffer *b, VkDescriptorPool *dpool, VkDescriptorSet *set)
{
    VkShaderModule cs = shader(SPV_fill_comp, sizeof SPV_fill_comp);
    Pipeline p = fill_pipeline_shader(b, dpool, set, cs, 0);
    vkDestroyShaderModule(device, cs, 0);
    return p;
}

/** a compute shader into a storage buffer the guest maps */
static int test_compute(void)
{
    Buffer b = buffer(256 * 4, 1);
    memset(b.map, 0, b.size);
    VkDescriptorPool dpool;
    VkDescriptorSet set;
    Pipeline p = fill_pipeline(&b, &dpool, &set);
    VkCommandBuffer cb = begin();
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_COMPUTE, p.pipeline);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_COMPUTE, p.layout, 0, 1, &set, 0, 0);
    uint32_t base = 7;
    vkCmdPushConstants(cb, p.layout, VK_SHADER_STAGE_COMPUTE_BIT, 0, 4, &base);
    vkCmdDispatch(cb, 4, 1, 1);
    CHECK(run(cb));
    const uint32_t *values = (const uint32_t *)b.map;
    int bad = 0;
    for(uint32_t i = 0; i < 256; i++) bad += values[i] != i * 2 + 7;
    EXPECT(!bad, "the storage buffer's values");
    vkDestroyDescriptorPool(device, dpool, 0);
    pipeline_free(&p);
    buffer_free(&b);
    return 0;
}

static int test_vulkan_device_atomic(void)
{
    enum { threads = 256, workgroups = 8 };
    Buffer storage = buffer(4 * (threads + 1), 1), readback = buffer(storage.size, 1);
    if(!storage.map || !readback.map) return 1;
    memset(storage.map, 0xff, storage.size);
    ((uint32_t *)storage.map)[0] = 0;
    VkDescriptorPool dpool;
    VkDescriptorSet set;
    VkShaderModule cs = shader(SPV_vulkan_device_atomic_comp, sizeof SPV_vulkan_device_atomic_comp);
    Pipeline p = fill_pipeline_shader(&storage, &dpool, &set, cs, 0);
    if(!p.pipeline) return 1;
    VkCommandBuffer cb = begin();
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_COMPUTE, p.pipeline);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_COMPUTE, p.layout, 0, 1, &set, 0, 0);
    vkCmdDispatch(cb, workgroups, 1, 1);
    barrier(cb);
    vkCmdDispatch(cb, workgroups, 1, 1);
    barrier(cb);
    const VkBufferCopy copy = { .size = storage.size };
    vkCmdCopyBuffer(cb, storage.buffer, readback.buffer, 1, &copy);
    CHECK(run(cb));
    uint8_t seen[threads] = { 0 };
    const uint32_t *words = (const uint32_t *)readback.map;
    EXPECT(words[0] == threads * 2, "unexpected device-scope atomic sum");
    for(unsigned i = 1; i <= threads; i++)
    {
        const uint32_t old = words[i] - threads;
        EXPECT(old < threads && !seen[old], "device-scope atomic results must be a permutation of the prior values");
        if(old < threads) seen[old] = 1;
    }
    if(!failure[0]) printf("VKTEST memory-model-device-atomic ok workgroups=%u dispatches=2 counter=%u uniqueReturns=%u\n",
        workgroups, words[0], threads);
    else printf("VKTEST memory-model-device-atomic %s\n", failure);
    vkDestroyDescriptorPool(device, dpool, 0);
    pipeline_free(&p);
    vkDestroyShaderModule(device, cs, 0);
    buffer_free(&readback);
    buffer_free(&storage);
    return !!failure[0];
}

static int test_strong_cas(void)
{
    enum { threads = 64, groups = 4, words = 1 + threads * 5 };
    Buffer storage = buffer(words * 4, 1), readback = buffer(words * 4, 1);
    if(!storage.map || !readback.map) return 1;
    uint32_t *initial = (uint32_t *)storage.map;
    memset(initial, 0xff, storage.size);
    initial[0] = 0;
    for(unsigned i = 0; i < threads; i++)
    {
        initial[1 + i] = 32512 + i;
        initial[1 + threads + i] = (uint32_t)(-4608 - (int32_t)i);
    }
    VkDescriptorPool dpool;
    VkDescriptorSet set;
    const VkShaderModule cs = shader(SPV_vulkan_strong_cas_comp, sizeof SPV_vulkan_strong_cas_comp);
    Pipeline p = fill_pipeline_shader(&storage, &dpool, &set, cs, 0);
    if(!p.pipeline) return 1;
    VkCommandBuffer cb = begin();
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_COMPUTE, p.pipeline);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_COMPUTE, p.layout, 0, 1, &set, 0, 0);
    vkCmdDispatch(cb, groups, 1, 1);
    barrier(cb);
    const VkBufferCopy copy = { .size = storage.size };
    vkCmdCopyBuffer(cb, storage.buffer, readback.buffer, 1, &copy);
    CHECK(run(cb));

    const uint32_t *received = (const uint32_t *)readback.map;
    const uint32_t winner = received[0];
    EXPECT(winner >= 1 && winner <= threads, "contended compare-exchange must store a winning ticket");
    for(unsigned i = 0; i < threads; i++)
    {
        const uint32_t odd = i & 1;
        const uint32_t initial_u = 32512 + i;
        const uint32_t initial_i = (uint32_t)(-4608 - (int32_t)i);
        const uint32_t *record = received + 1 + 2 * threads + i * 3;
        EXPECT(received[1 + i] == (odd ? initial_u : 36864 + i) && record[0] == initial_u,
            "unsigned compare-exchange must update only the matching cells and return each old value");
        EXPECT(received[1 + threads + i] == (odd ? (uint32_t)(-12544 - (int32_t)i) : initial_i) && record[1] == initial_i,
            "signed compare-exchange must update only the matching cells and return each old value");
        EXPECT(record[2] == (winner == i + 1 ? 0 : winner), "only the winning invocation can observe the initial ticket");
    }
    if(!failure[0]) printf("STRONG-CAS VERIFIED workgroups=4 matches=64 mismatches=64 contest=64 winner=%u checkedWords=321\n", winner);
    vkDestroyDescriptorPool(device, dpool, 0);
    pipeline_free(&p);
    vkDestroyShaderModule(device, cs, 0);
    buffer_free(&readback);
    buffer_free(&storage);
    return !!failure[0];
}

static int test_ordered_cas(void)
{
    Buffer storage = buffer(56, 1), readback = buffer(56, 1);
    const uint32_t initial[14] = { 0, 7, 77, (uint32_t)-23 };
    memcpy(storage.map, initial, sizeof initial);
    VkDescriptorPool descriptors;
    VkDescriptorSet set;
    const VkShaderModule cs = shader(SPV_device_ordered_cas_comp, sizeof SPV_device_ordered_cas_comp);
    Pipeline p = fill_pipeline_shader(&storage, &descriptors, &set, cs, 0);
    if(!p.pipeline) return 1;
    VkCommandBuffer cb = begin();
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_COMPUTE, p.pipeline);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_COMPUTE, p.layout, 0, 1, &set, 0, 0);
    vkCmdDispatch(cb, 4, 1, 1);
    barrier(cb);
    const VkBufferCopy region = { .size = sizeof initial };
    vkCmdCopyBuffer(cb, storage.buffer, readback.buffer, 1, &region);
    CHECK(run(cb));
    const uint32_t *words = (const uint32_t *)readback.map;
    const uint32_t checksum = (uint32_t)-23;
    EXPECT(words[0] == (uint32_t)-1 && words[1] == (uint32_t)-19 && words[2] == 77 && words[3] == checksum &&
        words[4] == 77 && words[5] == checksum && words[6] == 0 && words[7] == 7, "signed min, ordered copy and device CAS release");
    unsigned acquired = 0;
    for(unsigned i = 8; i < 14; i += 2)
    {
        EXPECT((words[i] == 77 && words[i + 1] == checksum) ||
            (driver_id != VK_DRIVER_ID_MESA_VENUS && words[i] == 0 && words[i + 1] == 0), "device acquire on CAS failure");
        acquired += words[i] == 77;
    }
    if(!failure[0]) printf("VKTEST ordered CAS ok workgroups=4 acquired=%u payload=77 stride=8 copy=8 signedMin=-19\n", acquired);
    vkDestroyDescriptorPool(device, descriptors, 0);
    pipeline_free(&p);
    vkDestroyShaderModule(device, cs, 0);
    buffer_free(&readback);
    buffer_free(&storage);
    return !!failure[0];
}

static int test_workgroup_memory_order(void)
{
    enum { groups = 4, lanes = 4, words = 100, bytes = words * sizeof(uint32_t) };
    Buffer storage = buffer(bytes, 1), readback = buffer(bytes, 1);
    memset(storage.map, 0, bytes);
    VkDescriptorPool descriptors;
    VkDescriptorSet set;
    VkShaderModule cs = shader(SPV_device_workgroup_memory_comp, sizeof SPV_device_workgroup_memory_comp);
    Pipeline p = fill_pipeline_shader(&storage, &descriptors, &set, cs, 0);
    if(!p.pipeline) return 1;
    VkCommandBuffer cb = begin();
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_COMPUTE, p.pipeline);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_COMPUTE, p.layout, 0, 1, &set, 0, 0);
    vkCmdDispatch(cb, groups, 1, 1);
    barrier(cb);
    const VkBufferCopy copy = { .size = bytes };
    vkCmdCopyBuffer(cb, storage.buffer, readback.buffer, 1, &copy);
    CHECK(run(cb));
    const uint32_t *out = (const uint32_t *)readback.map;
    unsigned prior = 0, acquired = 0;
    for(unsigned g = 0; g < groups; g++) {
        EXPECT(out[32 + g] == 256 + g, "device-scope atomic exchange must publish each flag");
        for(unsigned lane = 0; lane < lanes; lane++) {
            const unsigned index = g * lanes + lane, peer = (lane + 1) % lanes;
            EXPECT(out[index] == (g + 1) * 100 + lane &&
                out[16 + index] == g * 10 + (g + 1) * 100 + 2 * peer, "workgroup and storage payload after device-scope control barrier");
            const uint32_t observed = out[36 + index];
            if(g == 0) EXPECT(observed == 0, "first group has no predecessor");
            else {
                EXPECT(observed == 255 + g || (driver_id != VK_DRIVER_ID_MESA_VENUS && observed == 0), "earlier workgroup flag");
                prior += observed != 0;
            }
            const unsigned watched = g * lanes + peer;
            const uint32_t payload = out[84 + index];
            EXPECT(out[52 + index] == 1024 + index && out[68 + index] == 4096 + index, "each lane releases its payload");
            EXPECT(payload == 4096 + watched || (driver_id != VK_DRIVER_ID_MESA_VENUS && !payload),
                "acquire of another lane's flag must make its payload visible");
            acquired += payload != 0;
        }
    }
    if(!failure[0]) printf("VKTEST workgroup memory ok groups=4 lanes=4 prior=%u acquired=%u bytes=%u\n",
        prior, acquired, (unsigned)bytes);
    vkDestroyDescriptorPool(device, descriptors, 0);
    pipeline_free(&p);
    vkDestroyShaderModule(device, cs, 0);
    buffer_free(&readback);
    buffer_free(&storage);
    return !!failure[0];
}

static int divergent_memory_order(int mixed)
{
    Buffer storage = buffer(96, 1), readback = buffer(96, 1);
    memset(storage.map, 0, 96);
    VkDescriptorPool descriptors;
    VkDescriptorSet set;
    if(mixed) for(unsigned i = 0; i < 16; i++) ((uint32_t *)storage.map)[8 + i] = 13 + i * 3;
    VkShaderModule cs = mixed ? shader(SPV_device_mixed_memory_comp, sizeof SPV_device_mixed_memory_comp) :
        shader(SPV_device_divergent_memory_comp, sizeof SPV_device_divergent_memory_comp);
    Pipeline p = fill_pipeline_shader(&storage, &descriptors, &set, cs, 0);
    if(!p.pipeline) return 1;
    VkCommandBuffer cb = begin();
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_COMPUTE, p.pipeline);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_COMPUTE, p.layout, 0, 1, &set, 0, 0);
    vkCmdDispatch(cb, 2, 2, 1);
    barrier(cb);
    const VkBufferCopy copy = { .size = 96 };
    vkCmdCopyBuffer(cb, storage.buffer, readback.buffer, 1, &copy);
    CHECK(run(cb));
    const uint32_t *out = (const uint32_t *)readback.map;
    unsigned acquired = 0;
    for(unsigned group = 0; group < 4; group++)
    {
        EXPECT(out[group] == 1 && out[4 + group] == 37 + group, "divergent producer publishes its storage payload");
        for(unsigned lane = 0; lane < 4; lane++)
        {
            const unsigned index = group * 4 + lane, peer = group * 4 + (lane + 3) % 4;
            const uint32_t carry = mixed ? (13 + 3 * index) + (1 + group % 2) * (13 + 3 * peer) : 0;
            const uint32_t payload = out[8 + index] - carry;
            if(!lane) {
                EXPECT(payload == 0, "producer observes the last lane's value after the barrier");
                continue;
            }
            EXPECT(payload == 137 + group * 2 || (driver_id != VK_DRIVER_ID_MESA_VENUS && !payload),
                "divergent acquire sees the workgroup and storage payloads from the same producer");
            acquired += payload != 0;
        }
    }
    if(!failure[0] && mixed) printf("VKTEST mixed barriers conditionalGroups=2 retainedWords=16 peerReads=24\n");
    if(!failure[0]) printf("VKTEST %s memory ok grid=2x2 lanes=4 acquired=%u bytes=96\n", mixed ? "mixed" : "divergent", acquired);
    vkDestroyDescriptorPool(device, descriptors, 0);
    pipeline_free(&p);
    vkDestroyShaderModule(device, cs, 0);
    buffer_free(&readback);
    buffer_free(&storage);
    return !!failure[0];
}

static int test_divergent_memory_order(void) { return divergent_memory_order(0); }
static int test_mixed_memory_order(void) { return divergent_memory_order(1); }

static int test_local_size_id(void)
{
    VkShaderModule cs = shader(SPV_fill_local_size_id_comp, sizeof SPV_fill_local_size_id_comp);
    Buffer b = buffer(24 * 4, 1);
    const uint32_t override = 7, base = 7;
    const VkSpecializationMapEntry entry = { .constantID = 0, .offset = 0, .size = sizeof override };
    const VkSpecializationInfo specialization = { .mapEntryCount = 1, .pMapEntries = &entry,
        .dataSize = sizeof override, .pData = &override };
    for(uint32_t specialized = 0; specialized < 2; specialized++)
    {
        memset(b.map, 0, b.size);
        VkDescriptorPool dpool;
        VkDescriptorSet set;
        Pipeline p = fill_pipeline_shader(&b, &dpool, &set, cs, specialized ? &specialization : 0);
        if(!p.pipeline) { EXPECT(0, "LocalSizeId pipeline creation"); return 1; }
        VkCommandBuffer cb = begin();
        vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_COMPUTE, p.pipeline);
        vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_COMPUTE, p.layout, 0, 1, &set, 0, 0);
        vkCmdPushConstants(cb, p.layout, VK_SHADER_STAGE_COMPUTE_BIT, 0, sizeof base, &base);
        vkCmdDispatch(cb, 2, 1, 1);
        CHECK(run(cb));
        const uint32_t *values = (const uint32_t *)b.map;
        const uint32_t threads = specialized ? 16 : 8;
        for(uint32_t i = 0; i < 24; i++)
            EXPECT(values[i] == (i < threads ? i * 2 + base : 0), "LocalSizeId invocation count");
        vkDestroyDescriptorPool(device, dpool, 0);
        pipeline_free(&p);
    }
    vkDestroyShaderModule(device, cs, 0);
    buffer_free(&b);
    return 0;
}


/** vkCmdClearAttachments: a rectangle of the color, in the render pass */
static int test_clear_attachments(void)
{
    Target t = target(0, 1, (VkClearColorValue){ 0 });
    Buffer out = buffer(SIZE * SIZE * 4, 1);
    VkCommandBuffer cb = begin();
    begin_pass(cb, &t, 1, 0, 0);
    VkClearAttachment clear = { .aspectMask = VK_IMAGE_ASPECT_COLOR_BIT, .colorAttachment = 0,
        .clearValue = { .color = { .float32 = { 0, 1, 0, 1 } } } };
    VkClearRect rect = { { { 16, 8 }, { 32, 16 } }, 0, 1 };
    vkCmdClearAttachments(cb, 1, &clear, 1, &rect);
    vkCmdEndRenderPass(cb);
    CHECK(run(cb));
    CHECK(read_target(&t, &out));
    EXPECT(pixel_is(&out, 32, 16, 0, 255, 0, 0), "inside the rectangle: its color");
    EXPECT(pixel_is(&out, 32, 30, 255, 0, 0, 0), "below it: the pass's clear");
    EXPECT(pixel_is(&out, 8, 16, 255, 0, 0, 0), "left of it");
    target_free(&t);
    buffer_free(&out);
    return 0;
}

/**
 * vkcube's shaders (glslang's SPIR-V: a combined image sampler, arrays in a
 * uniform buffer, derivatives): a triangle over the target, white texture;
 * the light is dot(lightDir, normal) = 0.707 for a flat triangle facing
 * the viewer: 180 in alpha, and vkcube's gamma makes the color 219 (as
 * lavapipe draws it)
 */
static int test_vkcube_shaders(void)
{
    if(sizeof SPV_cube_vert < 20 || sizeof SPV_cube_frag < 20) { EXPECT(0, "no vkcube shaders in the build"); return 0; }
    Target t = target(0, 1, (VkClearColorValue){ 0 });
    Buffer ubo = buffer(64 + 36 * 16 * 2, 1), texel = buffer(4, 1), out = buffer(SIZE * SIZE * 4, 1);
    float *u = (float *)ubo.map;
    memset(u, 0, ubo.size);
    for(int i = 0; i < 4; i++) u[i * 5] = 1;
    const float corners[3][4] = { { -1, -1, 0.5f, 1 }, { 3, -1, 0.5f, 1 }, { -1, 3, 0.5f, 1 } };
    memcpy(u + 16, corners, sizeof corners);
    memset(texel.map, 255, 4);
    Image tex = image(VK_FORMAT_R8G8B8A8_UNORM, 1, 1, 1, VK_SAMPLE_COUNT_1_BIT, VK_IMAGE_USAGE_SAMPLED_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT);
    VkImageView view = view_of(&tex, VK_IMAGE_ASPECT_COLOR_BIT);
    VkSamplerCreateInfo sampler_info = { .sType = VK_STRUCTURE_TYPE_SAMPLER_CREATE_INFO, .magFilter = VK_FILTER_LINEAR, .minFilter = VK_FILTER_LINEAR,
        .addressModeU = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE, .addressModeV = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE,
        .addressModeW = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE, .maxLod = 1 };
    VkSampler sampler;
    vkCreateSampler(device, &sampler_info, 0, &sampler);
    VkDescriptorSetLayoutBinding bindings[2] = {
        { 0, VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER, 1, VK_SHADER_STAGE_VERTEX_BIT, 0 },
        { 1, VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER, 1, VK_SHADER_STAGE_FRAGMENT_BIT, 0 },
    };
    VkDescriptorSetLayoutCreateInfo set_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO, .bindingCount = 2, .pBindings = bindings };
    VkDescriptorSetLayout set_layout;
    vkCreateDescriptorSetLayout(device, &set_info, 0, &set_layout);
    VkPipelineLayoutCreateInfo layout_info = { .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO, .setLayoutCount = 1, .pSetLayouts = &set_layout };
    VkPipelineLayout pipeline_layout;
    vkCreatePipelineLayout(device, &layout_info, 0, &pipeline_layout);
    VkShaderModule vs = shader(SPV_cube_vert, sizeof SPV_cube_vert), fs = shader(SPV_cube_frag, sizeof SPV_cube_frag);
    VkPipelineShaderStageCreateInfo stages[2] = {
        { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_VERTEX_BIT, .module = vs, .pName = "main" },
        { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_FRAGMENT_BIT, .module = fs, .pName = "main" },
    };
    VkPipelineVertexInputStateCreateInfo vertex = { .sType = VK_STRUCTURE_TYPE_PIPELINE_VERTEX_INPUT_STATE_CREATE_INFO };
    VkPipelineInputAssemblyStateCreateInfo assembly = { .sType = VK_STRUCTURE_TYPE_PIPELINE_INPUT_ASSEMBLY_STATE_CREATE_INFO,
        .topology = VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST };
    VkPipelineViewportStateCreateInfo viewport = { .sType = VK_STRUCTURE_TYPE_PIPELINE_VIEWPORT_STATE_CREATE_INFO, .viewportCount = 1, .scissorCount = 1 };
    VkPipelineRasterizationStateCreateInfo raster = { .sType = VK_STRUCTURE_TYPE_PIPELINE_RASTERIZATION_STATE_CREATE_INFO, .lineWidth = 1 };
    VkPipelineMultisampleStateCreateInfo ms = { .sType = VK_STRUCTURE_TYPE_PIPELINE_MULTISAMPLE_STATE_CREATE_INFO, .rasterizationSamples = VK_SAMPLE_COUNT_1_BIT };
    VkPipelineColorBlendAttachmentState attachment = { .colorWriteMask = 0xF };
    VkPipelineColorBlendStateCreateInfo blend = { .sType = VK_STRUCTURE_TYPE_PIPELINE_COLOR_BLEND_STATE_CREATE_INFO, .attachmentCount = 1, .pAttachments = &attachment };
    VkDynamicState dynamic_states[2] = { VK_DYNAMIC_STATE_VIEWPORT, VK_DYNAMIC_STATE_SCISSOR };
    VkPipelineDynamicStateCreateInfo dynamic = { .sType = VK_STRUCTURE_TYPE_PIPELINE_DYNAMIC_STATE_CREATE_INFO, .dynamicStateCount = 2, .pDynamicStates = dynamic_states };
    VkGraphicsPipelineCreateInfo info = { .sType = VK_STRUCTURE_TYPE_GRAPHICS_PIPELINE_CREATE_INFO, .stageCount = 2, .pStages = stages,
        .pVertexInputState = &vertex, .pInputAssemblyState = &assembly, .pViewportState = &viewport, .pRasterizationState = &raster,
        .pMultisampleState = &ms, .pColorBlendState = &blend, .pDynamicState = &dynamic, .layout = pipeline_layout, .renderPass = t.pass };
    VkPipeline pipeline;
    vkCreateGraphicsPipelines(device, VK_NULL_HANDLE, 1, &info, 0, &pipeline);
    VkDescriptorPoolSize sizes[2] = { { VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER, 1 }, { VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER, 1 } };
    VkDescriptorPoolCreateInfo pool_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO, .maxSets = 1, .poolSizeCount = 2, .pPoolSizes = sizes };
    VkDescriptorPool dpool;
    vkCreateDescriptorPool(device, &pool_info, 0, &dpool);
    VkDescriptorSetAllocateInfo alloc = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO, .descriptorPool = dpool, .descriptorSetCount = 1, .pSetLayouts = &set_layout };
    VkDescriptorSet set;
    vkAllocateDescriptorSets(device, &alloc, &set);
    VkDescriptorBufferInfo buffer_info = { ubo.buffer, 0, VK_WHOLE_SIZE };
    VkDescriptorImageInfo image_info = { .sampler = sampler, .imageView = view, .imageLayout = VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL };
    VkWriteDescriptorSet writes[2] = {
        { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = set, .dstBinding = 0, .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER, .pBufferInfo = &buffer_info },
        { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = set, .dstBinding = 1, .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER, .pImageInfo = &image_info },
    };
    vkUpdateDescriptorSets(device, 2, writes, 0, 0);
    VkCommandBuffer cb = begin();
    layout(cb, tex.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL);
    VkBufferImageCopy copy = { .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .imageExtent = { 1, 1, 1 } };
    vkCmdCopyBufferToImage(cb, texel.buffer, tex.image, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, 1, &copy);
    layout(cb, tex.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL);
    begin_pass(cb, &t, 0, 0, 0);
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, pipeline);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, pipeline_layout, 0, 1, &set, 0, 0);
    vkCmdDraw(cb, 3, 1, 0, 0);
    vkCmdEndRenderPass(cb);
    CHECK(run(cb));
    CHECK(read_target(&t, &out));
    const uint8_t *c = pixel(&out, 32, 32);
    printf("VKTEST vkcube-shaders: center %d,%d,%d,%d\n", c[0], c[1], c[2], c[3]);
    EXPECT(pixel_is(&out, 32, 32, 219, 219, 219, 3) && near(c[3], 180, 3), "lit white: dot(lightDir, normal)");
    vkDestroyPipeline(device, pipeline, 0);
    vkDestroyDescriptorPool(device, dpool, 0);
    vkDestroyPipelineLayout(device, pipeline_layout, 0);
    vkDestroyDescriptorSetLayout(device, set_layout, 0);
    vkDestroyShaderModule(device, vs, 0);
    vkDestroyShaderModule(device, fs, 0);
    vkDestroySampler(device, sampler, 0);
    vkDestroyImageView(device, view, 0);
    image_free(&tex);
    target_free(&t);
    buffer_free(&ubo); buffer_free(&texel); buffer_free(&out);
    return 0;
}


/** draws flat.vert's rectangles with `p` into `t`, the pass begun with these contents */
static void begin_flat(VkCommandBuffer cb, Target *t, Pipeline *p, VkDescriptorSet set, Buffer *vb)
{
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, p->pipeline);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, p->layout, 0, 1, &set, 0, 0);
    VkDeviceSize offset = 0;
    vkCmdBindVertexBuffers(cb, 0, 1, &vb->buffer, &offset);
    float push[4] = { 0, 0, 1, 0 };
    vkCmdPushConstants(cb, p->layout, VK_SHADER_STAGE_VERTEX_BIT, 0, 16, push);
    VkViewport viewport = { 0, 0, SIZE, SIZE, 0, 1 };
    VkRect2D scissor = { { 0, 0 }, { SIZE, SIZE } };
    vkCmdSetViewport(cb, 0, 1, &viewport);
    vkCmdSetScissor(cb, 0, 1, &scissor);
}

/**
 * Occlusion queries (the samples a draw covers: precise), timestamps, and
 * vkCmdCopyQueryPoolResults with availability
 */
static int test_queries(void)
{
    Target t = target(0, 1, (VkClearColorValue){ 0 });
    Pipeline p = flat_pipeline(&t, VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST, 0, 0);
    Buffer vb = buffer(12 * 28, 1), ubo = buffer(256, 1), copied = buffer(64, 1);
    // 32 x 32 pixels; then one off the target
    rectangle((float *)vb.map, -0.5f, -0.5f, 0.5f, 0.5f, 0.5f, 1, 1, 1, 1);
    rectangle((float *)vb.map + 42, 2, 2, 3, 3, 0.5f, 1, 1, 1, 1);
    float tint[4] = { 1, 1, 1, 1 };
    memcpy(ubo.map, tint, sizeof tint);
    memset(copied.map, 0xEE, 64);
    VkDescriptorPool dpool;
    VkDescriptorSet set = uniform_set(&p, &dpool, &ubo);
    VkQueryPoolCreateInfo occlusion_info = { .sType = VK_STRUCTURE_TYPE_QUERY_POOL_CREATE_INFO, .queryType = VK_QUERY_TYPE_OCCLUSION, .queryCount = 2 };
    VkQueryPoolCreateInfo time_info = { .sType = VK_STRUCTURE_TYPE_QUERY_POOL_CREATE_INFO, .queryType = VK_QUERY_TYPE_TIMESTAMP, .queryCount = 2 };
    VkQueryPool occlusion, times;
    CHECK(vkCreateQueryPool(device, &occlusion_info, 0, &occlusion));
    CHECK(vkCreateQueryPool(device, &time_info, 0, &times));
    VkCommandBuffer cb = begin();
    vkCmdResetQueryPool(cb, occlusion, 0, 2);
    vkCmdResetQueryPool(cb, times, 0, 2);
    vkCmdWriteTimestamp(cb, VK_PIPELINE_STAGE_TOP_OF_PIPE_BIT, times, 0);
    begin_pass(cb, &t, 0, 0, 0);
    begin_flat(cb, &t, &p, set, &vb);
    vkCmdBeginQuery(cb, occlusion, 0, VK_QUERY_CONTROL_PRECISE_BIT);
    vkCmdDraw(cb, 6, 1, 0, 0);
    vkCmdEndQuery(cb, occlusion, 0);
    vkCmdBeginQuery(cb, occlusion, 1, VK_QUERY_CONTROL_PRECISE_BIT);
    vkCmdDraw(cb, 6, 1, 6, 0);
    vkCmdEndQuery(cb, occlusion, 1);
    vkCmdEndRenderPass(cb);
    vkCmdWriteTimestamp(cb, VK_PIPELINE_STAGE_BOTTOM_OF_PIPE_BIT, times, 1);
    vkCmdCopyQueryPoolResults(cb, occlusion, 0, 2, copied.buffer, 0, 16, VK_QUERY_RESULT_64_BIT | VK_QUERY_RESULT_WITH_AVAILABILITY_BIT);
    vkCmdCopyQueryPoolResults(cb, occlusion, 0, 1, copied.buffer, 32, 8, VK_QUERY_RESULT_WAIT_BIT);
    CHECK(run(cb));
    uint64_t samples[2] = { 0 }, stamps[2] = { 0 };
    CHECK(vkGetQueryPoolResults(device, occlusion, 0, 2, sizeof samples, samples, 8, VK_QUERY_RESULT_64_BIT | VK_QUERY_RESULT_WAIT_BIT));
    CHECK(vkGetQueryPoolResults(device, times, 0, 2, sizeof stamps, stamps, 8, VK_QUERY_RESULT_64_BIT | VK_QUERY_RESULT_WAIT_BIT));
    printf("VKTEST queries: samples %llu %llu, timestamps %llu %llu\n", (unsigned long long)samples[0], (unsigned long long)samples[1],
        (unsigned long long)stamps[0], (unsigned long long)stamps[1]);
    // (without occlusionQueryPrecise, any number but 0 says samples passed)
    VkPhysicalDeviceFeatures features;
    vkGetPhysicalDeviceFeatures(physical, &features);
    EXPECT(features.occlusionQueryPrecise ? samples[0] == 32 * 32 : samples[0] > 0, "the rectangle's samples");
    EXPECT(samples[1] == 0, "none off the target");
    EXPECT(stamps[1] >= stamps[0] && stamps[0], "timestamps in order");
    const uint64_t *c = (const uint64_t *)copied.map;
    const uint32_t *c32 = (const uint32_t *)copied.map;
    EXPECT(c[0] == samples[0] && c[1] == 1 && c[2] == 0 && c[3] == 1, "copied: results and availability");
    EXPECT(c32[8] == samples[0] && c32[9] == 0xEEEEEEEE, "copied: 32 bits, nothing after");
    vkDestroyQueryPool(device, occlusion, 0);
    vkDestroyQueryPool(device, times, 0);
    vkDestroyDescriptorPool(device, dpool, 0);
    pipeline_free(&p);
    target_free(&t);
    buffer_free(&vb); buffer_free(&ubo); buffer_free(&copied);
    return 0;
}

/** a render pass whose draw is in a secondary command buffer */
static int test_secondary(void)
{
    Target t = target(0, 1, (VkClearColorValue){ 0 });
    Pipeline p = flat_pipeline(&t, VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST, 0, 0);
    Buffer vb = buffer(6 * 28, 1), ubo = buffer(256, 1), out = buffer(SIZE * SIZE * 4, 1);
    rectangle((float *)vb.map, 0, 0, 1, 1, 0.5f, 0, 1, 1, 1);
    float tint[4] = { 1, 1, 1, 1 };
    memcpy(ubo.map, tint, sizeof tint);
    VkDescriptorPool dpool;
    VkDescriptorSet set = uniform_set(&p, &dpool, &ubo);
    VkCommandBuffer secondary;
    VkCommandBufferAllocateInfo alloc = { .sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO, .commandPool = pool,
        .level = VK_COMMAND_BUFFER_LEVEL_SECONDARY, .commandBufferCount = 1 };
    CHECK(vkAllocateCommandBuffers(device, &alloc, &secondary));
    VkCommandBufferInheritanceInfo inheritance = { .sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_INHERITANCE_INFO, .renderPass = t.pass,
        .subpass = 0, .framebuffer = t.framebuffer };
    VkCommandBufferBeginInfo begin_info = { .sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO,
        .flags = VK_COMMAND_BUFFER_USAGE_RENDER_PASS_CONTINUE_BIT, .pInheritanceInfo = &inheritance };
    CHECK(vkBeginCommandBuffer(secondary, &begin_info));
    begin_flat(secondary, &t, &p, set, &vb);
    vkCmdDraw(secondary, 6, 1, 0, 0);
    CHECK(vkEndCommandBuffer(secondary));
    VkCommandBuffer cb = begin();
    VkClearValue clear = { .color = { .float32 = { 1, 0, 0, 1 } } };
    VkRenderPassBeginInfo info = { .sType = VK_STRUCTURE_TYPE_RENDER_PASS_BEGIN_INFO, .renderPass = t.pass, .framebuffer = t.framebuffer,
        .renderArea = { { 0, 0 }, { SIZE, SIZE } }, .clearValueCount = 1, .pClearValues = &clear };
    vkCmdBeginRenderPass(cb, &info, VK_SUBPASS_CONTENTS_SECONDARY_COMMAND_BUFFERS);
    vkCmdExecuteCommands(cb, 1, &secondary);
    vkCmdEndRenderPass(cb);
    CHECK(run(cb));
    CHECK(read_target(&t, &out));
    EXPECT(pixel_is(&out, 48, 48, 0, 255, 255, 0), "the secondary's rectangle");
    EXPECT(pixel_is(&out, 16, 16, 255, 0, 0, 0), "the pass's clear around it");
    vkFreeCommandBuffers(device, pool, 1, &secondary);
    vkDestroyDescriptorPool(device, dpool, 0);
    pipeline_free(&p);
    target_free(&t);
    buffer_free(&vb); buffer_free(&ubo); buffer_free(&out);
    return 0;
}

/** vkCmdDrawIndirect (two draws from one buffer) and vkCmdDrawIndexedIndirect */
static int test_indirect(void)
{
    Target t = target(0, 1, (VkClearColorValue){ 0 });
    Pipeline p = flat_pipeline(&t, VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST, 0, 0);
    Buffer vb = buffer(18 * 28, 1), ubo = buffer(256, 1), ib = buffer(6 * 2, 1), args = buffer(64, 1), out = buffer(SIZE * SIZE * 4, 1);
    rectangle((float *)vb.map, -1, -1, 0, 0, 0.5f, 1, 0, 0, 1);
    rectangle((float *)vb.map + 42, 0, -1, 1, 0, 0.5f, 0, 1, 0, 1);
    rectangle((float *)vb.map + 84, -1, 0, 0, 1, 0.5f, 0, 0, 1, 1);
    const uint16_t indices[6] = { 0, 1, 2, 3, 4, 5 };
    memcpy(ib.map, indices, sizeof indices);
    float tint[4] = { 1, 1, 1, 1 };
    memcpy(ubo.map, tint, sizeof tint);
    // two VkDrawIndirectCommand (stride 16), then a VkDrawIndexedIndirectCommand at 32 (vertex offset 12)
    uint32_t *a = (uint32_t *)args.map;
    const uint32_t draws[8] = { 6, 1, 0, 0, 6, 1, 6, 0 };
    memcpy(a, draws, sizeof draws);
    a[8] = 6; a[9] = 1; a[10] = 0; a[11] = 12; a[12] = 0;
    VkDescriptorPool dpool;
    VkDescriptorSet set = uniform_set(&p, &dpool, &ubo);
    VkCommandBuffer cb = begin();
    begin_pass(cb, &t, 0, 0, 0);
    begin_flat(cb, &t, &p, set, &vb);
    vkCmdDrawIndirect(cb, args.buffer, 0, 2, 16);
    vkCmdBindIndexBuffer(cb, ib.buffer, 0, VK_INDEX_TYPE_UINT16);
    vkCmdDrawIndexedIndirect(cb, args.buffer, 32, 1, 20);
    vkCmdEndRenderPass(cb);
    CHECK(run(cb));
    CHECK(read_target(&t, &out));
    EXPECT(pixel_is(&out, 16, 16, 255, 0, 0, 0), "the first indirect draw");
    EXPECT(pixel_is(&out, 48, 16, 0, 255, 0, 0), "the second one");
    EXPECT(pixel_is(&out, 16, 48, 0, 0, 255, 0), "the indexed one");
    EXPECT(pixel_is(&out, 48, 48, 0, 0, 0, 0), "nothing else");
    vkDestroyDescriptorPool(device, dpool, 0);
    pipeline_free(&p);
    target_free(&t);
    buffer_free(&vb); buffer_free(&ubo); buffer_free(&ib); buffer_free(&args); buffer_free(&out);
    return 0;
}

static void mip_layout(VkCommandBuffer cb, VkImage image, uint32_t mip, VkImageLayout from, VkImageLayout to)
{
    VkImageMemoryBarrier b = { .sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER, .srcAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT,
        .dstAccessMask = VK_ACCESS_TRANSFER_READ_BIT, .oldLayout = from, .newLayout = to,
        .srcQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED, .dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED, .image = image,
        .subresourceRange = { VK_IMAGE_ASPECT_COLOR_BIT, mip, 1, 0, 1 } };
    vkCmdPipelineBarrier(cb, VK_PIPELINE_STAGE_TRANSFER_BIT, VK_PIPELINE_STAGE_TRANSFER_BIT, 0, 0, 0, 0, 0, 1, &b);
}

/** a mip chain made by linear blits, mip by mip (as vkcube and most engines make theirs) */
static int test_mipmaps(void)
{
    Image img = image(VK_FORMAT_R8G8B8A8_UNORM, 8, 8, 4, VK_SAMPLE_COUNT_1_BIT, VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT);
    Buffer texels = buffer(8 * 8 * 4, 1), out = buffer(4 * 4 * 4, 1);
    // left half red, right half blue
    for(int y = 0; y < 8; y++)
        for(int x = 0; x < 8; x++)
        {
            uint8_t *t = texels.map + (y * 8 + x) * 4;
            t[0] = x < 4 ? 255 : 0; t[1] = 0; t[2] = x < 4 ? 0 : 255; t[3] = 255;
        }
    VkCommandBuffer cb = begin();
    layout(cb, img.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL);
    VkBufferImageCopy copy = { .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .imageExtent = { 8, 8, 1 } };
    vkCmdCopyBufferToImage(cb, texels.buffer, img.image, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, 1, &copy);
    for(uint32_t mip = 1; mip < 4; mip++)
    {
        mip_layout(cb, img.image, mip - 1, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL);
        int32_t from = 8 >> (mip - 1), to = 8 >> mip;
        VkImageBlit blit = { .srcSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, mip - 1, 0, 1 }, .srcOffsets = { { 0, 0, 0 }, { from, from, 1 } },
            .dstSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, mip, 0, 1 }, .dstOffsets = { { 0, 0, 0 }, { to, to, 1 } } };
        vkCmdBlitImage(cb, img.image, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, img.image, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, 1, &blit, VK_FILTER_LINEAR);
    }
    mip_layout(cb, img.image, 3, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL);
    VkBufferImageCopy back[2] = {
        { .bufferOffset = 0, .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 1, 0, 1 }, .imageExtent = { 4, 4, 1 } },
        { .bufferOffset = 0, .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 3, 0, 1 }, .imageExtent = { 1, 1, 1 } },
    };
    vkCmdCopyImageToBuffer(cb, img.image, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, out.buffer, 1, &back[0]);
    CHECK(run(cb));
    const uint8_t *m1 = out.map;
    EXPECT(near(m1[0], 255, 1) && near(m1[2], 0, 1) && near(m1[12 + 2], 255, 1), "mip 1: still red and blue halves");
    cb = begin();
    vkCmdCopyImageToBuffer(cb, img.image, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, out.buffer, 1, &back[1]);
    CHECK(run(cb));
    printf("VKTEST mipmaps: mip 3 %d,%d,%d,%d\n", out.map[0], out.map[1], out.map[2], out.map[3]);
    EXPECT(near(out.map[0], 128, 2) && near(out.map[2], 128, 2) && out.map[3] == 255, "mip 3 (1x1): the average, purple");
    image_free(&img);
    buffer_free(&texels); buffer_free(&out);
    return 0;
}

/** a compute shader's imageStore into a storage image */
static int test_storage_image(void)
{
    Image img = image(VK_FORMAT_R8G8B8A8_UNORM, 16, 16, 1, VK_SAMPLE_COUNT_1_BIT, VK_IMAGE_USAGE_STORAGE_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT);
    VkImageView view = view_of(&img, VK_IMAGE_ASPECT_COLOR_BIT);
    Buffer out = buffer(16 * 16 * 4, 1);
    VkDescriptorSetLayoutBinding binding = { 0, VK_DESCRIPTOR_TYPE_STORAGE_IMAGE, 1, VK_SHADER_STAGE_COMPUTE_BIT, 0 };
    VkDescriptorSetLayoutCreateInfo set_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO, .bindingCount = 1, .pBindings = &binding };
    VkDescriptorSetLayout set_layout;
    vkCreateDescriptorSetLayout(device, &set_info, 0, &set_layout);
    VkPipelineLayoutCreateInfo layout_info = { .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO, .setLayoutCount = 1, .pSetLayouts = &set_layout };
    VkPipelineLayout pipeline_layout;
    vkCreatePipelineLayout(device, &layout_info, 0, &pipeline_layout);
    VkShaderModule cs = shader(SPV_store_comp, sizeof SPV_store_comp);
    VkComputePipelineCreateInfo info = { .sType = VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO,
        .stage = { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_COMPUTE_BIT, .module = cs, .pName = "main" },
        .layout = pipeline_layout };
    VkPipeline pipeline;
    CHECK(vkCreateComputePipelines(device, VK_NULL_HANDLE, 1, &info, 0, &pipeline));
    VkDescriptorPoolSize size = { VK_DESCRIPTOR_TYPE_STORAGE_IMAGE, 1 };
    VkDescriptorPoolCreateInfo pool_info = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO, .maxSets = 1, .poolSizeCount = 1, .pPoolSizes = &size };
    VkDescriptorPool dpool;
    vkCreateDescriptorPool(device, &pool_info, 0, &dpool);
    VkDescriptorSetAllocateInfo alloc = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO, .descriptorPool = dpool, .descriptorSetCount = 1, .pSetLayouts = &set_layout };
    VkDescriptorSet set;
    vkAllocateDescriptorSets(device, &alloc, &set);
    VkDescriptorImageInfo image_info = { .imageView = view, .imageLayout = VK_IMAGE_LAYOUT_GENERAL };
    VkWriteDescriptorSet write = { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = set, .descriptorCount = 1,
        .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_IMAGE, .pImageInfo = &image_info };
    vkUpdateDescriptorSets(device, 1, &write, 0, 0);
    VkCommandBuffer cb = begin();
    layout(cb, img.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_COMPUTE, pipeline);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_COMPUTE, pipeline_layout, 0, 1, &set, 0, 0);
    vkCmdDispatch(cb, 2, 2, 1);
    barrier(cb);
    VkBufferImageCopy copy = { .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .imageExtent = { 16, 16, 1 } };
    vkCmdCopyImageToBuffer(cb, img.image, VK_IMAGE_LAYOUT_GENERAL, out.buffer, 1, &copy);
    CHECK(run(cb));
    const uint8_t *px = out.map + (5 * 16 + 10) * 4;
    printf("VKTEST storage-image: (10, 5) %d,%d,%d,%d\n", px[0], px[1], px[2], px[3]);
    EXPECT(near(px[0], 170, 1) && near(px[1], 85, 1) && near(px[2], 128, 1) && px[3] == 255, "the stored color of (10, 5)");
    vkDestroyPipeline(device, pipeline, 0);
    vkDestroyDescriptorPool(device, dpool, 0);
    vkDestroyPipelineLayout(device, pipeline_layout, 0);
    vkDestroyDescriptorSetLayout(device, set_layout, 0);
    vkDestroyShaderModule(device, cs, 0);
    vkDestroyImageView(device, view, 0);
    image_free(&img);
    buffer_free(&out);
    return 0;
}


/** VK_KHR_dynamic_rendering: a clear and a draw into an image view, no render pass object */
static int test_dynamic_rendering(void)
{
    if(!dynamic_rendering) { EXPECT(0, "dynamicRendering is not offered"); return 0; }
    const int core = requested_api >= VK_API_VERSION_1_3;
    PFN_vkCmdBeginRendering begin_rendering = (PFN_vkCmdBeginRendering)vkGetDeviceProcAddr(device, core ? "vkCmdBeginRendering" : "vkCmdBeginRenderingKHR");
    PFN_vkCmdEndRendering end_rendering = (PFN_vkCmdEndRendering)vkGetDeviceProcAddr(device, core ? "vkCmdEndRendering" : "vkCmdEndRenderingKHR");
    if(!begin_rendering || !end_rendering) { EXPECT(0, "no vkCmdBeginRenderingKHR"); return 0; }
    Image color = image(VK_FORMAT_R8G8B8A8_UNORM, SIZE, SIZE, 1, VK_SAMPLE_COUNT_1_BIT, VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT);
    VkImageView view = view_of(&color, VK_IMAGE_ASPECT_COLOR_BIT);
    Target t = { .samples = 1 };
    VkFormat format = VK_FORMAT_R8G8B8A8_UNORM;
    VkPipelineRenderingCreateInfo rendering = { .sType = VK_STRUCTURE_TYPE_PIPELINE_RENDERING_CREATE_INFO, .colorAttachmentCount = 1,
        .pColorAttachmentFormats = &format };
    flat_next = &rendering;
    Pipeline p = flat_pipeline(&t, VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST, 0, 0);
    flat_next = 0;
    Buffer vb = buffer(6 * 28, 1), ubo = buffer(256, 1), out = buffer(SIZE * SIZE * 4, 1);
    rectangle((float *)vb.map, -1, -1, 0, 0, 0.5f, 1, 1, 0, 1);
    float tint[4] = { 1, 1, 1, 1 };
    memcpy(ubo.map, tint, sizeof tint);
    VkDescriptorPool dpool;
    VkDescriptorSet set = uniform_set(&p, &dpool, &ubo);
    VkCommandBuffer cb = begin();
    layout(cb, color.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL);
    VkRenderingAttachmentInfo attachment = { .sType = VK_STRUCTURE_TYPE_RENDERING_ATTACHMENT_INFO, .imageView = view,
        .imageLayout = VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL, .loadOp = VK_ATTACHMENT_LOAD_OP_CLEAR, .storeOp = VK_ATTACHMENT_STORE_OP_STORE,
        .clearValue = { .color = { .float32 = { 0, 0, 1, 1 } } } };
    VkRenderingInfo info = { .sType = VK_STRUCTURE_TYPE_RENDERING_INFO, .renderArea = { { 0, 0 }, { SIZE, SIZE } }, .layerCount = 1,
        .colorAttachmentCount = 1, .pColorAttachments = &attachment };
    begin_rendering(cb, &info);
    begin_flat(cb, &t, &p, set, &vb);
    vkCmdDraw(cb, 6, 1, 0, 0);
    end_rendering(cb);
    layout(cb, color.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL);
    VkBufferImageCopy copy = { .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .imageExtent = { SIZE, SIZE, 1 } };
    vkCmdCopyImageToBuffer(cb, color.image, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, out.buffer, 1, &copy);
    CHECK(run(cb));
    EXPECT(pixel_is(&out, 16, 16, 255, 255, 0, 0), "the rectangle");
    EXPECT(pixel_is(&out, 48, 48, 0, 0, 255, 0), "the clear");
    vkDestroyDescriptorPool(device, dpool, 0);
    pipeline_free(&p);
    vkDestroyImageView(device, view, 0);
    image_free(&color);
    buffer_free(&vb); buffer_free(&ubo); buffer_free(&out);
    return 0;
}

static int test_suspended_resolve(void)
{
    PFN_vkCmdBeginRendering begin_rendering = (PFN_vkCmdBeginRendering)vkGetDeviceProcAddr(device, "vkCmdBeginRendering");
    PFN_vkCmdEndRendering end_rendering = (PFN_vkCmdEndRendering)vkGetDeviceProcAddr(device, "vkCmdEndRendering");
    if(!begin_rendering || !end_rendering) { EXPECT(0, "core dynamic rendering is required"); return 1; }
    const VkFormat format = VK_FORMAT_R8G8B8A8_UNORM;
    const VkImageUsageFlags usage = VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT;
    Image color = image(format, 4, 2, 1, VK_SAMPLE_COUNT_4_BIT, usage);
    Image resolved = image(format, 4, 2, 1, VK_SAMPLE_COUNT_1_BIT, usage | VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT);
    VkImageView color_view = view_of(&color, VK_IMAGE_ASPECT_COLOR_BIT), resolved_view = view_of(&resolved, VK_IMAGE_ASPECT_COLOR_BIT);
    const VkRenderingAttachmentInfo attachment = { .sType = VK_STRUCTURE_TYPE_RENDERING_ATTACHMENT_INFO, .imageView = color_view,
        .imageLayout = VK_IMAGE_LAYOUT_GENERAL, .resolveMode = VK_RESOLVE_MODE_AVERAGE_BIT, .resolveImageView = resolved_view,
        .resolveImageLayout = VK_IMAGE_LAYOUT_GENERAL, .loadOp = VK_ATTACHMENT_LOAD_OP_CLEAR, .storeOp = VK_ATTACHMENT_STORE_OP_DONT_CARE,
        .clearValue.color.float32 = { 1, 0, 1, 1 } };
    VkRenderingInfo info = { .sType = VK_STRUCTURE_TYPE_RENDERING_INFO, .flags = VK_RENDERING_SUSPENDING_BIT,
        .renderArea = { { 1, 0 }, { 2, 2 } }, .layerCount = 1, .colorAttachmentCount = 1, .pColorAttachments = &attachment };
    VkClearAttachment clear = { .aspectMask = VK_IMAGE_ASPECT_COLOR_BIT, .clearValue.color.float32 = { 1, 0, 0, 1 } };
    VkClearRect rect = { .rect = { { 1, 0 }, { 1, 2 } }, .layerCount = 1 };
    const VkImageSubresourceRange range = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1 };
    const VkClearColorValue green = { .float32 = { 0, 1, 0, 1 } };
    VkCommandBuffer cb = begin();
    layout(cb, color.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    layout(cb, resolved.image, VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL);
    vkCmdClearColorImage(cb, resolved.image, VK_IMAGE_LAYOUT_GENERAL, &green, 1, &range);
    barrier(cb);
    begin_rendering(cb, &info);
    vkCmdClearAttachments(cb, 1, &clear, 1, &rect);
    end_rendering(cb);
    info.flags = VK_RENDERING_RESUMING_BIT;
    clear.clearValue.color.float32[0] = 0;
    clear.clearValue.color.float32[2] = 1;
    rect.rect.offset.x = 2;
    begin_rendering(cb, &info);
    vkCmdClearAttachments(cb, 1, &clear, 1, &rect);
    end_rendering(cb);
    barrier(cb);
    Buffer out = buffer(32, 1);
    const VkBufferImageCopy copy = { .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 }, .imageExtent = { 4, 2, 1 } };
    vkCmdCopyImageToBuffer(cb, resolved.image, VK_IMAGE_LAYOUT_GENERAL, out.buffer, 1, &copy);
    CHECK(run(cb));
    const uint8_t row[16] = { 0, 255, 0, 255, 255, 0, 0, 255, 0, 0, 255, 255, 0, 255, 0, 255 };
    EXPECT(!memcmp(out.map, row, 16) && !memcmp(out.map + 16, row, 16), "partial resolve preserves both segments and pixels outside the render area");
    if(!failure[0]) printf("VKTEST suspended resolve ok samples=4 segments=2 bytes=32\n");
    buffer_free(&out);
    vkDestroyImageView(device, resolved_view, 0);
    vkDestroyImageView(device, color_view, 0);
    image_free(&resolved);
    image_free(&color);
    return !!failure[0];
}

static int test_capabilities(void)
{
    VkPhysicalDeviceVulkan13Features core13 = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_3_FEATURES };
    VkPhysicalDeviceVulkan12Features core12 = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_2_FEATURES, .pNext = &core13 };
    VkPhysicalDeviceFeatures2 features = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_FEATURES_2, .pNext = &core12 };
    vkGetPhysicalDeviceFeatures2(physical, &features);
    VkPhysicalDeviceTimelineSemaphoreFeaturesKHR timeline = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_TIMELINE_SEMAPHORE_FEATURES_KHR };
    VkPhysicalDeviceDynamicRenderingFeaturesKHR rendering = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_DYNAMIC_RENDERING_FEATURES_KHR, .pNext = &timeline };
    VkPhysicalDeviceHostQueryResetFeaturesEXT reset = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_HOST_QUERY_RESET_FEATURES_EXT, .pNext = &rendering };
    features.pNext = &reset;
    vkGetPhysicalDeviceFeatures2(physical, &features);
    EXPECT(core12.timelineSemaphore && core12.timelineSemaphore == timeline.timelineSemaphore, "timeline core and extension query");
    EXPECT(core13.dynamicRendering && core13.dynamicRendering == rendering.dynamicRendering, "rendering core and extension query");
    EXPECT(core12.hostQueryReset && core12.hostQueryReset == reset.hostQueryReset, "host reset core and extension query");
    if(requested_api >= VK_API_VERSION_1_2)
    {
        VkPhysicalDeviceVulkan11Features core11 = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_1_FEATURES };
        features.pNext = &core11;
        vkGetPhysicalDeviceFeatures2(physical, &features);
        EXPECT(core11.multiview && features.features.robustBufferAccess, "required inherited features");
        EXPECT(core12.subgroupBroadcastDynamicId && core12.imagelessFramebuffer && core12.uniformBufferStandardLayout &&
            core12.shaderSubgroupExtendedTypes && core12.separateDepthStencilLayouts, "required Vulkan 1.2 features");
    }
    if(requested_api >= VK_API_VERSION_1_3)
    {
        // Create a separate device with the required promoted structures
        // and no extension names, so extension-only support cannot pass.
        VkPhysicalDeviceVulkan13Features required13 = {
            .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_3_FEATURES,
            .shaderTerminateInvocation = VK_TRUE, .shaderDemoteToHelperInvocation = VK_TRUE,
            .privateData = VK_TRUE, .pipelineCreationCacheControl = VK_TRUE, .synchronization2 = VK_TRUE,
            .shaderZeroInitializeWorkgroupMemory = VK_TRUE, .robustImageAccess = VK_TRUE,
            .subgroupSizeControl = VK_TRUE, .computeFullSubgroups = VK_TRUE, .dynamicRendering = VK_TRUE,
            .shaderIntegerDotProduct = VK_TRUE, .maintenance4 = VK_TRUE, .inlineUniformBlock = VK_TRUE,
        };
        VkPhysicalDeviceVulkan12Features required12 = {
            .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_2_FEATURES, .pNext = &required13,
            .vulkanMemoryModel = VK_TRUE, .vulkanMemoryModelDeviceScope = VK_TRUE, .bufferDeviceAddress = VK_TRUE,
            .subgroupBroadcastDynamicId = VK_TRUE, .imagelessFramebuffer = VK_TRUE, .uniformBufferStandardLayout = VK_TRUE,
            .shaderSubgroupExtendedTypes = VK_TRUE, .separateDepthStencilLayouts = VK_TRUE, .hostQueryReset = VK_TRUE,
            .timelineSemaphore = VK_TRUE,
        };
        VkPhysicalDeviceVulkan11Features required11 = {
            .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_1_FEATURES, .pNext = &required12, .multiview = VK_TRUE,
        };
        EXPECT(core13.shaderTerminateInvocation && core13.shaderDemoteToHelperInvocation &&
            core13.privateData && core13.pipelineCreationCacheControl && core13.synchronization2 &&
            core13.shaderZeroInitializeWorkgroupMemory && core13.robustImageAccess && core13.subgroupSizeControl &&
            core13.computeFullSubgroups && core13.dynamicRendering && core13.shaderIntegerDotProduct &&
            core13.maintenance4 && core13.inlineUniformBlock && core12.vulkanMemoryModel &&
            core12.vulkanMemoryModelDeviceScope && core12.bufferDeviceAddress, "required Vulkan 1.3 features");
        const float priority = 1;
        const VkDeviceQueueCreateInfo queue_info = { .sType = VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO,
            .queueFamilyIndex = 0, .queueCount = 1, .pQueuePriorities = &priority };
        const VkPhysicalDeviceFeatures required = { .robustBufferAccess = VK_TRUE };
        const VkDeviceCreateInfo info = { .sType = VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO, .pNext = &required11,
            .queueCreateInfoCount = 1, .pQueueCreateInfos = &queue_info, .pEnabledFeatures = &required };
        VkDevice enabled = VK_NULL_HANDLE;
        CHECK(vkCreateDevice(physical, &info, 0, &enabled));
        vkDestroyDevice(enabled, 0);
    }

    VkPhysicalDeviceVulkan12Properties core_props = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_2_PROPERTIES };
    VkPhysicalDeviceProperties2 properties = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PROPERTIES_2, .pNext = &core_props };
    vkGetPhysicalDeviceProperties2(physical, &properties);
    VkPhysicalDeviceTimelineSemaphorePropertiesKHR timeline_props = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_TIMELINE_SEMAPHORE_PROPERTIES_KHR };
    properties.pNext = &timeline_props;
    vkGetPhysicalDeviceProperties2(physical, &properties);
    EXPECT(core_props.maxTimelineSemaphoreValueDifference &&
        core_props.maxTimelineSemaphoreValueDifference == timeline_props.maxTimelineSemaphoreValueDifference, "timeline core and extension property");

    VkFormatProperties3KHR format3 = { .sType = VK_STRUCTURE_TYPE_FORMAT_PROPERTIES_3_KHR };
    VkFormatProperties2 format2 = { .sType = VK_STRUCTURE_TYPE_FORMAT_PROPERTIES_2, .pNext = &format3 };
    vkGetPhysicalDeviceFormatProperties2(physical, VK_FORMAT_R8G8B8A8_UNORM, &format2);
    const VkFormatFeatureFlags legacy = format2.formatProperties.optimalTilingFeatures;
    EXPECT(legacy && (format3.optimalTilingFeatures & legacy) == legacy, "format feature flags2 alias");
    vkGetPhysicalDeviceFormatProperties2(physical, VK_FORMAT_D16_UNORM, &format2);
    EXPECT(!(format2.formatProperties.optimalTilingFeatures & VK_FORMAT_FEATURE_SAMPLED_IMAGE_BIT) ||
        (format3.optimalTilingFeatures & VK_FORMAT_FEATURE_2_SAMPLED_IMAGE_DEPTH_COMPARISON_BIT_KHR), "sampled depth comparison feature flag");

    uint32_t count = 0;
    CHECK(vkEnumerateDeviceExtensionProperties(physical, 0, &count, 0));
    EXPECT(count > 1, "extension count");
    VkExtensionProperties one;
    count = 1;
    EXPECT(vkEnumerateDeviceExtensionProperties(physical, 0, &count, &one) == VK_INCOMPLETE && count == 1, "extension enumeration truncated");

    const float priority = 1;
    VkDeviceQueueCreateInfo qinfo = { .sType = VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO, .queueFamilyIndex = 0,
        .queueCount = 1, .pQueuePriorities = &priority };
    const char *extension = "VK_V86_unavailable";
    VkDeviceCreateInfo info = { .sType = VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO,
        .queueCreateInfoCount = 1, .pQueueCreateInfos = &qinfo, .enabledExtensionCount = 1, .ppEnabledExtensionNames = &extension };
    VkDevice temporary;
    VkResult result = vkCreateDevice(physical, &info, 0, &temporary);
    EXPECT(result == VK_ERROR_EXTENSION_NOT_PRESENT, "unsupported device extension result");
    if(result == VK_SUCCESS) vkDestroyDevice(temporary, 0);

    VkPhysicalDeviceFeatures2 unsupported = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_FEATURES_2 };
    EXPECT(!features.features.inheritedQueries, "unsupported inherited-queries fixture");
    unsupported.features.inheritedQueries = VK_TRUE;
    info.pNext = &unsupported;
    info.enabledExtensionCount = 0;
    info.ppEnabledExtensionNames = 0;
    result = vkCreateDevice(physical, &info, 0, &temporary);
    EXPECT(result == VK_ERROR_FEATURE_NOT_PRESENT, "unsupported feature result");
    if(result == VK_SUCCESS) vkDestroyDevice(temporary, 0);
    return 0;
}

static int test_host_query_reset(void)
{
    const int core = requested_api >= VK_API_VERSION_1_2;
    const float priority = 1;
    const char *extension = VK_EXT_HOST_QUERY_RESET_EXTENSION_NAME;
    VkDeviceQueueCreateInfo queue_info = { .sType = VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO, .queueCount = 1, .pQueuePriorities = &priority };
    VkPhysicalDeviceHostQueryResetFeaturesEXT reset_info = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_HOST_QUERY_RESET_FEATURES_EXT,
        .hostQueryReset = VK_TRUE };
    VkPhysicalDeviceVulkan12Features core_info = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_2_FEATURES, .hostQueryReset = VK_TRUE };
    VkDeviceCreateInfo device_info = { .sType = VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO, .pNext = core ? (void *)&core_info : &reset_info,
        .queueCreateInfoCount = 1, .pQueueCreateInfos = &queue_info, .enabledExtensionCount = !core, .ppEnabledExtensionNames = core ? 0 : &extension };
    VkDevice query_device;
    CHECK(vkCreateDevice(physical, &device_info, 0, &query_device));
    PFN_vkResetQueryPool reset = (PFN_vkResetQueryPool)vkGetDeviceProcAddr(query_device, core ? "vkResetQueryPool" : "vkResetQueryPoolEXT");
    if(!reset) { vkDestroyDevice(query_device, 0); EXPECT(0, "vkResetQueryPool entry point"); return 0; }
    VkQueue query_queue;
    vkGetDeviceQueue(query_device, 0, 0, &query_queue);
    VkCommandPoolCreateInfo pool_info = { .sType = VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO };
    VkCommandPool command_pool;
    CHECK(vkCreateCommandPool(query_device, &pool_info, 0, &command_pool));
    VkCommandBufferAllocateInfo cb_info = { .sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO, .commandPool = command_pool, .commandBufferCount = 1 };
    VkCommandBuffer command;
    CHECK(vkAllocateCommandBuffers(query_device, &cb_info, &command));
    VkQueryPoolCreateInfo query_info = { .sType = VK_STRUCTURE_TYPE_QUERY_POOL_CREATE_INFO, .queryType = VK_QUERY_TYPE_TIMESTAMP, .queryCount = 2 };
    VkQueryPool queries;
    CHECK(vkCreateQueryPool(query_device, &query_info, 0, &queries));
    reset(query_device, queries, 0, 2);
    VkCommandBufferBeginInfo begin_info = { .sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO };
    CHECK(vkBeginCommandBuffer(command, &begin_info));
    vkCmdWriteTimestamp(command, VK_PIPELINE_STAGE_BOTTOM_OF_PIPE_BIT, queries, 0);
    vkCmdWriteTimestamp(command, VK_PIPELINE_STAGE_BOTTOM_OF_PIPE_BIT, queries, 1);
    CHECK(vkEndCommandBuffer(command));
    VkSubmitInfo submit = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &command };
    CHECK(vkQueueSubmit(query_queue, 1, &submit, VK_NULL_HANDLE));
    CHECK(vkQueueWaitIdle(query_queue));
    const VkQueryResultFlags flags = VK_QUERY_RESULT_64_BIT | VK_QUERY_RESULT_WITH_AVAILABILITY_BIT;
    uint64_t stamps[2][2] = { 0 };
    CHECK(vkGetQueryPoolResults(query_device, queries, 0, 2, sizeof stamps, stamps, sizeof stamps[0], flags));
    EXPECT(stamps[0][1] && stamps[1][1], "both timestamps available after submission");
    const uint64_t second_stamp = stamps[1][0];
    const uint64_t sentinel = 0xD15EA5E5;
    stamps[0][0] = sentinel;
    reset(query_device, queries, 0, 1);
    EXPECT(vkGetQueryPoolResults(query_device, queries, 0, 2, sizeof stamps, stamps, sizeof stamps[0], flags) == VK_NOT_READY,
        "host-reset timestamp unavailable");
    EXPECT(stamps[0][0] == sentinel && stamps[0][1] == 0, "host reset updates availability without overwriting result");
    EXPECT(stamps[1][0] == second_stamp && stamps[1][1] != 0, "host reset preserves the other query");
    vkDestroyQueryPool(query_device, queries, 0);
    vkDestroyCommandPool(query_device, command_pool, 0);
    vkDestroyDevice(query_device, 0);
    return 0;
}

#include "vktest_sync2.h"
#include "vktest_separate_layouts.h"
#include "vktest_private_data.h"
#include "vktest_sample_rate.h"
#include "vktest_fragment_atomics.h"
#include "vktest_stage_order_depth.h"
#include "vktest_stage_order_stencil.h"
#include "vktest_stage_image.h"
#include "vktest_stage_high_sets.h"
#include "vktest_storage_image_atomics.h"
#include "vktest_compute_image_atomics.h"
#include "vktest_storage_sampling.h"
#include "vktest_host_copy_formats.h"

static const struct { const char *name; int (*run)(void); int opt_in; } TESTS[] = {
    { "capabilities", test_capabilities },
    { "host-query-reset", test_host_query_reset },
    { "buffer-copy", test_buffer_copy },
    { "fill-update", test_fill_update },
    { "image-roundtrip", test_image_roundtrip },
    { "image-mip-region", test_image_mip_region },
    { "large-array-layers", test_large_array_layers, 1 },
    { "clear-color", test_clear_color },
    { "clear-depth", test_clear_depth },
    { "copy-image", test_copy_image },
    { "storage-blit", test_storage_blit, 1 },
    { "blit", test_blit },
    { "resolve", test_resolve },
    { "fence", test_fence },
    { "timeline", test_timeline },
    { "semaphores", test_semaphores },
    { "events", test_events },
    { "remap", test_remap },
    { "draw", test_draw },
    { "depth", test_depth },
    { "non-solid-index", test_non_solid_index, 1 },
    { "blend-msaa", test_blend_msaa },
    { "sample-rate-shading", test_sample_rate_shading, 1 },
    { "texture", test_texture },
    { "bc-textures", test_bc_textures, 1 },
    { "compute", test_compute },
    { "strong-cas", test_strong_cas, 1 },
    { "ordered-cas", test_ordered_cas, 1 },
    { "workgroup-memory-order", test_workgroup_memory_order, 1 },
    { "divergent-memory-order", test_divergent_memory_order, 1 },
    { "mixed-memory-order", test_mixed_memory_order, 1 },
    { "stage-memory-order", test_stage_ordering, 1 },
    { "stage-memory-order-image", test_stage_ordering_image, 1 },
    { "stage-memory-order-high-sets", test_stage_ordering_high_sets, 1 },
    { "stage-memory-order-merged-sets", test_stage_ordering_merged_sets, 1 },
    { "storage-image-atomics", test_storage_image_atomics, 1 },
    { "storage-image-atomics-msaa", test_storage_image_atomics_msaa, 1 },
    { "compute-image-atomics", test_compute_image_atomics, 1 },
    { "storage-sampling", test_storage_sampling, 1 },
    { "host-image-copy-formats", test_host_image_copy_formats, 1 },
    { "stage-memory-order-indexed", test_stage_ordering_indexed, 1 },
    { "stage-memory-order-reverse", test_stage_ordering_reverse, 1 },
    { "stage-memory-order-serial", test_stage_ordering_serial, 1 },
    { "stage-memory-order-connected", test_stage_ordering_connected, 1 },
    { "stage-memory-order-topology", test_stage_ordering_dynamic_topology, 1 },
    { "stage-memory-order-depth", test_stage_ordering_depth, 1 },
    { "stage-memory-order-queries", test_stage_ordering_queries, 1 },
    { "stage-memory-order-stencil", test_stage_ordering_stencil, 1 },
    { "stage-memory-order-coverage", test_stage_coverage, 1 },
    { "stage-memory-order-coverage-shared", test_stage_coverage_shared, 1 },
    { "stage-memory-order-fences", test_stage_coverage_fences, 1 },
    { "stage-memory-order-coverage-large", test_stage_coverage_large, 1 },
    { "stage-memory-order-bidirectional", test_stage_ordering_bidirectional, 1 },
    { "stage-memory-order-indirect", test_stage_ordering_indirect, 1 },
    { "image-memory-alias", test_image_memory_alias, 1 },
    { "mutable-image-alias", test_mutable_image_alias, 1 },
    { "multisample-image-alias", test_multisample_image_alias, 1 },
    { "linear-memory-alias", test_linear_memory_alias, 1 },
    { "linear-uint-alias", test_linear_uint_alias, 1 },
    { "linear-subresource-alias", test_linear_subresource_alias, 1 },
    { "local-size-id", test_local_size_id, 1 },
    { "clear-attachments", test_clear_attachments },
    { "vkcube-shaders", test_vkcube_shaders },
    { "queries", test_queries },
    { "secondary", test_secondary },
    { "indirect", test_indirect },
    { "mipmaps", test_mipmaps },
    { "storage-image", test_storage_image },
    { "dynamic-rendering", test_dynamic_rendering },
    { "suspended-resolve", test_suspended_resolve, 1 },
    { "sync2", test_sync2, 1 },
    { "separate-depth-stencil", test_separate_layouts, 1 },
    { "private-data", test_private_data, 1 },
};

#include "vktest_address.h"
#include "vktest_descriptor.h"
#include "vktest_host_copy.h"
#include "vktest_transfer_queue.h"

#include "vktest_wsi.h"

int main(int argc, char **argv, char **envp)
{
    if(argc == 2 && !strcmp(argv[1], "--descriptor-pressure")) return descriptor_pressure(0);
    if(argc == 2 && !strcmp(argv[1], "--descriptor-counts")) return descriptor_pressure(1);
    if(argc == 2 && !strcmp(argv[1], "--address-snapshot")) { address_probe = 1; setvbuf(stdout, 0, 2, 0); return address_snapshot(); }
    if(argc == 2 && !strcmp(argv[1], "--address-copy")) { address_probe = 1; return address_copy(0); }
    if(argc == 2 && !strcmp(argv[1], "--address-copy-struct")) { address_probe = 1; return address_copy(1); }
    if(argc == 2 && !strcmp(argv[1], "--address-ssbo-alias")) { address_probe = 1; return address_ssbo_alias(); }
    if(argc == 2 && !strcmp(argv[1], "--address-copy-vulkan"))
    {
        address_probe = memory_model_probe = 1;
        return address_copy(0);
    }
    if(argc == 2 && !strcmp(argv[1], "--memory-model-draw"))
    {
        memory_model_probe = 1;
        if(setup()) return 1;
        const int error = test_draw();
        if(!error && !failure[0]) printf("VKTEST memory-model-draw ok checkedPixels=4\n");
        else if(failure[0]) printf("VKTEST memory-model-draw %s\n", failure);
        vkDestroyCommandPool(device, pool, 0);
        vkDestroyDevice(device, 0);
        vkDestroyInstance(instance, 0);
        return error || failure[0];
    }
    if(argc == 2 && !strcmp(argv[1], "--memory-model-device-atomic"))
    {
        memory_model_probe = device_scope_probe = 1;
        if(setup()) return 1;
        const int error = test_vulkan_device_atomic();
        vkDestroyCommandPool(device, pool, 0);
        vkDestroyDevice(device, 0);
        vkDestroyInstance(instance, 0);
        return error;
    }
    if(argc == 2 && (!strcmp(argv[1], "--memory-model-fragment-queue-atomics") || !strcmp(argv[1], "--memory-model-fragment-device-atomics")))
    {
        memory_model_probe = fragment_atomic_probe = 1;
        device_scope_probe = !strcmp(argv[1], "--memory-model-fragment-device-atomics");
        if(setup()) return 1;
        const int error = test_fragment_atomics();
        vkDestroyCommandPool(device, pool, 0);
        vkDestroyDevice(device, 0);
        vkDestroyInstance(instance, 0);
        return error;
    }
    if(argc == 2 && !strcmp(argv[1], "--transfer-queue")) { transfer_queue_probe = 1; return test_transfer_queue(); }
    // ("list": the tests' names, one a line, without a device)
    if(argc >= 2 && !strcmp(argv[1], "list"))
    {
        const int all = argc == 3 && !strcmp(argv[2], "all");
        if(argc != 2 && !all) return 2;
        for(unsigned i = 0; i < sizeof TESTS / sizeof TESTS[0]; i++)
            if(all || !TESTS[i].opt_in) printf("%s\n", TESTS[i].name);
        return 0;
    }
    int first_case = 1, inject_fail = 0, inject_early_exit = 0;
    while(first_case + 1 < argc)
    {
        const char *option = argv[first_case], *value = argv[first_case + 1];
        if(!strcmp(option, "--api"))
        {
            if(!strcmp(value, "1.1")) requested_api = VK_API_VERSION_1_1;
            else if(!strcmp(value, "1.2")) requested_api = VK_API_VERSION_1_2;
            else if(!strcmp(value, "1.3")) requested_api = VK_API_VERSION_1_3;
            else if(!strcmp(value, "1.4")) requested_api = VK_API_VERSION_1_4;
            else { printf("VKTEST error: unknown API %s\n", value); return 2; }
        }
        else if(!strcmp(option, "--inject"))
        {
            if(!strcmp(value, "fail")) inject_fail = 1;
            else if(!strcmp(value, "early-exit")) inject_early_exit = 1;
            else { printf("VKTEST error: unknown injection %s\n", value); return 2; }
        }
        else break;
        first_case += 2;
    }
    if(argc == first_case + 1 && !strcmp(argv[first_case], "--host-image-copy"))
    {
        host_copy_probe = 1;
        printf("VKTEST requested Vulkan 1.%u\n", VK_API_VERSION_MINOR(requested_api));
        return host_image_copy();
    }
    if(argc == first_case + 1 && !strcmp(argv[first_case], "--wsi-snapshot")) return wsi_snapshot();
    if(argc == first_case + 1 && !strcmp(argv[first_case], "--ycbcr-snapshot"))
    {
        if(first_case == 1) requested_api = VK_API_VERSION_1_3;
        return ycbcr_snapshot();
    }
    unsigned selected[sizeof TESTS / sizeof TESTS[0]] = { 0 };
    for(int j = first_case; j < argc; j++)
    {
        unsigned i = 0;
        while(i < sizeof TESTS / sizeof TESTS[0] && strcmp(argv[j], TESTS[i].name)) i++;
        if(i == sizeof TESTS / sizeof TESTS[0] || selected[i])
        {
            printf("VKTEST error: unknown or repeated case %s\n", argv[j]);
            return 2;
        }
        selected[i] = 1;
        if(TESTS[i].run == test_sync2) sync2_probe = 1;
        if(TESTS[i].run == test_separate_layouts) separate_layouts_probe = 1;
        if(TESTS[i].run == test_local_size_id) maintenance4_probe = 1;
        if(TESTS[i].run == test_sample_rate_shading) sample_rate_probe = 1;
        if(TESTS[i].run == test_non_solid_index) non_solid_index_probe = 1;
        if(TESTS[i].run == test_compute_image_atomics) compute_image_atomic_probe = 1;
        if(TESTS[i].run == test_storage_sampling) storage_sampling_probe = 1;
        if(TESTS[i].run == test_host_image_copy_formats) host_copy_probe = 1;
        if(TESTS[i].run == test_strong_cas || TESTS[i].run == test_ordered_cas ||
            TESTS[i].run == test_workgroup_memory_order || TESTS[i].run == test_divergent_memory_order ||
            TESTS[i].run == test_mixed_memory_order)
            memory_model_probe = device_scope_probe = 1;
        if(TESTS[i].run == test_stage_coverage) memory_model_probe = device_scope_probe = fragment_atomic_probe = 1;
        if(TESTS[i].run == test_storage_image_atomics || TESTS[i].run == test_storage_image_atomics_msaa)
            fragment_atomic_probe = stage_ordering_probe = 1;
        if(TESTS[i].run == test_stage_ordering_connected) connected_color_probe = 1;
        if(TESTS[i].run == test_stage_ordering_indirect && requested_api >= VK_API_VERSION_1_4) multi_draw_probe = 1;
        if(TESTS[i].run == test_stage_ordering || TESTS[i].run == test_stage_ordering_image ||
            TESTS[i].run == test_stage_ordering_high_sets || TESTS[i].run == test_stage_ordering_merged_sets ||
            TESTS[i].run == test_stage_ordering_indexed ||
            TESTS[i].run == test_stage_coverage_shared || TESTS[i].run == test_stage_ordering_reverse || TESTS[i].run == test_stage_ordering_indirect ||
            TESTS[i].run == test_stage_ordering_bidirectional || TESTS[i].run == test_stage_ordering_serial ||
            TESTS[i].run == test_stage_ordering_connected || TESTS[i].run == test_stage_ordering_dynamic_topology ||
            TESTS[i].run == test_stage_ordering_depth || TESTS[i].run == test_stage_ordering_queries ||
            TESTS[i].run == test_stage_ordering_stencil)
            memory_model_probe = device_scope_probe = fragment_atomic_probe = stage_ordering_probe = 1;
    }
    printf("VKTEST requested Vulkan 1.%u\n", VK_API_VERSION_MINOR(requested_api));
    if(setup()) return 1;
    for(unsigned i = 0; i < sizeof TESTS / sizeof TESTS[0]; i++)
    {
        if((first_case < argc || TESTS[i].opt_in) && !selected[i]) continue;
        failure[0] = 0;
        printf("VKTEST start %s\n", TESTS[i].name);
        fflush(0);
        // A premature success status must still fail the host's completeness checks.
        if(inject_early_exit) return 0;
        int error = TESTS[i].run();
        if(inject_fail)
        {
            EXPECT(0, "injected failure");
            inject_fail = 0;
        }
        if(error || failure[0])
        {
            failures++;
            printf("VKTEST %s FAIL %s\n", TESTS[i].name, failure[0] ? failure : "(an API call failed)");
        }
        else printf("VKTEST %s ok\n", TESTS[i].name);
        fflush(0);
    }
    printf("VKTEST done %d failures\n", failures);
    vkDestroyCommandPool(device, pool, 0);
    vkDestroyDevice(device, 0);
    vkDestroyInstance(instance, 0);
    return failures != 0;
}
