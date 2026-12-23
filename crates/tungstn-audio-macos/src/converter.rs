//! Safe audio format conversion from native Core Audio Process Tap `Float32` PCM to canonical
//! `48_000 Hz`, 2-channel, interleaved `i16` PCM.
//!
//! - **48 kHz stereo interleaved `Float32` fast-path:** Direct sanitized `f32 -> i16` conversion
//!   with 1-LSB TPDF dither (preserving exact digital silence `0.0 -> 0`) and zero Apple
//!   `AudioConverter` handle overhead.
//! - **All other formats (`16/24/44.1/48/88.2/96/192 kHz`, 1..=32 ch, interleaved or planar):**
//!   Backed by Apple `AudioToolbox` `AudioConverter` (`MinimumPhase` + `High` SRC quality when
//!   resampling, `kDitherAlgorithm_TPDF`), skipping SRC-only properties whenever
//!   `in_rate == 48_000.0` (which macOS rejects with `'prop'` / `1886547824`).

use std::f32::consts::FRAC_1_SQRT_2;

use crate::{SCREEN_AUDIO_SAMPLE_RATE, ScreenAudioError};

#[cfg(target_os = "macos")]
use crate::SCREEN_AUDIO_CHANNELS;

#[cfg(target_os = "macos")]
use std::ffi::c_void;
#[cfg(target_os = "macos")]
use std::mem::{align_of, size_of};
#[cfg(target_os = "macos")]
use std::ptr::{self, NonNull};

#[cfg(target_os = "macos")]
use objc2_core_audio_types::{
    AudioBuffer, AudioBufferList, AudioStreamBasicDescription, AudioStreamPacketDescription,
    kAudioFormatFlagIsBigEndian, kAudioFormatFlagIsFloat, kAudioFormatFlagIsNonInterleaved,
    kAudioFormatFlagIsPacked, kAudioFormatFlagIsSignedInteger, kAudioFormatFlagsNativeFloatPacked,
    kAudioFormatLinearPCM,
};

#[cfg(target_os = "macos")]
use crate::ffi::{
    self, AudioConverterPrimeInfo, AudioConverterRef, K_AUDIO_CONVERTER_CHANNEL_MAP,
    K_AUDIO_CONVERTER_PRIME_INFO, K_AUDIO_CONVERTER_PROPERTY_DITHER_BIT_DEPTH,
    K_AUDIO_CONVERTER_PROPERTY_DITHERING, K_AUDIO_CONVERTER_QUALITY_HIGH,
    K_AUDIO_CONVERTER_SRC_COMPLEXITY, K_AUDIO_CONVERTER_SRC_COMPLEXITY_MINIMUM_PHASE,
    K_AUDIO_CONVERTER_SRC_QUALITY, K_DITHER_ALGORITHM_TPDF, OSStatus,
};

#[cfg(target_os = "macos")]
const MIN_SAMPLE_RATE_HZ: f64 = 8_000.0;
#[cfg(target_os = "macos")]
const MAX_SAMPLE_RATE_HZ: f64 = 384_000.0;
const MAX_INPUT_CHANNELS: usize = 32;

/// Non-EOS sentinel returned from `AudioConverterComplexInputDataProc` when the current input
/// slice is exhausted so Apple's `AudioConverter` preserves internal FIR filter state across calls.
#[cfg(target_os = "macos")]
const K_NO_MORE_INPUT_STATUS: OSStatus = i32::from_be_bytes(*b"ndat");

#[cfg(target_os = "macos")]
const OUTPUT_SCRATCH_FRAMES: usize = 4096;

/// Deterministic xorshift64 generator producing 1-LSB triangular PDF (TPDF) dither.
#[derive(Clone, Debug)]
pub(crate) struct TpdfDither {
    state: u64,
}

impl Default for TpdfDither {
    fn default() -> Self {
        Self::new()
    }
}

impl TpdfDither {
    const INITIAL_SEED: u64 = 0x9E37_79B9_7F4A_7C15;

    pub(crate) const fn new() -> Self {
        Self {
            state: Self::INITIAL_SEED,
        }
    }

    #[cfg(any(target_os = "macos", test))]
    pub(crate) fn reset(&mut self) {
        self.state = Self::INITIAL_SEED;
    }

    #[inline]
    fn next_u32(&mut self) -> u32 {
        let mut x = self.state;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.state = x;
        (x >> 32) as u32
    }

    /// Returns a triangular-distributed dither value in `(-1.0, 1.0)` LSB.
    #[inline]
    fn next_tpdf_lsb(&mut self) -> f32 {
        // 24-bit uniform mantissa in [0, 1).
        const SCALE: f32 = 1.0 / ((1u32 << 24) as f32);
        let u1 = ((self.next_u32() >> 8) as f32) * SCALE;
        let u2 = ((self.next_u32() >> 8) as f32) * SCALE;
        u1 - u2
    }

    /// Sanitize `NaN`/`±inf`, clamp to `[-1.0, 1.0]`, preserve exact digital silence (`0.0 -> 0`),
    /// and quantize to `i16` with 1-LSB TPDF dither.
    #[inline]
    pub(crate) fn quantize_f32_to_i16(&mut self, sample: f32) -> i16 {
        if !sample.is_finite() || sample == 0.0 {
            return 0;
        }
        let clamped = sample.clamp(-1.0, 1.0);
        let dither = self.next_tpdf_lsb();
        let scaled = (clamped * 32_767.0 + dither)
            .round()
            .clamp(f32::from(i16::MIN), f32::from(i16::MAX));
        scaled as i16
    }
}

/// Sanitize a floating-point PCM sample, replacing `NaN` and `±inf` with `0.0`.
#[inline]
pub fn sanitize_f32(sample: f32) -> f32 {
    if sample.is_finite() { sample } else { 0.0 }
}

/// Fast-path direct conversion for 48 kHz stereo interleaved `f32` PCM into interleaved `i16`.
pub fn convert_stereo_f32_to_i16(
    input: &[f32],
    out: &mut Vec<i16>,
) -> Result<(), ScreenAudioError> {
    let mut dither = TpdfDither::new();
    convert_stereo_f32_to_i16_with_dither(input, out, &mut dither)
}

fn convert_stereo_f32_to_i16_with_dither(
    input: &[f32],
    out: &mut Vec<i16>,
    dither: &mut TpdfDither,
) -> Result<(), ScreenAudioError> {
    if !input.len().is_multiple_of(2) {
        return Err(ScreenAudioError::Converter(format!(
            "stereo interleaved input length {} is not a multiple of 2",
            input.len()
        )));
    }
    out.reserve(input.len());
    for &sample in input {
        out.push(dither.quantize_f32_to_i16(sample));
    }
    Ok(())
}

