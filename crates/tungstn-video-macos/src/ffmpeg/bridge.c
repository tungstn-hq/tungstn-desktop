/* FFmpeg is confined to the capture worker. Native input is never CPU mapped. */
#include "bridge.h"
#include <errno.h>
#include <stdlib.h>
#include <string.h>
#include <libavcodec/avcodec.h>
#include <libavcodec/videotoolbox.h>
#include <libavutil/buffer.h>
#include <libavutil/opt.h>

_Static_assert(TUNGSTN_VIDEOTOOLBOX_ENCODER_CONTRACT == 1,
               "Build the pinned Tungstn VideoToolbox FFmpeg variant");

struct TungstnFfmpegEncoder {
    AVCodecContext *codec;
    AVFrame *frame;
    AVPacket *packet;
};

static int valid_rate(uint64_t bitrate, uint32_t fps)
{
    return bitrate > 0 && bitrate <= 200000000 && fps >= 1000 && fps <= 240000;
}

static int set_property(TungstnFfmpegEncoder *encoder, VTCompressionSessionRef session,
                        CFStringRef key, CFTypeRef value)
{
    int status = VTSessionSetProperty(session, key, value);
    if (status) {
        char name[128] = "unknown";
        CFStringGetCString(key, name, sizeof(name), kCFStringEncodingUTF8);
        av_log(encoder->codec, AV_LOG_ERROR, "VideoToolbox property %s failed: %d\n", name, status);
    }
    return status;
}

int tungstn_ffmpeg_encoder_set_rate(TungstnFfmpegEncoder *encoder,
                                  uint64_t bitrate, uint32_t fps)
{
    if (!encoder || !valid_rate(bitrate, fps)) return AVERROR(EINVAL);
    VTCompressionSessionRef session = av_tungstn_vtenc_session(encoder->codec);
    if (!session) return AVERROR(EINVAL);
    int64_t signed_bitrate = (int64_t)bitrate;
    double frame_rate = (double)fps / 1000.0;
    CFNumberRef rate = CFNumberCreate(NULL, kCFNumberSInt64Type, &signed_bitrate);
    CFNumberRef cadence = CFNumberCreate(NULL, kCFNumberDoubleType, &frame_rate);
    int status = AVERROR(ENOMEM);
    if (rate && cadence) {
        status = set_property(encoder, session, kVTCompressionPropertyKey_AverageBitRate, rate);
        if (!status)
            status = set_property(encoder, session, kVTCompressionPropertyKey_ExpectedFrameRate, cadence);
    }
    if (rate) CFRelease(rate);
    if (cadence) CFRelease(cadence);
    if (status) return status; /* Any partial property failure terminates this owner. */
    encoder->codec->bit_rate = signed_bitrate;
    encoder->codec->framerate = (AVRational){(int)fps, 1000};
    return 0;
}

static int verify_hardware(TungstnFfmpegEncoder *encoder, VTCompressionSessionRef session)
{
    CFTypeRef hardware = NULL;
    int status = VTSessionCopyProperty(session,
        kVTCompressionPropertyKey_UsingHardwareAcceleratedVideoEncoder, NULL, &hardware);
    if (!status && hardware) {
        int accelerated = CFGetTypeID(hardware) == CFBooleanGetTypeID()
                          && CFBooleanGetValue((CFBooleanRef)hardware);
        CFRelease(hardware);
        if (accelerated)
            av_log(encoder->codec, AV_LOG_INFO, "VideoToolbox hardware verified by session property\n");
        return accelerated ? 0 : AVERROR(ENOSYS);
    }
    if (hardware) CFRelease(hardware);
    if (status && status != kVTPropertyNotSupportedErr) return status;

    /* Apple's low-latency mode is hardware-only (WWDC21/10158), but its RTVC
     * encoder omits the hardware property. Chromium's VT encoder uses this
     * same identity check. Require our low-delay configuration and the exact
     * H.264 RTVC ID; never turn an unknown/missing property into HW approval.
     * https://chromium.googlesource.com/chromium/src/+/HEAD/media/gpu/mac/vt_video_encode_accelerator_mac.mm
     */
    if (!(encoder->codec->flags & AV_CODEC_FLAG_LOW_DELAY)) return AVERROR(ENOSYS);
    CFTypeRef encoder_id = NULL;
    status = VTSessionCopyProperty(session, kVTCompressionPropertyKey_EncoderID, NULL, &encoder_id);
    int accelerated = !status && encoder_id && CFGetTypeID(encoder_id) == CFStringGetTypeID()
        && CFEqual(encoder_id, CFSTR("com.apple.videotoolbox.videoencoder.h264.rtvc"));
    if (encoder_id) CFRelease(encoder_id);
    if (accelerated)
        av_log(encoder->codec, AV_LOG_INFO,
               "VideoToolbox hardware verified by low-latency encoder ID: com.apple.videotoolbox.videoencoder.h264.rtvc\n");
    return status ? status : accelerated ? 0 : AVERROR(ENOSYS);
}

