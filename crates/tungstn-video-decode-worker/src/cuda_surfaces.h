// GPL-3.0-or-later. CUDA presentation through FFmpeg's Vulkan frame pools.
#pragma once
#include <libavutil/frame.h>

typedef struct TnCudaSurfaceContext TnCudaSurfaceContext;
int tn_cuda_surface_prepare(TnCudaSurfaceContext **context, AVFrame *source, AVFrame **output);
void tn_cuda_surface_free(TnCudaSurfaceContext **context);