/// Fold a single multichannel frame (3..=32 channels) into a stereo `(left, right)` pair.
///
/// Front L/R stay at unity gain so standard stereo playback routed through a multichannel USB DAC
/// suffers zero level attenuation, while center and surround channels fold in using ITU-R BS.775
/// weights (`-3 dB` = `1/sqrt(2)`).
#[inline]
fn downmix_frame_to_stereo(frame: &[f32]) -> (f32, f32) {
    match frame.len() {
        0 => (0.0, 0.0),
        1 => {
            let s = sanitize_f32(frame[0]);
            (s, s)
        }
        2 => (sanitize_f32(frame[0]), sanitize_f32(frame[1])),
        4 => {
            // Quad: FL, FR, RL, RR.
            let l = sanitize_f32(frame[0]) + FRAC_1_SQRT_2 * sanitize_f32(frame[2]);
            let r = sanitize_f32(frame[1]) + FRAC_1_SQRT_2 * sanitize_f32(frame[3]);
            (l.clamp(-1.0, 1.0), r.clamp(-1.0, 1.0))
        }
        6 => {
            // 5.1 (Core Audio / SMPTE): L, R, C, LFE, Ls, Rs.
            let c = FRAC_1_SQRT_2 * sanitize_f32(frame[2]);
            let l = sanitize_f32(frame[0]) + c + FRAC_1_SQRT_2 * sanitize_f32(frame[4]);
            let r = sanitize_f32(frame[1]) + c + FRAC_1_SQRT_2 * sanitize_f32(frame[5]);
            (l.clamp(-1.0, 1.0), r.clamp(-1.0, 1.0))
        }
        8 => {
            // 7.1: L, R, C, LFE, Ls, Rs, Lrs, Rrs.
            let c = FRAC_1_SQRT_2 * sanitize_f32(frame[2]);
            let l = sanitize_f32(frame[0])
                + c
                + 0.5 * (sanitize_f32(frame[4]) + sanitize_f32(frame[6]));
            let r = sanitize_f32(frame[1])
                + c
                + 0.5 * (sanitize_f32(frame[5]) + sanitize_f32(frame[7]));
            (l.clamp(-1.0, 1.0), r.clamp(-1.0, 1.0))
        }
        n => {
            let extra_pairs = ((n - 2).div_ceil(2)) as f32;
            let extra_gain = FRAC_1_SQRT_2 / extra_pairs.sqrt();
            let mut l = sanitize_f32(frame[0]);
            let mut r = sanitize_f32(frame[1]);
            for (idx, &sample) in frame.iter().enumerate().skip(2) {
                let s = sanitize_f32(sample) * extra_gain;
                if idx % 2 == 0 {
                    l += s;
                } else {
                    r += s;
                }
            }
            (l.clamp(-1.0, 1.0), r.clamp(-1.0, 1.0))
        }
    }
}

/// Downmix interleaved `Float32` PCM with `channels` (`1..=32`) into sanitized interleaved stereo
/// `Float32` PCM, replacing the contents of `out`.
pub fn downmix_interleaved_to_stereo(
    input: &[f32],
    channels: usize,
    out: &mut Vec<f32>,
) -> Result<(), ScreenAudioError> {
    if channels == 0 || channels > MAX_INPUT_CHANNELS {
        return Err(ScreenAudioError::Converter(format!(
            "unsupported channel count {channels}"
        )));
    }
    if !input.len().is_multiple_of(channels) {
        return Err(ScreenAudioError::Converter(format!(
            "interleaved input length {} is not a multiple of channel count {channels}",
            input.len()
        )));
    }
    let frames = input.len() / channels;
    out.clear();
    out.reserve(frames.saturating_mul(2));
    for frame in input.chunks_exact(channels) {
        let (l, r) = downmix_frame_to_stereo(frame);
        out.push(l);
        out.push(r);
    }
    Ok(())
}

/// Downmix planar (non-interleaved) `Float32` channels (`1..=32`) into sanitized interleaved
/// stereo `Float32` PCM, replacing the contents of `out`.
pub fn downmix_non_interleaved_to_stereo(
    channels: &[&[f32]],
    out: &mut Vec<f32>,
) -> Result<(), ScreenAudioError> {
    let ch_count = channels.len();
    if ch_count == 0 || ch_count > MAX_INPUT_CHANNELS {
        return Err(ScreenAudioError::Converter(format!(
            "unsupported planar channel count {ch_count}"
        )));
    }
    let frames = channels[0].len();
    if channels.iter().any(|plane| plane.len() != frames) {
        return Err(ScreenAudioError::Converter(
            "planar audio buffers have mismatched frame counts".into(),
        ));
    }

    out.clear();
    out.reserve(frames.saturating_mul(2));
    let mut frame_buf = [0.0f32; MAX_INPUT_CHANNELS];
    for frame_idx in 0..frames {
        for (ch_idx, plane) in channels.iter().enumerate() {
            frame_buf[ch_idx] = plane[frame_idx];
        }
        let (l, r) = downmix_frame_to_stereo(&frame_buf[..ch_count]);
        out.push(l);
        out.push(r);
    }
    Ok(())
}

/// Returns `true` when `in_rate` requires sample-rate conversion to 48 kHz.
pub fn requires_sample_rate_conversion(in_rate: f64) -> bool {
    (in_rate - f64::from(SCREEN_AUDIO_SAMPLE_RATE)).abs() > f64::EPSILON
}

// ---------------------------------------------------------------------------
// macOS Apple AudioToolbox `AudioConverter` RAII wrapper
// ---------------------------------------------------------------------------

#[cfg(target_os = "macos")]
struct RawAudioConverter(NonNull<c_void>);

#[cfg(target_os = "macos")]
#[allow(
    unsafe_code,
    reason = "An exclusively owned AudioConverterRef may be moved across threads when accessed solely via &mut self"
)]
// SAFETY: `AudioConverterRef` has no thread-local affinity; all mutations take `&mut self` and
// `RawAudioConverter` is never `Sync`.
unsafe impl Send for RawAudioConverter {}

#[cfg(target_os = "macos")]
impl Drop for RawAudioConverter {
    #[allow(
        unsafe_code,
        reason = "RAII teardown calls AudioConverterDispose on owned AudioConverterRef"
    )]
    fn drop(&mut self) {
        // SAFETY: `self.0` was returned by `AudioConverterNew` and is disposed exactly once here.
        let _ = unsafe { ffi::AudioConverterDispose(self.0.as_ptr()) };
    }
}

