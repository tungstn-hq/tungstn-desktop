//! HDR/Wide-Color FP16 scRGB to BGRA8 sRGB tone-mapping pass.
//!
//! Uses AOT-compiled DXBC shaders generated in `build.rs` so the worker has zero
//! runtime dependency on `d3dcompiler_47.dll`.

use crate::display_color::{
    DisplayColorMode, MAX_MAX_LUMINANCE_NITS, MAX_SDR_WHITE_LEVEL_MILLI, MIN_MAX_LUMINANCE_NITS,
    MIN_SDR_WHITE_LEVEL_MILLI,
};
use tungstn_media::{ScreenShareSource, VideoResolution};

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct ToneMapConfig {
    pub inv_sdr_white_scale: f32,
    pub peak_ratio: f32,
    pub tonemap_enabled: bool,
}

impl ToneMapConfig {
    /// Derives tone-mapping parameters from the capture source and hosting display color mode.
    ///
    /// Matches OBS parity: both `WindowsDisplay` and `WindowsWindow` use the hosting monitor's
    /// `sdr_white_level_milli` and peak luminance.
    pub(crate) fn from_source_mode(
        source: ScreenShareSource,
        mode: DisplayColorMode,
    ) -> Option<Self> {
        match source {
            ScreenShareSource::WindowsDisplay { .. } | ScreenShareSource::WindowsWindow { .. } => {}
            _ => return None,
        }
        match mode {
            DisplayColorMode::Sdr => None,
            DisplayColorMode::WideColorSdr => Some(Self {
                inv_sdr_white_scale: 1.0,
                peak_ratio: 1.0,
                tonemap_enabled: false,
            }),
            DisplayColorMode::Hdr {
                sdr_white_level_milli,
                max_luminance_nits,
            } => {
                let white_milli = sdr_white_level_milli
                    .clamp(MIN_SDR_WHITE_LEVEL_MILLI, MAX_SDR_WHITE_LEVEL_MILLI);
                let max_nits =
                    max_luminance_nits.clamp(MIN_MAX_LUMINANCE_NITS, MAX_MAX_LUMINANCE_NITS);
                let inv_sdr_white_scale = 1_000.0 / white_milli as f32;
                let sdr_white_nits = 80.0 * (white_milli as f32 / 1_000.0);
                let peak_ratio = max_nits as f32 / sdr_white_nits;
                Some(Self {
                    inv_sdr_white_scale,
                    peak_ratio,
                    tonemap_enabled: true,
                })
            }
        }
    }
}

#[repr(C, align(16))]
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct ToneMapConstants {
    pub inv_sdr_white_scale: f32,
    pub peak_ratio: f32,
    pub inv_output_width: f32,
    pub inv_output_height: f32,
    pub tonemap_enabled: u32,
    pub downscale_4tap: u32,
    pub _pad0: u32,
    pub _pad1: u32,
}

const _: () = assert!(size_of::<ToneMapConstants>() == 32);
const _: () = assert!(align_of::<ToneMapConstants>() == 16);

impl ToneMapConstants {
    pub(crate) fn build(
        config: ToneMapConfig,
        input_width: u32,
        input_height: u32,
        output_size: VideoResolution,
    ) -> Self {
        let downscale_4tap = u32::from(
            input_width > output_size.width().saturating_mul(2)
                || input_height > output_size.height().saturating_mul(2),
        );
        Self {
            inv_sdr_white_scale: config.inv_sdr_white_scale,
            peak_ratio: config.peak_ratio,
            inv_output_width: 1.0 / output_size.width() as f32,
            inv_output_height: 1.0 / output_size.height() as f32,
            tonemap_enabled: u32::from(config.tonemap_enabled),
            downscale_4tap,
            _pad0: 0,
            _pad1: 0,
        }
    }
}

#[cfg(target_os = "windows")]
pub(crate) use d3d::HdrToneMapper;

