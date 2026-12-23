//! Permission-free inventory only; detection is never published as usable decoding.
#[cfg(windows)]
#[allow(
    unsafe_code,
    reason = "bounded Media Foundation inventory proof with balanced COM ownership"
)]
fn run() -> Result<(), Box<dyn std::error::Error>> {
    use windows::{
        Win32::{
            Media::MediaFoundation::*,
            System::{
                Com::CoTaskMemFree,
                WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize},
            },
        },
        core::PWSTR,
    };
    // SAFETY: this example owns its apartment and MF runtime, and releases all activation
    // references and COM-allocated arrays/strings before balanced runtime shutdown.
    unsafe {
        RoInitialize(RO_INIT_MULTITHREADED)?;
        MFStartup(MF_VERSION, MFSTARTUP_FULL)?;
        for (name, subtype) in [("H264", MFVideoFormat_H264), ("AV1", MFVideoFormat_AV1)] {
            for (route, flags) in [
                (
                    "hardware",
                    MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER,
                ),
                ("all", MFT_ENUM_FLAG_ALL),
            ] {
                let input = MFT_REGISTER_TYPE_INFO {
                    guidMajorType: MFMediaType_Video,
                    guidSubtype: subtype,
                };
                let mut raw = std::ptr::null_mut();
                let mut count = 0;
                MFTEnumEx(
                    MFT_CATEGORY_VIDEO_DECODER,
                    flags,
                    Some(&input),
                    None,
                    &mut raw,
                    &mut count,
                )?;
                println!("{name} {route}: {count} transforms");
                if !raw.is_null() {
                    for slot in std::slice::from_raw_parts_mut(raw, count as usize) {
                        if let Some(activation) = slot.take() {
                            let mut label = PWSTR::null();
                            let mut length = 0;
                            if activation
                                .GetAllocatedString(
                                    &MFT_FRIENDLY_NAME_Attribute,
                                    &mut label,
                                    &mut length,
                                )
                                .is_ok()
                                && !label.is_null()
                            {
                                println!(
                                    "  {}",
                                    String::from_utf16_lossy(std::slice::from_raw_parts(
                                        label.0,
                                        length.min(180) as usize
                                    ))
                                );
                                CoTaskMemFree(Some(label.0.cast()));
                            }
                        }
                    }
                    CoTaskMemFree(Some(raw.cast()));
                }
            }
        }
        MFShutdown()?;
        RoUninitialize();
    }
    Ok(())
}
fn main() -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(windows)]
    run()?;
    Ok(())
}
