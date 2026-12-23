This directory is a locally patched copy of `libsqlite3-sys` `0.40.0` from
crates.io (SHA-256
`b06e69070b7e12262b0cd90832f0a7396f142a2b330181255562decf9f0c6215`), distributed
under the MIT License (see `LICENSE`).

## Local Tungstn changes

- Pins `sqlcipher-src` to `=421.0.0` (SQLCipher 4.21.0 / SQLite 3.54.1),
  retaining SQLCipher 4.21.0 rather than downgrading to upstream `0.40.0`'s
  `=420.0.0` while preserving the SQLite 3.54.1 / `RUSTSEC-2026-0502` fix
  (verified ABI-compatible with `sqlcipher/bindgen_bundled_version.rs` and
  `struct sqlcipher_provider` in `src/sqlcipher_awslc.rs`).
- Adds an opt-in `bundled-sqlcipher-aws-lc` Cargo feature (mutually exclusive
  with `bundled-sqlcipher-vendored-openssl`) that compiles SQLCipher 4.21.0
  from `sqlcipher-src` with `-DSQLCIPHER_CRYPTO_CUSTOM=sqlcipher_awslc_setup`
  and implements the `sqlcipher_provider` vtable in `src/sqlcipher_awslc.rs`
  using `aws-lc-rs`.
- Why: On Windows MSVC builds, `tungstn-node` statically links `libwebrtc`
  (which embeds BoringSSL with unprefixed OpenSSL C symbols such as
  `EVP_aes_256_gcm`, `EVP_sha256`, `AES_encrypt`, and `SHA256_Init`).
  Enabling `rusqlite/bundled-sqlcipher-vendored-openssl` statically linked
  OpenSSL 3.6.3 into the same binary, causing >1,200 `LNK2005` duplicate-symbol
  errors (and OpenSSL vs BoringSSL structs are ABI-incompatible).
  `aws-lc-sys` version-prefixes every C/assembly symbol (`aws_lc_0_47_0_*`),
  eliminating the link collision completely while preserving full SQLCipher 4
  database format compatibility (`AES-256-CBC`, `HMAC-SHA512`,
  `PBKDF2-HMAC-SHA512`, plus SHA-1/SHA-256 compatibility modes) with
  hardware-accelerated, constant-time cryptography and OS CSPRNG entropy.
- Omits the unused 9.2 MB plain-SQLite `sqlite3/` amalgamation and pre-3.45
  `bindgen-bindings/` files because Tungstn exclusively builds with
  `bundled-sqlcipher` (`sqlcipher-src`).
