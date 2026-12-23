//! SQLCipher 4 crypto provider backed by `aws-lc-rs`.
//!
//! Used on Windows where statically linking vendored OpenSSL collides at link
//! time with BoringSSL statically embedded in `libwebrtc` (`webrtc-sys`).
//! `aws-lc-sys` version-prefixes all of its C/assembly symbols, so it links
//! cleanly alongside `libwebrtc` while providing hardware-accelerated,
//! constant-time AES-256-CBC, HMAC-SHA1/256/512, PBKDF2-HMAC-SHA1/256/512,
//! and OS CSPRNG entropy.

use core::ffi::{c_char, c_int, c_void};
use core::num::NonZeroU32;
use core::ptr;
use core::slice;
use core::sync::atomic::{Ordering, compiler_fence};

use aws_lc_rs::cipher::{
    AES_256, AES_256_KEY_LEN, AES_CBC_IV_LEN, DecryptingKey, DecryptionContext, EncryptingKey,
    EncryptionContext, UnboundCipherKey,
};
use aws_lc_rs::hmac::{
    Context as HmacContext, HMAC_SHA1_FOR_LEGACY_USE_ONLY, HMAC_SHA256, HMAC_SHA512, Key as HmacKey,
};
use aws_lc_rs::iv::{FixedLength, IV_LEN_128_BIT};
use aws_lc_rs::pbkdf2::{self, PBKDF2_HMAC_SHA1, PBKDF2_HMAC_SHA256, PBKDF2_HMAC_SHA512};
use aws_lc_rs::rand;

use crate::{SQLITE_ERROR, SQLITE_OK};

const SQLCIPHER_DECRYPT: c_int = 0;
const SQLCIPHER_ENCRYPT: c_int = 1;

const SQLCIPHER_HMAC_SHA1: c_int = 0;
const SQLCIPHER_HMAC_SHA256: c_int = 1;
const SQLCIPHER_HMAC_SHA512: c_int = 2;

const SQLCIPHER_PBKDF2_HMAC_SHA1: c_int = 0;
const SQLCIPHER_PBKDF2_HMAC_SHA256: c_int = 1;
const SQLCIPHER_PBKDF2_HMAC_SHA512: c_int = 2;

const AES_BLOCK_LEN: usize = AES_256.block_len();

/// C ABI mirror of `struct sqlcipher_provider` in SQLCipher 4.21.0 (`sqlcipher.c`).
#[repr(C)]
pub struct SqlcipherProvider {
    pub init: Option<unsafe extern "C" fn() -> c_int>,
    pub shutdown: Option<unsafe extern "C" fn()>,
    pub get_provider_name: Option<unsafe extern "C" fn(*mut c_void) -> *const c_char>,
    pub add_random: Option<unsafe extern "C" fn(*mut c_void, *const c_void, c_int) -> c_int>,
    pub random: Option<unsafe extern "C" fn(*mut c_void, *mut c_void, c_int) -> c_int>,
    pub hmac: Option<
        unsafe extern "C" fn(
            *mut c_void,
            c_int,
            *const u8,
            c_int,
            *const u8,
            c_int,
            *const u8,
            c_int,
            *mut u8,
        ) -> c_int,
    >,
    pub kdf: Option<
        unsafe extern "C" fn(
            *mut c_void,
            c_int,
            *const u8,
            c_int,
            *const u8,
            c_int,
            c_int,
            c_int,
            *mut u8,
        ) -> c_int,
    >,
    pub cipher: Option<
        unsafe extern "C" fn(
            *mut c_void,
            c_int,
            *const u8,
            c_int,
            *const u8,
            *const u8,
            c_int,
            *mut u8,
        ) -> c_int,
    >,
    pub get_cipher: Option<unsafe extern "C" fn(*mut c_void) -> *const c_char>,
    pub get_key_sz: Option<unsafe extern "C" fn(*mut c_void) -> c_int>,
    pub get_iv_sz: Option<unsafe extern "C" fn(*mut c_void) -> c_int>,
    pub get_block_sz: Option<unsafe extern "C" fn(*mut c_void) -> c_int>,
    pub get_hmac_sz: Option<unsafe extern "C" fn(*mut c_void, c_int) -> c_int>,
    pub ctx_init: Option<unsafe extern "C" fn(*mut *mut c_void) -> c_int>,
    pub ctx_free: Option<unsafe extern "C" fn(*mut *mut c_void) -> c_int>,
    pub fips_status: Option<unsafe extern "C" fn(*mut c_void) -> c_int>,
    pub get_provider_version: Option<unsafe extern "C" fn(*mut c_void) -> *const c_char>,
    pub next: *mut SqlcipherProvider,
}

fn catch_sqlite_status(f: impl FnOnce() -> c_int) -> c_int {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).unwrap_or(SQLITE_ERROR)
}

