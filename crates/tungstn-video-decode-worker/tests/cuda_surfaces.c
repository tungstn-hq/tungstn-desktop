// GPL-3.0-or-later. Real AVFrame/AVBuffer ownership with mocked hardware operations.
// No device, codec, Vulkan loader or CUDA entrypoint is opened by these tests.
#include "cuda_surfaces.h"
#include <assert.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <libavutil/hwcontext.h>
#include <libavutil/hwcontext_drm.h>
#include <libavutil/hwcontext_vulkan.h>
#include <libavutil/mem.h>
// Exercise the production export boundary as well as the surface adapter. This keeps the
// opaque owner private in production while allowing a synthetic DRM descriptor in tests.
#include "../src/ffmpeg.c"

static int devices, pools, surfaces, inputs, derives, transfers, mappings;
static int derive_error, pool_error, allocation_error, transfer_error, map_error, stale_runtime;
static int extension_count = 4;
static const uint8_t *derived_source;
static const char *extensions[] = {
    VK_KHR_EXTERNAL_MEMORY_FD_EXTENSION_NAME, VK_EXT_EXTERNAL_MEMORY_DMA_BUF_EXTENSION_NAME,
    VK_EXT_IMAGE_DRM_FORMAT_MODIFIER_EXTENSION_NAME, VK_KHR_EXTERNAL_SEMAPHORE_FD_EXTENSION_NAME,
};

typedef struct { AVHWDeviceContext context; AVBufferRef *source; } MockDevice;
typedef struct { AVDRMFrameDescriptor drm; AVFrame *source; } MockMapping;

const char *__wrap_av_version_info(void) { return stale_runtime ? "8.1.4" : "8.1.4-tungstn1"; }

static void free_device(void *opaque, uint8_t *data) {
    (void)opaque;
    MockDevice *device = (MockDevice *)data;
    if (device->context.type == AV_HWDEVICE_TYPE_VULKAN) devices--;
    av_buffer_unref(&device->source);
    av_free(device->context.hwctx);
    av_free(device);
}

static AVBufferRef *make_device(enum AVHWDeviceType type, AVBufferRef *source) {
    MockDevice *device = av_mallocz(sizeof(*device));
    assert(device);
    device->context.type = type;
    if (type == AV_HWDEVICE_TYPE_VULKAN) {
        devices++;
        AVVulkanDeviceContext *vk = av_mallocz(sizeof(*vk));
        assert(vk);
        vk->enabled_dev_extensions = extensions;
        vk->nb_enabled_dev_extensions = extension_count;
        device->context.hwctx = vk;
        device->source = av_buffer_ref(source);
        assert(device->source);
    }
    AVBufferRef *result = av_buffer_create((uint8_t *)device, sizeof(*device), free_device, NULL, 0);
    assert(result);
    return result;
}

int __wrap_av_hwdevice_ctx_create_derived(AVBufferRef **output, enum AVHWDeviceType type,
                                         AVBufferRef *source, int flags) {
    assert(type == AV_HWDEVICE_TYPE_VULKAN && flags == 0);
    assert(((AVHWDeviceContext *)source->data)->type == AV_HWDEVICE_TYPE_CUDA);
    derives++;
    derived_source = source->data;
    if (derive_error) return derive_error;
    *output = make_device(type, source);
    return 0;
}

static void free_pool(void *opaque, uint8_t *data) {
    (void)opaque;
    AVHWFramesContext *pool = (AVHWFramesContext *)data;
    if (pool->device_ctx->type == AV_HWDEVICE_TYPE_VULKAN) pools--;
    if (pool->free) pool->free(pool);
    av_free(pool->hwctx);
    av_buffer_unref(&pool->device_ref);
    av_free(pool);
}

AVBufferRef *__wrap_av_hwframe_ctx_alloc(AVBufferRef *device) {
    AVHWFramesContext *pool = av_mallocz(sizeof(*pool));
    assert(pool);
    pool->device_ref = av_buffer_ref(device);
    pool->device_ctx = (AVHWDeviceContext *)device->data;
    if (pool->device_ctx->type == AV_HWDEVICE_TYPE_VULKAN) {
        pools++;
        pool->hwctx = av_mallocz(sizeof(AVVulkanFramesContext));
        assert(pool->hwctx);
    }
    AVBufferRef *result = av_buffer_create((uint8_t *)pool, sizeof(*pool), free_pool, NULL, 0);
    assert(result);
    return result;
}

