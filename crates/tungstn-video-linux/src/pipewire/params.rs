use std::{io::Cursor, mem::size_of};

use libspa as spa;
use spa::{
    buffer::DataType,
    param::{
        ParamType,
        format::{FormatProperties, MediaSubtype, MediaType},
        format_utils,
        video::{VideoFlags, VideoInfoRaw},
    },
    pod::{ChoiceValue, Object, Pod, Property, PropertyFlags, Value, serialize::PodSerializer},
    utils::{Choice, ChoiceEnum, ChoiceFlags, Fraction, Id, Rectangle, SpaTypes},
};

use super::{
    DmaBufModifierReport, MIN_CAPTURE_DIMENSION, PipeWireCaptureError, PipeWireCaptureOptions,
    RawPixelFormat,
};

const MAX_DAMAGE_REGIONS: usize = 64;
const MAX_HARDWARE_SOURCE_SAMPLING_FPS: u32 = 120;

#[derive(Clone, Copy, Debug)]
pub(super) struct NegotiatedFormat {
    pub(super) format: RawPixelFormat,
    pub(super) width: u32,
    pub(super) height: u32,
    pub(super) framerate: (u32, u32),
    pub(super) max_framerate: (u32, u32),
    pub(super) modifier: Option<u64>,
    pub(super) plane_count: u32,
}

