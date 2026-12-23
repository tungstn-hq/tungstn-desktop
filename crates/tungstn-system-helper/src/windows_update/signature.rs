//! Read the leaf signer from the WinVerifyTrust provider state for the very
//! signature that passed verification. A second signature or a timestamp signer
//! must never supply the certificate used for pinning.
use super::{local_file, wide};
use crate::windows_update_policy::{InstallerVersion, pe_has_authenticode_directory};
use anyhow::{Context, Result, ensure};
use sha2::{Digest, Sha256};
use std::{
    ffi::{CStr, OsStr},
    fs::File,
    io::Seek,
    os::windows::io::AsRawHandle,
    path::Path,
    ptr, slice,
};
use windows_sys::Win32::{
    Foundation::GetLastError,
    Security::{Cryptography::*, WinTrust::*},
    Storage::FileSystem::{
        GetFileVersionInfoSizeW, GetFileVersionInfoW, VS_FFI_SIGNATURE, VS_FFI_STRUCVERSION,
        VS_FIXEDFILEINFO, VerQueryValueW,
    },
};

const TRUST_E_NOSIGNATURE_STATUS: i32 = 0x800B_0100_u32 as i32;

#[derive(PartialEq, Eq)]
struct Signer {
    subject: String,
    fingerprint: [u8; 32],
}

fn signer(path: &Path, locked: &File) -> Result<Signer> {
    let name = wide(path.as_os_str())?;
    let mut file_info = WINTRUST_FILE_INFO {
        cbStruct: size_of::<WINTRUST_FILE_INFO>() as u32,
        pcwszFilePath: name.as_ptr(),
        hFile: locked.as_raw_handle(),
        ..Default::default()
    };
    let mut trust = WINTRUST_DATA {
        cbStruct: size_of::<WINTRUST_DATA>() as u32,
        dwUIChoice: WTD_UI_NONE,
        fdwRevocationChecks: WTD_REVOKE_WHOLECHAIN,
        dwUnionChoice: WTD_CHOICE_FILE,
        Anonymous: WINTRUST_DATA_0 {
            pFile: &mut file_info,
        },
        dwStateAction: WTD_STATEACTION_VERIFY,
        dwProvFlags: WTD_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT | WTD_DISABLE_MD2_MD4,
        ..Default::default()
    };
    let mut policy = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    // SAFETY: All referenced buffers and the locked file remain alive through the CLOSE action.
    let status = unsafe { WinVerifyTrust(ptr::null_mut(), &mut policy, (&raw mut trust).cast()) };
    let result = (|| {
        ensure!(status == 0, "Authenticode verification failed");
        // SAFETY: the provider owns its signer, leaf and DER buffers until CLOSE. Each optional pointer is checked.
        unsafe {
            let data = WTHelperProvDataFromStateData(trust.hWVTStateData);
            ensure!(!data.is_null(), "Missing verified signer state");
            let chain = WTHelperGetProvSignerFromChain(data, 0, 0, 0);
            ensure!(!chain.is_null(), "Missing signer chain");
            let cert = WTHelperGetProvCertFromChain(chain, 0)
                .as_ref()
                .context("Missing leaf certificate")?;
            let context = cert.pCert.as_ref().context("Missing leaf context")?;
            let info = context
                .pCertInfo
                .as_ref()
                .context("Missing certificate attributes")?;
            require_code_signing_eku(context)?;
            let flags = CERT_X500_NAME_STR | CERT_NAME_STR_REVERSE_FLAG;
            let len = CertNameToStrW(X509_ASN_ENCODING, &info.Subject, flags, ptr::null_mut(), 0);
            ensure!((2..=16_384).contains(&len), "Missing signer subject");
            let mut name = vec![0; len as usize];
            ensure!(
                CertNameToStrW(
                    X509_ASN_ENCODING,
                    &info.Subject,
                    flags,
                    name.as_mut_ptr(),
                    len
                ) == len,
                "Invalid signer subject"
            );
            let subject = String::from_utf16(&name[..name.len() - 1])?;
            ensure!(
                context.cbCertEncoded > 0 && !context.pbCertEncoded.is_null(),
                "Missing certificate bytes"
            );
            let der = slice::from_raw_parts(context.pbCertEncoded, context.cbCertEncoded as usize);
            Ok(Signer {
                subject,
                fingerprint: Sha256::digest(der).into(),
            })
        }
    })();
    trust.dwStateAction = WTD_STATEACTION_CLOSE;
    // SAFETY: the original successful or failed VERIFY state is still live.
    unsafe {
        WinVerifyTrust(ptr::null_mut(), &mut policy, (&raw mut trust).cast());
    }
    result
}

