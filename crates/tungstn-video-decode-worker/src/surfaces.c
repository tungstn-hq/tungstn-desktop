// GPL-3.0-or-later. Small platform surface adapter; FFmpeg owns devices, pools and frames.
#include "surfaces.h"
#include <errno.h>
#include <libavutil/hwcontext_vaapi.h>
#include <libavutil/pixdesc.h>
#include <va/va_drmcommon.h>
#include <va/va_vpp.h>

typedef struct {
    VASurfaceAttrib attribute;
    VADRMFormatModifierList list;
    uint64_t linear;
} PoolAttributes;

static void free_attributes(AVHWFramesContext *pool) { av_freep(&pool->user_opaque); }

int tn_linear_pool_attributes(AVHWFramesContext *pool) {
    PoolAttributes *attributes = av_mallocz(sizeof(*attributes));
    if (!attributes) return AVERROR(ENOMEM);
    attributes->list = (VADRMFormatModifierList){1, &attributes->linear};
    attributes->attribute = (VASurfaceAttrib){
        .type = VASurfaceAttribDRMFormatModifiers, .flags = VA_SURFACE_ATTRIB_SETTABLE,
        .value = {.type = VAGenericValueTypePointer, .value.p = &attributes->list},
    };
    pool->user_opaque = attributes;
    pool->free = free_attributes;
    AVVAAPIFramesContext *va = pool->hwctx;
    va->attributes = &attributes->attribute;
    va->nb_attributes = 1;
    return 0;
}

struct TnSurfaceContext {
    AVBufferRef *pool;
    VADisplay display;
    VAConfigID config;
    VAContextID vpp;
    AVFrame *failed_input, *failed_output;
    int failed;
};

void tn_surface_free(TnSurfaceContext **slot) {
    TnSurfaceContext *context = *slot;
    if (!context) return;
    if (context->vpp != VA_INVALID_ID) vaDestroyContext(context->display, context->vpp);
    if (context->config != VA_INVALID_ID) vaDestroyConfig(context->display, context->config);
    av_frame_free(&context->failed_input);
    av_frame_free(&context->failed_output);
    av_buffer_unref(&context->pool);
    av_freep(slot);
}

static int create_pool(TnSurfaceContext **slot, AVBufferRef *device, int width, int height) {
    TnSurfaceContext *context = av_mallocz(sizeof(*context));
    if (!context) return AVERROR(ENOMEM);
    *slot = context;
    context->vpp = context->config = VA_INVALID_ID;
    context->pool = av_hwframe_ctx_alloc(device);
    if (!context->pool) return AVERROR(ENOMEM);
    AVHWFramesContext *pool = (AVHWFramesContext *)context->pool->data;
    pool->format = AV_PIX_FMT_VAAPI;
    pool->sw_format = AV_PIX_FMT_NV12;
    pool->width = width;
    pool->height = height;
    // Export admission limits outstanding frames to three; FFmpeg retains the pool across
    // resets/resolution changes as long as any leased output still references it.
    pool->initial_pool_size = 3;
    int result = tn_linear_pool_attributes(pool);
    if (result < 0) return result;
    result = av_hwframe_ctx_init(context->pool);
    if (result < 0) return result;
    context->display = ((AVVAAPIDeviceContext *)pool->device_ctx->hwctx)->display;
    return 0;
}

