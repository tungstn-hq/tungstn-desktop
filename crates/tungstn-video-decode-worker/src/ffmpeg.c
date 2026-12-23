// GPL-3.0-or-later. Only the isolated decode executable links this FFmpeg ABI.
#include "ffmpeg.h"
#include "surfaces.h"
#include "cuda_surfaces.h"
#include <errno.h>
#include <stdlib.h>
#include <string.h>
#include <libavcodec/avcodec.h>
#include <libavutil/hwcontext.h>
#include <libavutil/hwcontext_drm.h>
#include <libavutil/hwcontext_vaapi.h>
#include <va/va_drmcommon.h>
#include <libavutil/imgutils.h>
#include <libavutil/version.h>
#include <libswscale/swscale.h>

struct TnDecoder { AVCodecContext *codec; enum AVPixelFormat hardware_format; AVBufferRef *upload_device; TnSurfaceContext *surfaces; TnCudaSurfaceContext *cuda_surfaces; };
struct TnFrame { AVFrame *decoded; AVFrame *mapped; AVFrame *prepared; };

TnDecoder *tn_uploader_new(void) {
    TnDecoder *uploader = calloc(1, sizeof(*uploader));
    if (uploader) uploader->hardware_format = AV_PIX_FMT_NONE;
    return uploader;
}

int tn_frame_i420(const uint8_t *data, size_t size, TnFrameInfo *info, TnFrame **output) {
    if (!info->width || !info->height || info->width > 4096 || info->height > 4096
        || (uint64_t)info->width * info->height > 3840ULL * 2160
        || info->visible_x >= info->width || info->visible_y >= info->height
        || !info->visible_width || !info->visible_height
        || info->visible_width > info->width - info->visible_x
        || info->visible_height > info->height - info->visible_y) return AVERROR(EINVAL);
    int required = av_image_get_buffer_size(AV_PIX_FMT_YUV420P, info->width, info->height, 1);
    if (required < 0 || (size_t)required != size) return AVERROR(EINVAL);
    TnFrame *frame = calloc(1, sizeof(*frame));
    if (!frame) return AVERROR(ENOMEM);
    frame->decoded = av_frame_alloc();
    if (!frame->decoded) { tn_frame_free(frame); return AVERROR(ENOMEM); }
    AVFrame *av = frame->decoded;
    av->format = AV_PIX_FMT_YUV420P;
    av->width = info->width;
    av->height = info->height;
    av->crop_left = info->visible_x;
    av->crop_top = info->visible_y;
    av->crop_right = info->width - info->visible_x - info->visible_width;
    av->crop_bottom = info->height - info->visible_y - info->visible_height;
    av->color_primaries = info->primaries;
    av->color_trc = info->transfer;
    av->colorspace = info->matrix;
    av->color_range = info->range;
    int result = av_frame_get_buffer(av, 32);
    if (result < 0) { tn_frame_free(frame); return result; }
    uint8_t *planes[4]; int strides[4];
    av_image_fill_arrays(planes, strides, data, AV_PIX_FMT_YUV420P, av->width, av->height, 1);
    av_image_copy(av->data, av->linesize, (const uint8_t **)planes, strides,
                  AV_PIX_FMT_YUV420P, av->width, av->height);
    info->source_fourcc = 'Y' | ('U' << 8) | ('1' << 16) | ('2' << 24);
    info->hardware = 0;
    *output = frame;
    return 0;
}

static int configure_linear_pool(AVCodecContext *context, enum AVPixelFormat format) {
    AVBufferRef *reference = NULL;
    int result = avcodec_get_hw_frames_parameters(context, context->hw_device_ctx, format, &reference);
    if (result < 0) return result;
    AVHWFramesContext *pool = (AVHWFramesContext *)reference->data;
    result = tn_linear_pool_attributes(pool);
    if (result < 0) { av_buffer_unref(&reference); return result; }
    result = av_hwframe_ctx_init(reference);
    if (result < 0) { av_buffer_unref(&reference); return result; }
    av_buffer_unref(&context->hw_frames_ctx);
    context->hw_frames_ctx = reference;
    return 0;
}