unsafe fn require_code_signing_eku(cert: &CERT_CONTEXT) -> Result<()> {
    let mut size = 0;
    let flags = CERT_FIND_EXT_ONLY_ENHKEY_USAGE_FLAG;
    ensure!(
        // SAFETY: null is the documented size query and cert is a live verified context.
        unsafe { CertGetEnhancedKeyUsage(cert, flags, ptr::null_mut(), &mut size) } != 0
            && (size_of::<CTL_USAGE>()..=64 * 1024).contains(&(size as usize)),
        "Missing signing EKU"
    );
    // CTL_USAGE and its pointer table must be aligned.
    let mut storage = vec![0usize; (size as usize).div_ceil(size_of::<usize>())];
    let usage = storage.as_mut_ptr().cast::<CTL_USAGE>();
    ensure!(
        // SAFETY: storage is aligned and at least the byte count returned by the size query.
        unsafe { CertGetEnhancedKeyUsage(cert, flags, usage, &mut size) } != 0,
        "Cannot read signing EKU"
    );
    // SAFETY: Crypt32 initialized the CTL_USAGE returned into storage.
    let usage = unsafe { &*usage };
    ensure!(
        usage.cUsageIdentifier > 0 && !usage.rgpszUsageIdentifier.is_null(),
        "Missing signing EKU"
    );
    // SAFETY: successful Crypt32 call initialized the embedded pointer table of this length.
    let oids = unsafe {
        slice::from_raw_parts(usage.rgpszUsageIdentifier, usage.cUsageIdentifier as usize)
    };
    ensure!(
        oids.iter().any(|oid| !oid.is_null()
            // SAFETY: Crypt32 returns NUL-terminated OID strings and the reference OID is static.
            && unsafe {
                CStr::from_ptr((*oid).cast()) == CStr::from_ptr(szOID_PKIX_KP_CODE_SIGNING.cast())
            }),
        "Certificate has no code signing EKU"
    );
    Ok(())
}

pub(super) fn verify_publisher(path: &Path, locked: &File, expected: &str) -> Result<()> {
    ensure!(
        expected.contains("CN=") && expected.contains(", "),
        "Full publisher subject required"
    );
    let installer = signer(path, locked)?;
    ensure!(installer.subject == expected, "Publisher subject mismatch");
    verify_own_signer(installer)
}

pub(super) fn verify_helper(path: &Path, locked: &File) -> Result<()> {
    verify_own_signer(signer(path, locked)?)
}

fn verify_own_signer(installer: Signer) -> Result<()> {
    let own_path = std::env::current_exe()?;
    let own_file = local_file(&own_path)?;
    ensure!(
        installer == signer(&own_path, &own_file)?,
        "Signing certificate mismatch"
    );
    Ok(())
}

/// Returns `true` if the running helper binary carries an Authenticode signature
/// (embedded PE certificate table or Windows trust/catalog signature). Fails
/// closed: any non-`TRUST_E_NOSIGNATURE` verification failure treats the binary
/// as signed so an offline or tampered signed binary can never downgrade.
pub(super) fn is_own_binary_signed() -> Result<bool> {
    let own_path = std::env::current_exe()?;
    let mut own_file = local_file(&own_path)?;
    if pe_has_authenticode_directory(&mut own_file)? {
        return Ok(true);
    }
    own_file.rewind()?;
    let name = wide(own_path.as_os_str())?;
    let mut file_info = WINTRUST_FILE_INFO {
        cbStruct: size_of::<WINTRUST_FILE_INFO>() as u32,
        pcwszFilePath: name.as_ptr(),
        hFile: own_file.as_raw_handle(),
        ..Default::default()
    };
    let mut trust = WINTRUST_DATA {
        cbStruct: size_of::<WINTRUST_DATA>() as u32,
        dwUIChoice: WTD_UI_NONE,
        fdwRevocationChecks: WTD_REVOKE_WHOLECHAIN,
        dwUnionChoice: WTD_CHOICE_FILE,
        Anonymous: WINTRUST_DATA_0 {
            pFile: &mut file_info,
        },
        dwStateAction: WTD_STATEACTION_VERIFY,
        dwProvFlags: WTD_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT | WTD_DISABLE_MD2_MD4,
        ..Default::default()
    };
    let mut policy = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    // SAFETY: All referenced buffers and the locked file remain alive through the CLOSE action.
    let status = unsafe { WinVerifyTrust(ptr::null_mut(), &mut policy, (&raw mut trust).cast()) };
    // SAFETY: GetLastError reads the thread-local error code set by WinVerifyTrust.
    let last_error = unsafe { GetLastError() };
    trust.dwStateAction = WTD_STATEACTION_CLOSE;
    // SAFETY: the original VERIFY state is still live until CLOSE completes.
    unsafe {
        WinVerifyTrust(ptr::null_mut(), &mut policy, (&raw mut trust).cast());
    }
    if status == TRUST_E_NOSIGNATURE_STATUS && last_error == TRUST_E_NOSIGNATURE_STATUS as u32 {
        return Ok(false);
    }
    Ok(true)
}

