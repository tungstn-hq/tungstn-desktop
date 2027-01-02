#![cfg_attr(
    not(windows),
    expect(
        dead_code,
        reason = "Windows update policy logic is compiled on all platforms so unit tests run on non-Windows hosts"
    )
)]

use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Request {
    pub(crate) file: PathBuf,
    #[serde(default)]
    pub(crate) publisher: Option<String>,
    pub(crate) sha512: String,
    pub(crate) size: u64,
    pub(crate) restart: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum InstallerVersion {
    Upgrade,
    PackagedRelease,
}

impl InstallerVersion {
    pub(crate) fn check(self, installed: (u32, u32), installer: (u32, u32)) -> Result<()> {
        match self {
            Self::Upgrade => ensure!(
                installer > installed,
                "The installer must be newer than the installed version"
            ),
            Self::PackagedRelease => ensure!(
                installer == installed,
                "Installer and packaged helper versions differ"
            ),
        }
        Ok(())
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum UserUpdateVerification<'a> {
    Authenticode(&'a str),
    UnsignedIdentityAndVersion,
}

pub(crate) fn require_machine_elevation(elevated: bool) -> Result<()> {
    ensure!(elevated, "Machine updates require elevation");
    Ok(())
}

pub(crate) fn require_unelevated_user_update(elevated: bool) -> Result<()> {
    ensure!(!elevated, "User updates require an unelevated process");
    Ok(())
}

pub(crate) fn user_update_verification<'a>(
    own_binary_signed: bool,
    publisher: Option<&'a str>,
) -> Result<UserUpdateVerification<'a>> {
    if own_binary_signed {
        let Some(publisher) = publisher else {
            bail!("Signed helper requires an Authenticode publisher");
        };
        return Ok(UserUpdateVerification::Authenticode(publisher));
    }
    if let Some(publisher) = publisher {
        return Ok(UserUpdateVerification::Authenticode(publisher));
    }
    Ok(UserUpdateVerification::UnsignedIdentityAndVersion)
}

pub(crate) fn require_machine_publisher(
    own_binary_signed: bool,
    publisher: Option<&str>,
) -> Result<&str> {
    ensure!(
        own_binary_signed,
        "Machine updates require an Authenticode-signed helper"
    );
    publisher.context("Machine updates require an Authenticode publisher")
}

pub(crate) const VS_FIXEDFILEINFO_SIGNATURE: u32 = 0xFEEF_04BD;
pub(crate) const VS_FIXEDFILEINFO_STRUC_VERSION: u32 = 0x0001_0000;

/// Validates the fixed-file-info header returned by `VerQueryValueW(L"\\")`.
///
/// NSIS's `CResourceVersionInfo` zero-initializes `VS_FIXEDFILEINFO` and leaves
/// `dwStrucVersion` as `0`, whereas standard Windows resource compilers and
/// `resedit` write `VS_FFI_STRUCVERSION` (`0x0001_0000`). Both are accepted as
/// long as `dwSignature` matches `VS_FFI_SIGNATURE` (`0xFEEF_04BD`).
pub(crate) fn validate_fixed_version_header(
    dw_signature: u32,
    dw_struc_version: u32,
) -> Result<()> {
    ensure!(
        dw_signature == VS_FIXEDFILEINFO_SIGNATURE
            && matches!(dw_struc_version, 0 | VS_FIXEDFILEINFO_STRUC_VERSION),
        "Invalid fixed version signature"
    );
    Ok(())
}

/// Checks whether a PE executable contains an embedded Authenticode certificate
/// table (`IMAGE_DIRECTORY_ENTRY_SECURITY`). Used to fail closed so an offline
/// revocation error on an Authenticode-signed helper can never treat it as
/// unsigned.
pub(crate) fn pe_has_authenticode_directory<R: Read + Seek>(reader: &mut R) -> Result<bool> {
    reader.seek(SeekFrom::Start(0))?;
    let mut dos = [0u8; 64];
    reader.read_exact(&mut dos)?;
    ensure!(&dos[0..2] == b"MZ", "Expected a PE executable");
    let e_lfanew = u32::from_le_bytes([dos[60], dos[61], dos[62], dos[63]]) as u64;

    reader.seek(SeekFrom::Start(e_lfanew))?;
    let mut pe_header = [0u8; 24];
    reader.read_exact(&mut pe_header)?;
    ensure!(&pe_header[0..4] == b"PE\0\0", "Invalid PE signature");
    let size_of_optional = u16::from_le_bytes([pe_header[20], pe_header[21]]) as usize;
    ensure!(size_of_optional >= 96, "Truncated PE optional header");

    let read_len = size_of_optional.min(256);
    let mut opt = vec![0u8; read_len];
    reader.read_exact(&mut opt)?;
    let magic = u16::from_le_bytes([opt[0], opt[1]]);
    let (num_dirs_offset, dirs_offset) = match magic {
        0x010b => (92usize, 96usize),   // PE32
        0x020b => (108usize, 112usize), // PE32+
        _ => bail!("Unsupported PE optional header magic"),
    };
    ensure!(
        opt.len() >= num_dirs_offset + 4,
        "Truncated PE data directory header"
    );
    let num_dirs = u32::from_le_bytes([
        opt[num_dirs_offset],
        opt[num_dirs_offset + 1],
        opt[num_dirs_offset + 2],
        opt[num_dirs_offset + 3],
    ]);
    if num_dirs <= 4 {
        return Ok(false);
    }
    let security_offset = dirs_offset + 4 * 8;
    ensure!(
        opt.len() >= security_offset + 8,
        "Truncated PE security data directory"
    );
    let security_rva = u32::from_le_bytes([
        opt[security_offset],
        opt[security_offset + 1],
        opt[security_offset + 2],
        opt[security_offset + 3],
    ]);
    let security_size = u32::from_le_bytes([
        opt[security_offset + 4],
        opt[security_offset + 5],
        opt[security_offset + 6],
        opt[security_offset + 7],
    ]);
    Ok(security_rva != 0 || security_size != 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn synthetic_pe(pe32_plus: bool, security_entry: Option<(u32, u32)>) -> Vec<u8> {
        let e_lfanew = 0x80usize;
        let opt_size = if pe32_plus { 240usize } else { 224usize };
        let mut bytes = vec![0u8; e_lfanew + 24 + opt_size];
        bytes[0..2].copy_from_slice(b"MZ");
        bytes[60..64].copy_from_slice(&(e_lfanew as u32).to_le_bytes());
        bytes[e_lfanew..e_lfanew + 4].copy_from_slice(b"PE\0\0");
        bytes[e_lfanew + 20..e_lfanew + 22].copy_from_slice(&(opt_size as u16).to_le_bytes());

        let opt_start = e_lfanew + 24;
        let magic: u16 = if pe32_plus { 0x020b } else { 0x010b };
        bytes[opt_start..opt_start + 2].copy_from_slice(&magic.to_le_bytes());
        let (num_dirs_offset, dirs_offset) = if pe32_plus { (108, 112) } else { (92, 96) };
        bytes[opt_start + num_dirs_offset..opt_start + num_dirs_offset + 4]
            .copy_from_slice(&16u32.to_le_bytes());
        if let Some((rva, size)) = security_entry {
            let sec = opt_start + dirs_offset + 4 * 8;
            bytes[sec..sec + 4].copy_from_slice(&rva.to_le_bytes());
            bytes[sec + 4..sec + 8].copy_from_slice(&size.to_le_bytes());
        }
        bytes
    }

    #[test]
    fn request_deserializes_with_and_without_publisher_and_rejects_unknown_fields() {
        let with_publisher: Request = serde_json::from_str(
            r#"{"file":"C:\\installer.exe","publisher":"CN=Tungstn, O=Tungstn","sha512":"abc","size":10,"restart":true}"#,
        )
        .expect("request with publisher should deserialize");
        assert_eq!(
            with_publisher.publisher.as_deref(),
            Some("CN=Tungstn, O=Tungstn")
        );
        assert!(with_publisher.restart);

        let without_publisher: Request = serde_json::from_str(
            r#"{"file":"C:\\installer.exe","sha512":"abc","size":10,"restart":false}"#,
        )
        .expect("request without publisher should deserialize");
        assert_eq!(without_publisher.publisher, None);
        assert!(!without_publisher.restart);

        let unknown_field: Result<Request, _> = serde_json::from_str(
            r#"{"file":"C:\\installer.exe","sha512":"abc","size":10,"restart":false,"extra":1}"#,
        );
        assert!(unknown_field.is_err());
    }

    #[test]
    fn signed_helper_cannot_downgrade_to_unsigned_user_update() {
        assert!(user_update_verification(true, None).is_err());
        assert_eq!(
            user_update_verification(true, Some("CN=Tungstn, O=Tungstn"))
                .expect("signed helper with publisher should enforce Authenticode"),
            UserUpdateVerification::Authenticode("CN=Tungstn, O=Tungstn")
        );
    }

    #[test]
    fn unsigned_helper_allows_per_user_without_publisher_and_enforces_if_publisher_supplied() {
        assert_eq!(
            user_update_verification(false, None)
                .expect("unsigned helper without publisher should allow identity+version check"),
            UserUpdateVerification::UnsignedIdentityAndVersion
        );
        assert_eq!(
            user_update_verification(false, Some("CN=Tungstn, O=Tungstn"))
                .expect("explicit publisher must still enforce Authenticode"),
            UserUpdateVerification::Authenticode("CN=Tungstn, O=Tungstn")
        );
    }

    #[test]
    fn machine_updates_always_require_signed_helper_publisher_and_elevation() {
        assert!(require_machine_elevation(false).is_err());
        assert!(require_machine_elevation(true).is_ok());
        assert!(require_unelevated_user_update(true).is_err());
        assert!(require_unelevated_user_update(false).is_ok());

        assert!(require_machine_publisher(false, None).is_err());
        assert!(require_machine_publisher(false, Some("CN=Tungstn, O=Tungstn")).is_err());
        assert!(require_machine_publisher(true, None).is_err());
        assert_eq!(
            require_machine_publisher(true, Some("CN=Tungstn, O=Tungstn"))
                .expect("signed helper with publisher should be accepted for machine updates"),
            "CN=Tungstn, O=Tungstn"
        );
    }

    #[test]
    fn only_strictly_newer_fixed_versions_can_install() {
        let installed = (2, 3);
        for old in [(1, u32::MAX), (2, 2), installed] {
            assert!(InstallerVersion::Upgrade.check(installed, old).is_err());
        }
        assert!(InstallerVersion::Upgrade.check(installed, (2, 4)).is_ok());
        assert!(InstallerVersion::Upgrade.check(installed, (3, 0)).is_ok());
        assert!(
            InstallerVersion::PackagedRelease
                .check(installed, installed)
                .is_ok()
        );
        assert!(
            InstallerVersion::PackagedRelease
                .check(installed, (2, 4))
                .is_err()
        );
    }

    #[test]
    fn pe_security_directory_distinguishes_signed_and_unsigned_binaries() {
        let unsigned64 = synthetic_pe(true, None);
        assert!(
            !pe_has_authenticode_directory(&mut Cursor::new(unsigned64))
                .expect("unsigned PE32+ should parse")
        );
        let signed64 = synthetic_pe(true, Some((0x4000, 0x1200)));
        assert!(
            pe_has_authenticode_directory(&mut Cursor::new(signed64))
                .expect("signed PE32+ should parse")
        );
        let signed32 = synthetic_pe(false, Some((0x2000, 0x800)));
        assert!(
            pe_has_authenticode_directory(&mut Cursor::new(signed32))
                .expect("signed PE32 should parse")
        );
        assert!(pe_has_authenticode_directory(&mut Cursor::new(b"not a PE".to_vec())).is_err());
    }

    #[test]
    fn fixed_version_header_accepts_standard_and_nsis_zero_struc_version() {
        assert!(
            validate_fixed_version_header(
                VS_FIXEDFILEINFO_SIGNATURE,
                VS_FIXEDFILEINFO_STRUC_VERSION
            )
            .is_ok()
        );
        assert!(validate_fixed_version_header(VS_FIXEDFILEINFO_SIGNATURE, 0).is_ok());
        assert!(validate_fixed_version_header(VS_FIXEDFILEINFO_SIGNATURE, 0x0002_0000).is_err());
        assert!(validate_fixed_version_header(0, VS_FIXEDFILEINFO_STRUC_VERSION).is_err());
        assert!(validate_fixed_version_header(0xDEAD_BEEF, 0).is_err());
    }
}
