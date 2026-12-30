#pragma once
#include <stddef.h>
#include <stdint.h>

typedef struct TnWinDecoder TnWinDecoder;
typedef struct TnWinFrame TnWinFrame;

typedef struct {
    int64_t input_id;
    uint32_t width;
    uint32_t height;
    uint32_t visible_x;
    uint32_t visible_y;
    uint32_t visible_width;
    uint32_t visible_height;
    void *texture;
    uint32_t slice;
    uint32_t sw_format;
    uint32_t primaries;
    uint32_t transfer;
    uint32_t matrix;
    uint32_t full_range;
} TnWinFrameInfo;

TnWinDecoder *tn_win_decoder_new(const char *codec_name, void *d3d11_device, int *error);
void tn_win_decoder_free(TnWinDecoder *d);
int tn_win_decoder_send(TnWinDecoder *d, const uint8_t *data, size_t size, int64_t input_id);
int tn_win_decoder_receive(TnWinDecoder *d, TnWinFrame **out_frame, TnWinFrameInfo *info);
void tn_win_frame_free(TnWinFrame *frame);
const char *tn_win_version(void);
const char *tn_win_configuration(void);
const char *tn_win_license(void);
void tn_win_error(int code, char *buf, size_t size);
int tn_win_err_again(void);
int tn_win_err_eof(void);
