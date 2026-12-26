//! AOT-compiles `src/tonemap.hlsl` to DXBC at build time so runtime binaries have zero
//! dependency on `d3dcompiler_47.dll`.

use std::error::Error;

fn main() -> Result<(), Box<dyn Error>> {
    println!("cargo:rerun-if-changed=src/tonemap.hlsl");
    println!("cargo:rerun-if-changed=build.rs");

    #[cfg(windows)]
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        fxc::compile_tonemap_shaders()?;
    }

    Ok(())
}

#[cfg(windows)]
mod fxc {
    #![allow(
        unsafe_code,
        reason = "build-time HLSL compilation via Win32 D3DCompile FFI"
    )]

    use std::{error::Error, ffi::CStr, path::PathBuf};
    use windows::{
        Win32::Graphics::Direct3D::{
            Fxc::{
                D3DCOMPILE_ENABLE_STRICTNESS, D3DCOMPILE_IEEE_STRICTNESS,
                D3DCOMPILE_OPTIMIZATION_LEVEL3, D3DCOMPILE_WARNINGS_ARE_ERRORS, D3DCompile,
            },
            ID3DBlob, ID3DInclude,
        },
        core::PCSTR,
    };

    const LOGICAL_SOURCE_NAME: &CStr = c"tonemap.hlsl";
    const COMPILE_FLAGS: u32 = D3DCOMPILE_ENABLE_STRICTNESS
        | D3DCOMPILE_IEEE_STRICTNESS
        | D3DCOMPILE_OPTIMIZATION_LEVEL3
        | D3DCOMPILE_WARNINGS_ARE_ERRORS;

    pub(super) fn compile_tonemap_shaders() -> Result<(), Box<dyn Error>> {
        let source = std::fs::read("src/tonemap.hlsl")?;
        let out_dir = PathBuf::from(std::env::var_os("OUT_DIR").ok_or("OUT_DIR is not set")?);

        for (entry_point, target, output_name) in [
            (c"vs_main", c"vs_5_0", "tonemap_vs.dxbc"),
            (c"ps_main", c"ps_5_0", "tonemap_ps.dxbc"),
        ] {
            let bytecode = compile_shader(&source, entry_point, target)?;
            std::fs::write(out_dir.join(output_name), bytecode)?;
        }

        Ok(())
    }

    fn compile_shader(
        source: &[u8],
        entry_point: &CStr,
        target: &CStr,
    ) -> Result<Vec<u8>, Box<dyn Error>> {
        let mut code: Option<ID3DBlob> = None;
        let mut errors: Option<ID3DBlob> = None;
        // SAFETY: `source` is a valid readable byte slice for the call duration; all C strings
        // are static NUL-terminated ASCII literals; `code` and `errors` are valid out-pointers.
        let result = unsafe {
            D3DCompile(
                source.as_ptr().cast(),
                source.len(),
                PCSTR::from_raw(LOGICAL_SOURCE_NAME.as_ptr().cast()),
                None,
                None::<&ID3DInclude>,
                PCSTR::from_raw(entry_point.as_ptr().cast()),
                PCSTR::from_raw(target.as_ptr().cast()),
                COMPILE_FLAGS,
                0,
                &mut code,
                Some(&mut errors),
            )
        };
        if let Err(error) = result {
            let details = errors
                .as_ref()
                .and_then(blob_bytes)
                .map(|bytes| {
                    String::from_utf8_lossy(bytes)
                        .trim_end_matches('\0')
                        .trim()
                        .to_owned()
                })
                .filter(|text| !text.is_empty())
                .unwrap_or_else(|| "no compiler diagnostic returned".to_owned());
            return Err(format!(
                "D3DCompile failed for {} ({}): {error}: {details}",
                entry_point.to_string_lossy(),
                target.to_string_lossy(),
            )
            .into());
        }
        let blob = code.ok_or("D3DCompile succeeded without returning bytecode")?;
        let bytes = blob_bytes(&blob)
            .ok_or("D3DCompile returned an empty or null bytecode buffer")?
            .to_vec();
        Ok(bytes)
    }

    fn blob_bytes(blob: &ID3DBlob) -> Option<&[u8]> {
        // SAFETY: `blob` is an owned, immutable COM buffer whose pointer stays valid while
        // `&ID3DBlob` is borrowed; we check for null and zero length before constructing a slice.
        unsafe {
            let ptr = blob.GetBufferPointer();
            let len = blob.GetBufferSize();
            if ptr.is_null() || len == 0 {
                return None;
            }
            Some(std::slice::from_raw_parts(ptr.cast::<u8>(), len))
        }
    }
}
