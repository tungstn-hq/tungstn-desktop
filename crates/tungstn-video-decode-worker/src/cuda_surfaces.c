// GPL-3.0-or-later. FFmpeg owns the CUDA/Vulkan devices, transfers, pools and DRM mappings.
#include "cuda_surfaces.h"
#include <errno.h>
#include <string.h>
#include <libavutil/hwcontext.h>
#include <libavutil/hwcontext_vulkan.h>
#include <libavutil/avutil.h>
#include <tungstn_ffmpeg_contract.h>
#if TUNGSTN_FFMPEG_CUDA_DRM_CONTRACT != 1
#error Rebuild the private FFmpeg runtime with the CUDA/DRM lifetime patch.
#endif

typedef struct {
    VkImageDrmFormatModifierListCreateInfoEXT modifiers;
    uint64_t linear;
} PoolAttributes;

struct TnCudaSurfaceContext {
    AVBufferRef *source_device;
    AVBufferRef *pool;
    AVFrame *failed_input, *failed_output;
    int failed;
};

static void free_attributes(AVHWFramesContext *pool) { av_freep(&pool->user_opaque); }

void tn_cuda_surface_free(TnCudaSurfaceContext **slot) {
    TnCudaSurfaceContext *context = *slot;
    if (!context) return;
    *slot = NULL;
    if (context->failed) {
        // An unsuccessful transfer/map may have queued GPU work without signalling its
        // completion semaphore. Neither a timeout nor teardown permits recycling it.
        // Keep this one input/output/pool/device until process exit, without calling a
        // driver destructor that could wait forever. Each worker configures one decoder;
        // failed contexts never retry, including after reset or a resolution change.
        return;
    }
    av_buffer_unref(&context->pool);
    av_buffer_unref(&context->source_device);
    av_free(context);
}

static int has_extension(const AVVulkanDeviceContext *device, const char *name) {
    for (int i = 0; i < device->nb_enabled_dev_extensions; ++i)
        if (!strcmp(device->enabled_dev_extensions[i], name)) return 1;
    return 0;
}

static int create_pool(TnCudaSurfaceContext **slot, AVBufferRef *source_device, int width, int height) {
    AVBufferRef *device = NULL;
    // FFmpeg derives the Vulkan device by the CUDA device's UUID. Choosing Vulkan index
    // zero (or matching only a PCI vendor/device model) is unsafe on multi-GPU machines.
    int result = av_hwdevice_ctx_create_derived(&device, AV_HWDEVICE_TYPE_VULKAN, source_device, 0);
    if (result < 0) return result;
    AVVulkanDeviceContext *vk = ((AVHWDeviceContext *)device->data)->hwctx;
    const char *required[] = {
        VK_KHR_EXTERNAL_MEMORY_FD_EXTENSION_NAME,
        VK_EXT_EXTERNAL_MEMORY_DMA_BUF_EXTENSION_NAME,
        VK_EXT_IMAGE_DRM_FORMAT_MODIFIER_EXTENSION_NAME,
        VK_KHR_EXTERNAL_SEMAPHORE_FD_EXTENSION_NAME,
    };
    for (unsigned i = 0; i < sizeof(required) / sizeof(required[0]); ++i) {
        if (!has_extension(vk, required[i])) {
            av_buffer_unref(&device);
            return AVERROR(ENOSYS);
        }
    }
    TnCudaSurfaceContext *context = av_mallocz(sizeof(*context));
    if (!context) { av_buffer_unref(&device); return AVERROR(ENOMEM); }
    *slot = context;
    context->source_device = av_buffer_ref(source_device);
    context->pool = av_hwframe_ctx_alloc(device);
    av_buffer_unref(&device);
    if (!context->source_device || !context->pool) return AVERROR(ENOMEM);
    AVHWFramesContext *pool = (AVHWFramesContext *)context->pool->data;
    pool->format = AV_PIX_FMT_VULKAN;
    pool->sw_format = AV_PIX_FMT_NV12;
    pool->width = width;
    pool->height = height;
    pool->initial_pool_size = 3;
    PoolAttributes *attributes = av_mallocz(sizeof(*attributes));
    if (!attributes) return AVERROR(ENOMEM);
    attributes->modifiers = (VkImageDrmFormatModifierListCreateInfoEXT){
        .sType = VK_STRUCTURE_TYPE_IMAGE_DRM_FORMAT_MODIFIER_LIST_CREATE_INFO_EXT,
        .drmFormatModifierCount = 1, .pDrmFormatModifiers = &attributes->linear,
    };
    pool->user_opaque = attributes;
    pool->free = free_attributes;
    AVVulkanFramesContext *frames = pool->hwctx;
    // CUDA requires separate images. Request a real linear DRM allocation; an opaque
    // CUDA memory FD is never passed off as an Electron nativePixmap DMA-BUF.
    frames->flags = AV_VK_FRAME_FLAG_DISABLE_MULTIPLANE;
    frames->tiling = VK_IMAGE_TILING_DRM_FORMAT_MODIFIER_EXT;
    frames->create_pnext = &attributes->modifiers;
    return av_hwframe_ctx_init(context->pool);
}