#[cfg(target_os = "macos")]
impl RawAudioConverter {
    #[allow(
        unsafe_code,
        reason = "Create and configure an AudioToolbox AudioConverterRef"
    )]
    fn new(
        source: &AudioStreamBasicDescription,
        destination: &AudioStreamBasicDescription,
    ) -> Result<Self, ScreenAudioError> {
        let mut raw: AudioConverterRef = ptr::null_mut();
        // SAFETY: `source`, `destination`, and `raw` are valid pointers.
        let status = unsafe { ffi::AudioConverterNew(source, destination, &mut raw) };
        if status != 0 {
            return Err(ScreenAudioError::Converter(format!(
                "AudioConverterNew failed: {}",
                ffi::format_os_status(status)
            )));
        }
        let handle = NonNull::new(raw).ok_or_else(|| {
            ScreenAudioError::Converter("AudioConverterNew returned null handle".into())
        })?;
        Ok(Self(handle))
    }

    #[allow(
        unsafe_code,
        reason = "Call AudioConverterSetProperty on owned AudioConverterRef"
    )]
    fn set_property<T>(&mut self, property_id: u32, value: &T) -> Result<(), ScreenAudioError> {
        let size = u32::try_from(size_of::<T>())
            .map_err(|_| ScreenAudioError::Converter("property size overflow".into()))?;
        // SAFETY: `self.0` is a valid `AudioConverterRef` and `value` points to `size` bytes.
        let status = unsafe {
            ffi::AudioConverterSetProperty(
                self.0.as_ptr(),
                property_id,
                size,
                ptr::from_ref(value).cast::<c_void>(),
            )
        };
        if status != 0 {
            return Err(ScreenAudioError::Converter(format!(
                "AudioConverterSetProperty({}) failed: {}",
                ffi::format_os_status(property_id as i32),
                ffi::format_os_status(status)
            )));
        }
        Ok(())
    }

    #[allow(
        unsafe_code,
        reason = "Call AudioConverterGetProperty on owned AudioConverterRef"
    )]
    fn get_property<T: Default>(&self, property_id: u32) -> Result<T, ScreenAudioError> {
        let mut value = T::default();
        let mut size = u32::try_from(size_of::<T>())
            .map_err(|_| ScreenAudioError::Converter("property size overflow".into()))?;
        // SAFETY: `self.0` is a valid `AudioConverterRef` and `value` is writable for `size` bytes.
        let status = unsafe {
            ffi::AudioConverterGetProperty(
                self.0.as_ptr(),
                property_id,
                &mut size,
                ptr::from_mut(&mut value).cast::<c_void>(),
            )
        };
        if status != 0 {
            return Err(ScreenAudioError::Converter(format!(
                "AudioConverterGetProperty({}) failed: {}",
                ffi::format_os_status(property_id as i32),
                ffi::format_os_status(status)
            )));
        }
        Ok(value)
    }

    #[allow(
        unsafe_code,
        reason = "Call AudioConverterReset on owned AudioConverterRef"
    )]
    fn reset(&mut self) -> Result<(), ScreenAudioError> {
        // SAFETY: `self.0` is a valid `AudioConverterRef`.
        let status = unsafe { ffi::AudioConverterReset(self.0.as_ptr()) };
        if status != 0 {
            return Err(ScreenAudioError::Converter(format!(
                "AudioConverterReset failed: {}",
                ffi::format_os_status(status)
            )));
        }
        Ok(())
    }

    fn as_ptr(&self) -> AudioConverterRef {
        self.0.as_ptr()
    }
}

#[cfg(target_os = "macos")]
enum ConverterBackend {
    /// Direct `f32 -> i16` fast-path for 48 kHz stereo interleaved `Float32`.
    FastPath { dither: TpdfDither },
    /// Apple `AudioToolbox` converter fed by sanitized interleaved `Float32` (`1` ch mono or `2`
    /// ch stereo; inputs with `> 2` ch are pre-mixed into stereo `input_scratch`).
    AudioToolbox {
        converter: RawAudioConverter,
        converter_channels: usize,
        input_scratch: Vec<f32>,
        output_scratch: Vec<i16>,
        latency_us: u64,
    },
}

/// Safe macOS audio format converter targeting `48_000 Hz`, 2-channel, interleaved `i16` PCM.
#[cfg(target_os = "macos")]
pub struct AudioFormatConverter {
    input_asbd: AudioStreamBasicDescription,
    input_channels: usize,
    input_non_interleaved: bool,
    backend: ConverterBackend,
}