static int prepare_session(TungstnFfmpegEncoder *encoder, uint64_t bitrate, uint32_t fps)
{
    VTCompressionSessionRef session = av_tungstn_vtenc_session(encoder->codec);
    if (!session) return AVERROR(EINVAL);
    int status = set_property(encoder, session, kVTCompressionPropertyKey_RealTime, kCFBooleanTrue);
    if (!status)
        status = set_property(encoder, session, kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse);
    if (!status)
        status = set_property(encoder, session, kVTCompressionPropertyKey_ProfileLevel,
                                     kVTProfileLevel_H264_ConstrainedBaseline_AutoLevel);
    double seconds = 30.0;
    CFNumberRef interval = CFNumberCreate(NULL, kCFNumberDoubleType, &seconds);
    if (!interval) return AVERROR(ENOMEM);
    if (!status)
        status = set_property(encoder, session, kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, interval);
    CFRelease(interval);
    if (!status) status = tungstn_ffmpeg_encoder_set_rate(encoder, bitrate, fps);
    if (!status) {
        status = VTCompressionSessionPrepareToEncodeFrames(session);
        if (status)
            av_log(encoder->codec, AV_LOG_ERROR, "VideoToolbox preparation failed: %d\n", status);
    }
    if (status) return status;
    return verify_hardware(encoder, session);
}

void tungstn_ffmpeg_encoder_close(TungstnFfmpegEncoder *encoder)
{
    if (!encoder) return;
    /* avcodec_free_context completes VT callbacks before releasing native input
     * and callback state. Rust joins this thread before dropping its owner. */
    avcodec_free_context(&encoder->codec);
    av_frame_free(&encoder->frame);
    av_packet_free(&encoder->packet);
    free(encoder);
}

int tungstn_ffmpeg_encoder_open(uint32_t width, uint32_t height, uint64_t bitrate,
                              uint32_t fps, TungstnFfmpegEncoder **out)
{
    if (!out) return AVERROR(EINVAL);
    *out = NULL;
    if (!valid_rate(bitrate, fps) || width < 2 || width > 16384 || (width & 1)
        || height < 2 || height > 16384 || (height & 1)) return AVERROR(EINVAL);
    if (avcodec_version() != LIBAVCODEC_VERSION_INT || avutil_version() != LIBAVUTIL_VERSION_INT)
        return AVERROR(ENOSYS);
    const AVCodec *codec = avcodec_find_encoder_by_name("h264_videotoolbox");
    if (!codec) return AVERROR_ENCODER_NOT_FOUND;
    TungstnFfmpegEncoder *encoder = calloc(1, sizeof(*encoder));
    if (!encoder) return AVERROR(ENOMEM);
    encoder->codec = avcodec_alloc_context3(codec);
    encoder->frame = av_frame_alloc();
    encoder->packet = av_packet_alloc();
    int status = AVERROR(ENOMEM);
    AVDictionary *options = NULL;
    if (!encoder->codec || !encoder->frame || !encoder->packet) goto fail;
    AVCodecContext *context = encoder->codec;
    context->width = (int)width;
    context->height = (int)height;
    context->pix_fmt = AV_PIX_FMT_VIDEOTOOLBOX;
    context->sw_pix_fmt = AV_PIX_FMT_NV12;
    context->color_range = AVCOL_RANGE_MPEG;
    context->color_primaries = AVCOL_PRI_BT709;
    context->color_trc = AVCOL_TRC_BT709;
    context->colorspace = AVCOL_SPC_BT709;
    context->time_base = (AVRational){1, 1000000};
    context->framerate = (AVRational){(int)fps, 1000};
    context->bit_rate = (int64_t)bitrate;
    context->max_b_frames = 0;
    context->gop_size = 0; /* Preserve the native 30-second duration property. */
    context->flags |= AV_CODEC_FLAG_LOW_DELAY;
    const char *settings[][2] = {
        {"profile", "constrained_baseline"}, {"realtime", "1"},
        {"allow_sw", "0"}, {"require_sw", "0"}, {"a53cc", "0"},
        {"tungstn_complete_on_submit", "1"},
    };
    for (size_t index = 0; index < sizeof(settings) / sizeof(settings[0]); index++) {
        status = av_dict_set(&options, settings[index][0], settings[index][1], 0);
        if (status < 0) goto fail;
    }
    status = avcodec_open2(context, codec, &options);
    if (status < 0) goto fail;
    if (av_dict_count(options) || context->has_b_frames) {
        status = AVERROR(EINVAL);
        goto fail;
    }
    av_dict_free(&options);
    status = prepare_session(encoder, bitrate, fps);
    if (status) goto fail;
    *out = encoder;
    return 0;
fail:
    av_dict_free(&options);
    tungstn_ffmpeg_encoder_close(encoder);
    return status;
}