int __wrap_av_hwframe_ctx_init(AVBufferRef *reference) {
    AVHWFramesContext *pool = (AVHWFramesContext *)reference->data;
    assert(pool->format == AV_PIX_FMT_VULKAN && pool->sw_format == AV_PIX_FMT_NV12);
    assert(pool->initial_pool_size == 3);
    AVVulkanFramesContext *vk = pool->hwctx;
    assert(vk->flags & AV_VK_FRAME_FLAG_DISABLE_MULTIPLANE);
    assert(vk->tiling == VK_IMAGE_TILING_DRM_FORMAT_MODIFIER_EXT);
    VkImageDrmFormatModifierListCreateInfoEXT *modifiers = vk->create_pnext;
    assert(modifiers->sType == VK_STRUCTURE_TYPE_IMAGE_DRM_FORMAT_MODIFIER_LIST_CREATE_INFO_EXT);
    assert(modifiers->drmFormatModifierCount == 1 && modifiers->pDrmFormatModifiers[0] == 0);
    return pool_error;
}

static void free_pixels(void *opaque, uint8_t *data) {
    int *count = opaque;
    (*count)--;
    av_free(data);
}

static void frame_buffer(AVFrame *frame, int *count) {
    (*count)++;
    frame->buf[0] = av_buffer_create(av_mallocz(64), 64, free_pixels, count, 0);
    assert(frame->buf[0]);
    frame->data[0] = frame->buf[0]->data;
}

int __wrap_av_hwframe_get_buffer(AVBufferRef *reference, AVFrame *frame, int flags) {
    assert(flags == 0);
    if (allocation_error) return allocation_error;
    AVHWFramesContext *pool = (AVHWFramesContext *)reference->data;
    frame->hw_frames_ctx = av_buffer_ref(reference);
    frame->format = pool->format;
    frame->width = pool->width;
    frame->height = pool->height;
    frame_buffer(frame, &surfaces);
    return 0;
}

int __wrap_av_hwframe_transfer_data(AVFrame *output, const AVFrame *source, int flags) {
    assert(flags == 0 && output->format == AV_PIX_FMT_VULKAN && source->format == AV_PIX_FMT_CUDA);
    assert(output->width == source->width && output->height == source->height);
    transfers++;
    return transfer_error;
}

static void free_mapping(void *opaque, uint8_t *data) {
    (void)opaque;
    MockMapping *mapped = (MockMapping *)data;
    for (int i = 0; i < mapped->drm.nb_objects; ++i) assert(close(mapped->drm.objects[i].fd) == 0);
    av_frame_free(&mapped->source);
    av_free(mapped);
}

int __wrap_av_hwframe_map(AVFrame *output, const AVFrame *source, int flags) {
    assert(flags == (AV_HWFRAME_MAP_READ | AV_HWFRAME_MAP_DIRECT));
    assert(output->format == AV_PIX_FMT_DRM_PRIME && source->format == AV_PIX_FMT_VULKAN);
    mappings++;
    if (map_error) return map_error;
    MockMapping *mapped = av_mallocz(sizeof(*mapped));
    assert(mapped);
    mapped->source = av_frame_clone(source);
    assert(mapped->source);
    mapped->drm.nb_objects = 2;
    mapped->drm.nb_layers = 2;
    for (int i = 0; i < 2; ++i) {
        mapped->drm.objects[i].fd = open("/dev/null", O_RDONLY | O_CLOEXEC);
        assert(mapped->drm.objects[i].fd >= 0);
        mapped->drm.objects[i].size = 2048ULL * source->height;
        mapped->drm.layers[i].format = i ? ('G' | ('R' << 8) | ('8' << 16) | ('8' << 24))
                                            : ('R' | ('8' << 8) | (' ' << 16) | (' ' << 24));
        mapped->drm.layers[i].nb_planes = 1;
        mapped->drm.layers[i].planes[0] = (AVDRMPlaneDescriptor){i, 0, 2048};
    }
    output->buf[0] = av_buffer_create((uint8_t *)mapped, sizeof(*mapped), free_mapping, NULL, 0);
    assert(output->buf[0]);
    output->data[0] = (uint8_t *)&mapped->drm;
    output->width = source->width;
    output->height = source->height;
    return 0;
}