unsafe fn raw_const_slice<'a>(ptr: *const u8, len: c_int) -> Option<&'a [u8]> {
    let len = usize::try_from(len).ok()?;
    if len == 0 {
        Some(&[])
    } else if ptr.is_null() {
        None
    } else {
        // SAFETY: Caller guarantees `ptr` is valid for reading `len` bytes.
        Some(unsafe { slice::from_raw_parts(ptr, len) })
    }
}

unsafe fn raw_mut_slice<'a>(ptr: *mut u8, len: c_int) -> Option<&'a mut [u8]> {
    let len = usize::try_from(len).ok()?;
    if len == 0 {
        Some(&mut [])
    } else if ptr.is_null() {
        None
    } else {
        // SAFETY: Caller guarantees `ptr` is valid for writing `len` bytes.
        Some(unsafe { slice::from_raw_parts_mut(ptr, len) })
    }
}

fn zeroize_bytes(bytes: &mut [u8]) {
    for byte in bytes {
        // SAFETY: `byte` points to a valid, aligned mutable byte.
        unsafe { ptr::write_volatile(byte, 0) };
    }
    compiler_fence(Ordering::SeqCst);
}

unsafe extern "C" fn sqlcipher_awslc_get_provider_name(_ctx: *mut c_void) -> *const c_char {
    c"aws-lc".as_ptr()
}

unsafe extern "C" fn sqlcipher_awslc_get_provider_version(_ctx: *mut c_void) -> *const c_char {
    c"aws-lc-rs".as_ptr()
}

unsafe extern "C" fn sqlcipher_awslc_add_random(
    _ctx: *mut c_void,
    _buffer: *const c_void,
    _length: c_int,
) -> c_int {
    // AWS-LC draws entropy from the operating system CSPRNG (matching
    // SQLCipher's CommonCrypto provider, which treats add_random as a no-op).
    SQLITE_OK
}

unsafe extern "C" fn sqlcipher_awslc_random(
    _ctx: *mut c_void,
    buffer: *mut c_void,
    length: c_int,
) -> c_int {
    catch_sqlite_status(|| {
        // SAFETY: SQLCipher supplies a writable buffer of `length` bytes.
        let Some(out) = (unsafe { raw_mut_slice(buffer.cast::<u8>(), length) }) else {
            return SQLITE_ERROR;
        };
        if out.is_empty() {
            return SQLITE_OK;
        }
        if rand::fill(out).is_ok() {
            SQLITE_OK
        } else {
            SQLITE_ERROR
        }
    })
}

unsafe extern "C" fn sqlcipher_awslc_hmac(
    _ctx: *mut c_void,
    algorithm: c_int,
    hmac_key: *const u8,
    key_sz: c_int,
    in1: *const u8,
    in1_sz: c_int,
    in2: *const u8,
    in2_sz: c_int,
    out: *mut u8,
) -> c_int {
    catch_sqlite_status(|| {
        if in1.is_null() || out.is_null() {
            return SQLITE_ERROR;
        }
        let alg = match algorithm {
            SQLCIPHER_HMAC_SHA1 => HMAC_SHA1_FOR_LEGACY_USE_ONLY,
            SQLCIPHER_HMAC_SHA256 => HMAC_SHA256,
            SQLCIPHER_HMAC_SHA512 => HMAC_SHA512,
            _ => return SQLITE_ERROR,
        };
        // SAFETY: SQLCipher passes readable key and input buffers with matching sizes.
        let Some(key_bytes) = (unsafe { raw_const_slice(hmac_key, key_sz) }) else {
            return SQLITE_ERROR;
        };
        // SAFETY: `in1` was checked non-null; `raw_const_slice` rejects negative lengths.
        let Some(in1_bytes) = (unsafe { raw_const_slice(in1, in1_sz) }) else {
            return SQLITE_ERROR;
        };
        let in2_bytes = if in2.is_null() {
            None
        } else {
            // SAFETY: `in2` is non-null; `raw_const_slice` rejects negative lengths.
            let Some(bytes) = (unsafe { raw_const_slice(in2, in2_sz) }) else {
                return SQLITE_ERROR;
            };
            Some(bytes)
        };

        let key = HmacKey::new(alg, key_bytes);
        let mut hctx = HmacContext::with_key(&key);
        hctx.update(in1_bytes);
        if let Some(second) = in2_bytes {
            hctx.update(second);
        }
        let tag = hctx.sign();
        let tag_bytes = tag.as_ref();
        // SAFETY: SQLCipher sizes `out` to `get_hmac_sz(algorithm)` bytes.
        unsafe {
            ptr::copy_nonoverlapping(tag_bytes.as_ptr(), out, tag_bytes.len());
        }
        SQLITE_OK
    })
}