CVPixelBufferPoolRef tungstn_ffmpeg_encoder_copy_pool(TungstnFfmpegEncoder *encoder)
{
    VTCompressionSessionRef session = av_tungstn_vtenc_session(encoder->codec);
    CVPixelBufferPoolRef pool = session ? VTCompressionSessionGetPixelBufferPool(session) : NULL;
    return pool ? (CVPixelBufferPoolRef)CFRetain(pool) : NULL;
}

static void release_pixel_buffer(void *opaque, uint8_t *data)
{
    (void)opaque;
    CFRelease(data);
}

int tungstn_ffmpeg_encoder_encode(TungstnFfmpegEncoder *encoder, CVPixelBufferRef buffer,
                                int64_t timestamp, int32_t force, TungstnEncodedPacket *packet)
{
    if (!encoder || !buffer || !packet || timestamp < 0) return AVERROR(EINVAL);
    memset(packet, 0, sizeof(*packet));
    AVCodecContext *context = encoder->codec;
    if (CVPixelBufferGetPixelFormatType(buffer) != kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        || CVPixelBufferGetWidth(buffer) != (size_t)context->width
        || CVPixelBufferGetHeight(buffer) != (size_t)context->height
        || !CVPixelBufferGetIOSurface(buffer)) return AVERROR(EINVAL);
    av_frame_unref(encoder->frame);
    av_packet_unref(encoder->packet);
    AVFrame *frame = encoder->frame;
    frame->format = AV_PIX_FMT_VIDEOTOOLBOX;
    frame->width = context->width;
    frame->height = context->height;
    frame->color_range = context->color_range;
    frame->color_primaries = context->color_primaries;
    frame->color_trc = context->color_trc;
    frame->colorspace = context->colorspace;
    frame->pts = timestamp;
    frame->pict_type = force ? AV_PICTURE_TYPE_I : AV_PICTURE_TYPE_NONE;
    /* AVBufferRef owns the native retain through libavcodec and VT callbacks.
     * data[3] is FFmpeg's public native-input convention, not CPU pixel storage. */
    uint8_t *owned = (uint8_t *)CFRetain(buffer);
    frame->buf[0] = av_buffer_create(owned, 1, release_pixel_buffer, NULL, 0);
    if (!frame->buf[0]) {
        CFRelease(owned);
        return AVERROR(ENOMEM);
    }
    frame->data[3] = (uint8_t *)buffer;
    int status = avcodec_send_frame(context, frame);
    av_frame_unref(frame);
    if (status < 0) return status;
    status = avcodec_receive_packet(context, encoder->packet);
    /* The pinned completion contract settles this input even if VT drops it.
     * No timer polling, duplicate frames or end-of-stream flush is used. */
    if (status == AVERROR(EAGAIN)) return 1;
    if (status < 0) return status;
    if (encoder->packet->size <= 0 || encoder->packet->size > 16 * 1024 * 1024
        || encoder->packet->pts != timestamp || encoder->packet->dts != timestamp)
        return AVERROR_INVALIDDATA;
    packet->data = encoder->packet->data;
    packet->size = (size_t)encoder->packet->size;
    packet->timestamp_us = encoder->packet->pts;
    packet->keyframe = !!(encoder->packet->flags & AV_PKT_FLAG_KEY);
    return 0;
}
