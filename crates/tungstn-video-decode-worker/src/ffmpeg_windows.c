// GPL-3.0-or-later. Only the isolated Windows decode worker links this FFmpeg D3D11VA ABI.
// Never pass FFmpeg-owned allocations to CRT free(): always use av_*_free / av_buffer_unref
// so static CRT (/MT) isolation against FFmpeg DLLs stays strictly intact.
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef COBJMACROS
#define COBJMACROS
#endif

#include "ffmpeg_windows.h"

#include <d3d11.h>
#include <errno.h>
#include <limits.h>
#include <stdlib.h>
#include <string.h>

#include <libavcodec/avcodec.h>
#include <libavutil/error.h>
#include <libavutil/frame.h>
#include <libavutil/hwcontext.h>
#include <libavutil/hwcontext_d3d11va.h>
#include <libavutil/version.h>

struct TnWinDecoder {
    AVCodecContext *codec;
    int rejected_sw_format;
};

struct TnWinFrame {
    AVFrame *decoded;
};

static enum AVPixelFormat choose_d3d11_format(
    AVCodecContext *context,
    const enum AVPixelFormat *formats)
{
    TnWinDecoder *decoder = (TnWinDecoder *)context->opaque;
    // Only 8-bit 4:2:0 (NV12) is supported by the SDR D3D11VA export pipeline.
    // Reject 10-bit bitstreams (e.g. VP9 Profile 2, HEVC Main10, AV1 10-bit -> P010)
    // before FFmpeg allocates a P010 D3D11VA surface pool and hardware decoder.
    if (context->sw_pix_fmt != AV_PIX_FMT_YUV420P &&
        context->sw_pix_fmt != AV_PIX_FMT_YUVJ420P &&
        context->sw_pix_fmt != AV_PIX_FMT_NV12) {
        if (decoder) {
            decoder->rejected_sw_format = 1;
        }
        return AV_PIX_FMT_NONE;
    }
    for (const enum AVPixelFormat *fmt = formats; *fmt != AV_PIX_FMT_NONE; ++fmt) {
        if (*fmt == AV_PIX_FMT_D3D11) {
            return AV_PIX_FMT_D3D11;
        }
    }
    // Strictly refuse software fallback: hardware decode telemetry must never lie.
    return AV_PIX_FMT_NONE;
}

TnWinDecoder *tn_win_decoder_new(const char *codec_name, void *d3d11_device, int *error)
{
    int local_error = AVERROR(EINVAL);
    if (!error) {
        error = &local_error;
    }
    if (!codec_name || !d3d11_device) {
        *error = AVERROR(EINVAL);
        return NULL;
    }

    const AVCodec *codec = avcodec_find_decoder_by_name(codec_name);
    if (!codec) {
        *error = AVERROR_DECODER_NOT_FOUND;
        return NULL;
    }

    int supports_d3d11va = 0;
    for (int index = 0;; ++index) {
        const AVCodecHWConfig *config = avcodec_get_hw_config(codec, index);
        if (!config) {
            break;
        }
        if ((config->methods & AV_CODEC_HW_CONFIG_METHOD_HW_DEVICE_CTX) &&
            config->device_type == AV_HWDEVICE_TYPE_D3D11VA &&
            config->pix_fmt == AV_PIX_FMT_D3D11) {
            supports_d3d11va = 1;
            break;
        }
    }
    if (!supports_d3d11va) {
        *error = AVERROR(ENOSYS);
        return NULL;
    }

    TnWinDecoder *decoder = calloc(1, sizeof(*decoder));
    if (!decoder) {
        *error = AVERROR(ENOMEM);
        return NULL;
    }

    decoder->codec = avcodec_alloc_context3(codec);
    if (!decoder->codec) {
        *error = AVERROR(ENOMEM);
        goto fail;
    }

    AVBufferRef *hw_device_ctx = av_hwdevice_ctx_alloc(AV_HWDEVICE_TYPE_D3D11VA);
    if (!hw_device_ctx) {
        *error = AVERROR(ENOMEM);
        goto fail;
    }

    AVHWDeviceContext *dev_ctx = (AVHWDeviceContext *)hw_device_ctx->data;
    AVD3D11VADeviceContext *hwctx = (AVD3D11VADeviceContext *)dev_ctx->hwctx;
    hwctx->device = (ID3D11Device *)d3d11_device;
    // Transfer an AddRef'd COM reference to FFmpeg's AVD3D11VADeviceContext.
    // av_buffer_unref(&hw_device_ctx) releases it on both init error and teardown.
    ID3D11Device_AddRef(hwctx->device);

    *error = av_hwdevice_ctx_init(hw_device_ctx);
    if (*error < 0) {
        av_buffer_unref(&hw_device_ctx);
        goto fail;
    }

    AVCodecContext *context = decoder->codec;
    context->flags |= AV_CODEC_FLAG_LOW_DELAY;
    context->thread_count = 1;
    context->max_pixels = 4096LL * 4096;
    context->extra_hw_frames = 6;
    context->pkt_timebase.num = 1;
    context->pkt_timebase.den = 1000000;
    context->hw_device_ctx = hw_device_ctx;
    context->opaque = decoder;
    context->get_format = choose_d3d11_format;

    *error = avcodec_open2(context, codec, NULL);
    if (*error < 0) {
        goto fail;
    }
    *error = 0;
    return decoder;

fail:
    tn_win_decoder_free(decoder);
    return NULL;
}