static enum AVPixelFormat choose_format(AVCodecContext *context, const enum AVPixelFormat *formats) {
    TnDecoder *decoder = context->opaque;
    for (const enum AVPixelFormat *format = formats; *format != AV_PIX_FMT_NONE; ++format)
        if (*format == decoder->hardware_format) {
            // A rejected linear pool may still decode into the driver's normal tiled pool;
            // export then selects a compatible presentation path independently of decoding.
            if (*format == AV_PIX_FMT_VAAPI) configure_linear_pool(context, *format);
            return *format;
        }
    // A hardware session cannot silently change its telemetry to software.
    return AV_PIX_FMT_NONE;
}

TnDecoder *tn_decoder_new(const char *codec_name, const char *backend, const char *device, int *error) {
    *error = AVERROR_DECODER_NOT_FOUND;
    const AVCodec *codec = avcodec_find_decoder_by_name(codec_name);
    if (!codec) return NULL;
    TnDecoder *decoder = calloc(1, sizeof(*decoder));
    if (!decoder) { *error = AVERROR(ENOMEM); return NULL; }
    decoder->hardware_format = AV_PIX_FMT_NONE;
    decoder->codec = avcodec_alloc_context3(codec);
    if (!decoder->codec) { *error = AVERROR(ENOMEM); goto fail; }
    AVCodecContext *context = decoder->codec;
    int software = strcmp(backend, "software") == 0;
    context->flags |= AV_CODEC_FLAG_LOW_DELAY;
    context->thread_type = FF_THREAD_SLICE;
    context->thread_count = software ? 2 : 1;
    context->max_pixels = 4096LL * 4096;
    context->extra_hw_frames = 6;
    context->opaque = decoder;
    context->pkt_timebase = (AVRational){1, 1000000};
    if (!software) {
        enum AVHWDeviceType type = av_hwdevice_find_type_by_name(backend);
        if (type != AV_HWDEVICE_TYPE_VAAPI && type != AV_HWDEVICE_TYPE_CUDA) { *error = AVERROR(EINVAL); goto fail; }
        for (int index = 0;; ++index) {
            const AVCodecHWConfig *config = avcodec_get_hw_config(codec, index);
            if (!config) break;
            if ((config->methods & AV_CODEC_HW_CONFIG_METHOD_HW_DEVICE_CTX) && config->device_type == type) {
                decoder->hardware_format = config->pix_fmt;
                break;
            }
        }
        if (decoder->hardware_format == AV_PIX_FMT_NONE) { *error = AVERROR(ENOSYS); goto fail; }
        *error = av_hwdevice_ctx_create(&context->hw_device_ctx, type, device[0] ? device : NULL, NULL, 0);
        if (*error < 0) goto fail;
        context->get_format = choose_format;
    }
    *error = avcodec_open2(context, codec, NULL);
    if (*error < 0) goto fail;
    return decoder;
fail:
    tn_decoder_free(decoder);
    return NULL;
}

void tn_decoder_free(TnDecoder *decoder) {
    if (!decoder) return;
    tn_surface_free(&decoder->surfaces);
    tn_cuda_surface_free(&decoder->cuda_surfaces);
    av_buffer_unref(&decoder->upload_device);
    avcodec_free_context(&decoder->codec);
    free(decoder);
}

int tn_decoder_send(TnDecoder *decoder, const uint8_t *data, size_t size, int64_t id) {
    if (!decoder->codec) return AVERROR(EINVAL);
    if (!data) return avcodec_send_packet(decoder->codec, NULL);
    if (!size || size > 8 * 1024 * 1024) return AVERROR(EINVAL);
    AVPacket *packet = av_packet_alloc();
    if (!packet) return AVERROR(ENOMEM);
    int result = av_new_packet(packet, (int)size);
    if (result >= 0) {
        memcpy(packet->data, data, size);
        packet->pts = id;
        packet->dts = AV_NOPTS_VALUE;
        result = avcodec_send_packet(decoder->codec, packet);
    }
    av_packet_free(&packet);
    return result;
}