#[cfg(target_os = "macos")]
impl AudioFormatConverter {
    /// Create a converter from a native Core Audio tap `Float32` `AudioStreamBasicDescription` to
    /// canonical `48_000 Hz` stereo interleaved `i16` PCM.
    pub fn new(in_asbd: AudioStreamBasicDescription) -> Result<Self, ScreenAudioError> {
        validate_input_asbd(&in_asbd)?;
        let input_channels = usize::try_from(in_asbd.mChannelsPerFrame)
            .map_err(|_| ScreenAudioError::Converter("invalid channel count".into()))?;
        let input_non_interleaved = (in_asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0;
        let needs_src = requires_sample_rate_conversion(in_asbd.mSampleRate);

        // Fast-path when already 48 kHz, 2-channel, interleaved Float32.
        if !needs_src && input_channels == 2 && !input_non_interleaved {
            return Ok(Self {
                input_asbd: in_asbd,
                input_channels,
                input_non_interleaved,
                backend: ConverterBackend::FastPath {
                    dither: TpdfDither::new(),
                },
            });
        }

        // Feed mono (1 ch) directly to AudioConverter with channel map [0, 0]; feed stereo (2 ch)
        // directly; pre-mix > 2 channels into stereo f32 so arbitrary multichannel layouts never
        // drop channels or fail AudioConverter creation.
        let converter_channels = if input_channels == 1 { 1 } else { 2 };
        let converter_in_asbd =
            interleaved_float32_asbd(in_asbd.mSampleRate, converter_channels as u32);
        let output_asbd = canonical_output_i16_asbd();

        let mut converter = RawAudioConverter::new(&converter_in_asbd, &output_asbd)?;

        // CRITICAL: Only configure SRC complexity & quality when sample rate conversion is active.
        // Setting `kAudioConverterSampleRateConverterComplexity` when `in_rate == 48_000.0` fails
        // on macOS with `kAudioConverterErr_PropertyNotSupported` ('prop' / 1886547824).
        if needs_src {
            converter.set_property(
                K_AUDIO_CONVERTER_SRC_COMPLEXITY,
                &K_AUDIO_CONVERTER_SRC_COMPLEXITY_MINIMUM_PHASE,
            )?;
            converter.set_property(
                K_AUDIO_CONVERTER_SRC_QUALITY,
                &K_AUDIO_CONVERTER_QUALITY_HIGH,
            )?;
        }

        converter.set_property(
            K_AUDIO_CONVERTER_PROPERTY_DITHERING,
            &K_DITHER_ALGORITHM_TPDF,
        )?;
        let dither_bits: u32 = 16;
        converter.set_property(K_AUDIO_CONVERTER_PROPERTY_DITHER_BIT_DEPTH, &dither_bits)?;

        if converter_channels == 1 {
            let mono_to_stereo_map: [i32; 2] = [0, 0];
            converter.set_property(K_AUDIO_CONVERTER_CHANNEL_MAP, &mono_to_stereo_map)?;
        }

        // Skip `kAudioConverterPrimeInfo` ('prim') when `in_rate == 48_000.0` (returns 'prop').
        let latency_us = if needs_src {
            converter
                .get_property::<AudioConverterPrimeInfo>(K_AUDIO_CONVERTER_PRIME_INFO)
                .ok()
                .map_or(0, |prime| {
                    prime_info_to_latency_us(prime, in_asbd.mSampleRate)
                })
        } else {
            0
        };

        Ok(Self {
            input_asbd: in_asbd,
            input_channels,
            input_non_interleaved,
            backend: ConverterBackend::AudioToolbox {
                converter,
                converter_channels,
                input_scratch: Vec::new(),
                output_scratch: vec![0i16; OUTPUT_SCRATCH_FRAMES * 2],
                latency_us,
            },
        })
    }

    /// Returns `true` when this converter uses the zero-handle 48 kHz stereo `f32 -> i16` fast-path.
    pub const fn is_fast_path(&self) -> bool {
        matches!(self.backend, ConverterBackend::FastPath { .. })
    }

    /// Returns the input stream description this converter was constructed for.
    pub const fn input_asbd(&self) -> AudioStreamBasicDescription {
        self.input_asbd
    }

    /// Estimated converter group delay in microseconds (`0` for the 48 kHz fast-path).
    pub const fn latency_us(&self) -> u64 {
        match self.backend {
            ConverterBackend::FastPath { .. } => 0,
            ConverterBackend::AudioToolbox { latency_us, .. } => latency_us,
        }
    }

    /// Reset internal SRC filter and dither state after a capture discontinuity or rebuild.
    pub fn reset(&mut self) -> Result<(), ScreenAudioError> {
        match &mut self.backend {
            ConverterBackend::FastPath { dither } => {
                dither.reset();
                Ok(())
            }
            ConverterBackend::AudioToolbox { converter, .. } => converter.reset(),
        }
    }

    /// Convert interleaved `Float32` PCM (`input.len() % input_channels == 0`) and append
    /// interleaved `48 kHz` stereo `i16` samples to `out`.
    pub fn convert_interleaved_f32(
        &mut self,
        input: &[f32],
        out: &mut Vec<i16>,
    ) -> Result<(), ScreenAudioError> {
        if input.is_empty() {
            return Ok(());
        }
        if !input.len().is_multiple_of(self.input_channels) {
            return Err(ScreenAudioError::Converter(format!(
                "interleaved input length {} is not a multiple of {} channels",
                input.len(),
                self.input_channels
            )));
        }

        match &mut self.backend {
            ConverterBackend::FastPath { dither } => {
                convert_stereo_f32_to_i16_with_dither(input, out, dither)
            }
            ConverterBackend::AudioToolbox {
                converter,
                converter_channels,
                input_scratch,
                output_scratch,
                ..
            } => {
                if self.input_channels > 2 {
                    downmix_interleaved_to_stereo(input, self.input_channels, input_scratch)?;
                } else {
                    input_scratch.clear();
                    input_scratch.reserve(input.len());
                    input_scratch.extend(input.iter().copied().map(sanitize_f32));
                }
                fill_audio_converter(
                    converter,
                    input_scratch,
                    *converter_channels,
                    output_scratch,
                    out,
                )
            }
        }
    }

    /// Convert planar (non-interleaved) `Float32` PCM (`channels.len() == input_channels`) and
    /// append interleaved `48 kHz` stereo `i16` samples to `out`.
    pub fn convert_non_interleaved_f32(
        &mut self,
        channels: &[&[f32]],
        out: &mut Vec<i16>,
    ) -> Result<(), ScreenAudioError> {
        if channels.len() != self.input_channels {
            return Err(ScreenAudioError::Converter(format!(
                "expected {} planar channels, got {}",
                self.input_channels,
                channels.len()
            )));
        }
        let frames = channels.first().map_or(0, |plane| plane.len());
        if frames == 0 {
            return Ok(());
        }
        if channels.iter().any(|plane| plane.len() != frames) {
            return Err(ScreenAudioError::Converter(
                "planar audio buffers have mismatched frame counts".into(),
            ));
        }

        match &mut self.backend {
            ConverterBackend::FastPath { dither } => {
                out.reserve(frames.saturating_mul(2));
                for (&left, &right) in channels[0].iter().zip(channels[1].iter()) {
                    out.push(dither.quantize_f32_to_i16(left));
                    out.push(dither.quantize_f32_to_i16(right));
                }
                Ok(())
            }
            ConverterBackend::AudioToolbox {
                converter,
                converter_channels,
                input_scratch,
                output_scratch,
                ..
            } => {
                if self.input_channels == 1 {
                    input_scratch.clear();
                    input_scratch.reserve(frames);
                    input_scratch.extend(channels[0].iter().copied().map(sanitize_f32));
                } else {
                    downmix_non_interleaved_to_stereo(channels, input_scratch)?;
                }
                fill_audio_converter(
                    converter,
                    input_scratch,
                    *converter_channels,
                    output_scratch,
                    out,
                )
            }
        }
    }

    /// Convert a Core Audio `AudioBufferList` matching this converter's `input_asbd` and append
    /// interleaved `48 kHz` stereo `i16` samples to `out`.
    ///
    /// # Safety
    ///
    /// - `buffer_list` must be a valid, properly aligned pointer to an `AudioBufferList` whose
    ///   trailing `mBuffers` flexible array contains at least `(*buffer_list).mNumberBuffers`
    ///   initialized `AudioBuffer` elements.
    /// - Each `AudioBuffer` with `mDataByteSize > 0` must point to readable memory of at least
    ///   `mDataByteSize` bytes for the duration of this call.
    #[allow(
        unsafe_code,
        reason = "Reads dynamically sized Core Audio AudioBufferList trailing array from raw pointer"
    )]
    pub unsafe fn convert_buffer_list(
        &mut self,
        buffer_list: *const AudioBufferList,
        out: &mut Vec<i16>,
    ) -> Result<(), ScreenAudioError> {
        if buffer_list.is_null() {
            return Err(ScreenAudioError::Converter(
                "null AudioBufferList pointer".into(),
            ));
        }

        // SAFETY: Caller guarantees `buffer_list` is valid and aligned with `mNumberBuffers`
        // initialized `AudioBuffer` entries following `mNumberBuffers`. Reading the trailing array
        // via raw field projection avoids forming an undersized `&AudioBufferList` reference.
        let buffers = unsafe {
            let count = (*buffer_list).mNumberBuffers as usize;
            let first_buf = ptr::addr_of!((*buffer_list).mBuffers).cast::<AudioBuffer>();
            std::slice::from_raw_parts(first_buf, count)
        };

        if self.input_non_interleaved {
            if buffers.len() != self.input_channels {
                return Err(ScreenAudioError::Converter(format!(
                    "expected {} non-interleaved buffers, got {}",
                    self.input_channels,
                    buffers.len()
                )));
            }
            let mut owned_planes: Vec<Vec<f32>> = Vec::with_capacity(buffers.len());
            for buf in buffers {
                // SAFETY: Caller guarantees each buffer's `mData` is valid for `mDataByteSize`.
                owned_planes.push(unsafe { copy_audio_buffer_f32(buf)? });
            }
            let refs: Vec<&[f32]> = owned_planes.iter().map(Vec::as_slice).collect();
            self.convert_non_interleaved_f32(&refs, out)
        } else {
            if buffers.len() != 1 {
                return Err(ScreenAudioError::Converter(format!(
                    "expected 1 interleaved buffer, got {}",
                    buffers.len()
                )));
            }
            let buf = &buffers[0];
            if buf.mDataByteSize == 0 {
                return Ok(());
            }
            if buf.mData.is_null() {
                return Err(ScreenAudioError::Converter(
                    "AudioBuffer has null mData with non-zero mDataByteSize".into(),
                ));
            }
            let byte_len = buf.mDataByteSize as usize;
            if !byte_len.is_multiple_of(size_of::<f32>()) {
                return Err(ScreenAudioError::Converter(format!(
                    "AudioBuffer byte size {byte_len} is not a multiple of 4"
                )));
            }
            let ptr_f32 = buf.mData.cast::<f32>();
            if (ptr_f32 as usize).is_multiple_of(align_of::<f32>()) {
                let sample_count = byte_len / size_of::<f32>();
                // SAFETY: `ptr_f32` is non-null, aligned to `f32`, and valid for `sample_count`
                // `f32` elements per caller contract.
                let slice = unsafe { std::slice::from_raw_parts(ptr_f32, sample_count) };
                self.convert_interleaved_f32(slice, out)
            } else {
                // SAFETY: Caller guarantees `buf.mData` is readable for `byte_len` bytes.
                let owned = unsafe { copy_audio_buffer_f32(buf)? };
                self.convert_interleaved_f32(&owned, out)
            }
        }
    }
}

