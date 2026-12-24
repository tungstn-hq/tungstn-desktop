#!/bin/sh
# Install or uninstall Tungstn Desktop (Linux x64 AppImage) with Ed25519 + SHA-256 verification.
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/tungstn-hq/tungstn-desktop/main/scripts/install-linux.sh | sh
#   curl -fsSL https://raw.githubusercontent.com/tungstn-hq/tungstn-desktop/main/scripts/install-linux.sh | sh -s -- --uninstall
set -eu

REPO="tungstn-hq/tungstn-desktop"
RELEASE_PUBLIC_KEY="MCowBQYDK2VwAyEAyVZyNRzFrtEkGSKhJvfWx6QWKmUWHmL3UHhyw5V7YQI="

INSTALL_DIR="${TUNGSTN_INSTALL_DIR:-$HOME/Applications}"
APPIMAGE_PATH="$INSTALL_DIR/Tungstn.AppImage"
ICON_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/512x512/apps"
ICON_PATH="$ICON_DIR/tungstn-desktop.png"
APPS_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
DESKTOP_PATH="$APPS_DIR/tungstn-desktop.desktop"

say() {
  printf '%s\n' "$*"
}

die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

refresh_desktop_caches() {
  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$APPS_DIR" >/dev/null 2>&1 || true
  fi
  if command -v gtk-update-icon-cache >/dev/null 2>&1; then
    gtk-update-icon-cache -f -t "${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor" >/dev/null 2>&1 || true
  fi
}

uninstall() {
  rm -f "$APPIMAGE_PATH" "$ICON_PATH" "$DESKTOP_PATH"
  refresh_desktop_caches
  say "Uninstalled Tungstn Desktop."
  say "Your profile data and keyring were preserved."
  exit 0
}

ACTION="install"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --uninstall)
      ACTION="uninstall"
      ;;
    -h|--help)
      say "Usage: install-linux.sh [--uninstall]"
      say "Environment overrides: TUNGSTN_VERSION (e.g. 2026.12.0), TUNGSTN_INSTALL_DIR (default: \$HOME/Applications)"
      exit 0
      ;;
    *)
      die "unknown argument: $1"
      ;;
  esac
  shift
done

if [ "$ACTION" = "uninstall" ]; then
  uninstall
fi

OS="$(uname -s)"
ARCH="$(uname -m)"
[ "$OS" = "Linux" ] || die "this installer is for Linux only (detected: $OS)"
[ "$ARCH" = "x86_64" ] || die "Tungstn Desktop Linux AppImage currently supports x86_64 only (detected: $ARCH)"

for cmd in curl openssl sha256sum base64 mktemp grep awk chmod mv mkdir; do
  need_cmd "$cmd"
done

if [ -n "${TUNGSTN_VERSION:-}" ]; then
  VERSION="${TUNGSTN_VERSION#v}"
  TAG="v$VERSION"
else
  say "Checking latest Tungstn Desktop release..."
  RELEASE_JSON="$(curl -fsSL -H "Accept: application/vnd.github+json" "https://api.github.com/repos/$REPO/releases/latest")"
  TAG="$(printf '%s\n' "$RELEASE_JSON" | sed -n 's/^[[:space:]]*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
  VERSION="${TAG#v}"
fi

case "$TAG" in
  v[0-9]*.[0-9]*.[0-9]*)
    ;;
  *)
    die "could not determine a valid stable release tag (got: ${TAG:-empty})"
    ;;
esac

case "$VERSION" in
  *[!0-9.]*)
    die "invalid version string: $VERSION"
    ;;
esac

ASSET="Tungstn-$VERSION-linux-x86_64.AppImage"
BASE_URL="https://github.com/$REPO/releases/download/$TAG"

TMPDIR_WORK="$(mktemp -d "${TMPDIR:-/tmp}/tungstn-install.XXXXXX")"
cleanup() {
  rm -rf "$TMPDIR_WORK"
}
trap cleanup EXIT INT TERM

say "Downloading Tungstn Desktop $VERSION ($ASSET)..."
curl -fsSL -o "$TMPDIR_WORK/SHA256SUMS" "$BASE_URL/SHA256SUMS"
curl -fsSL -o "$TMPDIR_WORK/SHA256SUMS.sig" "$BASE_URL/SHA256SUMS.sig"
curl -fL --progress-bar -o "$TMPDIR_WORK/$ASSET" "$BASE_URL/$ASSET"