int tn_decoder_receive(TnDecoder *decoder, TnFrame **output, TnFrameInfo *info) {
    if (!decoder->codec) return AVERROR(EINVAL);
    TnFrame *frame = calloc(1, sizeof(*frame));
    if (!frame) return AVERROR(ENOMEM);
    frame->decoded = av_frame_alloc();
    if (!frame->decoded) { tn_frame_free(frame); return AVERROR(ENOMEM); }
    int result = avcodec_receive_frame(decoder->codec, frame->decoded);
    if (result < 0) { tn_frame_free(frame); return result; }
    AVFrame *av = frame->decoded;
    if (av->width <= 0 || av->height <= 0 ||
        av->crop_left >= (size_t)av->width || av->crop_right >= (size_t)av->width - av->crop_left ||
        av->crop_top >= (size_t)av->height || av->crop_bottom >= (size_t)av->height - av->crop_top) {
        tn_frame_free(frame);
        return AVERROR(EINVAL);
    }
    memset(info, 0, sizeof(*info));
    info->input_id = av->pts;
    info->width = av->width;
    info->height = av->height;
    info->visible_x = av->crop_left;
    info->visible_y = av->crop_top;
    info->visible_width = av->width - av->crop_left - av->crop_right;
    info->visible_height = av->height - av->crop_top - av->crop_bottom;
    info->hardware = av->hw_frames_ctx != NULL;
    enum AVPixelFormat source_format = av->hw_frames_ctx
        ? ((AVHWFramesContext *)av->hw_frames_ctx->data)->sw_format : av->format;
    switch (source_format) {
        case AV_PIX_FMT_YUV420P: case AV_PIX_FMT_YUVJ420P:
            info->source_fourcc = 'Y' | ('U' << 8) | ('1' << 16) | ('2' << 24); break;
        case AV_PIX_FMT_NV12:
            info->source_fourcc = 'N' | ('V' << 8) | ('1' << 16) | ('2' << 24); break;
        case AV_PIX_FMT_BGRA:
            info->source_fourcc = 'A' | ('R' << 8) | ('2' << 16) | ('4' << 24); break;
        default: break;
    }
    info->primaries = av->color_primaries;
    info->transfer = av->color_trc;
    info->matrix = av->colorspace;
    info->range = av->color_range;
    *output = frame;
    return 0;
}

void tn_decoder_reset(TnDecoder *decoder) {
    if (decoder->codec) avcodec_flush_buffers(decoder->codec);
}

int tn_decoder_upload_device(TnDecoder *decoder, const char *device) {
    av_buffer_unref(&decoder->upload_device);
    return av_hwdevice_ctx_create(&decoder->upload_device, AV_HWDEVICE_TYPE_VAAPI, device, NULL, 0);
}

int tn_frame_prepare(TnDecoder *decoder, TnFrame *frame) {
    av_frame_free(&frame->prepared);
    if (frame->decoded->format == AV_PIX_FMT_CUDA)
        return tn_cuda_surface_prepare(&decoder->cuda_surfaces, frame->decoded, &frame->prepared);
    return tn_surface_prepare(&decoder->surfaces, frame->decoded, decoder->upload_device, &frame->prepared);
}

static int export_surface(TnFrame *frame, TnFrameInfo *info) {
    AVFrame *source = frame->prepared ? frame->prepared : frame->decoded;
    av_frame_free(&frame->mapped);
    info->object_count = info->plane_count = 0;
    if (source->format == AV_PIX_FMT_DRM_PRIME) {
        // The CUDA adapter has already waited for its producer and owns the mapped frame.
        frame->mapped = av_frame_clone(source);
        if (!frame->mapped) return AVERROR(ENOMEM);
    } else {
        if (source->format != AV_PIX_FMT_VAAPI || !source->hw_frames_ctx) return AVERROR(ENOSYS);
        AVHWFramesContext *pool = (AVHWFramesContext *)source->hw_frames_ctx->data;
        if (pool->sw_format != AV_PIX_FMT_NV12) return AVERROR(ENOSYS);
        frame->mapped = av_frame_alloc();
        if (!frame->mapped) return AVERROR(ENOMEM);
        frame->mapped->format = AV_PIX_FMT_DRM_PRIME;
        // FFmpeg's VAAPI READ mapping calls vaSyncSurface before exporting. Both AVFrames
        // remain retained by this lease until Electron acknowledges release.
        int result = av_hwframe_map(frame->mapped, source, AV_HWFRAME_MAP_READ | AV_HWFRAME_MAP_DIRECT);
        if (result < 0) return result;
    }
    const AVDRMFrameDescriptor *drm = (const AVDRMFrameDescriptor *)frame->mapped->data[0];
    if (!drm || drm->nb_objects < 1 || drm->nb_objects > 4 || drm->nb_layers < 1 || drm->nb_layers > 4) return AVERROR(EINVAL);
    // Electron 44 accepts some tiled imports but samples them as linear on the tested
    // AMD stack. Only export the negotiated linear layout; never falsify a modifier.
    for (int i = 0; i < drm->nb_objects; ++i)
        if (drm->objects[i].format_modifier != 0) return AVERROR(ENOSYS);
    if (drm->nb_layers == 1) {
        if (drm->layers[0].format != ('N' | ('V' << 8) | ('1' << 16) | ('2' << 24)) || drm->layers[0].nb_planes != 2) return AVERROR(ENOSYS);
    } else if (drm->nb_layers != 2 || drm->layers[0].nb_planes != 1 || drm->layers[1].nb_planes != 1
               || drm->layers[0].format != ('R' | ('8' << 8) | (' ' << 16) | (' ' << 24))
               || drm->layers[1].format != ('G' | ('R' << 8) | ('8' << 16) | ('8' << 24))) return AVERROR(ENOSYS);
    info->drm_fourcc = ('N' | ('V' << 8) | ('1' << 16) | ('2' << 24));
    info->object_count = drm->nb_objects;
    for (int i = 0; i < drm->nb_objects; ++i) {
        info->objects[i] = (TnObject){drm->objects[i].fd, drm->objects[i].size, drm->objects[i].format_modifier};
    }
    for (int layer = 0; layer < drm->nb_layers; ++layer) {
        for (int p = 0; p < drm->layers[layer].nb_planes; ++p) {
            if (info->plane_count >= 4) return AVERROR(EINVAL);
            const AVDRMPlaneDescriptor *plane = &drm->layers[layer].planes[p];
            if (plane->object_index < 0 || plane->object_index >= drm->nb_objects) return AVERROR(EINVAL);
            if (plane->offset < 0 || plane->pitch <= 0 || plane->offset > UINT32_MAX || plane->pitch > UINT32_MAX) return AVERROR(EINVAL);
            info->planes[info->plane_count++] = (TnPlane){plane->object_index, plane->offset, plane->pitch};
        }
    }
    return 0;
}

