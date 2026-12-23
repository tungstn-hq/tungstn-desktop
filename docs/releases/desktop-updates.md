# Installing and updating Tungstn Desktop

Quit the old version before installing. Keep your existing Tungstn profile and operating-system keyring. Your account, encrypted history and saved drafts use the same locations after the upgrade.

- **Windows x64.** Run the NSIS `.exe` installer. Keep the existing user or machine scope. In FOSS Ed25519-verified releases, the first browser download may display a Windows SmartScreen prompt (**More info → Run anyway**) and installs per-user (custom directories supported); subsequent in-app updates are Ed25519-verified and silent. In Authenticode-signed releases, both per-user and machine-wide (`Program Files\Tungstn Desktop`) installations are supported; a legacy machine installation in a custom directory requires administrator migration before updating, and a machine-wide update may ask for administrator approval.
- **macOS with Apple silicon.** Open the DMG and copy `Tungstn Desktop.app` into `/Applications` or a writable `~/Applications` folder. Replace the older app, eject the DMG, and launch the installed copy. For ad-hoc signed FOSS releases, clear browser quarantine once after the first download (`xattr -cr "/Applications/Tungstn Desktop.app"` or **System Settings → Privacy & Security → Open Anyway**); subsequent in-app updates download directly without quarantine and do not trigger Gatekeeper, though macOS may re-prompt for microphone, camera, screen recording, Input Monitoring, or Keychain access when the ad-hoc code signature hash changes. For Developer ID notarized releases, only the initial transition to Developer ID signing may prompt for Keychain, microphone, or screen recording permissions.
- **Linux x64.** Save the AppImage to a stable location such as `~/Applications/Tungstn.AppImage`, make it executable and open it. Use the account and desktop keyring you used with the previous tarball. The image and its directory must be writable by that user.

Choose **Automatic update behavior** in **Settings → Behavior & Media → App behavior**. The choice applies to all accounts in this desktop profile.

- **Auto-update** is the default. Tungstn checks and downloads in the background. Choosing **Quit** installs a ready update on installations that support silent updates and leaves the app closed.
- **Download only** checks and downloads in the background. Choose **Restart to update** in the title bar to install.
- **Disable automatic updates** stops background checks and downloads. Choose **Check for updates** to download manually and **Restart to update** to install.

You can check progress or retry in **Settings → About**. During a call, screen share or file transfer you can choose **Keep working**. Closing to the tray keeps the session running.

### Verifying downloads manually (`SHA256SUMS` + `SHA256SUMS.sig`)

Every release publishes `SHA256SUMS` (sorted SHA-256 checksums for all installers, DMG, update manifests, `.sig` files, source archives, and `provenance.json`) alongside a detached 64-byte Ed25519 signature (`SHA256SUMS.sig`) made with the same offline release key embedded in the desktop app (`TUNGSTN_RELEASE_PUBLIC_KEY`, base64 DER SubjectPublicKeyInfo):

```sh
# 1. Verify the Ed25519 signature over SHA256SUMS using OpenSSL (convert base64 SPKI DER to PEM first)
printf '%s\n' "$TUNGSTN_RELEASE_PUBLIC_KEY" | base64 -d | openssl pkey -inform DER -pubin -out release-pub.pem
openssl pkeyutl -verify -pubin -inkey release-pub.pem -rawin -in SHA256SUMS -sigfile SHA256SUMS.sig

# 2. Verify the downloaded installer digest against SHA256SUMS
sha256sum --ignore-missing -c SHA256SUMS   # Linux (use `shasum -a 256 --ignore-missing -c SHA256SUMS` on macOS)
```

The full installers are also available for repair. The matching source archive includes Tungstn, its lockfiles, local patches and build scripts. Each platform has a companion archive of third-party sources, dependency inventory and notices. It includes the WebRTC sources, platform build arguments and generated license, the FFmpeg revisions used by Electron and WebRTC, and the credits exported by the bundled OpenMPT player. The provenance file identifies the source commit, workflow run and build artifacts.

<!-- operations -->

## Release versioning

Desktop releases target `YYYY.M.PATCH` CalVer in `desktop/package.json`, with matching protected Git tags prefixed with `v`:

- `YYYY` is the 4-digit year.
- `M` is the unpadded calendar month (`1`–`12`).
- `PATCH` is a 0-indexed release counter for that month (`.0` for the first release of the month, `.1`, `.2`, and so on for subsequent releases), for example `2026.11.0`, `2026.11.1`, and `2027.1.0`.

Never zero-pad any component. Zero-padded months or patch numbers such as `2026.01.0` are rejected by the strict 3-part integer validator in `desktop/shared/desktop-release.cjs` (`stableVersion`) and `.github/workflows/desktop-build.yml`.

