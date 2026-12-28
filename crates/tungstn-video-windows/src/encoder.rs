//! Windows hardware video encoder dispatch (`NvencD3D11Encoder` + asynchronous Media Foundation
//! hardware MFT).
//!
//! Existing AMD/Intel/fallback Media Foundation MFT behavior stays intact inside `MfEncoder`.
//! `TUNGSTN_WINDOWS_ENCODER=auto|nvenc|mf` provides a diagnostic backend override.

/// Diagnostic backend selector controlled by `TUNGSTN_WINDOWS_ENCODER`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum WindowsEncoderPreference {
    /// Prefer native NVIDIA NVENC when available and live-probed healthy, falling back to Media
    /// Foundation MFT.
    Auto,
    /// Require native NVIDIA NVENC (fail instead of falling back to Media Foundation).
    Nvenc,
    /// Force Media Foundation hardware MFT (skip NVENC completely).
    MediaFoundation,
}

/// Reads `TUNGSTN_WINDOWS_ENCODER` (`auto`, `nvenc`, or `mf`).
#[cfg(target_os = "windows")]
pub(crate) fn windows_encoder_preference() -> WindowsEncoderPreference {
    let raw = std::env::var("TUNGSTN_WINDOWS_ENCODER").ok();
    parse_windows_encoder_preference(raw.as_deref())
}

pub(crate) fn parse_windows_encoder_preference(raw: Option<&str>) -> WindowsEncoderPreference {
    let Some(value) = raw.map(str::trim).filter(|text| !text.is_empty()) else {
        return WindowsEncoderPreference::Auto;
    };
    match value.to_ascii_lowercase().as_str() {
        "auto" => WindowsEncoderPreference::Auto,
        "nvenc" => WindowsEncoderPreference::Nvenc,
        "mf" | "mediafoundation" | "media_foundation" => WindowsEncoderPreference::MediaFoundation,
        other => {
            tracing::warn!(
                value = other,
                "unrecognized TUNGSTN_WINDOWS_ENCODER value; defaulting to auto"
            );
            WindowsEncoderPreference::Auto
        }
    }
}

#[cfg(target_os = "windows")]
pub(crate) use imp::{Encoder, hardware_encoders_for, subtype};

