#ifndef TUNGSTN_FFMPEG_ENCODER_H
#define TUNGSTN_FFMPEG_ENCODER_H
#include <stddef.h>
#include <stdint.h>
#include <CoreVideo/CoreVideo.h>

typedef struct TungstnFfmpegEncoder TungstnFfmpegEncoder;
typedef struct TungstnEncodedPacket {
    const uint8_t *data;
    size_t size;
    int64_t timestamp_us;
    int32_t keyframe;
} TungstnEncodedPacket;

int tungstn_ffmpeg_encoder_open(uint32_t width, uint32_t height,
    uint64_t bitrate_bps, uint32_t fps_millihertz, TungstnFfmpegEncoder **out);
void tungstn_ffmpeg_encoder_close(TungstnFfmpegEncoder *encoder);
int tungstn_ffmpeg_encoder_set_rate(TungstnFfmpegEncoder *encoder,
    uint64_t bitrate_bps, uint32_t fps_millihertz);
/* The pool result is +1 owned. All calls are serialized on the encoder thread. */
CVPixelBufferPoolRef tungstn_ffmpeg_encoder_copy_pool(TungstnFfmpegEncoder *encoder);
/* 0: one complete packet; 1: VT dropped this input; negative: fatal error.
 * Packet storage is borrowed until the next encode or close. */
int tungstn_ffmpeg_encoder_encode(TungstnFfmpegEncoder *encoder,
    CVPixelBufferRef buffer, int64_t timestamp_us, int32_t force_keyframe,
    TungstnEncodedPacket *packet);
#endif