int tn_cuda_surface_prepare(TnCudaSurfaceContext **slot, AVFrame *source, AVFrame **output) {
    // A stale staged library must retain readback rather than enter unpatched interop.
    if (strcmp(av_version_info(), "8.1.4-tungstn1")) return AVERROR(ENOSYS);
    if (*slot && (*slot)->failed) return AVERROR(EIO);
    if (source->format != AV_PIX_FMT_CUDA || !source->hw_frames_ctx) return AVERROR(ENOSYS);
    AVHWFramesContext *input = (AVHWFramesContext *)source->hw_frames_ctx->data;
    if (input->sw_format != AV_PIX_FMT_NV12 || source->width <= 0 || source->height <= 0
        || source->color_trc == AVCOL_TRC_SMPTE2084 || source->color_trc == AVCOL_TRC_ARIB_STD_B67)
        return AVERROR(ENOSYS);
    if (*slot) {
        AVHWFramesContext *pool = (AVHWFramesContext *)(*slot)->pool->data;
        if (pool->width != source->width || pool->height != source->height
            || (*slot)->source_device->data != input->device_ref->data)
            tn_cuda_surface_free(slot);
    }
    if (!*slot) {
        int result = create_pool(slot, input->device_ref, source->width, source->height);
        if (result < 0) { tn_cuda_surface_free(slot); return result; }
    }
    AVFrame *prepared = av_frame_alloc();
    AVFrame *mapped = av_frame_alloc();
    AVFrame *input_ref = av_frame_clone(source);
    int result = AVERROR(ENOMEM);
    if (!prepared || !mapped || !input_ref) goto done;
    result = av_hwframe_get_buffer((*slot)->pool, prepared, 0);
    if (result < 0) goto done;
    // The packaged FFmpeg patch preserves ownership on partial CUDA submission failure
    // and checks the producer wait before publishing any DRM mapping. No CPU pixel API
    // participates in this path. A successful map retains the Vulkan pool for the lease.
    result = av_hwframe_transfer_data(prepared, source, 0);
    if (result >= 0) {
        mapped->format = AV_PIX_FMT_DRM_PRIME;
        result = av_hwframe_map(mapped, prepared, AV_HWFRAME_MAP_READ | AV_HWFRAME_MAP_DIRECT);
    }
    if (result < 0) {
        (*slot)->failed = 1;
        (*slot)->failed_input = input_ref;
        (*slot)->failed_output = prepared;
        input_ref = prepared = NULL;
        goto done;
    }
    result = av_frame_copy_props(mapped, source);
    if (result >= 0) { *output = mapped; mapped = NULL; }
done:
    av_frame_free(&mapped);
    av_frame_free(&prepared);
    av_frame_free(&input_ref);
    return result;
}