static int resolve(TnSurfaceContext *context, AVFrame *source, AVFrame *output) {
    if (context->vpp == VA_INVALID_ID) {
        if (context->config == VA_INVALID_ID && vaCreateConfig(context->display, VAProfileNone, VAEntrypointVideoProc,
                           NULL, 0, &context->config) != VA_STATUS_SUCCESS) return AVERROR(ENOSYS);
        if (vaCreateContext(context->display, context->config, output->width, output->height,
                            VA_PROGRESSIVE, NULL, 0, &context->vpp) != VA_STATUS_SUCCESS) return AVERROR(ENOSYS);
    }
    // Same-size NV12 resolve, preserving the entire coded rectangle and its crop metadata.
    // Explicit H.273 properties avoid the driver's resolution-based color defaults.
    VAProcColorProperties color = {
        .colour_primaries = source->color_primaries,
        .transfer_characteristics = source->color_trc,
        .matrix_coefficients = source->colorspace,
        .color_range = source->color_range == AVCOL_RANGE_JPEG ? VA_SOURCE_RANGE_FULL
                     : source->color_range == AVCOL_RANGE_MPEG ? VA_SOURCE_RANGE_REDUCED : VA_SOURCE_RANGE_UNKNOWN,
    };
    VAProcPipelineParameterBuffer params = {
        .surface = (VASurfaceID)(uintptr_t)source->data[3],
        .surface_color_standard = VAProcColorStandardExplicit,
        .output_color_standard = VAProcColorStandardExplicit,
        .input_color_properties = color, .output_color_properties = color,
        .filter_flags = VA_FRAME_PICTURE,
    };
    if (vaSyncSurface(context->display, params.surface) != VA_STATUS_SUCCESS) return AVERROR(EIO);
    VABufferID buffer = VA_INVALID_ID;
    if (vaCreateBuffer(context->display, context->vpp, VAProcPipelineParameterBufferType,
                       sizeof(params), 1, &params, &buffer) != VA_STATUS_SUCCESS) return AVERROR(EIO);
    VAStatus result = vaBeginPicture(context->display, context->vpp, (VASurfaceID)(uintptr_t)output->data[3]);
    if (result == VA_STATUS_SUCCESS) {
        result = vaRenderPicture(context->display, context->vpp, &buffer, 1);
        VAStatus ended = vaEndPicture(context->display, context->vpp);
        if (result == VA_STATUS_SUCCESS) result = ended;
    }
    vaDestroyBuffer(context->display, buffer);
    // Producer completion is required even on failure before dropping/reusing the output.
    VAStatus synced = vaSyncSurface(context->display, (VASurfaceID)(uintptr_t)output->data[3]);
    if (synced != VA_STATUS_SUCCESS) context->failed = 1;
    return result == VA_STATUS_SUCCESS && synced == VA_STATUS_SUCCESS ? 0 : AVERROR(EIO);
}

int tn_surface_prepare(TnSurfaceContext **slot, AVFrame *source,
                       AVBufferRef *upload_device, AVFrame **output) {
    // A driver wait failure cannot grant permission to recycle a conversion allocation.
    // Stop conversion for this worker and quarantine its one uncertain submission.
    if (*slot && (*slot)->failed) return AVERROR(EIO);
    AVBufferRef *device = upload_device;
    enum AVPixelFormat format = source->format;
    if (source->hw_frames_ctx) {
        if (format != AV_PIX_FMT_VAAPI) return AVERROR(ENOSYS);
        AVHWFramesContext *input = (AVHWFramesContext *)source->hw_frames_ctx->data;
        device = input->device_ref;
        format = input->sw_format;
    }
    // The current surface path handles SDR 8-bit. It does not relabel P010/HDR as SDR.
    const AVPixFmtDescriptor *description = av_pix_fmt_desc_get(format);
    if (!device || !description || description->comp[0].depth != 8
        || source->color_trc == AVCOL_TRC_SMPTE2084 || source->color_trc == AVCOL_TRC_ARIB_STD_B67)
        return AVERROR(ENOSYS);
    if (*slot) {
        AVHWFramesContext *pool = (AVHWFramesContext *)(*slot)->pool->data;
        if (pool->width != source->width || pool->height != source->height || pool->device_ref->data != device->data)
            tn_surface_free(slot);
    }
    if (!*slot) {
        int result = create_pool(slot, device, source->width, source->height);
        if (result < 0) { tn_surface_free(slot); return result; }
    }
    AVFrame *prepared = av_frame_alloc();
    if (!prepared) return AVERROR(ENOMEM);
    AVFrame *input_ref = av_frame_clone(source);
    if (!input_ref) { av_frame_free(&prepared); return AVERROR(ENOMEM); }
    int result = av_hwframe_get_buffer((*slot)->pool, prepared, 0);
    if (result >= 0) result = source->hw_frames_ctx ? resolve(*slot, source, prepared)
                                                   : av_hwframe_transfer_data(prepared, source, 0);
    if (result >= 0) result = av_frame_copy_props(prepared, source);
    if (result < 0) {
        if ((*slot)->failed) {
            (*slot)->failed_input = input_ref;
            (*slot)->failed_output = prepared;
        } else { av_frame_free(&prepared); av_frame_free(&input_ref); }
        return result;
    }
    av_frame_free(&input_ref);
    *output = prepared;
    return 0;
}