#[cfg(target_os = "windows")]
mod d3d {
    #![allow(
        unsafe_code,
        reason = "audited D3D11 fullscreen shader pass with owned COM views and immediate unbinding"
    )]

    use super::{ToneMapConfig, ToneMapConstants};
    use crate::{WindowsVideoError, gpu::Gpu};
    use tungstn_media::VideoResolution;
    use windows::Win32::Graphics::{
        Direct3D::{D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST, D3D11_SRV_DIMENSION_TEXTURE2D},
        Direct3D11::{
            D3D11_BIND_CONSTANT_BUFFER, D3D11_BUFFER_DESC, D3D11_COMPARISON_NEVER,
            D3D11_FILTER_MIN_MAG_MIP_LINEAR, D3D11_SAMPLER_DESC, D3D11_SHADER_RESOURCE_VIEW_DESC,
            D3D11_SHADER_RESOURCE_VIEW_DESC_0, D3D11_TEX2D_SRV, D3D11_TEXTURE_ADDRESS_CLAMP,
            D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT, D3D11_VIEWPORT, ID3D11BlendState,
            ID3D11Buffer, ID3D11DepthStencilState, ID3D11DepthStencilView, ID3D11InputLayout,
            ID3D11PixelShader, ID3D11RasterizerState, ID3D11RenderTargetView, ID3D11SamplerState,
            ID3D11ShaderResourceView, ID3D11Texture2D, ID3D11VertexShader,
        },
        Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_R16G16B16A16_FLOAT},
    };

    const TONEMAP_VS_DXBC: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/tonemap_vs.dxbc"));
    const TONEMAP_PS_DXBC: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/tonemap_ps.dxbc"));

    pub(crate) struct HdrToneMapper {
        vs: ID3D11VertexShader,
        ps: ID3D11PixelShader,
        sampler: ID3D11SamplerState,
        cbuffer: ID3D11Buffer,
        target: ID3D11Texture2D,
        rtv: ID3D11RenderTargetView,
        output_size: VideoResolution,
        last_constants: Option<ToneMapConstants>,
    }

    impl HdrToneMapper {
        pub(crate) fn new(
            gpu: &Gpu,
            output_size: VideoResolution,
        ) -> Result<Self, WindowsVideoError> {
            let mut vs = None;
            let mut ps = None;
            let mut sampler = None;
            let mut cbuffer = None;
            let mut rtv = None;

            let sampler_desc = D3D11_SAMPLER_DESC {
                Filter: D3D11_FILTER_MIN_MAG_MIP_LINEAR,
                AddressU: D3D11_TEXTURE_ADDRESS_CLAMP,
                AddressV: D3D11_TEXTURE_ADDRESS_CLAMP,
                AddressW: D3D11_TEXTURE_ADDRESS_CLAMP,
                ComparisonFunc: D3D11_COMPARISON_NEVER,
                MaxLOD: f32::MAX,
                ..Default::default()
            };
            let cbuffer_desc = D3D11_BUFFER_DESC {
                ByteWidth: size_of::<ToneMapConstants>() as u32,
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: D3D11_BIND_CONSTANT_BUFFER.0 as u32,
                ..Default::default()
            };
            let target = gpu.texture(output_size, DXGI_FORMAT_B8G8R8A8_UNORM)?;

            // SAFETY: static AOT-compiled DXBC byte slices and valid D3D11 descriptors create
            // owned COM objects tied to `gpu.device`.
            unsafe {
                gpu.device
                    .CreateVertexShader(TONEMAP_VS_DXBC, None, Some(&mut vs))?;
                gpu.device
                    .CreatePixelShader(TONEMAP_PS_DXBC, None, Some(&mut ps))?;
                gpu.device
                    .CreateSamplerState(&sampler_desc, Some(&mut sampler))?;
                gpu.device
                    .CreateBuffer(&cbuffer_desc, None, Some(&mut cbuffer))?;
                gpu.device
                    .CreateRenderTargetView(&target, None, Some(&mut rtv))?;
            }

            Ok(Self {
                vs: vs.ok_or(WindowsVideoError::EncoderUnavailable)?,
                ps: ps.ok_or(WindowsVideoError::EncoderUnavailable)?,
                sampler: sampler.ok_or(WindowsVideoError::EncoderUnavailable)?,
                cbuffer: cbuffer.ok_or(WindowsVideoError::EncoderUnavailable)?,
                target,
                rtv: rtv.ok_or(WindowsVideoError::EncoderUnavailable)?,
                output_size,
                last_constants: None,
            })
        }

        /// Executes the fullscreen FP16 → BGRA8 sRGB shader pass into the reusable render target.
        ///
        /// Does not call `gpu.wait()`; the caller fences GPU completion once after the follow-up
        /// BGRA8 → NV12 video-processor blit (or staging readback).
        pub(crate) fn render(
            &mut self,
            gpu: &Gpu,
            input: &ID3D11Texture2D,
            config: ToneMapConfig,
        ) -> Result<&ID3D11Texture2D, WindowsVideoError> {
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            // SAFETY: owned D3D11 texture and valid output descriptor pointer.
            unsafe {
                input.GetDesc(&mut desc);
            }
            if desc.Format != DXGI_FORMAT_R16G16B16A16_FLOAT {
                return Err(WindowsVideoError::InvalidConfiguration);
            }

            let srv_desc = D3D11_SHADER_RESOURCE_VIEW_DESC {
                Format: DXGI_FORMAT_R16G16B16A16_FLOAT,
                ViewDimension: D3D11_SRV_DIMENSION_TEXTURE2D,
                Anonymous: D3D11_SHADER_RESOURCE_VIEW_DESC_0 {
                    Texture2D: D3D11_TEX2D_SRV {
                        MostDetailedMip: 0,
                        MipLevels: 1,
                    },
                },
            };
            let mut srv = None;
            // SAFETY: `input` is a valid R16G16B16A16_FLOAT 2D texture with mip 0.
            unsafe {
                gpu.device
                    .CreateShaderResourceView(input, Some(&srv_desc), Some(&mut srv))?;
            }
            let srv = srv.ok_or(WindowsVideoError::EncoderUnavailable)?;

            let constants =
                ToneMapConstants::build(config, desc.Width, desc.Height, self.output_size);
            if self.last_constants != Some(constants) {
                // SAFETY: `constants` is a 32-byte #[repr(C, align(16))] value matching cbuffer.
                unsafe {
                    gpu.context.UpdateSubresource(
                        &self.cbuffer,
                        0,
                        None,
                        (&constants as *const ToneMapConstants).cast(),
                        0,
                        0,
                    );
                }
                self.last_constants = Some(constants);
            }

            let viewport = D3D11_VIEWPORT {
                TopLeftX: 0.0,
                TopLeftY: 0.0,
                Width: self.output_size.width() as f32,
                Height: self.output_size.height() as f32,
                MinDepth: 0.0,
                MaxDepth: 1.0,
            };
            let cbuffers = [Some(self.cbuffer.clone())];
            let samplers = [Some(self.sampler.clone())];
            let srvs = [Some(srv)];
            let rtvs = [Some(self.rtv.clone())];
            let empty_srvs: [Option<ID3D11ShaderResourceView>; 1] = [None];

            // SAFETY: single-owner immediate context; all bound COM resources remain live across
            // Draw(3, 0), and both SRV and RTV are unbound immediately afterward so no reference
            // to the WGC texture lingers and `self.target` has no RTV hazard for Stage 2 VP blit.
            unsafe {
                gpu.context.IASetInputLayout(None::<&ID3D11InputLayout>);
                gpu.context
                    .IASetPrimitiveTopology(D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
                gpu.context.VSSetShader(&self.vs, None);
                gpu.context.PSSetShader(&self.ps, None);
                gpu.context.PSSetConstantBuffers(0, Some(&cbuffers));
                gpu.context.PSSetSamplers(0, Some(&samplers));
                gpu.context.PSSetShaderResources(0, Some(&srvs));
                gpu.context.RSSetViewports(Some(&[viewport]));
                gpu.context.RSSetState(None::<&ID3D11RasterizerState>);
                gpu.context
                    .OMSetBlendState(None::<&ID3D11BlendState>, None, u32::MAX);
                gpu.context
                    .OMSetDepthStencilState(None::<&ID3D11DepthStencilState>, 0);
                gpu.context
                    .OMSetRenderTargets(Some(&rtvs), None::<&ID3D11DepthStencilView>);
                gpu.context.Draw(3, 0);
                gpu.context.PSSetShaderResources(0, Some(&empty_srvs));
                gpu.context
                    .OMSetRenderTargets(None, None::<&ID3D11DepthStencilView>);
            }

            Ok(&self.target)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::num::{NonZeroU32, NonZeroU64};

    const K_LIN: f32 = 0.81;
    const K_V: f32 = 0.9085;
    const H_V: f32 = 0.0915;

    fn frac(x: f32) -> f32 {
        x - x.floor()
    }

    fn lerp(a: f32, b: f32, t: f32) -> f32 {
        a + (b - a) * t
    }

    fn srgb_oetf(v: f32) -> f32 {
        let c = v.clamp(0.0, 1.0);
        if c < 0.0031308 {
            c * 12.92
        } else {
            1.055 * c.max(1e-6).powf(1.0 / 2.4) - 0.055
        }
    }

    /// Exact pure-Rust mirror of `tonemap.hlsl` `ps_main` (post-sample).
    fn tonemap_pixel_reference(rgb: [f32; 3], config: ToneMapConfig, pos: [f32; 2]) -> [f32; 3] {
        // 2. NaN/Inf guard.
        let mut c = [
            if rgb[0].is_finite() { rgb[0] } else { 0.0 },
            if rgb[1].is_finite() { rgb[1] } else { 0.0 },
            if rgb[2].is_finite() { rgb[2] } else { 0.0 },
        ];

        // 3. SDR white normalization.
        for ch in &mut c {
            *ch *= config.inv_sdr_white_scale;
        }

        // 4. Luminance-preserving Rec.709 gamut compression.
        let y = c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722;
        if y <= 0.0 {
            c = [0.0, 0.0, 0.0];
        } else {
            let min_c = c[0].min(c[1]).min(c[2]);
            if min_c < 0.0 {
                let t = y / (y - min_c);
                for ch in &mut c {
                    *ch = lerp(y, *ch, t);
                }
            }
        }

        // 5. MaxRGB C1 perceptual shoulder & highlight-only desaturation.
        let m = c[0].max(c[1]).max(c[2]);
        let mut m_out = m;
        if config.tonemap_enabled && m > K_LIN {
            let v = m.max(1e-6).powf(1.0 / 2.2);
            let dv = (v - K_V).max(0.0);
            let v_out = K_V + H_V * (dv / (H_V + dv));
            m_out = v_out.max(1e-6).powf(2.2);
            let scale = m_out / m;
            for ch in &mut c {
                *ch *= scale;
            }
            if m > 1.0 {
                let y_out = c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722;
                let desat = ((m - 1.0) / (config.peak_ratio - 1.0).max(2.0)).clamp(0.0, 1.0) * 0.35;
                for ch in &mut c {
                    *ch = lerp(*ch, y_out, desat);
                }
            }
        }

        // 6. Exact piecewise sRGB OETF + shoulder-only spatially static IGN dither.
        let mut srgb = [srgb_oetf(c[0]), srgb_oetf(c[1]), srgb_oetf(c[2])];
        if config.tonemap_enabled && m > K_LIN && m_out < 0.998 {
            let ign = frac(52.982_918 * frac(pos[0] * 0.067_110_56 + pos[1] * 0.005_837_15));
            let dither = (ign - 0.5) / 255.0;
            for ch in &mut srgb {
                *ch = (*ch + dither).clamp(0.0, 1.0);
            }
        }
        srgb
    }

    fn to_u8(v: f32) -> u8 {
        (v.clamp(0.0, 1.0) * 255.0).round() as u8
    }

    fn sample_display_source() -> ScreenShareSource {
        ScreenShareSource::WindowsDisplay {
            monitor: NonZeroU64::new(1).expect("nonzero"),
            device_name_hash: 42,
        }
    }

    fn sample_window_source() -> ScreenShareSource {
        ScreenShareSource::WindowsWindow {
            window: NonZeroU64::new(2).expect("nonzero"),
            owner_pid: NonZeroU32::new(100).expect("nonzero"),
            process_started: NonZeroU64::new(1000).expect("nonzero"),
        }
    }

    #[test]
    fn config_derivation_matches_obs_parity_and_constants_threshold() {
        let mode = DisplayColorMode::Hdr {
            sdr_white_level_milli: 3_000,
            max_luminance_nits: 1_400,
        };
        let display_cfg =
            ToneMapConfig::from_source_mode(sample_display_source(), mode).expect("HDR display");
        let window_cfg =
            ToneMapConfig::from_source_mode(sample_window_source(), mode).expect("HDR window");
        assert_eq!(display_cfg, window_cfg);
        assert!((display_cfg.inv_sdr_white_scale - (1.0 / 3.0)).abs() < 1e-6);
        assert!((display_cfg.peak_ratio - (1_400.0 / 240.0)).abs() < 1e-5);
        assert!(display_cfg.tonemap_enabled);

        assert_eq!(
            ToneMapConfig::from_source_mode(sample_display_source(), DisplayColorMode::Sdr),
            None
        );
        assert_eq!(
            ToneMapConfig::from_source_mode(ScreenShareSource::SystemPicker, mode),
            None
        );

        let wcg = ToneMapConfig::from_source_mode(
            sample_display_source(),
            DisplayColorMode::WideColorSdr,
        )
        .expect("WCG");
        assert_eq!(wcg.inv_sdr_white_scale, 1.0);
        assert!(!wcg.tonemap_enabled);

        let out_1080p = VideoResolution::new(1920, 1080).expect("1080p");
        let out_720p = VideoResolution::new(1280, 720).expect("720p");
        assert_eq!(
            ToneMapConstants::build(display_cfg, 3840, 2160, out_1080p).downscale_4tap,
            0
        );
        assert_eq!(
            ToneMapConstants::build(display_cfg, 3840, 2160, out_720p).downscale_4tap,
            1
        );
    }

    #[test]
    fn nan_and_inf_components_are_sanitized_to_zero() {
        let cfg = ToneMapConfig {
            inv_sdr_white_scale: 1.0,
            peak_ratio: 5.0,
            tonemap_enabled: true,
        };
        let out = tonemap_pixel_reference(
            [f32::NAN, f32::INFINITY, f32::NEG_INFINITY],
            cfg,
            [1.5, 1.5],
        );
        assert_eq!(out, [0.0, 0.0, 0.0]);

        let mixed = tonemap_pixel_reference([f32::NAN, 0.5, f32::INFINITY], cfg, [1.5, 1.5]);
        assert_eq!(mixed[0], 0.0);
        assert!((mixed[1] - srgb_oetf(0.5)).abs() < 1e-6);
        assert_eq!(mixed[2], 0.0);
    }

    #[test]
    fn linear_range_up_to_0_81_is_exact_srgb_identity_without_dither() {
        let cfg = ToneMapConfig {
            inv_sdr_white_scale: 0.5,
            peak_ratio: 6.0,
            tonemap_enabled: true,
        };
        for step in 0..=81 {
            let norm = step as f32 / 100.0;
            let raw = norm / cfg.inv_sdr_white_scale;
            let p1 = tonemap_pixel_reference([raw, raw, raw], cfg, [0.5, 0.5]);
            let p2 = tonemap_pixel_reference([raw, raw, raw], cfg, [13.5, 29.5]);
            let expected = srgb_oetf(norm);
            assert!((p1[0] - expected).abs() < 1e-6, "mismatch at norm={norm}");
            assert_eq!(p1, p2, "dither must not apply at or below 0.81");
        }
    }

    #[test]
    fn sdr_white_maps_to_244_across_80_to_480_nit_sliders() {
        for white_milli in [1_000, 1_500, 2_000, 2_500, 3_000, 4_000, 5_000, 6_000] {
            let mode = DisplayColorMode::Hdr {
                sdr_white_level_milli: white_milli,
                max_luminance_nits: 1_000,
            };
            let cfg = ToneMapConfig::from_source_mode(sample_display_source(), mode).expect("HDR");
            let scrgb_white = white_milli as f32 / 1_000.0;
            // Average over a 4x4 block to isolate the underlying tone-curve value from ±0.5/255 IGN.
            let mut sum = 0.0_f32;
            for y in 0..4 {
                for x in 0..4 {
                    let out = tonemap_pixel_reference(
                        [scrgb_white, scrgb_white, scrgb_white],
                        cfg,
                        [x as f32 + 0.5, y as f32 + 0.5],
                    );
                    sum += out[0];
                }
            }
            let avg_u8 = to_u8(sum / 16.0);
            assert_eq!(avg_u8, 244, "white_milli={white_milli}");
        }
    }

    #[test]
    fn wide_color_sdr_maps_sdr_white_to_exact_255_without_dither() {
        let cfg = ToneMapConfig::from_source_mode(
            sample_display_source(),
            DisplayColorMode::WideColorSdr,
        )
        .expect("WCG");
        let p1 = tonemap_pixel_reference([1.0, 1.0, 1.0], cfg, [0.5, 0.5]);
        let p2 = tonemap_pixel_reference([1.0, 1.0, 1.0], cfg, [17.5, 31.5]);
        assert_eq!(p1, p2, "WideColorSdr must not apply IGN dither");
        for ch in p1 {
            assert!((ch - 1.0).abs() < 1e-6);
            assert_eq!(to_u8(ch), 255);
        }
    }

    #[test]
    fn shoulder_is_strictly_monotonic_up_to_100x() {
        let cfg = ToneMapConfig {
            inv_sdr_white_scale: 1.0,
            peak_ratio: 10.0,
            tonemap_enabled: true,
        };
        let mut prev = -1.0_f32;
        let samples = [
            0.0, 0.2, 0.5, 0.81, 0.85, 0.9, 1.0, 1.5, 2.0, 4.0, 8.0, 17.5, 40.0, 100.0,
        ];
        // Use a fixed pixel coordinate with near-zero IGN offset (or compare neutral curve directly).
        for m in samples {
            let out = tonemap_pixel_reference([m, m, m], cfg, [0.5, 0.5])[0];
            assert!(out >= prev - 1e-6, "non-monotonic at m={m}: {out} < {prev}");
            assert!(out <= 1.0);
            prev = out;
        }
        assert!(prev > 0.99);
    }

    #[test]
    fn negative_scrgb_gamut_compression_preserves_luminance_in_both_hdr_and_wcg() {
        let raw = [0.7, -0.15, 0.05];
        let expected_y = raw[0] * 0.2126 + raw[1] * 0.7152 + raw[2] * 0.0722;
        assert!(expected_y > 0.0);

        for tonemap_enabled in [false, true] {
            let cfg = ToneMapConfig {
                inv_sdr_white_scale: 1.0,
                peak_ratio: 5.0,
                tonemap_enabled,
            };
            let srgb = tonemap_pixel_reference(raw, cfg, [0.5, 0.5]);
            // Invert sRGB OETF to verify linear luminance preservation (max channel <= 0.7 < 0.81).
            let lin: [f32; 3] = srgb.map(|v| {
                if v <= 0.04045 {
                    v / 12.92
                } else {
                    ((v + 0.055) / 1.055).powf(2.4)
                }
            });
            assert!(lin.iter().all(|&v| v >= 0.0));
            let actual_y = lin[0] * 0.2126 + lin[1] * 0.7152 + lin[2] * 0.0722;
            assert!(
                (actual_y - expected_y).abs() < 1e-4,
                "luminance drifted: actual={actual_y}, expected={expected_y}, hdr={tonemap_enabled}"
            );
        }

        // Negative luminance clamps cleanly to black.
        let neg_y_cfg = ToneMapConfig {
            inv_sdr_white_scale: 1.0,
            peak_ratio: 5.0,
            tonemap_enabled: true,
        };
        assert_eq!(
            tonemap_pixel_reference([0.1, -0.5, 0.0], neg_y_cfg, [0.5, 0.5]),
            [0.0, 0.0, 0.0]
        );
    }

    #[test]
    fn highlight_desaturation_applies_strictly_above_m_1_0() {
        let cfg = ToneMapConfig {
            inv_sdr_white_scale: 1.0,
            peak_ratio: 5.0,
            tonemap_enabled: true,
        };
        // At m = 0.95 (inside shoulder, <= 1.0), pure red has G == B == 0 before IGN dither.
        // Pick pixel coordinate where IGN < 0.5 so G/B stay clamped at 0.0.
        let red_shoulder = tonemap_pixel_reference([0.95, 0.0, 0.0], cfg, [0.5, 0.5]);
        // At m = 5.0 (peak highlight > 1.0), pure red desaturates significantly (G, B > 0.2 in sRGB).
        let red_highlight = tonemap_pixel_reference([5.0, 0.0, 0.0], cfg, [0.5, 0.5]);
        assert!(red_shoulder[1] < 0.01 && red_shoulder[2] < 0.01);
        assert!(red_highlight[1] > 0.25 && red_highlight[2] > 0.25);
    }

    #[test]
    fn ign_dither_is_spatially_static_and_strictly_shoulder_gated() {
        let cfg = ToneMapConfig {
            inv_sdr_white_scale: 1.0,
            peak_ratio: 5.0,
            tonemap_enabled: true,
        };
        // Inside shoulder (m = 1.0, m_out ≈ 0.902 < 0.998): static per coordinate, varies across neighbors.
        let a1 = tonemap_pixel_reference([1.0, 1.0, 1.0], cfg, [3.5, 7.5]);
        let a2 = tonemap_pixel_reference([1.0, 1.0, 1.0], cfg, [3.5, 7.5]);
        let b = tonemap_pixel_reference([1.0, 1.0, 1.0], cfg, [4.5, 7.5]);
        assert_eq!(a1, a2);
        assert_ne!(a1, b);

        // Extreme peak where m_out >= 0.998: IGN is disabled so adjacent pixels match identically.
        let extreme_a = tonemap_pixel_reference([1000.0, 1000.0, 1000.0], cfg, [3.5, 7.5]);
        let extreme_b = tonemap_pixel_reference([1000.0, 1000.0, 1000.0], cfg, [4.5, 7.5]);
        assert_eq!(extreme_a, extreme_b);
    }

    #[cfg(target_os = "windows")]
    mod gpu_tests {
        #![allow(
            unsafe_code,
            reason = "D3D11 staging readback and synthetic FP16 texture upload in GPU tests"
        )]

        use super::*;
        use crate::{
            decoder::WindowsDecoder,
            encoder::{Encoder, hardware_encoders_for, subtype},
            gpu::{Converter, Gpu},
            runtime::Runtime,
        };
        use std::{
            sync::Arc,
            time::{Duration, Instant},
        };
        use tungstn_media::{
            EncodedFrameType, VideoCodec,
            codec::{EncoderConfig, EncoderOutput, EncoderSession},
            encoded_frame_channel,
        };
        use windows::Win32::Graphics::{
            Direct3D11::{
                D3D11_CPU_ACCESS_READ, D3D11_MAP_READ, D3D11_MAPPED_SUBRESOURCE,
                D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING, ID3D11Texture2D,
            },
            Dxgi::Common::{
                DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_R16G16B16A16_FLOAT, DXGI_SAMPLE_DESC,
            },
        };

        fn f32_to_f16(value: f32) -> u16 {
            let bits = value.to_bits();
            let sign = ((bits >> 16) & 0x8000) as u16;
            let exp = ((bits >> 23) & 0xff) as i32;
            let mant = bits & 0x007f_ffff;
            if exp == 0xff {
                return if mant == 0 {
                    sign | 0x7c00
                } else {
                    sign | 0x7e00
                };
            }
            let half_exp = exp - 127 + 15;
            if half_exp >= 31 {
                return sign | 0x7c00;
            }
            if half_exp <= 0 {
                if half_exp < -10 {
                    return sign;
                }
                let shifted = (mant | 0x0080_0000) >> (14 - half_exp);
                return sign | shifted as u16;
            }
            let rounded = ((half_exp as u32) << 10) + ((mant + 0x0fff + ((mant >> 13) & 1)) >> 13);
            sign | rounded as u16
        }

        fn upload_fp16(gpu: &Gpu, size: VideoResolution, pixels: &[[f32; 4]]) -> ID3D11Texture2D {
            assert_eq!(pixels.len(), (size.width() * size.height()) as usize);
            let mut half_data = Vec::with_capacity(pixels.len() * 4);
            for px in pixels {
                half_data.push(f32_to_f16(px[0]));
                half_data.push(f32_to_f16(px[1]));
                half_data.push(f32_to_f16(px[2]));
                half_data.push(f32_to_f16(px[3]));
            }
            let texture = gpu
                .texture(size, DXGI_FORMAT_R16G16B16A16_FLOAT)
                .expect("create FP16 texture");
            // SAFETY: tightly packed 8 bytes/texel R16G16B16A16_FLOAT buffer covers the full texture.
            unsafe {
                gpu.context.UpdateSubresource(
                    &texture,
                    0,
                    None,
                    half_data.as_ptr().cast(),
                    size.width() * 8,
                    0,
                );
            }
            texture
        }

        fn readback_bgra(gpu: &Gpu, texture: &ID3D11Texture2D, size: VideoResolution) -> Vec<u8> {
            let staging_desc = D3D11_TEXTURE2D_DESC {
                Width: size.width(),
                Height: size.height(),
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: D3D11_USAGE_STAGING,
                CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                ..Default::default()
            };
            let mut staging = None;
            // SAFETY: valid staging texture descriptor.
            unsafe {
                gpu.device
                    .CreateTexture2D(&staging_desc, None, Some(&mut staging))
                    .expect("create staging texture");
            }
            let staging = staging.expect("staging texture");
            // SAFETY: both textures share identical BGRA8 dimensions; wait fences completion before Map.
            unsafe {
                gpu.context.CopyResource(&staging, texture);
            }
            gpu.wait().expect("GPU wait for staging readback");

            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            // SAFETY: staging texture is CPU-readable and fenced.
            unsafe {
                gpu.context
                    .Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                    .expect("map staging texture");
            }
            let row_bytes = (size.width() * 4) as usize;
            let mut out = vec![0_u8; row_bytes * size.height() as usize];
            for y in 0..size.height() as usize {
                // SAFETY: RowPitch >= row_bytes for mapped BGRA8 staging texture.
                let src_row = unsafe {
                    std::slice::from_raw_parts(
                        mapped.pData.cast::<u8>().add(y * mapped.RowPitch as usize),
                        row_bytes,
                    )
                };
                out[y * row_bytes..(y + 1) * row_bytes].copy_from_slice(src_row);
            }
            // SAFETY: balances successful Map above.
            unsafe {
                gpu.context.Unmap(&staging, 0);
            }
            out
        }

        #[test]
        #[ignore = "requires Windows hardware GPU / Media Foundation hardware codecs; run with -- --ignored --test-threads=1"]
        fn gpu_tonemapper_synthetic_fp16_bands_match_exact_srgb_reference() {
            let _runtime = Runtime::new().expect("runtime");
            let gpu = Gpu::new().expect("D3D11 GPU");
            let size = VideoResolution::new(256, 64).expect("256x64");
            let mode = DisplayColorMode::Hdr {
                sdr_white_level_milli: 3_000, // 240 nits -> SDR white is 3.0 in scRGB
                max_luminance_nits: 1_400,
            };
            let config =
                ToneMapConfig::from_source_mode(sample_display_source(), mode).expect("HDR");

            let bands: [[f32; 4]; 8] = [
                [0.0, 0.0, 0.0, 1.0],           // 0: black
                [1.5, 1.5, 1.5, 1.0],           // 1: mid-gray (normalized 0.5)
                [3.0, 3.0, 3.0, 1.0],           // 2: SDR white x 3.0 (normalized 1.0 -> 244)
                [12.0, 12.0, 12.0, 1.0],        // 3: HDR 4x SDR white
                [17.5, 17.5, 17.5, 1.0],        // 4: 1400-nit peak (17.5 * 80 = 1400)
                [3.0, -0.6, 0.3, 1.0],          // 5: negative scRGB gamut compression
                [f32::NAN, 1.5, 0.0, 1.0],      // 6: NaN guard
                [f32::INFINITY, 0.0, 1.5, 1.0], // 7: +Inf guard
            ];

            let mut pixels = vec![[0.0_f32; 4]; (size.width() * size.height()) as usize];
            for y in 0..size.height() as usize {
                for x in 0..size.width() as usize {
                    let band = x / 32;
                    pixels[y * size.width() as usize + x] = bands[band];
                }
            }

            let input = upload_fp16(&gpu, size, &pixels);
            let mut mapper = HdrToneMapper::new(&gpu, size).expect("tonemapper");
            let target = mapper
                .render(&gpu, &input, config)
                .expect("render HDR")
                .clone();
            let bgra = readback_bgra(&gpu, &target, size);

            let sample_y = 32_usize;
            for (band_idx, band_rgb) in bands.iter().enumerate() {
                let sample_x = band_idx * 32 + 16;
                let offset = (sample_y * size.width() as usize + sample_x) * 4;
                let actual_rgb = [bgra[offset + 2], bgra[offset + 1], bgra[offset]];
                let actual_a = bgra[offset + 3];
                assert_eq!(actual_a, 255, "alpha must be opaque in band {band_idx}");

                let ref_f = tonemap_pixel_reference(
                    [band_rgb[0], band_rgb[1], band_rgb[2]],
                    config,
                    [sample_x as f32 + 0.5, sample_y as f32 + 0.5],
                );
                let expected_rgb = [to_u8(ref_f[0]), to_u8(ref_f[1]), to_u8(ref_f[2])];
                for ch in 0..3 {
                    let diff = actual_rgb[ch].abs_diff(expected_rgb[ch]);
                    assert!(
                        diff <= 1,
                        "band {band_idx} ch {ch}: actual={actual_rgb:?}, expected={expected_rgb:?}"
                    );
                }
            }

            // Verify explicit band invariants: black=0, mid-gray=188, SDR white≈244, 1400-nit > 4x HDR.
            let px = |band: usize| {
                let offset = (sample_y * size.width() as usize + band * 32 + 16) * 4;
                [bgra[offset + 2], bgra[offset + 1], bgra[offset]]
            };
            assert_eq!(px(0), [0, 0, 0]);
            assert_eq!(px(1), [188, 188, 188]);
            assert!(
                (243..=245).contains(&px(2)[0]),
                "SDR white band={:?}",
                px(2)
            );
            assert!(px(3)[0] > px(2)[0], "4x HDR should exceed SDR white");
            assert!(px(4)[0] >= px(3)[0], "1400-nit peak should be >= 4x HDR");
            assert_eq!(px(6), [0, 188, 0]);
            assert_eq!(px(7), [0, 0, 188]);

            // WideColorSdr pass: white (1.0) -> exact 255 without dither, negative scRGB compressed.
            let wcg_cfg = ToneMapConfig::from_source_mode(
                sample_display_source(),
                DisplayColorMode::WideColorSdr,
            )
            .expect("WCG");
            let wcg_pixels = vec![[1.0, 1.0, 1.0, 1.0]; (size.width() * size.height()) as usize];
            let wcg_input = upload_fp16(&gpu, size, &wcg_pixels);
            let wcg_target = mapper
                .render(&gpu, &wcg_input, wcg_cfg)
                .expect("render WCG")
                .clone();
            let wcg_bgra = readback_bgra(&gpu, &wcg_target, size);
            assert_eq!(&wcg_bgra[0..4], &[255, 255, 255, 255]);
        }

        #[test]
        #[ignore = "requires Windows hardware GPU / Media Foundation hardware codecs; run with -- --ignored --test-threads=1"]
        fn gpu_full_pipeline_roundtrip_and_mode_switching() {
            let _runtime = Runtime::new().expect("runtime");
            let gpu = Gpu::new().expect("D3D11 GPU");
            let source_size = VideoResolution::new(1280, 720).expect("720p");
            let output_size = VideoResolution::new(640, 360).expect("360p");
            let source = sample_display_source();
            let hdr_mode = DisplayColorMode::Hdr {
                sdr_white_level_milli: 2_500,
                max_luminance_nits: 1_000,
            };

            let mut converter = Converter::new(&gpu, source_size, output_size).expect("converter");

            // Prepare one BGRA8 SDR frame and one FP16 HDR frame.
            let bgra_pixels: Vec<u8> = (0..source_size.width() * source_size.height())
                .flat_map(|i| [(i % 255) as u8, ((i / 1280) % 255) as u8, 180, 255])
                .collect();
            let bgra_tex = gpu
                .texture(source_size, DXGI_FORMAT_B8G8R8A8_UNORM)
                .expect("bgra tex");
            // SAFETY: tightly packed BGRA8 buffer covers every texel.
            unsafe {
                gpu.context.UpdateSubresource(
                    &bgra_tex,
                    0,
                    None,
                    bgra_pixels.as_ptr().cast(),
                    source_size.width() * 4,
                    0,
                );
            }

            let fp16_pixels: Vec<[f32; 4]> = (0..source_size.width() * source_size.height())
                .map(|i| {
                    let x = (i % source_size.width()) as f32 / source_size.width() as f32;
                    let y = (i / source_size.width()) as f32 / source_size.height() as f32;
                    [x * 4.0, y * 2.5, 1.25, 1.0]
                })
                .collect();
            let fp16_tex = upload_fp16(&gpu, source_size, &fp16_pixels);

            // 1. BGRA8 SDR mode: converts BGRA8, skips mismatched FP16.
            converter
                .set_mode(&gpu, DisplayColorMode::Sdr)
                .expect("set SDR");
            assert!(
                converter
                    .convert_frame(&gpu, &fp16_tex, source, DisplayColorMode::Sdr)
                    .expect("skip stale FP16")
                    .is_none()
            );
            let sdr_nv12_a = converter
                .convert_frame(&gpu, &bgra_tex, source, DisplayColorMode::Sdr)
                .expect("convert SDR A")
                .expect("some NV12");

            // 2. Switch same Converter to HDR FP16 mode: skips mismatched BGRA8, converts FP16.
            converter.set_mode(&gpu, hdr_mode).expect("set HDR");
            assert!(
                converter
                    .convert_frame(&gpu, &bgra_tex, source, hdr_mode)
                    .expect("skip stale BGRA8")
                    .is_none()
            );
            let hdr_nv12 = converter
                .convert_frame(&gpu, &fp16_tex, source, hdr_mode)
                .expect("convert HDR")
                .expect("some NV12");

            // 3. Switch same Converter back to SDR BGRA8 mode (drops tonemapper + hdr_vp).
            converter
                .set_mode(&gpu, DisplayColorMode::Sdr)
                .expect("return to SDR");
            let sdr_nv12_b = converter
                .convert_frame(&gpu, &bgra_tex, source, DisplayColorMode::Sdr)
                .expect("convert SDR B")
                .expect("some NV12");

            let frames = [&sdr_nv12_a, &hdr_nv12, &sdr_nv12_b];

            // Encode + decode H.264 round-trip.
            let h264_units = encode_frames(&gpu, VideoCodec::H264, output_size, &frames);
            assert_eq!(h264_units.len(), frames.len());
            let mut decoder = WindowsDecoder::new().expect("WindowsDecoder");
            for (index, unit) in h264_units.iter().enumerate() {
                let decoded = decoder
                    .decode(unit.payload(), index as u64 + 1, true)
                    .expect("decode HDR-converted H.264 frame");
                assert_eq!(decoded.len(), 1);
            }

            // Also verify AV1 encoding if a hardware AV1 encoder exists on this GPU.
            let av1_encoders =
                hardware_encoders_for(subtype(VideoCodec::Av1).expect("av1 subtype"))
                    .expect("enum av1");
            if !av1_encoders.is_empty() {
                let av1_units = encode_frames(&gpu, VideoCodec::Av1, output_size, &frames);
                assert_eq!(av1_units.len(), frames.len());
            }
        }

        fn encode_frames(
            gpu: &Gpu,
            codec: VideoCodec,
            resolution: VideoResolution,
            frames: &[&ID3D11Texture2D],
        ) -> Vec<tungstn_media::EncodedAccessUnit> {
            let (sender, mut receiver) = encoded_frame_channel(4).expect("channel");
            let output = Arc::new(EncoderOutput::new(sender));
            let mut encoder = Encoder::new_mf(
                gpu,
                EncoderConfig {
                    codec,
                    resolution,
                    bitrate_bps: 2_000_000,
                    fps_millihertz: 60_000,
                },
                output,
            )
            .expect("create encoder");

            let mut units = Vec::with_capacity(frames.len());
            for (index, texture) in frames.iter().enumerate() {
                let pts = 1_000_000 + index as u64 * 33_333;
                let deadline = Instant::now() + Duration::from_secs(2);
                while !encoder
                    .encode(texture, pts, index == 0)
                    .expect("encode frame")
                {
                    assert!(Instant::now() < deadline, "encoder admission timed out");
                    std::thread::sleep(Duration::from_millis(1));
                }
                loop {
                    encoder.poll().expect("poll encoder");
                    if let Ok(unit) = receiver.try_recv() {
                        let expected = if index == 0 {
                            EncodedFrameType::Key
                        } else {
                            EncodedFrameType::Delta
                        };
                        assert_eq!(unit.frame_type(), expected);
                        assert_eq!(unit.timestamp().as_micros(), pts);
                        units.push(unit);
                        break;
                    }
                    assert!(Instant::now() < deadline, "encoder output timed out");
                    std::thread::sleep(Duration::from_millis(1));
                }
                encoder.complete().expect("complete frame");
            }
            units
        }

        #[test]
        #[ignore = "requires Windows hardware GPU / Media Foundation hardware codecs; run with -- --ignored --test-threads=1"]
        fn gpu_4k_fp16_to_4k_and_1080p_nv12_throughput() {
            let _runtime = Runtime::new().expect("runtime");
            let gpu = Gpu::new().expect("D3D11 GPU");
            let uhd = VideoResolution::new(3840, 2160).expect("4K");
            let fhd = VideoResolution::new(1920, 1080).expect("1080p");
            let hd = VideoResolution::new(1280, 720).expect("720p");
            let source = sample_display_source();
            let mode = DisplayColorMode::Hdr {
                sdr_white_level_milli: 3_000,
                max_luminance_nits: 1_400,
            };

            // Allocate a 4K FP16 surface once (zero-initialized is valid finite scRGB).
            let fp16_4k = gpu
                .texture(uhd, DXGI_FORMAT_R16G16B16A16_FLOAT)
                .expect("4K FP16");

            for (label, out_size) in [("4K->4K", uhd), ("4K->1080p", fhd), ("4K->720p-4tap", hd)] {
                let mut converter = Converter::new(&gpu, uhd, out_size).expect("converter");
                converter.set_mode(&gpu, mode).expect("set HDR mode");
                // Warm up shader + VP pipeline.
                for _ in 0..2 {
                    let _ = converter
                        .convert_frame(&gpu, &fp16_4k, source, mode)
                        .expect("warmup")
                        .expect("nv12");
                }
                let iterations = 10_u32;
                let started = Instant::now();
                for _ in 0..iterations {
                    let _ = converter
                        .convert_frame(&gpu, &fp16_4k, source, mode)
                        .expect("timed convert")
                        .expect("nv12");
                }
                let avg_ms = started.elapsed().as_secs_f64() * 1_000.0 / f64::from(iterations);
                eprintln!("{label} HDR FP16 -> NV12 avg: {avg_ms:.2} ms/frame");
                assert!(
                    avg_ms < 50.0,
                    "{label} GPU conversion exceeded budget: {avg_ms:.2} ms/frame"
                );
            }
        }
    }
}