struct VersionResource(Vec<u32>);

impl VersionResource {
    fn load(path: &Path) -> Result<Self> {
        let name = wide(path.as_os_str())?;
        // SAFETY: name is NUL-terminated and null is permitted for the unused handle.
        let size = unsafe { GetFileVersionInfoSizeW(name.as_ptr(), ptr::null_mut()) };
        ensure!(
            (1..=1024 * 1024).contains(&size),
            "Invalid installer version resource"
        );
        let mut data = vec![0u32; (size as usize).div_ceil(4)];
        ensure!(
            // SAFETY: data is aligned and large enough for size bytes.
            unsafe { GetFileVersionInfoW(name.as_ptr(), 0, size, data.as_mut_ptr().cast()) } != 0,
            "Cannot inspect installer version resource"
        );
        Ok(Self(data))
    }

    fn query(&self, key: &str) -> Result<(*mut std::ffi::c_void, u32)> {
        let key = wide(OsStr::new(key))?;
        let mut p = ptr::null_mut();
        let mut len = 0;
        ensure!(
            // SAFETY: The resource remains live and both output slots are properly typed.
            unsafe { VerQueryValueW(self.0.as_ptr().cast(), key.as_ptr(), &mut p, &mut len) } != 0
                && !p.is_null(),
            "Missing version resource field"
        );
        Ok((p, len))
    }

    fn file_version(&self) -> Result<(u32, u32)> {
        let (value, bytes) = self.query(r"\")?;
        ensure!(
            bytes as usize >= size_of::<VS_FIXEDFILEINFO>(),
            "Invalid fixed version info"
        );
        // SAFETY: The root query returned a fixed file info structure of the checked size.
        let fixed = unsafe { value.cast::<VS_FIXEDFILEINFO>().read_unaligned() };
        ensure!(
            fixed.dwSignature == VS_FFI_SIGNATURE as u32
                && fixed.dwStrucVersion == VS_FFI_STRUCVERSION as u32,
            "Invalid fixed version signature"
        );
        Ok((fixed.dwFileVersionMS, fixed.dwFileVersionLS))
    }
}

pub(super) fn require_newer_file(installed: &Path, incoming: &Path) -> Result<()> {
    InstallerVersion::Upgrade.check(
        VersionResource::load(installed)?.file_version()?,
        VersionResource::load(incoming)?.file_version()?,
    )
}

pub(super) fn verify_installer_identity_and_version(
    path: &Path,
    policy: InstallerVersion,
) -> Result<()> {
    let resource = VersionResource::load(path)?;
    let (translation, len) = resource.query(r"\VarFileInfo\Translation")?;
    ensure!(len >= 4, "Missing installer resource language");
    // SAFETY: the translation field contains at least two u16s inside the version block.
    let language = unsafe { slice::from_raw_parts(translation.cast::<u16>(), 2) };
    let (value, chars) = resource.query(&format!(
        r"\StringFileInfo\{:04x}{:04x}\TungstnInstaller",
        language[0], language[1]
    ))?;
    let expected = wide(OsStr::new("chat.tungstn.desktop/nsis/v2"))?;
    ensure!(
        chars as usize == expected.len()
            // SAFETY: the returned string has the checked character count and data remains live.
            && unsafe { slice::from_raw_parts(value.cast::<u16>(), chars as usize) } == expected,
        "Invalid installer identity"
    );
    let own = VersionResource::load(&std::env::current_exe()?)?;
    policy.check(own.file_version()?, resource.file_version()?)
}

pub(super) fn verify_installer(
    path: &Path,
    locked: &File,
    publisher: &str,
    policy: InstallerVersion,
) -> Result<()> {
    verify_publisher(path, locked, publisher)?;
    verify_installer_identity_and_version(path, policy)
}

#[cfg(test)]
mod tests {
    use super::InstallerVersion::*;

    #[test]
    fn only_strictly_newer_fixed_versions_can_install() {
        let installed = (2, 3);
        for old in [(1, u32::MAX), (2, 2), installed] {
            assert!(Upgrade.check(installed, old).is_err());
        }
        assert!(Upgrade.check(installed, (2, 4)).is_ok());
        assert!(Upgrade.check(installed, (3, 0)).is_ok());
        assert!(PackagedRelease.check(installed, installed).is_ok());
        assert!(PackagedRelease.check(installed, (2, 4)).is_err());
    }
}
