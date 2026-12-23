#pragma once
#include <stddef.h>
#include <stdint.h>

typedef struct TnDecoder TnDecoder;
typedef struct TnFrame TnFrame;
typedef struct {
    int32_t fd;
    uint64_t size;
    uint64_t modifier;
} TnObject;
typedef struct { uint32_t object_index, offset, stride; } TnPlane;
typedef struct {
    int64_t input_id;
    uint32_t width, height, visible_x, visible_y, visible_width, visible_height;
    uint32_t hardware, drm_fourcc, object_count, plane_count, source_fourcc;
    uint32_t primaries, transfer, matrix, range;
    TnObject objects[4];
    TnPlane planes[4];
} TnFrameInfo;

TnDecoder *tn_decoder_new(const char *codec, const char *backend, const char *device, int *error);
TnDecoder *tn_uploader_new(void);
void tn_decoder_free(TnDecoder *decoder);
int tn_decoder_send(TnDecoder *decoder, const uint8_t *data, size_t size, int64_t id);
int tn_decoder_receive(TnDecoder *decoder, TnFrame **frame, TnFrameInfo *info);
void tn_decoder_reset(TnDecoder *decoder);
int tn_decoder_upload_device(TnDecoder *decoder, const char *device);
int tn_frame_prepare(TnDecoder *decoder, TnFrame *frame);
int tn_frame_i420(const uint8_t *data, size_t size, TnFrameInfo *info, TnFrame **frame);
int tn_frame_export(TnFrame *frame, TnFrameInfo *info);
int tn_frame_copy(TnFrame *frame, uint8_t *data, size_t size);
void tn_frame_free(TnFrame *frame);
const char *tn_configuration(void);
const char *tn_license(void);
const char *tn_version(void);
void tn_error(int error, char *message, size_t size);