CalVer releases remain compatible with existing `0.1.x` auto-updates because numeric comparison orders them strictly higher (`compareVersions("2026.11.0", "0.1.1") > 0`). Every component also stays within the 16-bit (`<= 65535`) field limit of Windows PE `VERSIONINFO` resources.

The Rust workspace version in `Cargo.toml` remains independent of the desktop CalVer release version.

## Preparing the distribution repository

Configure a public GitHub Releases repository. Enable immutable releases in its settings and supply a prior public release asset for the anonymous download preflight. An asset on a prerelease is sufficient to bootstrap a new feed. Protect stable version tags in the source repository and restrict the signing and publishing environments to those tags. A private source repository can publish to a separate public distribution repository.

Set the following repository variables. The build and publishing jobs must see the same values.

| Variable | Value |
| --- | --- |
| `TUNGSTN_RELEASE_REPOSITORY` | Public owner/repository |
| `TUNGSTN_RELEASE_PUBLIC_KEY` | Base64 DER SubjectPublicKeyInfo for the Ed25519 release public key embedded on all three platforms (`TUNGSTN_LINUX_PUBLIC_KEY` is still accepted as a backwards-compatible fallback) |
| `TUNGSTN_MAC_SIGNING_MODE` | Explicit macOS signing mode: `developer-id` (default, fail-closed) or `adhoc` (FOSS Ed25519 mode with `-` signing and atomic `.app` swapper) |
| `TUNGSTN_WINDOWS_SIGNING_MODE` | Explicit Windows signing mode: `authenticode` (default, fail-closed) or `ed25519` (FOSS per-user-only NSIS mode verified by Ed25519 + SHA-512 + PE version/identity) |
| `TUNGSTN_WINDOWS_PUBLISHER` | Required only when `TUNGSTN_WINDOWS_SIGNING_MODE=authenticode`: full Authenticode subject DN, exactly as returned by the signing certificate's Windows `Subject` property, including all attributes |
| `TUNGSTN_MAC_CODESIGN_IDENTITY`, `APPLE_TEAM_ID` | Required only when `TUNGSTN_MAC_SIGNING_MODE=developer-id`: full Developer ID Application identity and matching Apple team (in `adhoc` mode CI automatically passes `-`) |
| `TUNGSTN_QUALIFIED_QUIT_PLATFORMS` | Comma-separated `linux`, `win32` or `darwin`, only after native tests confirm that deliberate Quit installs silently and leaves the app closed |
| `DESKTOP_RELEASE_APP_ID` | GitHub App installed on the distribution repository with Contents write and Administration read |

### Signing modes & secrets

Signing mode defaults are strictly fail-closed: omitting `TUNGSTN_MAC_SIGNING_MODE` or `TUNGSTN_WINDOWS_SIGNING_MODE` requires full OS code signing (`developer-id` / `authenticode`) and hard-fails if signing certificates or variables are missing. Never expect a build to silently fall back to unsigned or ad-hoc packaging.