int tn_frame_export(TnFrame *frame, TnFrameInfo *info) {
    int result = export_surface(frame, info);
    if (result < 0) {
        // No descriptors escaped. Failed maps/conversions must not retain unused export FDs
        // or presentation allocations while the CPU compatibility frame is leased.
        av_frame_free(&frame->mapped);
        av_frame_free(&frame->prepared);
    }
    return result;
}

int tn_frame_copy(TnFrame *frame, uint8_t *data, size_t size) {
    AVFrame *source = frame->decoded;
    AVFrame *cpu = NULL;
    int result = 0;
    if (source->hw_frames_ctx) {
        cpu = av_frame_alloc();
        if (!cpu) return AVERROR(ENOMEM);
        result = av_hwframe_transfer_data(cpu, source, 0);
        if (result < 0) goto done;
        source = cpu;
    }
    int required = av_image_get_buffer_size(AV_PIX_FMT_YUV420P, source->width, source->height, 1);
    if (required < 0 || (size_t)required != size) { result = AVERROR(EINVAL); goto done; }
    uint8_t *planes[4]; int strides[4];
    av_image_fill_arrays(planes, strides, data, AV_PIX_FMT_YUV420P, source->width, source->height, 1);
    struct SwsContext *sws = sws_getContext(source->width, source->height, source->format,
        source->width, source->height, AV_PIX_FMT_YUV420P, SWS_POINT, NULL, NULL, NULL);
    if (!sws) { result = AVERROR(ENOMEM); goto done; }
    // Preserve range for YUV conversion; presentation metadata carries the original range.
    const int *coefficients = sws_getCoefficients(frame->decoded->colorspace == AVCOL_SPC_BT709 ? SWS_CS_ITU709 : SWS_CS_DEFAULT);
    int full = frame->decoded->color_range == AVCOL_RANGE_JPEG;
    sws_setColorspaceDetails(sws, coefficients, full, coefficients, full, 0, 1 << 16, 1 << 16);
    result = sws_scale(sws, (const uint8_t *const *)source->data, source->linesize, 0, source->height, planes, strides);
    sws_freeContext(sws);
    if (result >= 0) result = 0;
done:
    av_frame_free(&cpu);
    return result;
}

void tn_frame_free(TnFrame *frame) {
    if (!frame) return;
    av_frame_free(&frame->mapped);
    av_frame_free(&frame->prepared);
    av_frame_free(&frame->decoded);
    free(frame);
}

const char *tn_configuration(void) { return avcodec_configuration(); }
const char *tn_license(void) { return avcodec_license(); }
const char *tn_version(void) { return av_version_info(); }
void tn_error(int error, char *message, size_t size) { av_strerror(error, message, size); }