#[derive(Clone, Copy)]
pub(super) enum FormatNegotiation {
    ModifierFixationPending(NegotiatedFormat),
    Finalized(NegotiatedFormat),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum FormatMemoryPolicy {
    SharedMemoryOnly,
    DmaBufOnly,
    DmaBufPreferredWithShmFallback,
}

pub(super) fn parse_negotiated_format(
    param: &Pod,
    options: PipeWireCaptureOptions,
) -> Result<FormatNegotiation, PipeWireCaptureError> {
    let (media_type, media_subtype) = format_utils::parse_format(param)
        .map_err(|error| PipeWireCaptureError::operation("format parsing", error))?;
    if media_type != MediaType::Video || media_subtype != MediaSubtype::Raw {
        return Err(PipeWireCaptureError::detail(
            "format negotiation",
            "portal offered a non-raw-video stream",
        ));
    }

    let mut info = VideoInfoRaw::default();
    info.parse(param)
        .map_err(|error| PipeWireCaptureError::operation("raw-video format parsing", error))?;
    let spa_format = info.format();
    let format = RawPixelFormat::from_spa(spa_format).ok_or(
        PipeWireCaptureError::UnsupportedRawFormat(spa_format.as_raw()),
    )?;
    let size = info.size();
    if size.width == 0 || size.height == 0 {
        return Err(PipeWireCaptureError::InvalidNegotiatedDimensions {
            width: size.width,
            height: size.height,
        });
    }
    if size.width > options.max_width() || size.height > options.max_height() {
        return Err(PipeWireCaptureError::NegotiatedFrameTooLarge);
    }
    let framerate = info.framerate();
    let max_framerate = info.max_framerate();
    let flags = info.flags();
    let modifier = flags
        .contains(VideoFlags::MODIFIER)
        .then(|| info.modifier());
    let format = NegotiatedFormat {
        format,
        width: size.width,
        height: size.height,
        framerate: (framerate.num, framerate.denom),
        max_framerate: (max_framerate.num, max_framerate.denom),
        modifier,
        // DMA-BUF plane count is resolved against the GBM modifier inventory before buffers are
        // requested. Shared-memory formats always retain their single data block.
        plane_count: 1,
    };
    Ok(classify_format_negotiation(flags, format))
}

fn classify_format_negotiation(flags: VideoFlags, format: NegotiatedFormat) -> FormatNegotiation {
    if flags.contains(VideoFlags::MODIFIER_FIXATION_REQUIRED) {
        FormatNegotiation::ModifierFixationPending(format)
    } else {
        FormatNegotiation::Finalized(format)
    }
}

pub(super) fn enum_formats(
    options: PipeWireCaptureOptions,
    portal_size: Option<(u32, u32)>,
    dma_buf: Option<&DmaBufModifierReport>,
    memory_policy: FormatMemoryPolicy,
) -> Result<Vec<Vec<u8>>, PipeWireCaptureError> {
    let default_size = resolved_default_size(options, portal_size);
    let include_dma_buf = matches!(
        memory_policy,
        FormatMemoryPolicy::DmaBufOnly | FormatMemoryPolicy::DmaBufPreferredWithShmFallback
    );
    let include_shm = matches!(
        memory_policy,
        FormatMemoryPolicy::SharedMemoryOnly | FormatMemoryPolicy::DmaBufPreferredWithShmFallback
    );
    let hardware_format_count = if include_dma_buf {
        dma_buf.map_or(0, |report| report.formats().len())
    } else {
        0
    };
    let shared_memory_format_count = if include_shm {
        RawPixelFormat::ALL.len()
    } else {
        0
    };
    let mut serialized = Vec::with_capacity(hardware_format_count + shared_memory_format_count);
    if include_dma_buf && let Some(report) = dma_buf {
        for format in report.formats() {
            let pod_modifiers: Vec<i64> = format
                .modifiers()
                .iter()
                .filter(|modifier| {
                    memory_policy == FormatMemoryPolicy::DmaBufOnly
                        || modifier.value() != super::DRM_FORMAT_MOD_INVALID
                })
                .map(|modifier| drm_modifier_pod_value(modifier.value()))
                .collect();
            if pod_modifiers.is_empty() {
                continue;
            }
            serialized.push(serialize_format(
                options,
                default_size,
                format.format(),
                Some(&pod_modifiers),
            )?);
        }
    }
    if include_shm {
        for format in RawPixelFormat::ALL {
            serialized.push(serialize_format(options, default_size, format, None)?);
        }
    }
    if serialized.is_empty() {
        return Err(PipeWireCaptureError::detail(
            "format enumeration",
            "capture memory policy has no supported PipeWire formats",
        ));
    }
    Ok(serialized)
}

/// Build `EnumFormat` pods using explicit `(RawPixelFormat, modifiers)` pairs discovered outside
/// EGL/GBM (e.g., Vulkan `VK_EXT_image_drm_format_modifier`), filtering out
/// [`super::DRM_FORMAT_MOD_INVALID`].
pub(super) fn enum_formats_with_explicit_modifiers(
    options: PipeWireCaptureOptions,
    portal_size: Option<(u32, u32)>,
    explicit_formats: &[(RawPixelFormat, Vec<u64>)],
    memory_policy: FormatMemoryPolicy,
) -> Result<Vec<Vec<u8>>, PipeWireCaptureError> {
    let default_size = resolved_default_size(options, portal_size);
    let include_dma_buf = matches!(
        memory_policy,
        FormatMemoryPolicy::DmaBufOnly | FormatMemoryPolicy::DmaBufPreferredWithShmFallback
    );
    let include_shm = matches!(
        memory_policy,
        FormatMemoryPolicy::SharedMemoryOnly | FormatMemoryPolicy::DmaBufPreferredWithShmFallback
    );
    let mut serialized = Vec::with_capacity(
        if include_dma_buf {
            explicit_formats.len()
        } else {
            0
        } + if include_shm {
            RawPixelFormat::ALL.len()
        } else {
            0
        },
    );
    if include_dma_buf {
        for (format, modifiers) in explicit_formats {
            let pod_modifiers: Vec<i64> = modifiers
                .iter()
                .copied()
                .filter(|&modifier| modifier != super::DRM_FORMAT_MOD_INVALID)
                .map(drm_modifier_pod_value)
                .collect();
            if pod_modifiers.is_empty() {
                continue;
            }
            serialized.push(serialize_format(
                options,
                default_size,
                *format,
                Some(&pod_modifiers),
            )?);
        }
    }
    if include_shm {
        for format in RawPixelFormat::ALL {
            serialized.push(serialize_format(options, default_size, format, None)?);
        }
    }
    if serialized.is_empty() {
        return Err(PipeWireCaptureError::detail(
            "format enumeration",
            "capture memory policy has no supported PipeWire formats",
        ));
    }
    Ok(serialized)
}

/// Build SHM-only `EnumFormat` pods for live `stream.update_params` renegotiation (zero portal
/// re-prompt) when cross-GPU DMA-BUF import is rejected at runtime.
pub(super) fn enum_shared_memory_formats(
    options: PipeWireCaptureOptions,
    portal_size: Option<(u32, u32)>,
) -> Result<Vec<Vec<u8>>, PipeWireCaptureError> {
    enum_formats(
        options,
        portal_size,
        None,
        FormatMemoryPolicy::SharedMemoryOnly,
    )
}

fn resolved_default_size(
    options: PipeWireCaptureOptions,
    portal_size: Option<(u32, u32)>,
) -> (u32, u32) {
    portal_size
        .filter(|(width, height)| *width <= options.max_width() && *height <= options.max_height())
        .unwrap_or((
            options.max_width().min(1_920),
            options.max_height().min(1_080),
        ))
}

fn serialize_format(
    options: PipeWireCaptureOptions,
    default_size: (u32, u32),
    format: RawPixelFormat,
    modifiers: Option<&[i64]>,
) -> Result<Vec<u8>, PipeWireCaptureError> {
    let source_max_fps = if modifiers.is_some() {
        hardware_source_sampling_fps(options.max_fps())
    } else {
        options.max_fps()
    };
    let mut properties = vec![
        spa::pod::property!(FormatProperties::MediaType, Id, MediaType::Video),
        spa::pod::property!(FormatProperties::MediaSubtype, Id, MediaSubtype::Raw),
        spa::pod::property!(FormatProperties::VideoFormat, Id, format.to_spa()),
        spa::pod::property!(
            FormatProperties::VideoSize,
            Choice,
            Range,
            Rectangle,
            Rectangle {
                width: default_size.0,
                height: default_size.1,
            },
            Rectangle {
                width: MIN_CAPTURE_DIMENSION,
                height: MIN_CAPTURE_DIMENSION,
            },
            Rectangle {
                width: options.max_width(),
                height: options.max_height(),
            }
        ),
        spa::pod::property!(
            FormatProperties::VideoFramerate,
            Choice,
            Range,
            Fraction,
            Fraction {
                num: options.max_fps(),
                denom: 1,
            },
            Fraction { num: 0, denom: 1 },
            Fraction {
                num: options.max_fps(),
                denom: 1,
            }
        ),
        // DMA-BUF capture deliberately samples at up to twice the encoder cadence. A bounded
        // oversample gives timestamp-phase selection enough source frames to turn a variable-rate
        // portal stream into evenly sampled output without increasing conversion or encode work.
        // Shared-memory capture stays at the requested output rate to avoid extra CPU copies.
        // Advertise this ceiling as a range so producers with a lower maximum (such as 60 Hz
        // monitors or per-window portal streams) negotiate cleanly instead of failing format
        // intersection against a fixed scalar.
        spa::pod::property!(
            FormatProperties::VideoMaxFramerate,
            Choice,
            Range,
            Fraction,
            Fraction {
                num: source_max_fps,
                denom: 1,
            },
            Fraction { num: 0, denom: 1 },
            Fraction {
                num: source_max_fps,
                denom: 1,
            }
        ),
    ];
    if let Some(modifiers) = modifiers {
        let Some(default) = modifiers.first().copied() else {
            return Err(PipeWireCaptureError::detail(
                "enum-format serialization",
                "DMA-BUF format has no modifiers",
            ));
        };
        let mut modifier = Property::new(
            FormatProperties::VideoModifier.as_raw(),
            Value::Choice(ChoiceValue::Long(Choice(
                ChoiceFlags::empty(),
                ChoiceEnum::Enum {
                    default,
                    alternatives: modifiers.to_vec(),
                },
            ))),
        );
        modifier.flags = PropertyFlags::MANDATORY | PropertyFlags::DONT_FIXATE;
        properties.push(modifier);
    }
    serialize_value(
        Value::Object(Object {
            type_: SpaTypes::ObjectParamFormat.as_raw(),
            id: ParamType::EnumFormat.as_raw(),
            properties,
        }),
        "enum-format serialization",
    )
}

fn hardware_source_sampling_fps(output_fps: u32) -> u32 {
    output_fps
        .saturating_mul(2)
        .min(MAX_HARDWARE_SOURCE_SAMPLING_FPS.max(output_fps))
}

const fn drm_modifier_pod_value(modifier: u64) -> i64 {
    i64::from_ne_bytes(modifier.to_ne_bytes())
}

pub(super) fn buffer_parameters(
    format: NegotiatedFormat,
) -> Result<Vec<Vec<u8>>, PipeWireCaptureError> {
    let buffers = Object {
        type_: SpaTypes::ObjectParamBuffers.as_raw(),
        id: ParamType::Buffers.as_raw(),
        properties: buffer_properties(format)?,
    };

    let metadata = [
        (
            spa::sys::SPA_META_Header,
            size_of::<spa::sys::spa_meta_header>(),
        ),
        (
            spa::sys::SPA_META_VideoCrop,
            size_of::<spa::sys::spa_meta_region>(),
        ),
        (
            spa::sys::SPA_META_VideoDamage,
            size_of::<spa::sys::spa_meta_region>() * MAX_DAMAGE_REGIONS,
        ),
        (
            spa::sys::SPA_META_VideoTransform,
            size_of::<spa::sys::spa_meta_videotransform>(),
        ),
    ];
    let mut parameters = Vec::with_capacity(metadata.len() + 1);
    parameters.push(serialize_value(
        Value::Object(buffers),
        "buffer-parameter serialization",
    )?);
    for (metadata_type, metadata_size) in metadata {
        let metadata_size = i32::try_from(metadata_size)
            .map_err(|_| PipeWireCaptureError::NegotiatedFrameTooLarge)?;
        let object = Object {
            type_: SpaTypes::ObjectParamMeta.as_raw(),
            id: ParamType::Meta.as_raw(),
            properties: vec![
                Property::new(spa::sys::SPA_PARAM_META_type, Value::Id(Id(metadata_type))),
                Property::new(spa::sys::SPA_PARAM_META_size, Value::Int(metadata_size)),
            ],
        };
        parameters.push(serialize_value(
            Value::Object(object),
            "metadata-parameter serialization",
        )?);
    }
    Ok(parameters)
}

fn buffer_properties(format: NegotiatedFormat) -> Result<Vec<Property>, PipeWireCaptureError> {
    let data_types = if format.modifier.is_some() {
        1_i32 << DataType::DmaBuf.as_raw()
    } else {
        (1_i32 << DataType::MemPtr.as_raw()) | (1_i32 << DataType::MemFd.as_raw())
    };
    let data_type = Property::new(
        spa::sys::SPA_PARAM_BUFFERS_dataType,
        Value::Choice(ChoiceValue::Int(Choice(
            ChoiceFlags::empty(),
            ChoiceEnum::Flags {
                default: data_types,
                flags: vec![data_types],
            },
        ))),
    );

    if format.modifier.is_some() {
        // A DRM modifier owns the physical DMA-BUF layout. In particular, tiled/compressed
        // allocations are not tightly packed `width * bytes_per_pixel` images and their block
        // layout is producer-specific. Constrain only the memory type so PipeWire's producer can
        // publish the actual stride, allocation size, and blocks without intersecting them with a
        // false linear-layout contract. The negotiated modifier plus DmaBuf-only data type still
        // makes this a hardware-only path.
        return Ok(vec![data_type]);
    }

    let stride = format
        .width
        .checked_mul(format.format.bytes_per_pixel())
        .ok_or(PipeWireCaptureError::NegotiatedFrameTooLarge)?;
    let frame_size = stride
        .checked_mul(format.height)
        .ok_or(PipeWireCaptureError::NegotiatedFrameTooLarge)?;
    let stride =
        i32::try_from(stride).map_err(|_| PipeWireCaptureError::NegotiatedFrameTooLarge)?;
    let frame_size =
        i32::try_from(frame_size).map_err(|_| PipeWireCaptureError::NegotiatedFrameTooLarge)?;
    let plane_count = i32::try_from(format.plane_count)
        .ok()
        .filter(|count| *count > 0)
        .ok_or_else(|| {
            PipeWireCaptureError::detail(
                "buffer parameter construction",
                format!("invalid shared-memory plane count {}", format.plane_count),
            )
        })?;

    Ok(vec![
        Property::new(
            spa::sys::SPA_PARAM_BUFFERS_buffers,
            Value::Choice(ChoiceValue::Int(Choice(
                ChoiceFlags::empty(),
                ChoiceEnum::Range {
                    default: 8,
                    min: 2,
                    max: 16,
                },
            ))),
        ),
        Property::new(spa::sys::SPA_PARAM_BUFFERS_blocks, Value::Int(plane_count)),
        Property::new(spa::sys::SPA_PARAM_BUFFERS_size, Value::Int(frame_size)),
        Property::new(spa::sys::SPA_PARAM_BUFFERS_stride, Value::Int(stride)),
        data_type,
    ])
}

fn serialize_value(value: Value, operation: &'static str) -> Result<Vec<u8>, PipeWireCaptureError> {
    PodSerializer::serialize(Cursor::new(Vec::new()), &value)
        .map(|success| success.0.into_inner())
        .map_err(|error| PipeWireCaptureError::operation(operation, error))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_memory_format_caps_do_not_oversample() {
        let options = PipeWireCaptureOptions::new(3_840, 2_160, 60, 3).expect("valid options");
        let bytes = serialize_format(options, (3_840, 2_160), RawPixelFormat::Bgra, None)
            .expect("format should serialize");
        let (_, Value::Object(format)) =
            spa::pod::deserialize::PodDeserializer::deserialize_from::<Value>(&bytes)
                .expect("format should deserialize")
        else {
            panic!("serialized format should be an object");
        };
        let max_framerate = format
            .properties
            .iter()
            .find(|property| property.key == FormatProperties::VideoMaxFramerate.as_raw())
            .expect("max framerate property should be present");

        assert_eq!(
            max_framerate.value,
            Value::Choice(ChoiceValue::Fraction(Choice(
                ChoiceFlags::empty(),
                ChoiceEnum::Range {
                    default: Fraction { num: 60, denom: 1 },
                    min: Fraction { num: 0, denom: 1 },
                    max: Fraction { num: 60, denom: 1 },
                },
            )))
        );
    }

    #[test]
    fn dma_buf_format_caps_request_bounded_source_oversampling() {
        let options = PipeWireCaptureOptions::new(3_840, 2_160, 60, 3).expect("valid options");
        let bytes = serialize_format(options, (3_840, 2_160), RawPixelFormat::Bgra, Some(&[0]))
            .expect("format should serialize");
        let (_, Value::Object(format)) =
            spa::pod::deserialize::PodDeserializer::deserialize_from::<Value>(&bytes)
                .expect("format should deserialize")
        else {
            panic!("serialized format should be an object");
        };
        let max_framerate = format
            .properties
            .iter()
            .find(|property| property.key == FormatProperties::VideoMaxFramerate.as_raw())
            .expect("max framerate property should be present");

        assert_eq!(
            max_framerate.value,
            Value::Choice(ChoiceValue::Fraction(Choice(
                ChoiceFlags::empty(),
                ChoiceEnum::Range {
                    default: Fraction { num: 120, denom: 1 },
                    min: Fraction { num: 0, denom: 1 },
                    max: Fraction { num: 120, denom: 1 },
                },
            )))
        );
        assert_eq!(hardware_source_sampling_fps(30), 60);
        assert_eq!(hardware_source_sampling_fps(120), 120);
        assert_eq!(hardware_source_sampling_fps(144), 144);
    }

    #[test]
    fn parse_negotiated_format_preserves_window_dimensions_and_variable_rate_ceiling() {
        let pod_bytes = serialize_value(
            Value::Object(Object {
                type_: SpaTypes::ObjectParamFormat.as_raw(),
                id: ParamType::Format.as_raw(),
                properties: vec![
                    spa::pod::property!(FormatProperties::MediaType, Id, MediaType::Video),
                    spa::pod::property!(FormatProperties::MediaSubtype, Id, MediaSubtype::Raw),
                    spa::pod::property!(
                        FormatProperties::VideoFormat,
                        Id,
                        RawPixelFormat::Bgra.to_spa()
                    ),
                    spa::pod::property!(
                        FormatProperties::VideoSize,
                        Rectangle,
                        Rectangle {
                            width: 2_512,
                            height: 1_341,
                        }
                    ),
                    spa::pod::property!(
                        FormatProperties::VideoFramerate,
                        Fraction,
                        Fraction { num: 0, denom: 1 }
                    ),
                    spa::pod::property!(
                        FormatProperties::VideoMaxFramerate,
                        Fraction,
                        Fraction { num: 60, denom: 1 }
                    ),
                    Property::new(FormatProperties::VideoModifier.as_raw(), Value::Long(0)),
                ],
            }),
            "test format serialization",
        )
        .expect("format should serialize");
        let pod = Pod::from_bytes(&pod_bytes).expect("valid pod");
        let options = PipeWireCaptureOptions::new(3_840, 2_160, 60, 3)
            .expect("valid options")
            .with_native_source_dimensions();

        let FormatNegotiation::Finalized(negotiated) =
            parse_negotiated_format(pod, options).expect("window format should parse")
        else {
            panic!("fixated modifier should parse as finalized");
        };

        assert_eq!(negotiated.format, RawPixelFormat::Bgra);
        assert_eq!((negotiated.width, negotiated.height), (2_512, 1_341));
        assert_eq!(negotiated.framerate, (0, 1));
        assert_eq!(negotiated.max_framerate, (60, 1));
        assert_eq!(negotiated.modifier, Some(0));
    }

    #[test]
    fn explicit_modifier_choices_remain_pending_until_the_producer_fixates_them() {
        let candidate = NegotiatedFormat {
            format: RawPixelFormat::Bgra,
            width: 1_920,
            height: 1_080,
            framerate: (60, 1),
            max_framerate: (0, 0),
            modifier: Some(0),
            plane_count: 1,
        };

        assert!(matches!(
            classify_format_negotiation(VideoFlags::MODIFIER_FIXATION_REQUIRED, candidate),
            FormatNegotiation::ModifierFixationPending(NegotiatedFormat {
                modifier: Some(0),
                ..
            })
        ));
    }

    #[test]
    fn shared_memory_formats_are_final_without_modifier_fixation() {
        let candidate = NegotiatedFormat {
            format: RawPixelFormat::Bgra,
            width: 1_920,
            height: 1_080,
            framerate: (60, 1),
            max_framerate: (0, 0),
            modifier: None,
            plane_count: 1,
        };

        assert!(matches!(
            classify_format_negotiation(VideoFlags::empty(), candidate),
            FormatNegotiation::Finalized(NegotiatedFormat { modifier: None, .. })
        ));
    }

    #[test]
    fn dma_buf_only_format_enumeration_requires_a_hardware_inventory() {
        let error = enum_formats(
            PipeWireCaptureOptions::default(),
            Some((1_920, 1_080)),
            None,
            FormatMemoryPolicy::DmaBufOnly,
        )
        .expect_err("hardware-only capture must not silently advertise shared memory");

        assert!(error.to_string().contains("no supported PipeWire formats"));
    }

    #[test]
    fn dma_buf_parameters_leave_modifier_owned_layout_to_the_producer() {
        let properties = buffer_properties(NegotiatedFormat {
            format: RawPixelFormat::Bgra,
            width: 3_840,
            height: 2_160,
            framerate: (60, 1),
            max_framerate: (120, 1),
            modifier: Some(0x0200_0000_0008_2305),
            plane_count: 1,
        })
        .expect("DMA-BUF parameters should be valid");

        assert_eq!(properties.len(), 1);
        assert_eq!(properties[0].key, spa::sys::SPA_PARAM_BUFFERS_dataType);
    }

    #[test]
    fn shared_memory_parameters_keep_the_linear_layout_contract() {
        let properties = buffer_properties(NegotiatedFormat {
            format: RawPixelFormat::Bgrx,
            width: 1_920,
            height: 1_080,
            framerate: (60, 1),
            max_framerate: (60, 1),
            modifier: None,
            plane_count: 1,
        })
        .expect("shared-memory parameters should be valid");
        let keys = properties
            .iter()
            .map(|property| property.key)
            .collect::<Vec<_>>();

        assert!(keys.contains(&spa::sys::SPA_PARAM_BUFFERS_blocks));
        assert!(keys.contains(&spa::sys::SPA_PARAM_BUFFERS_size));
        assert!(keys.contains(&spa::sys::SPA_PARAM_BUFFERS_stride));
        assert!(keys.contains(&spa::sys::SPA_PARAM_BUFFERS_dataType));
    }

    #[test]
    fn dma_buf_preferred_advertises_explicit_modifiers_first_then_shm_without_invalid_sentinel() {
        let nvidia_tiled = 0x0300_0000_0060_6014_u64;
        let explicit = vec![
            (
                RawPixelFormat::Bgra,
                vec![nvidia_tiled, 0, super::super::DRM_FORMAT_MOD_INVALID],
            ),
            (RawPixelFormat::Rgba, vec![0]),
        ];
        let pods = enum_formats_with_explicit_modifiers(
            PipeWireCaptureOptions::default(),
            Some((2_560, 1_440)),
            &explicit,
            FormatMemoryPolicy::DmaBufPreferredWithShmFallback,
        )
        .expect("hybrid pods should serialize");

        assert_eq!(pods.len(), 2 + RawPixelFormat::ALL.len());
        let invalid_pod_value = drm_modifier_pod_value(super::super::DRM_FORMAT_MOD_INVALID);

        for (index, bytes) in pods.iter().enumerate() {
            let (_, Value::Object(format)) =
                spa::pod::deserialize::PodDeserializer::deserialize_from::<Value>(bytes)
                    .expect("pod should deserialize")
            else {
                panic!("expected format object pod");
            };
            let modifier_prop = format
                .properties
                .iter()
                .find(|property| property.key == FormatProperties::VideoModifier.as_raw());
            if index < 2 {
                let prop = modifier_prop.expect("leading hybrid pods must carry VideoModifier");
                let Value::Choice(ChoiceValue::Long(Choice(
                    _,
                    ChoiceEnum::Enum { alternatives, .. },
                ))) = &prop.value
                else {
                    panic!("expected modifier enum choice");
                };
                assert!(
                    !alternatives.contains(&invalid_pod_value),
                    "DRM_FORMAT_MOD_INVALID must never be emitted on NVENC hybrid offers"
                );
            } else {
                assert!(
                    modifier_prop.is_none(),
                    "trailing SHM fallback pods must omit VideoModifier"
                );
            }
        }
    }

    #[test]
    fn dma_buf_preferred_falls_back_to_shm_only_when_modifiers_are_empty() {
        let pods = enum_formats_with_explicit_modifiers(
            PipeWireCaptureOptions::default(),
            Some((1_920, 1_080)),
            &[(
                RawPixelFormat::Bgra,
                vec![super::super::DRM_FORMAT_MOD_INVALID],
            )],
            FormatMemoryPolicy::DmaBufPreferredWithShmFallback,
        )
        .expect("empty modifier offer must fall back cleanly to SHM pods");

        assert_eq!(pods.len(), RawPixelFormat::ALL.len());
        for bytes in &pods {
            let (_, Value::Object(format)) =
                spa::pod::deserialize::PodDeserializer::deserialize_from::<Value>(bytes)
                    .expect("pod should deserialize")
            else {
                panic!("expected format object pod");
            };
            assert!(
                format
                    .properties
                    .iter()
                    .all(|property| property.key != FormatProperties::VideoModifier.as_raw()),
                "SHM-only fallback pods must not carry VideoModifier"
            );
        }
    }

    #[test]
    fn shared_memory_renegotiation_pods_omit_modifiers() {
        let pods =
            enum_shared_memory_formats(PipeWireCaptureOptions::default(), Some((2_560, 1_440)))
                .expect("SHM renegotiation pods should serialize");
        assert_eq!(pods.len(), RawPixelFormat::ALL.len());
        assert!(pods.iter().all(|bytes| Pod::from_bytes(bytes).is_some()));
    }
}