say "Verifying Ed25519 signature over SHA256SUMS..."
printf '%s\n' "$RELEASE_PUBLIC_KEY" | base64 -d | openssl pkey -inform DER -pubin -out "$TMPDIR_WORK/release-pub.pem" >/dev/null 2>&1 \
  || die "failed to decode pinned Ed25519 public key"
openssl pkeyutl -verify -pubin -inkey "$TMPDIR_WORK/release-pub.pem" -rawin \
  -in "$TMPDIR_WORK/SHA256SUMS" -sigfile "$TMPDIR_WORK/SHA256SUMS.sig" >/dev/null 2>&1 \
  || die "Ed25519 signature verification of SHA256SUMS failed"

say "Verifying SHA-256 checksum of $ASSET..."
EXPECTED_LINE="$(awk -v target="$ASSET" '$2 == target { print; found = 1 } END { if (!found) exit 1 }' "$TMPDIR_WORK/SHA256SUMS")" \
  || die "$ASSET not found in SHA256SUMS"
printf '%s\n' "$EXPECTED_LINE" > "$TMPDIR_WORK/expected.sha256"
(cd "$TMPDIR_WORK" && sha256sum -c expected.sha256 >/dev/null) \
  || die "SHA-256 checksum verification failed for $ASSET"

chmod 755 "$TMPDIR_WORK/$ASSET"

say "Installing to $APPIMAGE_PATH..."
mkdir -p "$INSTALL_DIR" "$ICON_DIR" "$APPS_DIR"
STAGED_APPIMAGE="$INSTALL_DIR/.Tungstn.AppImage.tmp.$$"
mv -f "$TMPDIR_WORK/$ASSET" "$STAGED_APPIMAGE"
mv -f "$STAGED_APPIMAGE" "$APPIMAGE_PATH"

ICON_FOUND=""
(
  cd "$TMPDIR_WORK"
  "$APPIMAGE_PATH" --appimage-extract 'usr/share/icons/hicolor/*/apps/*.png' >/dev/null 2>&1 || true
  "$APPIMAGE_PATH" --appimage-extract 'tungstn-desktop.png' >/dev/null 2>&1 || true
  "$APPIMAGE_PATH" --appimage-extract '.DirIcon' >/dev/null 2>&1 || true
)
for candidate in \
  "$TMPDIR_WORK/squashfs-root/usr/share/icons/hicolor/512x512/apps/tungstn-desktop.png" \
  "$TMPDIR_WORK/squashfs-root/usr/share/icons/hicolor/0x0/apps/tungstn-desktop.png" \
  "$TMPDIR_WORK/squashfs-root/tungstn-desktop.png" \
  "$TMPDIR_WORK/squashfs-root/.DirIcon"; do
  if [ -s "$candidate" ]; then
    ICON_FOUND="$candidate"
    break
  fi
done

if [ -n "$ICON_FOUND" ]; then
  cp -L "$ICON_FOUND" "$ICON_PATH"
else
  say "warning: could not extract app icon from AppImage; launcher will use default icon"
fi

ESCAPED_EXEC="$(printf '%s' "$APPIMAGE_PATH" | sed 's/\\/\\\\/g; s/"/\\"/g')"
cat > "$DESKTOP_PATH" <<EOF
[Desktop Entry]
Name=Tungstn Desktop
Comment=Tungstn Desktop client
Exec="$ESCAPED_EXEC" --enable-sandbox %U
Icon=tungstn-desktop
Terminal=false
Type=Application
Categories=Network;Chat;InstantMessaging;
MimeType=x-scheme-handler/tungstn;
StartupWMClass=Tungstn Desktop
EOF

refresh_desktop_caches

if ! ldconfig -p 2>/dev/null | grep -q 'libfuse\.so\.2'; then
  say ""
  say "Note: libfuse.so.2 (FUSE2) was not detected. AppImages need FUSE2 to launch:"
  say "  Arch:   sudo pacman -S fuse2"
  say "  Ubuntu: sudo apt install libfuse2t64   (or libfuse2)"
  say "  Fedora: sudo dnf install fuse-libs"
fi

say ""
say "Tungstn Desktop $VERSION installed!"
say "  AppImage: $APPIMAGE_PATH"
say "  Launcher: $DESKTOP_PATH"
say "  Uninstall: curl -fsSL https://raw.githubusercontent.com/$REPO/main/scripts/install-linux.sh | sh -s -- --uninstall"