#[cfg(target_os = "windows")]
mod imp {
    #![allow(
        unsafe_code,
        reason = "audited Media Foundation COM ownership and buffer boundary"
    )]

    use crate::{WindowsVideoError, bitstream::H264, gpu::Gpu, nvenc::NvencD3D11Encoder};
    use std::{
        cell::{Cell, RefCell},
        collections::HashMap,
        mem::ManuallyDrop,
        sync::{
            Arc,
            atomic::{AtomicBool, AtomicU64, Ordering},
        },
        time::{Duration, Instant},
    };
    use tungstn_media::{
        CodecConfigEpoch, EncodedAccessUnit, EncodedFrameType, MediaTimestamp,
        ScreenShareStageTiming, VideoCodec,
        av1::Av1Samples,
        codec::{EncoderConfig, EncoderOutput, EncoderSession},
    };
    use windows::{
        Win32::{
            Foundation::E_NOTIMPL,
            Graphics::Direct3D11::ID3D11Texture2D,
            Media::MediaFoundation::*,
            System::{Com::CoTaskMemFree, Variant::VARIANT},
        },
        core::{GUID, Interface, PWSTR, Ref, implement},
    };

    /// Thin dispatcher over native D3D11 NVENC and the untouched Media Foundation hardware MFT.
    pub(crate) enum Encoder {
        Nvenc(Box<NvencD3D11Encoder>),
        MediaFoundation(Box<MfEncoder>),
    }

    impl Encoder {
        pub fn new_nvenc(
            gpu: &Gpu,
            config: EncoderConfig,
            output: Arc<EncoderOutput<WindowsVideoError>>,
        ) -> Result<Self, WindowsVideoError> {
            NvencD3D11Encoder::new(gpu, config, output)
                .map(|encoder| Self::Nvenc(Box::new(encoder)))
        }

        pub fn new_mf(
            gpu: &Gpu,
            config: EncoderConfig,
            output: Arc<EncoderOutput<WindowsVideoError>>,
        ) -> Result<Self, WindowsVideoError> {
            MfEncoder::new(gpu, config, output)
                .map(|encoder| Self::MediaFoundation(Box::new(encoder)))
        }

        pub fn can_admit(&self) -> bool {
            match self {
                Self::Nvenc(nvenc) => nvenc.can_admit(),
                Self::MediaFoundation(mf) => mf.can_admit(),
            }
        }

        pub fn poll(&self) -> Result<(), WindowsVideoError> {
            match self {
                Self::Nvenc(nvenc) => nvenc.poll(),
                Self::MediaFoundation(mf) => mf.poll(),
            }
        }

        pub fn as_nvenc(&self) -> Option<&NvencD3D11Encoder> {
            match self {
                Self::Nvenc(nvenc) => Some(nvenc.as_ref()),
                Self::MediaFoundation(_) => None,
            }
        }

        pub fn mark_poisoned(&self) {
            if let Self::Nvenc(nvenc) = self {
                nvenc.mark_poisoned();
            }
        }
    }

    impl EncoderSession for Encoder {
        type Frame = ID3D11Texture2D;
        type Error = WindowsVideoError;

        fn config(&self) -> EncoderConfig {
            match self {
                Self::Nvenc(nvenc) => nvenc.config(),
                Self::MediaFoundation(mf) => mf.config(),
            }
        }

        fn implementation_id(&self) -> &str {
            match self {
                Self::Nvenc(nvenc) => nvenc.implementation_id(),
                Self::MediaFoundation(mf) => mf.implementation_id(),
            }
        }

        fn set_rate(&mut self, bitrate_bps: u64, fps_millihertz: u32) -> Result<(), Self::Error> {
            match self {
                Self::Nvenc(nvenc) => nvenc.set_rate(bitrate_bps, fps_millihertz),
                Self::MediaFoundation(mf) => mf.set_rate(bitrate_bps, fps_millihertz),
            }
        }

        fn encode(
            &mut self,
            frame: &ID3D11Texture2D,
            timestamp_us: u64,
            force_keyframe: bool,
        ) -> Result<bool, Self::Error> {
            match self {
                Self::Nvenc(nvenc) => nvenc.encode(frame, timestamp_us, force_keyframe),
                Self::MediaFoundation(mf) => mf.encode(frame, timestamp_us, force_keyframe),
            }
        }

        fn complete(&self) -> Result<(), Self::Error> {
            match self {
                Self::Nvenc(nvenc) => nvenc.complete(),
                Self::MediaFoundation(mf) => mf.complete(),
            }
        }

        fn timings(&self) -> (ScreenShareStageTiming, ScreenShareStageTiming) {
            match self {
                Self::Nvenc(nvenc) => nvenc.timings(),
                Self::MediaFoundation(mf) => mf.timings(),
            }
        }
    }

    /// Asynchronous hardware Media Foundation MFT encoder. MF owns accepted input samples; output
    /// is bounded by the shared `EncoderOutput` contract. No synchronous/software transforms are
    /// enumerated.
    pub(crate) struct MfEncoder {
        transform: IMFTransform,
        activation: IMFActivate,
        events: IMFMediaEventGenerator,
        controls: ICodecAPI,
        _manager: IMFDXGIDeviceManager,
        config: EncoderConfig,
        configured_fps_millihertz: u32,
        id: String,
        input_credits: Cell<u32>,
        pending: RefCell<HashMap<i64, Instant>>,
        inputs: Arc<AtomicU64>,
        last_output: Cell<Option<i64>>,
        bitstream: RefCell<H264>,
        av1: RefCell<Av1Samples>,
        epoch: Cell<u32>,
        pub output: Arc<EncoderOutput<WindowsVideoError>>,
    }

    pub(crate) fn subtype(codec: VideoCodec) -> Result<GUID, WindowsVideoError> {
        match codec {
            VideoCodec::H264 => Ok(MFVideoFormat_H264),
            VideoCodec::Av1 => Ok(MFVideoFormat_AV1),
            _ => Err(WindowsVideoError::EncoderUnavailable),
        }
    }

    pub(crate) fn hardware_encoders_for(
        subtype: GUID,
    ) -> Result<Vec<IMFActivate>, WindowsVideoError> {
        let output = MFT_REGISTER_TYPE_INFO {
            guidMajorType: MFMediaType_Video,
            guidSubtype: subtype,
        };
        let mut raw = std::ptr::null_mut();
        let mut count = 0;
        // SAFETY: runtime initialized by caller, bounded COM allocation is taken and freed below.
        unsafe {
            MFTEnumEx(
                MFT_CATEGORY_VIDEO_ENCODER,
                MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER,
                None,
                Some(&output),
                &mut raw,
                &mut count,
            )?;
        }
        if raw.is_null() {
            return Ok(Vec::new());
        }
        // SAFETY: MFTEnumEx returned count valid Option<IMFActivate> entries. Take each ref
        // exactly once before freeing the COM array (which itself does not Release entries).
        let result = unsafe { std::slice::from_raw_parts_mut(raw, count as usize) }
            .iter_mut()
            .filter_map(Option::take)
            .collect();
        // SAFETY: allocator specified by MFTEnumEx.
        unsafe {
            CoTaskMemFree(Some(raw.cast()));
        }
        Ok(result)
    }

    impl MfEncoder {
        pub fn new(
            gpu: &Gpu,
            config: EncoderConfig,
            output: Arc<EncoderOutput<WindowsVideoError>>,
        ) -> Result<Self, WindowsVideoError> {
            if !config.is_valid() {
                return Err(WindowsVideoError::InvalidConfiguration);
            }
            let mut failure = WindowsVideoError::EncoderUnavailable;
            for activation in hardware_encoders_for(subtype(config.codec)?)? {
                match Self::open(gpu, config, output.clone(), activation.clone()) {
                    Ok(encoder) => return Ok(encoder),
                    Err(error) => {
                        failure = error;
                        // SAFETY: shutdown the failed instance before trying another hardware MFT.
                        unsafe {
                            let _ = activation.ShutdownObject();
                        }
                    }
                }
            }
            Err(failure)
        }

        fn open(
            gpu: &Gpu,
            config: EncoderConfig,
            output: Arc<EncoderOutput<WindowsVideoError>>,
            activation: IMFActivate,
        ) -> Result<Self, WindowsVideoError> {
            // SAFETY: valid hardware activation; all returned interfaces are owned COM references.
            let transform: IMFTransform = unsafe { activation.ActivateObject()? };
            // SAFETY: attributes belong to transform; unlock asynchronous input/output explicitly.
            unsafe {
                let attributes = transform.GetAttributes()?;
                if attributes.GetUINT32(&MF_TRANSFORM_ASYNC)? != 1
                    || attributes.GetUINT32(&MF_SA_D3D11_AWARE)? != 1
                {
                    return Err(WindowsVideoError::EncoderUnavailable);
                }
                attributes.SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1)?;
                attributes.SetUINT32(&MF_LOW_LATENCY, 1)?;
            }
            let events = transform.cast()?;
            let controls: ICodecAPI = transform.cast()?;
            let (mut token, mut manager) = (0, None);
            // SAFETY: out pointers and owned D3D device, manager lives as long as encoder.
            unsafe {
                MFCreateDXGIDeviceManager(&mut token, &mut manager)?;
            }
            let manager = manager.ok_or(WindowsVideoError::EncoderUnavailable)?;
            // SAFETY: MF is given a COM manager with multithread-protected device.
            unsafe {
                manager.ResetDevice(&gpu.device, token)?;
                transform.ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, manager.as_raw() as usize)?;
                let encoded = media_type(config, subtype(config.codec)?)?;
                encoded.SetUINT32(&MF_MT_AVG_BITRATE, config.bitrate_bps as u32)?;
                encoded.SetUINT32(
                    &MF_MT_MPEG2_PROFILE,
                    if config.codec == VideoCodec::H264 {
                        eAVEncH264VProfile_ConstrainedBase.0 as u32
                    } else {
                        eAVEncAV1VProfile_Main_420_8.0 as u32
                    },
                )?;
                transform.SetOutputType(0, &encoded, 0)?;
                // Configure controls after the output type and before the input type. The AMD MFT
                // resets CBR during SetOutputType and resets its internal cadence when these
                // controls follow SetInputType, despite reporting the requested media-type FPS in
                // both cases.
                set(
                    &controls,
                    &CODECAPI_AVEncCommonRateControlMode,
                    VARIANT::from(eAVEncCommonRateControlMode_CBR.0 as u32),
                )?;
                set(&controls, &CODECAPI_AVLowLatencyMode, VARIANT::from(true))?;
                set(
                    &controls,
                    &CODECAPI_AVEncMPVDefaultBPictureCount,
                    VARIANT::from(0_u32),
                )?;
                set(
                    &controls,
                    &CODECAPI_AVEncCommonMeanBitRate,
                    VARIANT::from(config.bitrate_bps as u32),
                )?;
                set(
                    &controls,
                    &CODECAPI_AVEncCommonBufferSize,
                    VARIANT::from((config.bitrate_bps / 80).max(1) as u32),
                )?;

                transform.SetInputType(0, &media_type(config, MFVideoFormat_NV12)?, 0)?;
                if transform.GetOutputStreamInfo(0)?.dwFlags
                    & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32
                    == 0
                {
                    return Err(WindowsVideoError::EncoderUnavailable);
                }
                transform.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)?;
                transform.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0)?;
            }
            let mut name = PWSTR::null();
            let mut length = 0;
            // SAFETY: MF allocates a string; bounded copy followed by matching free.
            let id = unsafe {
                activation.GetAllocatedString(
                    &MFT_FRIENDLY_NAME_Attribute,
                    &mut name,
                    &mut length,
                )?;
                let friendly = String::from_utf16_lossy(std::slice::from_raw_parts(
                    name.0,
                    length.min(180) as usize,
                ));
                CoTaskMemFree(Some(name.0.cast()));
                let codec = if config.codec == VideoCodec::H264 {
                    "h264"
                } else {
                    "av1"
                };
                format!("mf-{codec}:{}:{friendly}", gpu.luid)
            };
            Ok(Self {
                transform,
                activation,
                events,
                controls,
                _manager: manager,
                config,
                configured_fps_millihertz: config.fps_millihertz,
                id,
                input_credits: Cell::new(0),
                pending: RefCell::default(),
                inputs: Arc::default(),
                last_output: Cell::new(None),
                bitstream: RefCell::default(),
                av1: RefCell::default(),
                epoch: Cell::new(0),
                output,
            })
        }

        pub fn can_admit(&self) -> bool {
            self.inputs.load(Ordering::Acquire) < 3 && self.output.can_admit()
        }

        pub fn poll(&self) -> Result<(), WindowsVideoError> {
            if self
                .pending
                .borrow()
                .values()
                .any(|since| since.elapsed() > Duration::from_secs(2))
            {
                return Err(WindowsVideoError::Timeout);
            }
            // Bound per-turn work so cancellation and controls remain responsive under event load.
            for _ in 0..16 {
                // SAFETY: nonblocking event read on owned asynchronous transform.
                let event = match unsafe { self.events.GetEvent(MF_EVENT_FLAG_NO_WAIT) } {
                    Ok(event) => event,
                    Err(error) if error.code() == MF_E_NO_EVENTS_AVAILABLE => return Ok(()),
                    Err(error) => return Err(error.into()),
                };
                // SAFETY: owned event, including its embedded asynchronous error status.
                let kind = unsafe {
                    event.GetStatus()?.ok()?;
                    event.GetType()?
                };
                if kind == METransformNeedInput.0 as u32 {
                    self.input_credits
                        .set((self.input_credits.get() + 1).min(3));
                } else if kind == METransformHaveOutput.0 as u32 {
                    self.receive()?;
                }
            }
            Ok(())
        }

        fn receive(&self) -> Result<(), WindowsVideoError> {
            let mut record = MFT_OUTPUT_DATA_BUFFER::default();
            let mut status = 0;
            // SAFETY: hardware transform provides the sample; output COM references are taken even
            // on failure. They cannot be left inside ManuallyDrop fields.
            let result = unsafe {
                self.transform
                    .ProcessOutput(0, std::slice::from_mut(&mut record), &mut status)
            };
            // SAFETY: fields initialized to None and assigned only by ProcessOutput; take once.
            let sample = unsafe { ManuallyDrop::take(&mut record.pSample) };
            // SAFETY: matching ownership for the output event collection.
            unsafe {
                ManuallyDrop::drop(&mut record.pEvents);
            }
            result?;
            let sample = sample.ok_or(WindowsVideoError::EncoderUnavailable)?;
            // SAFETY: valid encoded sample. MF timestamps are 100 ns, not microseconds.
            let timestamp = unsafe { sample.GetSampleTime()? };
            if self.pending.borrow_mut().remove(&timestamp).is_none()
                || self.last_output.get().is_some_and(|last| timestamp <= last)
            {
                return Err(WindowsVideoError::Platform(
                    "encoder reordered or changed timestamps".into(),
                ));
            }
            self.output.stats.pending.fetch_sub(1, Ordering::AcqRel);
            self.last_output.set(Some(timestamp));
            let bytes = sample_bytes(&sample)?;
            let (bytes, kind) = if self.config.codec == VideoCodec::H264 {
                let mut bitstream = self.bitstream.borrow_mut();
                let normalized = bitstream.normalize(&bytes)?;
                self.epoch.set(bitstream.configuration_epoch());
                normalized
            } else {
                // SAFETY: the sample attribute is only a hint; the shared AV1 parser verifies the
                // actual sequence, displayed frame type, dimensions and single-layer contract.
                let keyframe =
                    unsafe { sample.GetUINT32(&MFSampleExtension_CleanPoint).unwrap_or(0) != 0 };
                let (bytes, changed) = self
                    .av1
                    .borrow_mut()
                    .access_unit(&bytes, None, keyframe, self.config.resolution)
                    .map_err(|error| WindowsVideoError::Platform(error.to_string()))?;
                if changed {
                    self.epoch.set(
                        self.epoch
                            .get()
                            .checked_add(1)
                            .ok_or(WindowsVideoError::InvalidConfiguration)?,
                    );
                }
                (
                    bytes,
                    if keyframe {
                        EncodedFrameType::Key
                    } else {
                        EncodedFrameType::Delta
                    },
                )
            };
            if bytes.len() > 8 * 1024 * 1024 {
                return Err(WindowsVideoError::InvalidConfiguration);
            }
            let unit = EncodedAccessUnit::new(
                self.config.codec,
                bytes,
                MediaTimestamp::from_micros(timestamp as u64 / 10),
                kind,
                self.config.resolution,
                CodecConfigEpoch::new(self.epoch.get()),
            )
            .map_err(|_| WindowsVideoError::InvalidConfiguration)?;
            self.output.deliver(unit);
            Ok(())
        }
    }

    impl EncoderSession for MfEncoder {
        type Frame = ID3D11Texture2D;
        type Error = WindowsVideoError;

        fn config(&self) -> EncoderConfig {
            self.config
        }

        fn implementation_id(&self) -> &str {
            &self.id
        }

        fn set_rate(&mut self, bitrate_bps: u64, fps_millihertz: u32) -> Result<(), Self::Error> {
            if !EncoderConfig::valid_rate(bitrate_bps, fps_millihertz) {
                return Err(WindowsVideoError::InvalidConfiguration);
            }
            // MFT cadence stays negotiated to avoid a stream reset. Scale its per-frame bit
            // budget when source admission changes FPS, retaining the requested bits/second.
            let native_bitrate = bitrate_bps
                .checked_mul(u64::from(self.configured_fps_millihertz))
                .map(|bits| bits / u64::from(fps_millihertz))
                .and_then(|bits| u32::try_from(bits).ok())
                .filter(|&bits| bits > 0)
                .ok_or(WindowsVideoError::InvalidConfiguration)?;
            set(
                &self.controls,
                &CODECAPI_AVEncCommonMeanBitRate,
                VARIANT::from(native_bitrate),
            )?;
            set(
                &self.controls,
                &CODECAPI_AVEncCommonBufferSize,
                VARIANT::from((native_bitrate / 80).max(1)),
            )?;
            // Cadence belongs to source admission and per-sample timestamps/durations.
            // AVEncVideoOutputFrameRate requests internal frame-rate conversion and is
            // not part of the hardware H.264 MFT contract (AMD returns E_NOTIMPL).
            // Keep the negotiated maximum cadence; never ask the codec to duplicate/drop
            // frames. Dynamic bitrate still goes through the required hardware control.
            self.config.bitrate_bps = bitrate_bps;
            self.config.fps_millihertz = fps_millihertz;
            Ok(())
        }

        fn encode(
            &mut self,
            frame: &ID3D11Texture2D,
            timestamp_us: u64,
            force_keyframe: bool,
        ) -> Result<bool, Self::Error> {
            self.poll()?;
            if self.input_credits.get() == 0 || !self.can_admit() {
                return Ok(false);
            }
            let timestamp = timestamp_us
                .checked_mul(10)
                .and_then(|v| i64::try_from(v).ok())
                .ok_or(WindowsVideoError::InvalidConfiguration)?;
            if self.pending.borrow().contains_key(&timestamp) {
                return Err(WindowsVideoError::InvalidConfiguration);
            }
            if force_keyframe {
                set(
                    &self.controls,
                    &CODECAPI_AVEncVideoForceKeyFrame,
                    VARIANT::from(1_u32),
                )?;
            }
            // SAFETY: sample buffer retains the native texture. Every frame uses its own allocation;
            // neither a timeout nor output backpressure recycles it while the MFT retains a sample.
            unsafe {
                let buffer = MFCreateDXGISurfaceBuffer(&ID3D11Texture2D::IID, frame, 0, false)?;
                let tracked = MFCreateTrackedSample()?;
                let sample: IMFSample = tracked.cast()?;
                self.inputs.fetch_add(1, Ordering::AcqRel);
                let released: IMFAsyncCallback = InputReleased {
                    slots: self.inputs.clone(),
                    released: AtomicBool::new(false),
                }
                .into();
                tracked.SetAllocator(&released, None)?;
                sample.AddBuffer(&buffer)?;
                sample.SetSampleTime(timestamp)?;
                sample.SetSampleDuration(
                    10_000_000_000_i64 / i64::from(self.config.fps_millihertz),
                )?;
                self.transform.ProcessInput(0, &sample, 0)?;
            }
            self.pending.borrow_mut().insert(timestamp, Instant::now());
            self.input_credits.set(self.input_credits.get() - 1);
            self.output.stats.pending.fetch_add(1, Ordering::AcqRel);
            self.output.stats.submitted.fetch_add(1, Ordering::Relaxed);
            Ok(true)
        }

        fn complete(&self) -> Result<(), Self::Error> {
            // A completion barrier is nonterminal. The low-latency probe requires output
            // without EOS/drain; keep the session reusable for subsequent rate/key requests.
            let deadline = Instant::now() + Duration::from_secs(2);
            while !self.pending.borrow().is_empty() {
                self.poll()?;
                if Instant::now() >= deadline {
                    return Err(WindowsVideoError::Timeout);
                }
                std::thread::sleep(Duration::from_millis(1));
            }
            Ok(())
        }

        fn timings(&self) -> (ScreenShareStageTiming, ScreenShareStageTiming) {
            Default::default()
        }
    }

    // The input budget follows actual sample release, independently of output arrival.
    // A broken MFT retaining samples cannot make the worker allocate unbounded textures.
    #[implement(IMFAsyncCallback)]
    struct InputReleased {
        slots: Arc<AtomicU64>,
        released: AtomicBool,
    }

    impl InputReleased {
        fn release(&self) {
            if !self.released.swap(true, Ordering::AcqRel) {
                self.slots.fetch_sub(1, Ordering::AcqRel);
            }
        }
    }

    impl Drop for InputReleased {
        fn drop(&mut self) {
            self.release();
        }
    }

    impl IMFAsyncCallback_Impl for InputReleased_Impl {
        fn GetParameters(&self, _: *mut u32, _: *mut u32) -> windows::core::Result<()> {
            Err(E_NOTIMPL.into())
        }
        fn Invoke(&self, _: Ref<'_, IMFAsyncResult>) -> windows::core::Result<()> {
            self.release();
            Ok(())
        }
    }

    impl Drop for MfEncoder {
        fn drop(&mut self) {
            // SAFETY: explicitly shuts down the asynchronous MFT before releasing the device.
            unsafe {
                let _ = self.activation.ShutdownObject();
            }
        }
    }

    fn set(api: &ICodecAPI, property: &GUID, value: VARIANT) -> Result<(), WindowsVideoError> {
        // SAFETY: VARIANT owns its payload and remains live across synchronous property access.
        unsafe {
            // Preserve S_FALSE: the generated Result<()> wrapper also treats "read-only" as
            // success. Only S_OK proves support and an accepted write for required controls.
            let support = (Interface::vtable(api).IsSupported)(api.as_raw(), property);
            if support.0 != 0 {
                return Err(WindowsVideoError::Platform(format!(
                    "unsupported encoder property {property:?}: {support:?}"
                )));
            }
            let result = (Interface::vtable(api).SetValue)(
                api.as_raw(),
                property,
                (&value as *const VARIANT).cast(),
            );
            if result.0 != 0 {
                return Err(WindowsVideoError::Platform(format!(
                    "encoder property {property:?}: {result:?}"
                )));
            }
        }
        Ok(())
    }

    fn media_type(config: EncoderConfig, subtype: GUID) -> Result<IMFMediaType, WindowsVideoError> {
        // SAFETY: attributes are exact MF integer/rational layouts and owned by the new type.
        unsafe {
            let media = MFCreateMediaType()?;
            media.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
            media.SetGUID(&MF_MT_SUBTYPE, &subtype)?;
            media.SetUINT64(
                &MF_MT_FRAME_SIZE,
                (u64::from(config.resolution.width()) << 32)
                    | u64::from(config.resolution.height()),
            )?;
            media.SetUINT64(&MF_MT_FRAME_RATE, {
                let requested = config.fps_millihertz;
                let (mut numerator, mut denominator) = (requested, 1000);
                while denominator != 0 {
                    (numerator, denominator) = (denominator, numerator % denominator);
                }
                (u64::from(requested / numerator) << 32) | u64::from(1000 / numerator)
            })?;
            media.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, (1_u64 << 32) | 1)?;
            media.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
            media.SetUINT32(&MF_MT_VIDEO_PRIMARIES, 2)?; // MFVideoPrimaries_BT709
            media.SetUINT32(&MF_MT_YUV_MATRIX, 1)?; // MFVideoTransferMatrix_BT709
            media.SetUINT32(&MF_MT_VIDEO_NOMINAL_RANGE, 2)?; // MFNominalRange_16_235
            Ok(media)
        }
    }

    fn sample_bytes(sample: &IMFSample) -> Result<Vec<u8>, WindowsVideoError> {
        // SAFETY: owned contiguous buffer, bounded length before allocation, unlock before return.
        unsafe {
            let buffer = sample.ConvertToContiguousBuffer()?;
            let mut pointer = std::ptr::null_mut();
            let mut length = 0;
            buffer.Lock(&mut pointer, None, Some(&mut length))?;
            let result = if pointer.is_null() || length == 0 || length > 8 * 1024 * 1024 {
                Err(WindowsVideoError::InvalidConfiguration)
            } else {
                Ok(std::slice::from_raw_parts(pointer, length as usize).to_vec())
            };
            buffer.Unlock()?;
            result
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_encoder_preference_parses_auto_nvenc_and_mf() {
        assert_eq!(
            parse_windows_encoder_preference(None),
            WindowsEncoderPreference::Auto
        );
        assert_eq!(
            parse_windows_encoder_preference(Some("")),
            WindowsEncoderPreference::Auto
        );
        assert_eq!(
            parse_windows_encoder_preference(Some("AUTO")),
            WindowsEncoderPreference::Auto
        );
        assert_eq!(
            parse_windows_encoder_preference(Some("nvenc")),
            WindowsEncoderPreference::Nvenc
        );
        assert_eq!(
            parse_windows_encoder_preference(Some("  NVENC  ")),
            WindowsEncoderPreference::Nvenc
        );
        assert_eq!(
            parse_windows_encoder_preference(Some("mf")),
            WindowsEncoderPreference::MediaFoundation
        );
        assert_eq!(
            parse_windows_encoder_preference(Some("MediaFoundation")),
            WindowsEncoderPreference::MediaFoundation
        );
        assert_eq!(
            parse_windows_encoder_preference(Some("unknown")),
            WindowsEncoderPreference::Auto
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn encoder_enum_and_mf_encoder_stay_compact() {
        assert!(std::mem::size_of::<imp::Encoder>() <= 32);
        assert!(std::mem::size_of::<imp::MfEncoder>() <= 512);
    }
}