static AVFrame *source_frame(AVBufferRef *device, int width, int height) {
    AVFrame *frame = av_frame_alloc();
    assert(frame);
    frame->format = AV_PIX_FMT_CUDA;
    frame->width = width;
    frame->height = height;
    frame->hw_frames_ctx = __wrap_av_hwframe_ctx_alloc(device);
    ((AVHWFramesContext *)frame->hw_frames_ctx->data)->sw_format = AV_PIX_FMT_NV12;
    frame->crop_left = 2;
    frame->crop_bottom = 4;
    frame->pts = 654321;
    frame->color_primaries = AVCOL_PRI_BT709;
    frame->color_trc = AVCOL_TRC_BT709;
    frame->colorspace = AVCOL_SPC_BT709;
    frame->color_range = AVCOL_RANGE_JPEG;
    frame_buffer(frame, &inputs);
    return frame;
}

static void lifetime(void) {
    AVBufferRef *device = make_device(AV_HWDEVICE_TYPE_CUDA, NULL);
    AVBufferRef *other = make_device(AV_HWDEVICE_TYPE_CUDA, NULL);
    AVFrame *source = source_frame(device, 1728, 1116), *output[4] = {0};
    TnCudaSurfaceContext *context = NULL;
    assert(tn_cuda_surface_prepare(&context, source, &output[0]) == 0);
    assert(derived_source == device->data && derives == 1);
    assert(output[0]->pts == source->pts && output[0]->crop_left == 2 && output[0]->crop_bottom == 4);
    assert(output[0]->color_range == AVCOL_RANGE_JPEG && output[0]->colorspace == AVCOL_SPC_BT709);
    assert(output[0]->color_primaries == AVCOL_PRI_BT709 && output[0]->color_trc == AVCOL_TRC_BT709);
    assert(tn_cuda_surface_prepare(&context, source, &output[1]) == 0 && derives == 1);
    av_frame_free(&source);
    source = source_frame(device, 1920, 1080);
    assert(tn_cuda_surface_prepare(&context, source, &output[2]) == 0 && derives == 2);
    av_frame_free(&source);
    source = source_frame(other, 1920, 1080);
    assert(tn_cuda_surface_prepare(&context, source, &output[3]) == 0 && derives == 3);
    assert(derived_source == other->data && pools == 3 && surfaces == 4);
    av_frame_free(&source);
    tn_cuda_surface_free(&context);
    av_buffer_unref(&device);
    av_buffer_unref(&other);
    assert(context == NULL && inputs == 0 && pools == 3 && surfaces == 4);
    AVFrame *late_release = av_frame_clone(output[0]);
    assert(late_release);
    int fd = ((AVDRMFrameDescriptor *)late_release->data[0])->objects[0].fd;
    for (int i = 0; i < 4; ++i) av_frame_free(&output[i]);
    assert(pools == 1 && surfaces == 1 && fcntl(fd, F_GETFD) >= 0);
    av_frame_free(&late_release);
    assert(pools == 0 && devices == 0 && surfaces == 0);
    assert(fcntl(fd, F_GETFD) == -1 && errno == EBADF);
}

static void failures(const char *kind) {
    AVBufferRef *device = make_device(AV_HWDEVICE_TYPE_CUDA, NULL);
    AVFrame *source = source_frame(device, 1920, 1080), *output = NULL;
    TnCudaSurfaceContext *context = NULL;
    if (!strcmp(kind, "transfer")) transfer_error = AVERROR(EIO);
    else if (!strcmp(kind, "map")) map_error = AVERROR(ETIMEDOUT);
    else assert(0);
    assert(tn_cuda_surface_prepare(&context, source, &output) < 0 && output == NULL);
    assert(surfaces == 1 && inputs == 1 && pools == 1);
    source->width = 1280;
    for (int i = 0; i < 10; ++i)
        assert(tn_cuda_surface_prepare(&context, source, &output) == AVERROR(EIO));
    assert(derives == 1 && transfers == 1 && mappings == (map_error ? 1 : 0));
    av_frame_free(&source);
    av_buffer_unref(&device);
    tn_cuda_surface_free(&context);
    // Intentional quarantine is bounded to one pair and survives teardown until process exit.
    assert(context == NULL && pools == 1 && surfaces == 1 && inputs == 1 && devices == 1);
}

