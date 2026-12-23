//! Immutable BGRA NT textures. The producer completes GPU writes before exporting
//! and must retain each allocation until the consumer's GPU release acknowledgment.
#![allow(
    unsafe_code,
    reason = "audited D3D11 shared NT resource creation and completed GPU writes"
)]
use crate::{WindowsVideoError, gpu::Gpu, runtime::Runtime};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use tungstn_media::VideoResolution;
use windows::{
    Win32::Graphics::{
        Direct3D11::*,
        Dxgi::{Common::*, DXGI_SHARED_RESOURCE_READ, DXGI_SHARED_RESOURCE_WRITE, IDXGIResource1},
    },
    core::Interface,
};

pub struct PresentationDevice {
    gpu: Gpu,
    _runtime: Runtime,
}
pub struct SharedBgra {
    pub(crate) texture: ID3D11Texture2D,
    handle: OwnedHandle,
    pub adapter_luid: String,
    pub resolution: VideoResolution,
}
impl SharedBgra {
    pub fn handle(&self) -> u64 {
        self.handle.as_raw_handle() as usize as u64
    }
}
impl SharedBgra {
    pub(crate) fn allocate(
        gpu: &Gpu,
        resolution: VideoResolution,
    ) -> Result<Self, WindowsVideoError> {
        if resolution.width() > 16384
            || resolution.height() > 16384
            || u64::from(resolution.width()) * u64::from(resolution.height()) > 3840 * 2160
        {
            return Err(WindowsVideoError::InvalidConfiguration);
        }
        let description = D3D11_TEXTURE2D_DESC {
            Width: resolution.width(),
            Height: resolution.height(),
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: D3D11_BIND_RENDER_TARGET.0 as u32 | D3D11_BIND_SHADER_RESOURCE.0 as u32,
            MiscFlags: D3D11_RESOURCE_MISC_SHARED_NTHANDLE.0 as u32
                | D3D11_RESOURCE_MISC_SHARED.0 as u32,
            ..Default::default()
        };
        let mut texture = None;
        // SAFETY: bounded allocation with the BGRA NT import contract (no keyed mutex).
        unsafe {
            gpu.device
                .CreateTexture2D(&description, None, Some(&mut texture))?;
        }
        let texture = texture.ok_or(WindowsVideoError::InvalidConfiguration)?;
        let resource: IDXGIResource1 = texture.cast()?;
        // SAFETY: a real, uniquely owned NT handle, kept until the consumer acknowledges release.
        let raw = unsafe {
            resource.CreateSharedHandle(
                None,
                DXGI_SHARED_RESOURCE_READ.0 | DXGI_SHARED_RESOURCE_WRITE.0,
                None,
            )?
        };
        // SAFETY: unique ownership of the successfully created NT handle.
        let handle = unsafe { OwnedHandle::from_raw_handle(raw.0) };
        Ok(Self {
            texture,
            handle,
            adapter_luid: gpu.luid.clone(),
            resolution,
        })
    }
}
impl PresentationDevice {
    pub fn new() -> Result<Self, WindowsVideoError> {
        let runtime = Runtime::new()?;
        Ok(Self {
            gpu: Gpu::new()?,
            _runtime: runtime,
        })
    }
    /// A native GPU color pattern for import/synchronization qualification. No CPU
    /// staging/readback is involved in producing this image.
    pub fn checkerboard(
        &self,
        resolution: VideoResolution,
        rgba: [f32; 4],
        phase: u32,
    ) -> Result<SharedBgra, WindowsVideoError> {
        if u64::from(resolution.width()) * u64::from(resolution.height()) > 3840 * 2160
            || rgba
                .iter()
                .any(|value| !value.is_finite() || !(0.0..=1.0).contains(value))
        {
            return Err(WindowsVideoError::InvalidConfiguration);
        }
        let output = SharedBgra::allocate(&self.gpu, resolution)?;
        let mut target = None;
        // SAFETY: RTV retains this texture until all submitted GPU writes have finished.
        unsafe {
            self.gpu
                .device
                .CreateRenderTargetView(&output.texture, None, Some(&mut target))?;
            let target = target.ok_or(WindowsVideoError::InvalidConfiguration)?;
            self.gpu.context.ClearRenderTargetView(&target, &rgba);
            let rectangles = (0..resolution.height().div_ceil(16))
                .flat_map(|y| {
                    (0..resolution.width().div_ceil(16)).filter_map(move |x| {
                        (x + y + phase).is_multiple_of(2).then_some(
                            windows::Win32::Foundation::RECT {
                                left: (x * 16) as i32,
                                top: (y * 16) as i32,
                                right: ((x + 1) * 16).min(resolution.width()) as i32,
                                bottom: ((y + 1) * 16).min(resolution.height()) as i32,
                            },
                        )
                    })
                })
                .collect::<Vec<_>>();
            let context: ID3D11DeviceContext1 = self.gpu.context.cast()?;
            context.ClearView(&target, &[0.0, 0.0, 0.0, 1.0], Some(&rectangles));
        }
        self.gpu.wait()?;
        Ok(output)
    }
}