#[cfg(target_os = "macos")]
#[allow(
    unsafe_code,
    reason = "Reads AudioBuffer bytes into owned f32 Vec safely even if mData is unaligned"
)]
unsafe fn copy_audio_buffer_f32(buf: &AudioBuffer) -> Result<Vec<f32>, ScreenAudioError> {
    let byte_len = buf.mDataByteSize as usize;
    if byte_len == 0 {
        return Ok(Vec::new());
    }
    if buf.mData.is_null() {
        return Err(ScreenAudioError::Converter(
            "AudioBuffer has null mData with non-zero mDataByteSize".into(),
        ));
    }
    if !byte_len.is_multiple_of(size_of::<f32>()) {
        return Err(ScreenAudioError::Converter(format!(
            "AudioBuffer byte size {byte_len} is not a multiple of 4"
        )));
    }
    // SAFETY: Caller guarantees `buf.mData` points to at least `byte_len` readable bytes.
    let bytes = unsafe { std::slice::from_raw_parts(buf.mData.cast::<u8>(), byte_len) };
    let mut samples = Vec::with_capacity(byte_len / size_of::<f32>());
    for chunk in bytes.chunks_exact(size_of::<f32>()) {
        samples.push(f32::from_ne_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
    }
    Ok(samples)
}

#[cfg(target_os = "macos")]
struct FillContext {
    data_ptr: *const f32,
    channels: usize,
    frames_total: usize,
    frames_consumed: usize,
}

#[cfg(target_os = "macos")]
#[allow(
    unsafe_code,
    reason = "C callback invoked synchronously by AudioConverterFillComplexBuffer"
)]
unsafe extern "C" fn converter_input_proc(
    _in_audio_converter: AudioConverterRef,
    io_number_data_packets: *mut u32,
    io_data: *mut AudioBufferList,
    _out_data_packet_description: *mut *mut AudioStreamPacketDescription,
    in_user_data: *mut c_void,
) -> OSStatus {
    if io_number_data_packets.is_null() || io_data.is_null() || in_user_data.is_null() {
        return -50; // kAudio_ParamError
    }

    // SAFETY: `in_user_data` points to the stack-local `FillContext` passed to
    // `AudioConverterFillComplexBuffer`, which invokes this callback synchronously on the same
    // thread. `io_number_data_packets` and `io_data` are valid pointers supplied by AudioToolbox.
    unsafe {
        let ctx = &mut *in_user_data.cast::<FillContext>();
        if ctx.frames_consumed >= ctx.frames_total {
            *io_number_data_packets = 0;
            (*io_data).mBuffers[0].mDataByteSize = 0;
            (*io_data).mBuffers[0].mData = ptr::null_mut();
            return K_NO_MORE_INPUT_STATUS;
        }

        let remaining = ctx.frames_total - ctx.frames_consumed;
        let requested = *io_number_data_packets as usize;
        let to_provide = if requested == 0 {
            remaining
        } else {
            remaining.min(requested)
        };

        let sample_offset = ctx.frames_consumed * ctx.channels;
        let byte_size = to_provide * ctx.channels * size_of::<f32>();

        let Ok(packets_u32) = u32::try_from(to_provide) else {
            *io_number_data_packets = 0;
            return -50;
        };
        let Ok(bytes_u32) = u32::try_from(byte_size) else {
            *io_number_data_packets = 0;
            return -50;
        };

        (*io_data).mNumberBuffers = 1;
        (*io_data).mBuffers[0].mNumberChannels = ctx.channels as u32;
        (*io_data).mBuffers[0].mDataByteSize = bytes_u32;
        // AudioConverter reads input buffers without modifying them; `AudioBuffer::mData` is
        // typed `*mut c_void` by Core Audio's C struct definition.
        (*io_data).mBuffers[0].mData = ctx.data_ptr.add(sample_offset).cast_mut().cast::<c_void>();

        *io_number_data_packets = packets_u32;
        ctx.frames_consumed += to_provide;
        0
    }
}