- **FOSS Ed25519 mode** (`TUNGSTN_MAC_SIGNING_MODE=adhoc`, `TUNGSTN_WINDOWS_SIGNING_MODE=ed25519`):
  - No paid Apple Developer ID or Windows Authenticode certificates are required in `desktop-signing`.
  - The `desktop-release` environment supplies `DESKTOP_RELEASE_APP_PRIVATE_KEY` and `TUNGSTN_RELEASE_PRIVATE_KEY` (base64 DER PKCS#8 Ed25519; `TUNGSTN_LINUX_PRIVATE_KEY` remains supported as a fallback).
  - Promotion signs `latest-linux.yml.sig`, `latest.yml.sig`, `latest-mac.yml.sig`, and `SHA256SUMS.sig` with the offline Ed25519 key.
  - Windows packages as per-user-only NSIS (`perMachine: false`, `allowElevation: false`; `/allusers` and elevated execution exit with code `5`). macOS packages with ad-hoc (`-`) signing (`notarize: false`, `hardenedRuntime: false`) and uses `MacEd25519Updater` + atomic `.app` bundle swap instead of Squirrel.Mac.
- **Full OS-signed mode** (`TUNGSTN_MAC_SIGNING_MODE=developer-id`, `TUNGSTN_WINDOWS_SIGNING_MODE=authenticode`):
  - The `desktop-signing` environment supplies `MAC_CERTIFICATE_P12`, `MAC_CERTIFICATE_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `WINDOWS_CERTIFICATE_P12`, and `WINDOWS_CERTIFICATE_PASSWORD` (both P12 secrets base64 encoded).
  - Ed25519 manifest verification remains enabled on all three platforms alongside Developer ID / notarization (macOS Squirrel.Mac) and Authenticode + helper signer pinning (Windows per-user and machine-wide installs).
- **Upgrading independently to SignPath Foundation (Windows) and/or Apple Developer ID (macOS):**
  - Because Ed25519 manifest signing stays enabled in every mode, you can adopt Windows Authenticode (e.g., SignPath Foundation) and Apple Developer ID independently at any time by flipping `TUNGSTN_WINDOWS_SIGNING_MODE=authenticode` or `TUNGSTN_MAC_SIGNING_MODE=developer-id` and supplying the corresponding variables/secrets.
  - Existing FOSS `ed25519` Windows (per-user) and `adhoc` macOS clients automatically verify the Ed25519-signed manifest and upgrade **in place** onto the newly OS-signed release with no manual reinstall required. Once an Authenticode-signed Windows helper is installed, it permanently enforces Authenticode + matching signer certificate pinning (it will never downgrade to unsigned verification).
- **Key rotation:** Keep private signing keys outside the client and source tree. For an Authenticode Windows certificate rotation, distribute the first installer signed with the replacement certificate manually (the installed helper pins its own leaf certificate). For an Ed25519 release key rotation, sign the transition release with the old private key, set `TUNGSTN_RELEASE_SIGNING_PUBLIC_KEY` (or legacy `TUNGSTN_LINUX_SIGNING_PUBLIC_KEY`) to the old public key, and set `TUNGSTN_RELEASE_PUBLIC_KEY` to the new public key embedded in the transition binaries; switch to the new private key for subsequent releases and keep the transition installer available for installations that skip it.

## Qualifying a release

Use an isolated public distribution repository and separate signing configuration for candidate builds. Build two consecutive stable versions with the same identities. In a disposable OS user account, install A and create a signed-in test profile, encrypted conversation and unsent draft. Publish B to the isolated feed. For each supported architecture, check that the title-bar action upgrades A in place, that B reports the matching version, and that history, drafts, keyring, workers and a cold `tungstn://` callback survive. Repeat with deliberate Quit and with the preceding legacy installer. Record results before enabling a platform for installation on Quit.

Check an unelevated per-user installation in a custom directory (and, in `authenticode` mode, a machine-wide installation in Program Files). In `ed25519` Windows mode, confirm `/S /allusers` and elevated installs exit with code `5`, per-user `/S /currentuser` upgrades silently, and profile/keyring state survives. In `authenticode` Windows mode, exercise a canceled elevation prompt, repair after interruption between the first native installation commit and Apps & Features registration, an upgrade alongside a separate HKCU installation, both Apps & Features and direct machine uninstallers, and rejection of redirected or writable machine destinations. On macOS, check the DMG, Applications location, Keychain and helper permissions; in `adhoc` mode confirm clearing quarantine once on A allows in-app update to B without Gatekeeper prompts and rolls back cleanly if the target bundle cannot be replaced. On Linux run the mounted AppImage with FUSE and the Chromium sandbox active. Exercise a cache on another mount, interrupted staging and exhausted destination space. Confirm the original path still launches a complete image. Also exercise an offline launch, retry, a failed final draft save, and staying in a call through a downloaded update.

The Linux x64 qualification on 2026-11-26 used the archived 0.1.0 pilot, a 0.1.1 AppImage and a local 0.1.2 candidate. The 0.1.0 profile opened in 0.1.1 with its account, keyring, encrypted history and unsent draft. A separate signed-in profile upgraded through the title-bar action and decrypted its original message in 0.1.2. The test used a loopback Synapse server, an isolated update feed and a test signing key. Closing to the tray kept the download ready. With Auto-update selected, choosing Quit replaced the image and left it closed until a cold `tungstn://` launch started the app and Rust sidecar. Both an interrupted copy and a full destination filesystem preserved the original image.

In the same Linux fixture, disabling automatic updates stopped an active package transfer. The saved preference suppressed checks after relaunch and reconnect. Download only fetched and verified 0.1.2 in the background. Quit preserved 0.1.1 in both Download only and manual mode. A manual check followed by the title-bar restart installed 0.1.2.

Release builds use the WebRTC ZIP pinned for their operating system in `desktop/scripts/desktop-source-inputs.json`. When updating a native dependency, update the matching source pins and verify the final companion archive with the installer.

For production, bump `desktop/package.json` and push the matching protected stable tag after qualification. The single promotion job validates all three build artifacts, signs `latest-linux.yml`, `latest.yml`, and `latest-mac.yml`, writes and signs `SHA256SUMS` + `SHA256SUMS.sig`, compares remote draft digests, rechecks the latest version, and publishes the immutable release. Use the release environment approval to review native qualification and distribution notices. Retry a failed promotion from the same run to retain the original files. A conflicting asset requires a new version. If a release is bad, move stable discovery back to a known good release while qualifying a higher corrected version against profiles opened by the bad build.
