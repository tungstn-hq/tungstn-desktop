#!/usr/bin/env bash
#
# generate-mac-icons.sh
#
# Generates the macOS app icon from the source artwork in desktop/assets/:
#
#   icon.icns           — macOS app icon (from Design/tungstn-macOS-Default1-1024x1024@1x.png)
#
# Requirements:
#   - desktop dependencies installed with pnpm
#
# Usage (from anywhere in the workspace):
#   ./desktop/scripts/generate-mac-icons.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ASSETS="${SCRIPT_DIR}/../assets"
OUT_DIR="${SCRIPT_DIR}/../assets/icons"
SOURCE_PNG="${ASSETS}/Design/tungstn-macOS-Default1-1024x1024@1x.png"

mkdir -p "${OUT_DIR}"

# ── App icon (.icns) ──────────────────────────────────────────────────────────

app_builder_bin() {
  local arch bin
  case "$(uname -m)" in
    arm64) bin="app-builder_arm64" ;;
    x86_64) bin="app-builder_amd64" ;;
    *)
      echo "Unsupported macOS architecture: $(uname -m)" >&2
      return 1
      ;;
  esac

  find "${SCRIPT_DIR}/../node_modules/.pnpm" \
    -path "*/app-builder-bin@*/node_modules/app-builder-bin/mac/${bin}" \
    -type f \
    | sort \
    | tail -n 1
}

APP_BUILDER="$(app_builder_bin)"
if [[ -z "${APP_BUILDER}" || ! -x "${APP_BUILDER}" ]]; then
  echo "Error: app-builder-bin not found. Run pnpm install in desktop/ first." >&2
  exit 1
fi

TMP_OUT="${OUT_DIR}/.generated-mac-icon"
rm -rf "${TMP_OUT}"

echo "→ Compiling icon.icns from macOS artwork…"
"${APP_BUILDER}" icon \
  --format icns \
  --root "${SCRIPT_DIR}/../build" \
  --root "${SCRIPT_DIR}/.." \
  --out "${TMP_OUT}" \
  --input "${SOURCE_PNG}" >/dev/null

mv "${TMP_OUT}/icon.icns" "${OUT_DIR}/icon.icns"
rm -rf "${TMP_OUT}"
echo "  ✓ ${OUT_DIR}/icon.icns"

echo "Done."