static void unavailable(void) {
    AVBufferRef *device = make_device(AV_HWDEVICE_TYPE_CUDA, NULL);
    AVFrame *source = source_frame(device, 1920, 1080), *output = NULL;
    TnCudaSurfaceContext *context = NULL;
    stale_runtime = 1;
    assert(tn_cuda_surface_prepare(&context, source, &output) == AVERROR(ENOSYS) && derives == 0);
    stale_runtime = 0;
    source->color_trc = AVCOL_TRC_SMPTE2084;
    assert(tn_cuda_surface_prepare(&context, source, &output) == AVERROR(ENOSYS) && derives == 0);
    source->color_trc = AVCOL_TRC_BT709;
    AVHWFramesContext *input = (AVHWFramesContext *)source->hw_frames_ctx->data;
    input->sw_format = AV_PIX_FMT_P010;
    assert(tn_cuda_surface_prepare(&context, source, &output) == AVERROR(ENOSYS) && derives == 0);
    input->sw_format = AV_PIX_FMT_NV12;
    derive_error = AVERROR(ENOSYS);
    assert(tn_cuda_surface_prepare(&context, source, &output) == AVERROR(ENOSYS) && context == NULL);
    derive_error = 0;
    extension_count = 3;
    assert(tn_cuda_surface_prepare(&context, source, &output) == AVERROR(ENOSYS) && context == NULL);
    assert(devices == 0 && pools == 0);
    extension_count = 4;
    pool_error = AVERROR(ENOSYS);
    assert(tn_cuda_surface_prepare(&context, source, &output) == AVERROR(ENOSYS) && context == NULL);
    assert(devices == 0 && pools == 0);
    pool_error = 0;
    allocation_error = AVERROR(ENOMEM);
    assert(tn_cuda_surface_prepare(&context, source, &output) == AVERROR(ENOMEM));
    assert(surfaces == 0 && transfers == 0);
    allocation_error = 0;
    assert(tn_cuda_surface_prepare(&context, source, &output) == 0);
    av_frame_free(&output);
    av_frame_free(&source);
    av_buffer_unref(&device);
    tn_cuda_surface_free(&context);
    assert(devices == 0 && pools == 0 && surfaces == 0 && inputs == 0);
}

static void export_layout(void) {
    AVBufferRef *device = make_device(AV_HWDEVICE_TYPE_CUDA, NULL);
    TnDecoder *decoder = tn_uploader_new();
    assert(decoder);
    TnFrame *frame = av_mallocz(sizeof(*frame));
    assert(frame);
    frame->decoded = source_frame(device, 1728, 1116);
    TnFrameInfo info = {.width = 1728, .height = 1116, .hardware = 1};
    // A bare CUDA frame cannot be exported as a DRM allocation.
    assert(tn_frame_export(frame, &info) == AVERROR(ENOSYS));
    assert(tn_frame_prepare(decoder, frame) == 0);
    assert(tn_frame_export(frame, &info) == 0);
    assert(info.drm_fourcc == ('N' | ('V' << 8) | ('1' << 16) | ('2' << 24)));
    assert(info.object_count == 2 && info.plane_count == 2);
    assert(info.objects[0].modifier == 0 && info.objects[1].modifier == 0);
    assert(info.planes[0].stride == 2048 && info.planes[1].object_index == 1);
    assert(info.hardware == 1); // Preparation never changes decoder hardware status.
    AVDRMFrameDescriptor *drm = (AVDRMFrameDescriptor *)frame->prepared->data[0];
    drm->objects[1].format_modifier = 42;
    assert(tn_frame_export(frame, &info) == AVERROR(ENOSYS));
    assert(frame->mapped == NULL && frame->prepared == NULL && surfaces == 0);
    // A rejected layout frees the prepared allocation, keeping the decoded source for readback.
    assert(inputs == 1);
    tn_decoder_free(decoder);
    tn_frame_free(frame);
    av_buffer_unref(&device);
    assert(devices == 0 && pools == 0 && surfaces == 0 && inputs == 0);
}

int main(int argc, char **argv) {
    assert(argc == 2);
    if (!strcmp(argv[1], "lifetime")) lifetime();
    else if (!strcmp(argv[1], "unavailable")) unavailable();
    else if (!strcmp(argv[1], "export")) export_layout();
    else failures(argv[1]);
    puts("CUDA surface ownership contract passed (mock hardware)");
    return 0;
}
