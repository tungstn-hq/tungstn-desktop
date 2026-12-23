Prebuilt Native WebRTC (webrtc-a6e44487 / Chromium 152.0.7977.54)
Linked via webrtc-sys / libwebrtc in the native Rust voice/video sidecars.

Upstream license: BSD-3-Clause (WebRTC) plus bundled third-party components.
The full generated WebRTC license file (webrtc/LICENSE.md), build arguments
(args.gn), ninja files (webrtc.ninja, desktop_capture.ninja), and pinned source
archives ship inside each release's companion archive:
  sources-and-notices-<platform>-<arch>.tar.gz

Pinned source inputs (see desktop/scripts/desktop-source-inputs.json):
  - webrtc-a6e44487.tar.gz
      URL:     https://codeload.github.com/webrtc-sdk/webrtc/tar.gz/a6e44487fb2a1bf9d6e741fe25cb21d21d478215
      SHA-256: 2d42c888565076d71d7366e61e2221108297011a08c5c793c0ce2b7ba27142d3
  - webrtc-ffmpeg-ad41607c.tar.gz
      URL:     https://chromium.googlesource.com/chromium/third_party/ffmpeg/+archive/ad41607c61898cf7150e0fb20fe4bbabd44922a3.tar.gz
      SHA-256: bc6bca824d1720a4f4eb5f20604396e76d059337e5f90f0291e2c3fb8db9bbd7
  - chromium-152.0.7977.54-DEPS
      Source:  https://commondatastorage.googleapis.com/chromium-browser-official/chromium-152.0.7977.54.tar.xz
      DEPS SHA-256: 6d0b1775ce938dfadd2cff1adea4fef5fc27b33f6891a481b002cd31afea3c55

Pinned platform prebuilt archives:
  - Linux x64 (destroys `transformation_queue_` on the caller's thread in `Reset()`;
    see patches/livekit-0.13.0-native-sender-teardown.patch):
      https://github.com/polyv0x/rust-sdks/releases/download/tungstn-webrtc-a6e4448-linux-x64-r2/webrtc-linux-x64-release.zip
      SHA-256: 60575cef346f980c89eaf1039fe335333f6c7c39d362e73404d7e0047690b7a2
  - macOS arm64:
      https://github.com/livekit/rust-sdks/releases/download/webrtc-a6e4448/webrtc-mac-arm64-release.zip
      SHA-256: 60a360bf5789ba95d3291b5f6686c4356cf64592f4bd41373ee59c6f45044546
  - Windows x64:
      https://github.com/livekit/rust-sdks/releases/download/webrtc-a6e4448/webrtc-win-x64-release.zip
      SHA-256: 464c2aff2ff84f78e08c205a21cff82ef093a2532cf0bd800bb34347a0f0360c