unsafe extern "C" fn sqlcipher_awslc_kdf(
    _ctx: *mut c_void,
    algorithm: c_int,
    pass: *const u8,
    pass_sz: c_int,
    salt: *const u8,
    salt_sz: c_int,
    workfactor: c_int,
    key_sz: c_int,
    key: *mut u8,
) -> c_int {
    catch_sqlite_status(|| {
        let Some(iterations) = u32::try_from(workfactor).ok().and_then(NonZeroU32::new) else {
            return SQLITE_ERROR;
        };
        let alg = match algorithm {
            SQLCIPHER_PBKDF2_HMAC_SHA1 => PBKDF2_HMAC_SHA1,
            SQLCIPHER_PBKDF2_HMAC_SHA256 => PBKDF2_HMAC_SHA256,
            SQLCIPHER_PBKDF2_HMAC_SHA512 => PBKDF2_HMAC_SHA512,
            _ => return SQLITE_ERROR,
        };
        // SAFETY: SQLCipher supplies readable password/salt buffers and writable key buffer.
        let Some(pass_bytes) = (unsafe { raw_const_slice(pass, pass_sz) }) else {
            return SQLITE_ERROR;
        };
        // SAFETY: SQLCipher supplies a readable salt buffer of `salt_sz` bytes.
        let Some(salt_bytes) = (unsafe { raw_const_slice(salt, salt_sz) }) else {
            return SQLITE_ERROR;
        };
        // SAFETY: SQLCipher supplies a writable output key buffer of `key_sz` bytes.
        let Some(out_bytes) = (unsafe { raw_mut_slice(key, key_sz) }) else {
            return SQLITE_ERROR;
        };
        if out_bytes.is_empty() {
            return SQLITE_OK;
        }
        pbkdf2::derive(alg, iterations, salt_bytes, pass_bytes, out_bytes);
        SQLITE_OK
    })
}

unsafe extern "C" fn sqlcipher_awslc_cipher(
    _ctx: *mut c_void,
    mode: c_int,
    key: *const u8,
    key_sz: c_int,
    iv: *const u8,
    in_ptr: *const u8,
    in_sz: c_int,
    out_ptr: *mut u8,
) -> c_int {
    catch_sqlite_status(|| {
        if key.is_null() || iv.is_null() {
            return SQLITE_ERROR;
        }
        if usize::try_from(key_sz).ok() != Some(AES_256_KEY_LEN) {
            return SQLITE_ERROR;
        }
        let Ok(len) = usize::try_from(in_sz) else {
            return SQLITE_ERROR;
        };
        if !len.is_multiple_of(AES_BLOCK_LEN) {
            return SQLITE_ERROR;
        }
        if mode != SQLCIPHER_DECRYPT && mode != SQLCIPHER_ENCRYPT {
            return SQLITE_ERROR;
        }
        if len == 0 {
            return SQLITE_OK;
        }
        if in_ptr.is_null() || out_ptr.is_null() {
            return SQLITE_ERROR;
        }

        // SAFETY: `key` was verified non-null and `key_sz == AES_256_KEY_LEN`.
        let key_bytes = unsafe { slice::from_raw_parts(key, AES_256_KEY_LEN) };
        let Ok(unbound) = UnboundCipherKey::new(&AES_256, key_bytes) else {
            return SQLITE_ERROR;
        };

        let mut iv_bytes = [0u8; IV_LEN_128_BIT];
        // SAFETY: `iv` was verified non-null and SQLCipher provides `get_iv_sz()` (16) bytes.
        unsafe {
            ptr::copy_nonoverlapping(iv, iv_bytes.as_mut_ptr(), IV_LEN_128_BIT);
        }

        // SAFETY: `in_ptr` and `out_ptr` are valid for `len` bytes; `ptr::copy`
        // safely supports both disjoint and overlapping/in-place buffers.
        let out_slice = unsafe {
            ptr::copy(in_ptr, out_ptr, len);
            slice::from_raw_parts_mut(out_ptr, len)
        };

        let result = match mode {
            SQLCIPHER_ENCRYPT => EncryptingKey::cbc(unbound).and_then(|enc| {
                enc.less_safe_encrypt(
                    out_slice,
                    EncryptionContext::Iv128(FixedLength::from(iv_bytes)),
                )
                .map(|_| ())
            }),
            SQLCIPHER_DECRYPT => DecryptingKey::cbc(unbound).and_then(|dec| {
                dec.decrypt(
                    out_slice,
                    DecryptionContext::Iv128(FixedLength::from(iv_bytes)),
                )
                .map(|_| ())
            }),
            _ => unreachable!(),
        };
        zeroize_bytes(&mut iv_bytes);

        if result.is_ok() {
            SQLITE_OK
        } else {
            SQLITE_ERROR
        }
    })
}