void tn_win_decoder_free(TnWinDecoder *d)
{
    if (!d) {
        return;
    }
    avcodec_free_context(&d->codec);
    free(d);
}

int tn_win_decoder_send(TnWinDecoder *d, const uint8_t *data, size_t size, int64_t input_id)
{
    if (!d || !d->codec) {
        return AVERROR(EINVAL);
    }
    if (!data) {
        d->rejected_sw_format = 0;
        int result = avcodec_send_packet(d->codec, NULL);
        if (result < 0 && d->rejected_sw_format) {
            return AVERROR(ENOSYS);
        }
        return result;
    }
    if (size == 0 || size > 8U * 1024U * 1024U) {
        return AVERROR(EINVAL);
    }
    AVPacket *packet = av_packet_alloc();
    if (!packet) {
        return AVERROR(ENOMEM);
    }
    d->rejected_sw_format = 0;
    int result = av_new_packet(packet, (int)size);
    if (result >= 0) {
        memcpy(packet->data, data, size);
        packet->pts = input_id;
        packet->dts = AV_NOPTS_VALUE;
        result = avcodec_send_packet(d->codec, packet);
    }
    av_packet_free(&packet);
    if (result < 0 && d->rejected_sw_format) {
        return AVERROR(ENOSYS);
    }
    return result;
}

int tn_win_decoder_receive(TnWinDecoder *d, TnWinFrame **out_frame, TnWinFrameInfo *info)
{
    if (!d || !d->codec || !out_frame || !info) {
        return AVERROR(EINVAL);
    }
    *out_frame = NULL;

    TnWinFrame *frame = calloc(1, sizeof(*frame));
    if (!frame) {
        return AVERROR(ENOMEM);
    }
    frame->decoded = av_frame_alloc();
    if (!frame->decoded) {
        tn_win_frame_free(frame);
        return AVERROR(ENOMEM);
    }

    d->rejected_sw_format = 0;
    int result = avcodec_receive_frame(d->codec, frame->decoded);
    if (result < 0) {
        tn_win_frame_free(frame);
        if (d->rejected_sw_format) {
            return AVERROR(ENOSYS);
        }
        return result;
    }

    AVFrame *av = frame->decoded;
    if (av->format != AV_PIX_FMT_D3D11 || av->data[0] == NULL || !av->hw_frames_ctx) {
        tn_win_frame_free(frame);
        return AVERROR(ENOSYS);
    }
    if (av->width <= 0 || av->height <= 0 ||
        av->crop_left >= (size_t)av->width ||
        av->crop_right >= (size_t)av->width - av->crop_left ||
        av->crop_top >= (size_t)av->height ||
        av->crop_bottom >= (size_t)av->height - av->crop_top) {
        tn_win_frame_free(frame);
        return AVERROR(EINVAL);
    }
    intptr_t slice_raw = (intptr_t)av->data[1];
    if (slice_raw < 0 || (uint64_t)slice_raw > (uint64_t)UINT32_MAX) {
        tn_win_frame_free(frame);
        return AVERROR(EINVAL);
    }

    AVHWFramesContext *pool = (AVHWFramesContext *)av->hw_frames_ctx->data;
    uint32_t sw_format = (pool && pool->sw_format == AV_PIX_FMT_NV12) ? 103U : 0U;

    memset(info, 0, sizeof(*info));
    info->input_id = av->pts;
    info->width = (uint32_t)av->width;
    info->height = (uint32_t)av->height;
    info->visible_x = (uint32_t)av->crop_left;
    info->visible_y = (uint32_t)av->crop_top;
    info->visible_width = (uint32_t)((size_t)av->width - av->crop_left - av->crop_right);
    info->visible_height = (uint32_t)((size_t)av->height - av->crop_top - av->crop_bottom);
    info->texture = (void *)av->data[0];
    info->slice = (uint32_t)slice_raw;
    info->sw_format = sw_format;
    info->primaries = (uint32_t)av->color_primaries;
    info->transfer = (uint32_t)av->color_trc;
    info->matrix = (uint32_t)av->colorspace;
    info->full_range = (av->color_range == AVCOL_RANGE_JPEG) ? 1U : 0U;

    *out_frame = frame;
    return 0;
}

void tn_win_frame_free(TnWinFrame *frame)
{
    if (!frame) {
        return;
    }
    av_frame_free(&frame->decoded);
    free(frame);
}

const char *tn_win_version(void)
{
    return av_version_info();
}

const char *tn_win_configuration(void)
{
    return avcodec_configuration();
}

const char *tn_win_license(void)
{
    return avcodec_license();
}

void tn_win_error(int code, char *buf, size_t size)
{
    if (!buf || size == 0) {
        return;
    }
    av_strerror(code, buf, size);
    buf[size - 1] = '\0';
}

int tn_win_err_again(void)
{
    return AVERROR(EAGAIN);
}

int tn_win_err_eof(void)
{
    return AVERROR_EOF;
}
