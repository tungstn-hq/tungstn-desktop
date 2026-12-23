//! Pure-Rust live window-resize geometry and debounce state for macOS ScreenCaptureKit capture.
//!
//! Only single-window captures track live resizing; display captures remain fixed to the display's
//! configured dimensions unless the user switches sources in the system picker.

use crate::fit_resolution;
use std::time::{Duration, Instant};
use tungstn_media::VideoResolution;

/// Quiet period after a window stops changing size before reconfiguring `SCStream` and VideoToolbox.
///
/// Long enough that smooth window-border drags coalesce into a single encoder reopen instead of
/// thrashing keyframes, while short enough to settle crisply once resizing finishes.
pub(crate) const RESIZE_DEBOUNCE: Duration = Duration::from_millis(250);

/// Ignore tiny 1–2 px output differences so floating-point `contentScale` / point quantization on
/// even-rounded NV12 dimensions can never oscillate between adjacent even sizes.
pub(crate) const RESIZE_MIN_DELTA_PX: u32 = 4;

/// Minimum fitted pixel dimension accepted for a live resize reconfigure.
///
/// Transiently collapsed, shaded, or minimized windows can report tiny bounds that hardware H.264
/// / AV1 encoders reject. Ignoring them keeps the active stream alive until normal bounds return.
pub(crate) const MIN_RESIZE_DIMENSION_PX: u32 = 64;

const MAX_SOURCE_DIMENSION_PX: f64 = 32_768.0;
const MIN_SCALE_FACTOR: f64 = 0.25;
const MAX_SCALE_FACTOR: f64 = 8.0;
const MIN_CONTENT_SCALE: f64 = 1.0 / 64.0;
const MAX_CONTENT_SCALE: f64 = 64.0;

/// Per-frame geometry extracted from a `SCFrameStatus::Complete` ScreenCaptureKit sample buffer.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct FrameGeometry {
    /// `SCStreamFrameInfoContentRect.size.width` (content width in points inside the surface).
    pub content_rect_width_pt: f64,
    /// `SCStreamFrameInfoContentRect.size.height` (content height in points inside the surface).
    pub content_rect_height_pt: f64,
    /// `SCStreamFrameInfoContentScale` (scaling factor from original content size to surface size).
    pub content_scale: f64,
    /// `SCStreamFrameInfoScaleFactor` (display pixel-to-point ratio, typically `1.0` or `2.0`).
    pub scale_factor: f64,
}

/// Recover the true unscaled physical pixel dimensions of a captured window from its per-frame
/// ScreenCaptureKit attachments.
///
/// Multiplying `contentRect.size` (points in surface) by `scaleFactor` (pixels per point) yields
/// the rendered pixel size inside the `IOSurface`; dividing by `contentScale` (surface size over
/// original content size) cancels `SCStreamConfiguration`'s scaling and recovers the unscaled
/// source pixel dimensions without creating a feedback loop.
pub(crate) fn source_pixels_from_frame(geometry: FrameGeometry) -> Option<(u32, u32)> {
    if !geometry.content_rect_width_pt.is_finite()
        || !geometry.content_rect_height_pt.is_finite()
        || geometry.content_rect_width_pt < 1.0
        || geometry.content_rect_height_pt < 1.0
        || !geometry.scale_factor.is_finite()
        || !(MIN_SCALE_FACTOR..=MAX_SCALE_FACTOR).contains(&geometry.scale_factor)
        || !geometry.content_scale.is_finite()
        || !(MIN_CONTENT_SCALE..=MAX_CONTENT_SCALE).contains(&geometry.content_scale)
    {
        return None;
    }

    let visible_width_px = geometry.content_rect_width_pt * geometry.scale_factor;
    let visible_height_px = geometry.content_rect_height_pt * geometry.scale_factor;
    let source_width_px = (visible_width_px / geometry.content_scale).round();
    let source_height_px = (visible_height_px / geometry.content_scale).round();

    if !source_width_px.is_finite()
        || !source_height_px.is_finite()
        || !(2.0..=MAX_SOURCE_DIMENSION_PX).contains(&source_width_px)
        || !(2.0..=MAX_SOURCE_DIMENSION_PX).contains(&source_height_px)
    {
        return None;
    }

    Some((source_width_px as u32, source_height_px as u32))
}

