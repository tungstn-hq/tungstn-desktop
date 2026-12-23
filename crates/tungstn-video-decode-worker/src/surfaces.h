// GPL-3.0-or-later. Presentation allocations are owned by FFmpeg frame references.
#pragma once
#include <libavutil/frame.h>
#include <libavutil/hwcontext.h>

typedef struct TnSurfaceContext TnSurfaceContext;
int tn_linear_pool_attributes(AVHWFramesContext *pool);
int tn_surface_prepare(TnSurfaceContext **context, AVFrame *source,
                       AVBufferRef *upload_device, AVFrame **output);
void tn_surface_free(TnSurfaceContext **context);