unsafe extern "C" fn sqlcipher_awslc_get_cipher(_ctx: *mut c_void) -> *const c_char {
    c"aes-256-cbc".as_ptr()
}

unsafe extern "C" fn sqlcipher_awslc_get_key_sz(_ctx: *mut c_void) -> c_int {
    AES_256_KEY_LEN as c_int
}

unsafe extern "C" fn sqlcipher_awslc_get_iv_sz(_ctx: *mut c_void) -> c_int {
    AES_CBC_IV_LEN as c_int
}

unsafe extern "C" fn sqlcipher_awslc_get_block_sz(_ctx: *mut c_void) -> c_int {
    AES_BLOCK_LEN as c_int
}

unsafe extern "C" fn sqlcipher_awslc_get_hmac_sz(_ctx: *mut c_void, algorithm: c_int) -> c_int {
    match algorithm {
        SQLCIPHER_HMAC_SHA1 => HMAC_SHA1_FOR_LEGACY_USE_ONLY.tag_len() as c_int,
        SQLCIPHER_HMAC_SHA256 => HMAC_SHA256.tag_len() as c_int,
        SQLCIPHER_HMAC_SHA512 => HMAC_SHA512.tag_len() as c_int,
        _ => 0,
    }
}

unsafe extern "C" fn sqlcipher_awslc_ctx_init(_ctx: *mut *mut c_void) -> c_int {
    SQLITE_OK
}

unsafe extern "C" fn sqlcipher_awslc_ctx_free(_ctx: *mut *mut c_void) -> c_int {
    SQLITE_OK
}

unsafe extern "C" fn sqlcipher_awslc_fips_status(_ctx: *mut c_void) -> c_int {
    0
}