/// Compute the bounded, even-dimension target stream resolution for a captured window frame.
pub(crate) fn target_resolution_from_frame(
    geometry: FrameGeometry,
    max_resolution: VideoResolution,
) -> Option<VideoResolution> {
    let (source_width, source_height) = source_pixels_from_frame(geometry)?;
    let fitted = fit_resolution(source_width, source_height, max_resolution).ok()?;
    let min_dimension = MIN_RESIZE_DIMENSION_PX
        .min(max_resolution.width())
        .min(max_resolution.height())
        .max(2);
    if fitted.width() < min_dimension || fitted.height() < min_dimension {
        return None;
    }
    Some(fitted)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct PendingResize {
    target: VideoResolution,
    since: Instant,
}

/// Debounced live window-resize detector shared between the capture callback and owner loop.
#[derive(Debug)]
pub(crate) struct WindowResizeTracker {
    enabled: bool,
    current: VideoResolution,
    max_resolution: VideoResolution,
    pending: Option<PendingResize>,
    rejected: Option<VideoResolution>,
}

impl WindowResizeTracker {
    pub(crate) const fn new(
        enabled: bool,
        current: VideoResolution,
        max_resolution: VideoResolution,
    ) -> Self {
        Self {
            enabled,
            current,
            max_resolution,
            pending: None,
            rejected: None,
        }
    }

    pub(crate) const fn is_enabled(&self) -> bool {
        self.enabled
    }

    pub(crate) fn set_tracking(&mut self, enabled: bool) {
        self.enabled = enabled;
        self.pending = None;
        self.rejected = None;
    }

    pub(crate) fn set_current(&mut self, resolution: VideoResolution) {
        self.current = resolution;
        self.pending = None;
        self.rejected = None;
    }

    /// Record a resize target whose non-destructive encoder preparation failed so we do not
    /// spin-retry the same failing dimensions on every debounce tick while keeping the active
    /// capture alive. Any subsequent resize outside deadband clears the rejection automatically.
    pub(crate) fn mark_rejected(&mut self, resolution: VideoResolution) {
        self.pending = None;
        self.rejected = Some(resolution);
    }

    pub(crate) fn observe_geometry(&mut self, geometry: FrameGeometry, now: Instant) {
        if !self.enabled {
            return;
        }
        let Some(target) = target_resolution_from_frame(geometry, self.max_resolution) else {
            return;
        };
        self.observe_resolution(target, now);
    }

    pub(crate) fn observe_resolution(&mut self, target: VideoResolution, now: Instant) {
        if !self.enabled {
            return;
        }
        if !exceeds_deadband(self.current, target) {
            self.pending = None;
            self.rejected = None;
            return;
        }
        if self
            .rejected
            .is_some_and(|rejected| !exceeds_deadband(rejected, target))
        {
            self.pending = None;
            return;
        }
        self.rejected = None;
        if let Some(pending) = self.pending
            && !exceeds_deadband(pending.target, target)
        {
            // Keep `pending.since` unchanged while frames keep arriving at the same settled
            // size (or within ±2 px quantization noise), so 60 FPS playback never starves debounce.
            return;
        }
        self.pending = Some(PendingResize { target, since: now });
    }

    pub(crate) fn take_ready(&mut self, now: Instant) -> Option<VideoResolution> {
        if !self.enabled {
            self.pending = None;
            return None;
        }
        let pending = self.pending?;
        if now.saturating_duration_since(pending.since) < RESIZE_DEBOUNCE {
            return None;
        }
        self.pending = None;
        exceeds_deadband(self.current, pending.target).then_some(pending.target)
    }
}

fn exceeds_deadband(a: VideoResolution, b: VideoResolution) -> bool {
    a.width().abs_diff(b.width()) >= RESIZE_MIN_DELTA_PX
        || a.height().abs_diff(b.height()) >= RESIZE_MIN_DELTA_PX
}

#[cfg(test)]
mod tests {
    use super::*;

    fn res(width: u32, height: u32) -> VideoResolution {
        VideoResolution::new(width, height).expect("valid resolution")
    }

    /// Simulate ScreenCaptureKit's `scalesToFit = true, preservesAspectRatio = true` attachment
    /// values for an unscaled physical source rendered into a fixed stream surface.
    fn simulate_sck_frame(
        source_w_px: u32,
        source_h_px: u32,
        surface_w_px: u32,
        surface_h_px: u32,
        scale_factor: f64,
    ) -> FrameGeometry {
        let content_scale = (f64::from(surface_w_px) / f64::from(source_w_px))
            .min(f64::from(surface_h_px) / f64::from(source_h_px));
        let visible_w_px = f64::from(source_w_px) * content_scale;
        let visible_h_px = f64::from(source_h_px) * content_scale;
        FrameGeometry {
            content_rect_width_pt: visible_w_px / scale_factor,
            content_rect_height_pt: visible_h_px / scale_factor,
            content_scale,
            scale_factor,
        }
    }

    #[test]
    fn source_size_recovery_has_zero_feedback_loop_across_scale_letterbox_and_hidpi() {
        let cap_1080 = res(1920, 1080);
        let cap_source = res(16_384, 16_384);

        // 1. Retina 2x window (800x600 pt = 1600x1200 px) capped to 1080p -> 1440x1080.
        // Subsequent frames from the 1440x1080 surface must recover 1600x1200 -> 1440x1080 (no loop).
        let steady_capped = simulate_sck_frame(1600, 1200, 1440, 1080, 2.0);
        assert_eq!(source_pixels_from_frame(steady_capped), Some((1600, 1200)));
        assert_eq!(
            target_resolution_from_frame(steady_capped, cap_1080),
            Some(res(1440, 1080))
        );

        // 2. Window enlarged wider (1200x600 pt = 2400x1200 px) while stream is still 1440x1080
        // (letterboxed top/bottom inside 1440x1080). Must recover 2400x1200 -> 1920x960 at 1080p
        // and 2400x1200 at Source cap.
        let letterboxed = simulate_sck_frame(2400, 1200, 1440, 1080, 2.0);
        assert_eq!(source_pixels_from_frame(letterboxed), Some((2400, 1200)));
        assert_eq!(
            target_resolution_from_frame(letterboxed, cap_1080),
            Some(res(1920, 960))
        );
        assert_eq!(
            target_resolution_from_frame(letterboxed, cap_source),
            Some(res(2400, 1200))
        );

        // 3. Reconfigured stream at 1920x960 must immediately stabilize with zero oscillation.
        let post_reconfig = simulate_sck_frame(2400, 1200, 1920, 960, 2.0);
        assert_eq!(
            target_resolution_from_frame(post_reconfig, cap_1080),
            Some(res(1920, 960))
        );

        // 4. Portrait window (350x600 pt = 700x1200 px) pillarboxed inside 1920x960.
        let pillarboxed = simulate_sck_frame(700, 1200, 1920, 960, 2.0);
        assert_eq!(source_pixels_from_frame(pillarboxed), Some((700, 1200)));
        assert_eq!(
            target_resolution_from_frame(pillarboxed, cap_1080),
            Some(res(630, 1080))
        );

        // 5. Window shrunk smaller than current surface (400x300 pt = 800x600 px upscaled 2x into
        // 1600x1200 via scalesToFit = true). Must recover 800x600 without staying upscaled.
        let upscaled_small = simulate_sck_frame(800, 600, 1600, 1200, 2.0);
        assert!((upscaled_small.content_scale - 2.0).abs() < 1e-9);
        assert_eq!(
            target_resolution_from_frame(upscaled_small, cap_1080),
            Some(res(800, 600))
        );

        // 6. Odd source pixels (1001x701 on 1x display) round down to even NV12 pixels (1000x700).
        let odd_1x = simulate_sck_frame(1001, 701, 1000, 700, 1.0);
        assert_eq!(source_pixels_from_frame(odd_1x), Some((1001, 701)));
        assert_eq!(
            target_resolution_from_frame(odd_1x, cap_1080),
            Some(res(1000, 700))
        );

        // 7. 3x HiDPI display scaling works identically.
        let hidpi_3x = simulate_sck_frame(1800, 1200, 1800, 1200, 3.0);
        assert_eq!(source_pixels_from_frame(hidpi_3x), Some((1800, 1200)));
        assert_eq!(
            target_resolution_from_frame(hidpi_3x, cap_1080),
            Some(res(1620, 1080))
        );
    }

    #[test]
    fn guards_reject_nan_zero_out_of_range_and_collapsed_tiny_windows() {
        let cap_1080 = res(1920, 1080);

        for invalid in [
            FrameGeometry {
                content_rect_width_pt: 0.0,
                content_rect_height_pt: 600.0,
                content_scale: 1.0,
                scale_factor: 2.0,
            },
            FrameGeometry {
                content_rect_width_pt: f64::NAN,
                content_rect_height_pt: 600.0,
                content_scale: 1.0,
                scale_factor: 2.0,
            },
            FrameGeometry {
                content_rect_width_pt: 800.0,
                content_rect_height_pt: f64::INFINITY,
                content_scale: 1.0,
                scale_factor: 2.0,
            },
            FrameGeometry {
                content_rect_width_pt: 800.0,
                content_rect_height_pt: 600.0,
                content_scale: 0.0,
                scale_factor: 2.0,
            },
            FrameGeometry {
                content_rect_width_pt: 800.0,
                content_rect_height_pt: 600.0,
                content_scale: -1.0,
                scale_factor: 2.0,
            },
            FrameGeometry {
                content_rect_width_pt: 800.0,
                content_rect_height_pt: 600.0,
                content_scale: 1.0,
                scale_factor: 0.0,
            },
            FrameGeometry {
                content_rect_width_pt: 800.0,
                content_rect_height_pt: 600.0,
                content_scale: 1.0,
                scale_factor: f64::NAN,
            },
            FrameGeometry {
                content_rect_width_pt: 20_000.0,
                content_rect_height_pt: 20_000.0,
                content_scale: 0.5,
                scale_factor: 2.0,
            },
        ] {
            assert_eq!(source_pixels_from_frame(invalid), None);
            assert_eq!(target_resolution_from_frame(invalid, cap_1080), None);
        }

        // Tiny collapsed/minimized window (< 64px in either dimension) is ignored safely.
        let collapsed = simulate_sck_frame(800, 28, 1280, 720, 2.0);
        assert_eq!(source_pixels_from_frame(collapsed), Some((800, 28)));
        assert_eq!(target_resolution_from_frame(collapsed, cap_1080), None);

        let tiny_square = simulate_sck_frame(32, 32, 1280, 720, 2.0);
        assert_eq!(target_resolution_from_frame(tiny_square, cap_1080), None);
    }

    #[test]
    fn debounce_coalesces_drag_and_does_not_starve_during_active_playback() {
        let cap_1080 = res(1920, 1080);
        let initial = res(1280, 720);
        let mut tracker = WindowResizeTracker::new(true, initial, cap_1080);
        let t0 = Instant::now();

        // Same resolution is always a no-op.
        tracker.observe_resolution(initial, t0);
        assert_eq!(tracker.take_ready(t0 + Duration::from_secs(1)), None);

        // Rapid drag events every 20 ms keep resetting the quiet timer.
        for step in 1..=10 {
            let width = 1280 + step * 32;
            let height = 720 + step * 16;
            let now = t0 + Duration::from_millis(u64::from(step) * 20);
            tracker.observe_resolution(res(width, height), now);
            assert_eq!(tracker.take_ready(now), None);
        }

        // Settled at 1600x880 at t0 + 200ms. Active 60 FPS video frames continue arriving at
        // 1600x880 (with ±2 px quantization noise); they must NOT reset the debounce timer.
        let settled_at = t0 + Duration::from_millis(200);
        for frame in 1..=15 {
            let now = settled_at + Duration::from_millis(frame * 16);
            let jittered = if frame % 2 == 0 {
                res(1602, 880)
            } else {
                res(1600, 880)
            };
            tracker.observe_resolution(jittered, now);
            if now.duration_since(settled_at) < RESIZE_DEBOUNCE {
                assert_eq!(tracker.take_ready(now), None);
            }
        }

        // Right after RESIZE_DEBOUNCE elapses, the single coalesced target becomes ready.
        assert_eq!(
            tracker.take_ready(settled_at + RESIZE_DEBOUNCE),
            Some(res(1600, 880))
        );
        // Consumed once; does not refire.
        assert_eq!(
            tracker.take_ready(settled_at + RESIZE_DEBOUNCE + Duration::from_millis(500)),
            None
        );
    }

    #[test]
    fn returning_to_current_resolution_cancels_pending_resize_and_deadband_stops_2px_oscillation() {
        let cap_1080 = res(1920, 1080);
        let initial = res(1668, 1080);
        let mut tracker = WindowResizeTracker::new(true, initial, cap_1080);
        let t0 = Instant::now();

        // 2 px quantization jitter around an even NV12 boundary never schedules a reconfigure.
        tracker.observe_resolution(res(1670, 1080), t0);
        assert_eq!(tracker.take_ready(t0 + RESIZE_DEBOUNCE), None);

        // Dragging away and back before debounce elapses cancels the pending reconfigure.
        tracker.observe_resolution(res(1200, 800), t0 + Duration::from_millis(50));
        tracker.observe_resolution(initial, t0 + Duration::from_millis(120));
        assert_eq!(tracker.take_ready(t0 + Duration::from_millis(500)), None);

        // Updating current resolution clears any stale pending target.
        tracker.observe_resolution(res(1400, 900), t0 + Duration::from_millis(600));
        tracker.set_current(res(1400, 900));
        assert_eq!(tracker.take_ready(t0 + Duration::from_millis(1_000)), None);
    }

    #[test]
    fn display_capture_never_triggers_resize_until_switched_to_window() {
        let cap_1080 = res(1920, 1080);
        let initial = res(1920, 1080);
        let mut tracker = WindowResizeTracker::new(false, initial, cap_1080);
        let t0 = Instant::now();

        // Display capture ignores all geometry updates.
        assert!(!tracker.is_enabled());
        tracker.observe_geometry(simulate_sck_frame(1200, 800, 1920, 1080, 2.0), t0);
        assert_eq!(tracker.take_ready(t0 + Duration::from_secs(1)), None);

        // Switching to a window enables resize tracking.
        tracker.set_tracking(true);
        assert!(tracker.is_enabled());
        tracker.observe_geometry(simulate_sck_frame(1200, 800, 1920, 1080, 2.0), t0);
        assert_eq!(
            tracker.take_ready(t0 + RESIZE_DEBOUNCE),
            Some(res(1200, 800))
        );

        // Switching back to a display clears any pending resize and disables tracking again.
        tracker.observe_resolution(res(900, 600), t0 + Duration::from_millis(300));
        tracker.set_tracking(false);
        assert!(!tracker.is_enabled());
        assert_eq!(tracker.take_ready(t0 + Duration::from_secs(1)), None);
    }

    #[test]
    fn half_screen_to_full_size_more_space_window_clamps_within_encoder_bounds_without_oscillation()
    {
        // Regression test: 16-inch MacBook Pro "More Space" (2056x1329 pt @ 2x = 4112x2658 px)
        // expanding a half-screen split window (2056x2580 px) to full size (4112x2580 px) under
        // Source resolution must clamp safely below VideoToolbox's 4096 px ceiling and stabilize
        // cleanly after reconfiguring.
        let cap_source = res(16_384, 16_384);
        let half = res(2056, 2580);
        let expected_full = res(3634, 2280);
        let mut tracker = WindowResizeTracker::new(true, half, cap_source);
        let t0 = Instant::now();

        let expanded = simulate_sck_frame(4112, 2580, half.width(), half.height(), 2.0);
        assert_eq!(source_pixels_from_frame(expanded), Some((4112, 2580)));
        assert_eq!(
            target_resolution_from_frame(expanded, cap_source),
            Some(expected_full)
        );
        tracker.observe_geometry(expanded, t0);
        assert_eq!(
            tracker.take_ready(t0 + RESIZE_DEBOUNCE),
            Some(expected_full)
        );

        tracker.set_current(expected_full);
        let post_reconfig = simulate_sck_frame(
            4112,
            2580,
            expected_full.width(),
            expected_full.height(),
            2.0,
        );
        tracker.observe_geometry(post_reconfig, t0 + Duration::from_millis(400));
        assert_eq!(tracker.take_ready(t0 + Duration::from_secs(1)), None);
    }

    #[test]
    fn rejected_resize_target_does_not_thrash_until_window_changes_size() {
        let cap_source = res(16_384, 16_384);
        let initial = res(2056, 2580);
        let failed_target = res(3634, 2280);
        let mut tracker = WindowResizeTracker::new(true, initial, cap_source);
        let t0 = Instant::now();

        tracker.observe_resolution(failed_target, t0);
        assert_eq!(
            tracker.take_ready(t0 + RESIZE_DEBOUNCE),
            Some(failed_target)
        );

        // Simulate non-destructive encoder prepare failure: same size (or ±2 px jitter) must not
        // re-schedule endlessly.
        tracker.mark_rejected(failed_target);
        tracker.observe_resolution(failed_target, t0 + Duration::from_millis(300));
        tracker.observe_resolution(res(3636, 2280), t0 + Duration::from_millis(350));
        assert_eq!(tracker.take_ready(t0 + Duration::from_secs(1)), None);

        // Resizing to a distinct dimension clears the rejection and schedules normally.
        let smaller = res(2400, 1800);
        let resized_at = t0 + Duration::from_secs(1);
        tracker.observe_resolution(smaller, resized_at);
        assert_eq!(
            tracker.take_ready(resized_at + RESIZE_DEBOUNCE),
            Some(smaller)
        );
    }
}