#[cfg(target_os = "macos")]
#[allow(
    unsafe_code,
    reason = "Invokes AudioConverterFillComplexBuffer with bounded stack-local FillContext and output scratch"
)]
fn fill_audio_converter(
    converter: &mut RawAudioConverter,
    input_samples: &[f32],
    channels: usize,
    output_scratch: &mut [i16],
    out: &mut Vec<i16>,
) -> Result<(), ScreenAudioError> {
    let frames_total = input_samples.len() / channels;
    if frames_total == 0 {
        return Ok(());
    }

    let mut ctx = FillContext {
        data_ptr: input_samples.as_ptr(),
        channels,
        frames_total,
        frames_consumed: 0,
    };

    let max_out_frames = output_scratch.len() / 2;
    let max_out_frames_u32 = u32::try_from(max_out_frames)
        .map_err(|_| ScreenAudioError::Converter("output scratch frame count overflow".into()))?;
    let max_out_bytes_u32 = u32::try_from(max_out_frames.saturating_mul(2 * size_of::<i16>()))
        .map_err(|_| ScreenAudioError::Converter("output scratch byte size overflow".into()))?;

    loop {
        let mut io_output_packets = max_out_frames_u32;
        let mut out_buffer_list = AudioBufferList {
            mNumberBuffers: 1,
            mBuffers: [AudioBuffer {
                mNumberChannels: SCREEN_AUDIO_CHANNELS,
                mDataByteSize: max_out_bytes_u32,
                mData: output_scratch.as_mut_ptr().cast::<c_void>(),
            }],
        };

        // SAFETY: `converter` is valid, `ctx` outlives this synchronous call, `input_samples`
        // outlives `ctx`, and `output_scratch` backs `out_buffer_list` for `max_out_bytes_u32`.
        let status = unsafe {
            ffi::AudioConverterFillComplexBuffer(
                converter.as_ptr(),
                converter_input_proc,
                ptr::from_mut(&mut ctx).cast::<c_void>(),
                &mut io_output_packets,
                &mut out_buffer_list,
                ptr::null_mut(),
            )
        };

        if status == 0 || status == K_NO_MORE_INPUT_STATUS {
            let produced = (io_output_packets as usize).min(max_out_frames);
            if produced > 0 {
                out.extend_from_slice(&output_scratch[..produced * 2]);
            }
            if status == K_NO_MORE_INPUT_STATUS || produced == 0 {
                break;
            }
        } else {
            return Err(ScreenAudioError::Converter(format!(
                "AudioConverterFillComplexBuffer failed: {}",
                ffi::format_os_status(status)
            )));
        }
    }

    Ok(())
}