/// Entrypoint invoked by `sqlcipher_extra_init` when compiled with
/// `-DSQLCIPHER_CRYPTO_CUSTOM=sqlcipher_awslc_setup`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sqlcipher_awslc_setup(provider: *mut SqlcipherProvider) -> c_int {
    catch_sqlite_status(|| {
        if provider.is_null() {
            return SQLITE_ERROR;
        }
        // SAFETY: SQLCipher allocates a valid `sqlcipher_provider` before calling setup.
        let p = unsafe { &mut *provider };
        p.init = None;
        p.shutdown = None;
        p.get_provider_name = Some(sqlcipher_awslc_get_provider_name);
        p.add_random = Some(sqlcipher_awslc_add_random);
        p.random = Some(sqlcipher_awslc_random);
        p.hmac = Some(sqlcipher_awslc_hmac);
        p.kdf = Some(sqlcipher_awslc_kdf);
        p.cipher = Some(sqlcipher_awslc_cipher);
        p.get_cipher = Some(sqlcipher_awslc_get_cipher);
        p.get_key_sz = Some(sqlcipher_awslc_get_key_sz);
        p.get_iv_sz = Some(sqlcipher_awslc_get_iv_sz);
        p.get_block_sz = Some(sqlcipher_awslc_get_block_sz);
        p.get_hmac_sz = Some(sqlcipher_awslc_get_hmac_sz);
        p.ctx_init = Some(sqlcipher_awslc_ctx_init);
        p.ctx_free = Some(sqlcipher_awslc_ctx_free);
        p.fips_status = Some(sqlcipher_awslc_fips_status);
        p.get_provider_version = Some(sqlcipher_awslc_get_provider_version);
        p.next = ptr::null_mut();
        SQLITE_OK
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::ffi::CStr;
    use std::ffi::CString;

    fn decode_hex(hex: &str) -> Vec<u8> {
        assert_eq!(hex.len() % 2, 0);
        hex.as_bytes()
            .chunks_exact(2)
            .map(|pair| {
                let s = core::str::from_utf8(pair).unwrap();
                u8::from_str_radix(s, 16).unwrap()
            })
            .collect()
    }

    #[test]
    fn provider_metadata_and_setup_match_sqlcipher_4() {
        let mut provider = SqlcipherProvider {
            init: None,
            shutdown: None,
            get_provider_name: None,
            add_random: None,
            random: None,
            hmac: None,
            kdf: None,
            cipher: None,
            get_cipher: None,
            get_key_sz: None,
            get_iv_sz: None,
            get_block_sz: None,
            get_hmac_sz: None,
            ctx_init: None,
            ctx_free: None,
            fips_status: None,
            get_provider_version: None,
            next: ptr::null_mut(),
        };
        assert_eq!(
            unsafe { sqlcipher_awslc_setup(ptr::null_mut()) },
            SQLITE_ERROR
        );
        assert_eq!(unsafe { sqlcipher_awslc_setup(&mut provider) }, SQLITE_OK);
        let name =
            unsafe { CStr::from_ptr((provider.get_provider_name.unwrap())(ptr::null_mut())) };
        let version =
            unsafe { CStr::from_ptr((provider.get_provider_version.unwrap())(ptr::null_mut())) };
        let cipher = unsafe { CStr::from_ptr((provider.get_cipher.unwrap())(ptr::null_mut())) };
        assert_eq!(name.to_str().unwrap(), "aws-lc");
        assert_eq!(version.to_str().unwrap(), "aws-lc-rs");
        assert_eq!(cipher.to_str().unwrap(), "aes-256-cbc");
        assert_eq!(
            unsafe { (provider.get_key_sz.unwrap())(ptr::null_mut()) },
            32
        );
        assert_eq!(
            unsafe { (provider.get_iv_sz.unwrap())(ptr::null_mut()) },
            16
        );
        assert_eq!(
            unsafe { (provider.get_block_sz.unwrap())(ptr::null_mut()) },
            16
        );
        assert_eq!(
            unsafe { (provider.get_hmac_sz.unwrap())(ptr::null_mut(), SQLCIPHER_HMAC_SHA1) },
            20
        );
        assert_eq!(
            unsafe { (provider.get_hmac_sz.unwrap())(ptr::null_mut(), SQLCIPHER_HMAC_SHA256) },
            32
        );
        assert_eq!(
            unsafe { (provider.get_hmac_sz.unwrap())(ptr::null_mut(), SQLCIPHER_HMAC_SHA512) },
            64
        );
        assert_eq!(
            unsafe { (provider.get_hmac_sz.unwrap())(ptr::null_mut(), 99) },
            0
        );
        assert_eq!(
            unsafe { (provider.fips_status.unwrap())(ptr::null_mut()) },
            0
        );
    }

    #[test]
    fn aes_256_cbc_matches_nist_sp800_38a_and_handles_in_place_buffers() {
        // NIST SP 800-38A F.2.5 / F.2.6 (AES-256-CBC).
        let key = decode_hex("603deb1015ca71be2b73aef0857d77811f352c073b6108d72d9810a30914dff4");
        let iv = decode_hex("000102030405060708090a0b0c0d0e0f");
        let plaintext = decode_hex(
            "6bc1bee22e409f96e93d7e117393172aae2d8a571e03ac9c9eb76fac45af8e51\
             30c81c46a35ce411e5fbc1191a0a52eff69f2445df4f9b17ad2b417be66c3710",
        );
        let expected_ciphertext = decode_hex(
            "f58c4c04d6e5f1ba779eabfb5f7bfbd69cfc4e967edb808d679f777bc6702c7d\
             39f23369a9d9bacfa530e26304231461b2eb05e2c39be9fcda6c19078c6a9d1b",
        );

        let mut out = vec![0u8; plaintext.len()];
        assert_eq!(
            unsafe {
                sqlcipher_awslc_cipher(
                    ptr::null_mut(),
                    SQLCIPHER_ENCRYPT,
                    key.as_ptr(),
                    key.len() as c_int,
                    iv.as_ptr(),
                    plaintext.as_ptr(),
                    plaintext.len() as c_int,
                    out.as_mut_ptr(),
                )
            },
            SQLITE_OK
        );
        assert_eq!(out, expected_ciphertext);

        // In-place decrypt (in_ptr == out_ptr).
        assert_eq!(
            unsafe {
                sqlcipher_awslc_cipher(
                    ptr::null_mut(),
                    SQLCIPHER_DECRYPT,
                    key.as_ptr(),
                    key.len() as c_int,
                    iv.as_ptr(),
                    out.as_ptr(),
                    out.len() as c_int,
                    out.as_mut_ptr(),
                )
            },
            SQLITE_OK
        );
        assert_eq!(out, plaintext);

        // Invalid lengths, keys, and modes are rejected cleanly.
        assert_eq!(
            unsafe {
                sqlcipher_awslc_cipher(
                    ptr::null_mut(),
                    SQLCIPHER_ENCRYPT,
                    key.as_ptr(),
                    16,
                    iv.as_ptr(),
                    plaintext.as_ptr(),
                    plaintext.len() as c_int,
                    out.as_mut_ptr(),
                )
            },
            SQLITE_ERROR
        );
        assert_eq!(
            unsafe {
                sqlcipher_awslc_cipher(
                    ptr::null_mut(),
                    SQLCIPHER_ENCRYPT,
                    key.as_ptr(),
                    32,
                    iv.as_ptr(),
                    plaintext.as_ptr(),
                    15,
                    out.as_mut_ptr(),
                )
            },
            SQLITE_ERROR
        );
        assert_eq!(
            unsafe {
                sqlcipher_awslc_cipher(
                    ptr::null_mut(),
                    42,
                    key.as_ptr(),
                    32,
                    iv.as_ptr(),
                    plaintext.as_ptr(),
                    16,
                    out.as_mut_ptr(),
                )
            },
            SQLITE_ERROR
        );
    }

    #[test]
    fn hmac_matches_rfc_vectors_and_two_part_inputs() {
        // RFC 4231 Test Case 2: key = "Jefe", data = "what do ya want for nothing?"
        let key = b"Jefe";
        let part1 = b"what do ya want ";
        let part2 = b"for nothing?";

        let expected_sha256 =
            decode_hex("5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
        let expected_sha512 = decode_hex(
            "164b7a7bfcf819e2e395fbe73b56e0a387bd64222e831fd610270cd7ea250554\
             9758bf75c05a994a6d034f65f8f0e6fdcaeab1a34d4a6b4b636e070a38bce737",
        );
        // RFC 2202 Test Case 2
        let expected_sha1 = decode_hex("effcdf6ae5eb2fa2d27416d5f184df9c259a7c79");

        let mut out256 = [0u8; 32];
        assert_eq!(
            unsafe {
                sqlcipher_awslc_hmac(
                    ptr::null_mut(),
                    SQLCIPHER_HMAC_SHA256,
                    key.as_ptr(),
                    key.len() as c_int,
                    part1.as_ptr(),
                    part1.len() as c_int,
                    part2.as_ptr(),
                    part2.len() as c_int,
                    out256.as_mut_ptr(),
                )
            },
            SQLITE_OK
        );
        assert_eq!(out256.as_slice(), expected_sha256.as_slice());

        let mut out512 = [0u8; 64];
        assert_eq!(
            unsafe {
                sqlcipher_awslc_hmac(
                    ptr::null_mut(),
                    SQLCIPHER_HMAC_SHA512,
                    key.as_ptr(),
                    key.len() as c_int,
                    part1.as_ptr(),
                    part1.len() as c_int,
                    part2.as_ptr(),
                    part2.len() as c_int,
                    out512.as_mut_ptr(),
                )
            },
            SQLITE_OK
        );
        assert_eq!(out512.as_slice(), expected_sha512.as_slice());

        let mut out1 = [0u8; 20];
        assert_eq!(
            unsafe {
                sqlcipher_awslc_hmac(
                    ptr::null_mut(),
                    SQLCIPHER_HMAC_SHA1,
                    key.as_ptr(),
                    key.len() as c_int,
                    part1.as_ptr(),
                    part1.len() as c_int,
                    part2.as_ptr(),
                    part2.len() as c_int,
                    out1.as_mut_ptr(),
                )
            },
            SQLITE_OK
        );
        assert_eq!(out1.as_slice(), expected_sha1.as_slice());

        // Empty key / single-part input succeeds; null in1 / invalid algorithm fails.
        assert_eq!(
            unsafe {
                sqlcipher_awslc_hmac(
                    ptr::null_mut(),
                    SQLCIPHER_HMAC_SHA256,
                    ptr::null(),
                    0,
                    b"".as_ptr(),
                    0,
                    ptr::null(),
                    0,
                    out256.as_mut_ptr(),
                )
            },
            SQLITE_OK
        );
        assert_eq!(
            unsafe {
                sqlcipher_awslc_hmac(
                    ptr::null_mut(),
                    SQLCIPHER_HMAC_SHA256,
                    key.as_ptr(),
                    key.len() as c_int,
                    ptr::null(),
                    0,
                    ptr::null(),
                    0,
                    out256.as_mut_ptr(),
                )
            },
            SQLITE_ERROR
        );
    }

    #[test]
    fn kdf_matches_rfc_vectors_and_validates_bounds() {
        // RFC 6070 Test Case 1 (PBKDF2-HMAC-SHA1, c=1)
        let mut dk1 = [0u8; 20];
        assert_eq!(
            unsafe {
                sqlcipher_awslc_kdf(
                    ptr::null_mut(),
                    SQLCIPHER_PBKDF2_HMAC_SHA1,
                    b"password".as_ptr(),
                    8,
                    b"salt".as_ptr(),
                    4,
                    1,
                    20,
                    dk1.as_mut_ptr(),
                )
            },
            SQLITE_OK
        );
        assert_eq!(
            dk1.as_slice(),
            decode_hex("0c60c80f961f0e71f3a9b524af6012062fe037a6").as_slice()
        );

        // PBKDF2-HMAC-SHA256 ("password", "salt", c=1, dkLen=32)
        let mut dk256 = [0u8; 32];
        assert_eq!(
            unsafe {
                sqlcipher_awslc_kdf(
                    ptr::null_mut(),
                    SQLCIPHER_PBKDF2_HMAC_SHA256,
                    b"password".as_ptr(),
                    8,
                    b"salt".as_ptr(),
                    4,
                    1,
                    32,
                    dk256.as_mut_ptr(),
                )
            },
            SQLITE_OK
        );
        assert_eq!(
            dk256.as_slice(),
            decode_hex("120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b")
                .as_slice()
        );

        // PBKDF2-HMAC-SHA512 ("password", "salt", c=2, dkLen=32)
        let mut dk512 = [0u8; 32];
        assert_eq!(
            unsafe {
                sqlcipher_awslc_kdf(
                    ptr::null_mut(),
                    SQLCIPHER_PBKDF2_HMAC_SHA512,
                    b"password".as_ptr(),
                    8,
                    b"salt".as_ptr(),
                    4,
                    2,
                    32,
                    dk512.as_mut_ptr(),
                )
            },
            SQLITE_OK
        );
        assert_eq!(
            dk512.as_slice(),
            decode_hex("e1d9c16aa681708a45f5c7c4e215ceb66e011a2e9f0040713f18aefdb866d53c")
                .as_slice()
        );

        // Zero workfactor and negative lengths fail cleanly.
        assert_eq!(
            unsafe {
                sqlcipher_awslc_kdf(
                    ptr::null_mut(),
                    SQLCIPHER_PBKDF2_HMAC_SHA512,
                    b"password".as_ptr(),
                    8,
                    b"salt".as_ptr(),
                    4,
                    0,
                    32,
                    dk512.as_mut_ptr(),
                )
            },
            SQLITE_ERROR
        );
    }

    #[test]
    fn random_fills_entropy_and_rejects_invalid_args() {
        let mut a = [0u8; 32];
        let mut b = [0u8; 32];
        assert_eq!(
            unsafe { sqlcipher_awslc_random(ptr::null_mut(), a.as_mut_ptr().cast(), 32) },
            SQLITE_OK
        );
        assert_eq!(
            unsafe { sqlcipher_awslc_random(ptr::null_mut(), b.as_mut_ptr().cast(), 32) },
            SQLITE_OK
        );
        assert_ne!(a, [0u8; 32]);
        assert_ne!(a, b);
        assert_eq!(
            unsafe { sqlcipher_awslc_random(ptr::null_mut(), ptr::null_mut(), 0) },
            SQLITE_OK
        );
        assert_eq!(
            unsafe { sqlcipher_awslc_random(ptr::null_mut(), ptr::null_mut(), 16) },
            SQLITE_ERROR
        );
        assert_eq!(
            unsafe { sqlcipher_awslc_random(ptr::null_mut(), a.as_mut_ptr().cast(), -1) },
            SQLITE_ERROR
        );
    }

    unsafe fn query_single_text(db: *mut crate::sqlite3, sql: &str) -> Result<String, c_int> {
        let sql_c = CString::new(sql).unwrap();
        let mut stmt: *mut crate::sqlite3_stmt = ptr::null_mut();
        let rc = unsafe {
            crate::sqlite3_prepare_v2(db, sql_c.as_ptr(), -1, &mut stmt, ptr::null_mut())
        };
        if rc != SQLITE_OK {
            return Err(rc);
        }
        let step_rc = unsafe { crate::sqlite3_step(stmt) };
        let value = if step_rc == crate::SQLITE_ROW {
            let ptr = unsafe { crate::sqlite3_column_text(stmt, 0) };
            if ptr.is_null() {
                Ok(String::new())
            } else {
                Ok(unsafe { CStr::from_ptr(ptr.cast::<c_char>()) }
                    .to_string_lossy()
                    .into_owned())
            }
        } else {
            Err(step_rc)
        };
        unsafe { crate::sqlite3_finalize(stmt) };
        value
    }

    unsafe fn exec_sql(db: *mut crate::sqlite3, sql: &str) -> c_int {
        let sql_c = CString::new(sql).unwrap();
        unsafe { crate::sqlite3_exec(db, sql_c.as_ptr(), None, ptr::null_mut(), ptr::null_mut()) }
    }

    #[test]
    fn sqlcipher_end_to_end_encryption_and_reopen_with_awslc() {
        let dir =
            std::env::temp_dir().join(format!("libsqlite3-sys-awslc-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("encrypted.sqlite3");
        let db_path_c = CString::new(db_path.to_str().unwrap()).unwrap();
        let raw_key = "x'0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'";
        let wrong_key = "x'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210'";

        // 1. Create and populate an encrypted WAL database using a raw 256-bit key.
        let mut db: *mut crate::sqlite3 = ptr::null_mut();
        assert_eq!(
            unsafe {
                crate::sqlite3_open_v2(
                    db_path_c.as_ptr(),
                    &mut db,
                    crate::SQLITE_OPEN_READWRITE | crate::SQLITE_OPEN_CREATE,
                    ptr::null(),
                )
            },
            SQLITE_OK
        );
        assert_eq!(
            unsafe { exec_sql(db, &format!("PRAGMA key = \"{raw_key}\";")) },
            SQLITE_OK
        );
        assert_eq!(
            unsafe { query_single_text(db, "PRAGMA cipher_version;") }.unwrap(),
            "4.21.0 community"
        );
        assert_eq!(
            unsafe { query_single_text(db, "PRAGMA cipher_provider;") }.unwrap(),
            "aws-lc"
        );
        assert_eq!(
            unsafe { query_single_text(db, "PRAGMA cipher;") }.unwrap(),
            "aes-256-cbc"
        );
        assert_eq!(
            unsafe {
                exec_sql(
                    db,
                    "PRAGMA journal_mode = WAL;
                     CREATE TABLE secrets (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
                     INSERT INTO secrets VALUES (1, 'tungstn-awslc-secret-fixture');",
                )
            },
            SQLITE_OK
        );
        assert_eq!(unsafe { crate::sqlite3_close(db) }, SQLITE_OK);

        // 2. Verify ciphertext on disk contains neither SQLite magic nor plaintext.
        let on_disk = std::fs::read(&db_path).unwrap();
        assert!(!on_disk.starts_with(b"SQLite format 3\0"));
        assert!(
            !on_disk
                .windows(b"tungstn-awslc-secret-fixture".len())
                .any(|w| w == b"tungstn-awslc-secret-fixture")
        );

        // 3. Wrong key must fail with SQLITE_NOTADB.
        let mut db_wrong: *mut crate::sqlite3 = ptr::null_mut();
        assert_eq!(
            unsafe {
                crate::sqlite3_open_v2(
                    db_path_c.as_ptr(),
                    &mut db_wrong,
                    crate::SQLITE_OPEN_READONLY,
                    ptr::null(),
                )
            },
            SQLITE_OK
        );
        assert_eq!(
            unsafe { exec_sql(db_wrong, &format!("PRAGMA key = \"{wrong_key}\";")) },
            SQLITE_OK
        );
        assert_eq!(
            unsafe { query_single_text(db_wrong, "SELECT body FROM secrets WHERE id = 1;") },
            Err(crate::SQLITE_NOTADB)
        );
        assert_eq!(unsafe { crate::sqlite3_close(db_wrong) }, SQLITE_OK);

        // 4. Correct key decrypts, passes PRAGMA integrity_check, and supports PRAGMA rekey.
        let mut db_ok: *mut crate::sqlite3 = ptr::null_mut();
        assert_eq!(
            unsafe {
                crate::sqlite3_open_v2(
                    db_path_c.as_ptr(),
                    &mut db_ok,
                    crate::SQLITE_OPEN_READWRITE,
                    ptr::null(),
                )
            },
            SQLITE_OK
        );
        assert_eq!(
            unsafe { exec_sql(db_ok, &format!("PRAGMA key = \"{raw_key}\";")) },
            SQLITE_OK
        );
        assert_eq!(
            unsafe { query_single_text(db_ok, "PRAGMA integrity_check;") }.unwrap(),
            "ok"
        );
        assert_eq!(
            unsafe { query_single_text(db_ok, "SELECT body FROM secrets WHERE id = 1;") }.unwrap(),
            "tungstn-awslc-secret-fixture"
        );
        // Exercise passphrase-derived PBKDF2-HMAC-SHA512 via PRAGMA rekey.
        assert_eq!(
            unsafe { exec_sql(db_ok, "PRAGMA rekey = 'passphrase-kdf-fixture';") },
            SQLITE_OK
        );
        assert_eq!(unsafe { crate::sqlite3_close(db_ok) }, SQLITE_OK);

        let mut db_rekeyed: *mut crate::sqlite3 = ptr::null_mut();
        assert_eq!(
            unsafe {
                crate::sqlite3_open_v2(
                    db_path_c.as_ptr(),
                    &mut db_rekeyed,
                    crate::SQLITE_OPEN_READONLY,
                    ptr::null(),
                )
            },
            SQLITE_OK
        );
        assert_eq!(
            unsafe { exec_sql(db_rekeyed, "PRAGMA key = 'passphrase-kdf-fixture';") },
            SQLITE_OK
        );
        assert_eq!(
            unsafe { query_single_text(db_rekeyed, "PRAGMA integrity_check;") }.unwrap(),
            "ok"
        );
        assert_eq!(
            unsafe { query_single_text(db_rekeyed, "SELECT body FROM secrets WHERE id = 1;") }
                .unwrap(),
            "tungstn-awslc-secret-fixture"
        );
        assert_eq!(unsafe { crate::sqlite3_close(db_rekeyed) }, SQLITE_OK);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