#[cfg(target_os = "macos")]
fn validate_input_asbd(asbd: &AudioStreamBasicDescription) -> Result<(), ScreenAudioError> {
    if asbd.mFormatID != kAudioFormatLinearPCM {
        return Err(ScreenAudioError::Converter(format!(
            "unsupported audio format ID 0x{:08x}; expected LinearPCM",
            asbd.mFormatID
        )));
    }
    if (asbd.mFormatFlags & kAudioFormatFlagIsFloat) == 0 {
        return Err(ScreenAudioError::Converter(
            "expected Float32 LinearPCM input format".into(),
        ));
    }
    if (asbd.mFormatFlags & kAudioFormatFlagIsBigEndian) != 0 {
        return Err(ScreenAudioError::Converter(
            "big-endian Float32 PCM is not supported".into(),
        ));
    }
    if asbd.mBitsPerChannel != 32 {
        return Err(ScreenAudioError::Converter(format!(
            "expected 32-bit float PCM, got {} bits/channel",
            asbd.mBitsPerChannel
        )));
    }
    if !asbd.mSampleRate.is_finite()
        || !(MIN_SAMPLE_RATE_HZ..=MAX_SAMPLE_RATE_HZ).contains(&asbd.mSampleRate)
    {
        return Err(ScreenAudioError::Converter(format!(
            "unsupported sample rate {} Hz",
            asbd.mSampleRate
        )));
    }
    if asbd.mChannelsPerFrame == 0 || (asbd.mChannelsPerFrame as usize) > MAX_INPUT_CHANNELS {
        return Err(ScreenAudioError::Converter(format!(
            "unsupported channel count {}",
            asbd.mChannelsPerFrame
        )));
    }
    if asbd.mFramesPerPacket != 1 {
        return Err(ScreenAudioError::Converter(format!(
            "expected 1 frame/packet for LinearPCM, got {}",
            asbd.mFramesPerPacket
        )));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn prime_info_to_latency_us(prime: AudioConverterPrimeInfo, in_sample_rate: f64) -> u64 {
    if !in_sample_rate.is_finite() || in_sample_rate <= 0.0 {
        return 0;
    }
    // Under default `kConverterPrimeMethod_Normal`, `trailing_frames` reflects the lookahead
    // frames of the SRC filter while `leading_frames` is zero-filled latency.
    let delay_frames = f64::from(prime.leading_frames.max(prime.trailing_frames));
    ((delay_frames * 1_000_000.0) / in_sample_rate).round() as u64
}

/// Helper constructing an interleaved native-endian `Float32` `AudioStreamBasicDescription`.
#[cfg(target_os = "macos")]
pub fn interleaved_float32_asbd(sample_rate: f64, channels: u32) -> AudioStreamBasicDescription {
    let bytes_per_frame = channels.saturating_mul(size_of::<f32>() as u32);
    AudioStreamBasicDescription {
        mSampleRate: sample_rate,
        mFormatID: kAudioFormatLinearPCM,
        mFormatFlags: kAudioFormatFlagsNativeFloatPacked,
        mBytesPerPacket: bytes_per_frame,
        mFramesPerPacket: 1,
        mBytesPerFrame: bytes_per_frame,
        mChannelsPerFrame: channels,
        mBitsPerChannel: 32,
        mReserved: 0,
    }
}

/// Helper constructing a non-interleaved (planar) native-endian `Float32`
/// `AudioStreamBasicDescription`.
#[cfg(target_os = "macos")]
pub fn non_interleaved_float32_asbd(
    sample_rate: f64,
    channels: u32,
) -> AudioStreamBasicDescription {
    let bytes_per_sample = size_of::<f32>() as u32;
    AudioStreamBasicDescription {
        mSampleRate: sample_rate,
        mFormatID: kAudioFormatLinearPCM,
        mFormatFlags: kAudioFormatFlagsNativeFloatPacked | kAudioFormatFlagIsNonInterleaved,
        mBytesPerPacket: bytes_per_sample,
        mFramesPerPacket: 1,
        mBytesPerFrame: bytes_per_sample,
        mChannelsPerFrame: channels,
        mBitsPerChannel: 32,
        mReserved: 0,
    }
}

/// Canonical `48_000 Hz`, 2-channel, interleaved signed 16-bit PCM output description.
#[cfg(target_os = "macos")]
pub fn canonical_output_i16_asbd() -> AudioStreamBasicDescription {
    let bytes_per_frame = SCREEN_AUDIO_CHANNELS.saturating_mul(size_of::<i16>() as u32);
    AudioStreamBasicDescription {
        mSampleRate: f64::from(SCREEN_AUDIO_SAMPLE_RATE),
        mFormatID: kAudioFormatLinearPCM,
        mFormatFlags: kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked,
        mBytesPerPacket: bytes_per_frame,
        mFramesPerPacket: 1,
        mBytesPerFrame: bytes_per_frame,
        mChannelsPerFrame: SCREEN_AUDIO_CHANNELS,
        mBitsPerChannel: 16,
        mReserved: 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fast_path_sanitizes_nan_inf_clamps_and_preserves_digital_zero() {
        let input = [
            0.0f32,
            -0.0,
            f32::NAN,
            f32::INFINITY,
            f32::NEG_INFINITY,
            2.5,
            -2.5,
            0.5,
        ];
        let mut out = Vec::new();
        convert_stereo_f32_to_i16(&input, &mut out).expect("valid stereo slice");
        assert_eq!(out.len(), 8);
        assert_eq!(out[0], 0);
        assert_eq!(out[1], 0);
        assert_eq!(out[2], 0);
        assert_eq!(out[3], 0);
        assert_eq!(out[4], 0);
        assert!(out[5] >= 32_766);
        assert!(out[6] <= -32_766);
        assert!((i32::from(out[7]) - 16_384).abs() <= 2);
    }

    #[test]
    fn tpdf_dither_reset_restores_deterministic_sequence() {
        let mut dither = TpdfDither::new();
        let sample = 0.123_456_7_f32;
        let first_run: Vec<i16> = (0..32)
            .map(|_| dither.quantize_f32_to_i16(sample))
            .collect();
        dither.reset();
        let second_run: Vec<i16> = (0..32)
            .map(|_| dither.quantize_f32_to_i16(sample))
            .collect();
        assert_eq!(first_run, second_run);
    }

    #[test]
    fn multichannel_downmix_preserves_stereo_unity_and_folds_surrounds() {
        // 5.1 stereo-only signal on L/R: must remain unity gain (0 dB attenuation).
        let stereo_in_51 = [0.5f32, -0.5, 0.0, 0.0, 0.0, 0.0];
        let mut out = Vec::new();
        downmix_interleaved_to_stereo(&stereo_in_51, 6, &mut out).expect("5.1 downmix");
        assert_eq!(out.len(), 2);
        assert!((out[0] - 0.5).abs() < 1e-6);
        assert!((out[1] + 0.5).abs() < 1e-6);

        // 5.1 center-only signal: must appear equally in L and R at -3 dB (1/sqrt(2)).
        let center_only = [0.0f32, 0.0, 1.0, 0.0, 0.0, 0.0];
        downmix_interleaved_to_stereo(&center_only, 6, &mut out).expect("5.1 center downmix");
        assert!((out[0] - FRAC_1_SQRT_2).abs() < 1e-5);
        assert!((out[1] - FRAC_1_SQRT_2).abs() < 1e-5);

        // 4-channel quad with non-finite sample sanitized cleanly.
        let quad = [0.25f32, 0.25, f32::NAN, 0.5];
        downmix_interleaved_to_stereo(&quad, 4, &mut out).expect("4ch downmix");
        assert!((out[0] - 0.25).abs() < 1e-6);
        assert!((out[1] - (0.25 + 0.5 * FRAC_1_SQRT_2)).abs() < 1e-5);
    }

    #[test]
    fn planar_downmix_matches_interleaved_downmix() {
        let ch0 = [0.2f32, 0.4, -0.3];
        let ch1 = [-0.2f32, 0.1, 0.5];
        let ch2 = [0.1f32, -0.1, 0.2];
        let ch3 = [0.3f32, 0.2, -0.4];
        let mut planar_out = Vec::new();
        downmix_non_interleaved_to_stereo(&[&ch0, &ch1, &ch2, &ch3], &mut planar_out)
            .expect("planar 4ch");

        let mut interleaved_in = Vec::new();
        for i in 0..3 {
            interleaved_in.extend_from_slice(&[ch0[i], ch1[i], ch2[i], ch3[i]]);
        }
        let mut interleaved_out = Vec::new();
        downmix_interleaved_to_stereo(&interleaved_in, 4, &mut interleaved_out)
            .expect("interleaved 4ch");

        assert_eq!(planar_out, interleaved_out);
    }

    #[cfg(target_os = "macos")]
    mod macos_tests {
        use std::f64::consts::TAU;

        use super::*;

        fn generate_interleaved_sine(
            sample_rate: f64,
            channels: usize,
            freq_hz: f64,
            amplitude: f32,
            duration_secs: f64,
        ) -> Vec<f32> {
            let total_frames = (sample_rate * duration_secs).round() as usize;
            let mut buf = Vec::with_capacity(total_frames * channels);
            for frame in 0..total_frames {
                let value =
                    amplitude * ((TAU * freq_hz * (frame as f64) / sample_rate).sin() as f32);
                for ch in 0..channels {
                    // Put the tone on all channels except LFE (index 3 in 5.1/7.1).
                    if channels >= 6 && ch == 3 {
                        buf.push(0.0);
                    } else {
                        buf.push(value);
                    }
                }
            }
            buf
        }

        fn rms_and_dominant_freq_hz(stereo_i16: &[i16], channel: usize) -> (f64, f64) {
            let frames = stereo_i16.len() / 2;
            // Skip the initial 20 ms filter ramp so DFT measures steady-state frequency cleanly.
            let skip = (frames / 10).min(960);
            let window = &stereo_i16[skip * 2..];
            let n = window.len() / 2;
            let mut sum_sq = 0.0f64;
            let mut samples = Vec::with_capacity(n);
            for i in 0..n {
                let s = f64::from(window[i * 2 + channel]) / 32_767.0;
                sum_sq += s * s;
                samples.push(s);
            }
            let rms = (sum_sq / (n as f64)).sqrt();

            // Evaluate DFT energy across candidate frequencies around 200..4000 Hz in 50 Hz steps.
            let mut best_freq = 0.0f64;
            let mut best_mag = -1.0f64;
            for step in 4..=80 {
                let freq = f64::from(step * 50);
                let mut re = 0.0f64;
                let mut im = 0.0f64;
                let omega = TAU * freq / f64::from(SCREEN_AUDIO_SAMPLE_RATE);
                for (i, &s) in samples.iter().enumerate() {
                    let angle = omega * (i as f64);
                    re += s * angle.cos();
                    im -= s * angle.sin();
                }
                let mag = re * re + im * im;
                if mag > best_mag {
                    best_mag = mag;
                    best_freq = freq;
                }
            }
            (rms, best_freq)
        }

        #[test]
        fn rejects_invalid_asbd_configurations() {
            let mut bad_rate = interleaved_float32_asbd(0.0, 2);
            assert!(AudioFormatConverter::new(bad_rate).is_err());

            bad_rate.mSampleRate = 48_000.0;
            bad_rate.mChannelsPerFrame = 0;
            assert!(AudioFormatConverter::new(bad_rate).is_err());

            let i16_in = canonical_output_i16_asbd();
            assert!(AudioFormatConverter::new(i16_in).is_err());
        }

        #[test]
        #[ignore = "exercises Apple AudioToolbox AudioConverter on macOS"]
        fn converts_16_441_48_and_96khz_sine_waves_preserving_ratio_rms_and_frequency() {
            let tone_hz = 1000.0;
            let duration_secs = 0.25;
            let expected_out_frames =
                (f64::from(SCREEN_AUDIO_SAMPLE_RATE) * duration_secs) as usize;

            for &(rate, channels, expect_fast_path) in &[
                (16_000.0, 2usize, false),
                (24_000.0, 2usize, false),
                (44_100.0, 2usize, false),
                (48_000.0, 2usize, true),
                (48_000.0, 1usize, false),
                (48_000.0, 4usize, false),
                (48_000.0, 6usize, false),
                (88_200.0, 2usize, false),
                (96_000.0, 2usize, false),
                (96_000.0, 6usize, false),
                (192_000.0, 2usize, false),
            ] {
                let asbd = interleaved_float32_asbd(rate, channels as u32);
                let mut conv = AudioFormatConverter::new(asbd).unwrap_or_else(|e| {
                    panic!("converter init failed for {rate}Hz/{channels}ch: {e}")
                });
                assert_eq!(conv.is_fast_path(), expect_fast_path);
                if (rate - 48_000.0).abs() <= f64::EPSILON {
                    assert_eq!(conv.latency_us(), 0);
                } else {
                    assert!(
                        conv.latency_us() < 10_000,
                        "{rate}Hz/{channels}ch unexpected converter latency {} us",
                        conv.latency_us()
                    );
                }

                let input = generate_interleaved_sine(rate, channels, tone_hz, 0.35, duration_secs);
                let mut output = Vec::new();
                // Feed in realistic 10 ms callback chunks to verify streaming filter continuity.
                let chunk_frames = ((rate / 100.0).round() as usize).max(1);
                for chunk in input.chunks(chunk_frames * channels) {
                    conv.convert_interleaved_f32(chunk, &mut output)
                        .unwrap_or_else(|e| {
                            panic!("convert failed for {rate}Hz/{channels}ch: {e}")
                        });
                }

                let out_frames = output.len() / 2;
                let frame_diff = out_frames.abs_diff(expected_out_frames);
                assert!(
                    frame_diff <= 160,
                    "{rate}Hz/{channels}ch output frames {out_frames} deviated too far from expected {expected_out_frames}"
                );

                let (rms_l, freq_l) = rms_and_dominant_freq_hz(&output, 0);
                let (rms_r, freq_r) = rms_and_dominant_freq_hz(&output, 1);
                assert!(
                    rms_l > 0.15 && rms_r > 0.15,
                    "{rate}Hz/{channels}ch unexpectedly low RMS: L={rms_l:.4}, R={rms_r:.4}"
                );
                assert!(
                    (freq_l - tone_hz).abs() <= 50.0 && (freq_r - tone_hz).abs() <= 50.0,
                    "{rate}Hz/{channels}ch dominant frequency shifted: L={freq_l} Hz, R={freq_r} Hz"
                );

                // Verify reset succeeds cleanly.
                conv.reset().expect("converter reset");
            }
        }

        #[test]
        #[ignore = "exercises Apple AudioToolbox AudioConverter with non-interleaved AudioBufferList on macOS"]
        fn converts_non_interleaved_48khz_and_44100hz_buffer_lists() {
            for &rate in &[44_100.0, 48_000.0] {
                let asbd = non_interleaved_float32_asbd(rate, 2);
                let mut conv = AudioFormatConverter::new(asbd).expect("planar converter");
                assert!(!conv.is_fast_path());

                let frames = (rate * 0.2).round() as usize;
                let mut left = Vec::with_capacity(frames);
                let mut right = Vec::with_capacity(frames);
                for i in 0..frames {
                    let s = 0.4 * ((TAU * 1000.0 * (i as f64) / rate).sin() as f32);
                    left.push(s);
                    right.push(s);
                }

                #[repr(C)]
                struct StereoBufferList {
                    m_number_buffers: u32,
                    m_buffers: [AudioBuffer; 2],
                }
                let list = StereoBufferList {
                    m_number_buffers: 2,
                    m_buffers: [
                        AudioBuffer {
                            mNumberChannels: 1,
                            mDataByteSize: (left.len() * size_of::<f32>()) as u32,
                            mData: left.as_mut_ptr().cast::<c_void>(),
                        },
                        AudioBuffer {
                            mNumberChannels: 1,
                            mDataByteSize: (right.len() * size_of::<f32>()) as u32,
                            mData: right.as_mut_ptr().cast::<c_void>(),
                        },
                    ],
                };

                let mut out = Vec::new();
                #[allow(
                    unsafe_code,
                    reason = "StereoBufferList is layout-compatible with a 2-buffer AudioBufferList"
                )]
                // SAFETY: `StereoBufferList` has identical C layout to `AudioBufferList` with
                // `mNumberBuffers == 2`, and `left`/`right` stay alive for the call duration.
                unsafe {
                    conv.convert_buffer_list(
                        ptr::from_ref(&list).cast::<AudioBufferList>(),
                        &mut out,
                    )
                    .expect("convert_buffer_list");
                }

                let (rms_l, freq_l) = rms_and_dominant_freq_hz(&out, 0);
                let (rms_r, freq_r) = rms_and_dominant_freq_hz(&out, 1);
                assert!(
                    rms_l > 0.2 && rms_r > 0.2,
                    "rate={rate} RMS L={rms_l} R={rms_r}"
                );
                assert!(
                    (freq_l - 1000.0).abs() <= 50.0 && (freq_r - 1000.0).abs() <= 50.0,
                    "rate={rate} freq L={freq_l} R={freq_r}"
                );
            }
        }
    }
}
