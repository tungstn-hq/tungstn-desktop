#!/usr/bin/env bash

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ASSETS_DIR="${ROOT_DIR}/assets"
OUT_DIR="${ASSETS_DIR}/icons"

BRAND_ICON_SOURCE="${BRAND_ICON_SOURCE:-${ASSETS_DIR}/tungstn-logo-alt-hexagon-hirez-dark.png}"
TRAY_ICON_SOURCE="${TRAY_ICON_SOURCE:-${ASSETS_DIR}/Design/app_icon_transparent_cropped.png}"
TRAY_ICON_LIGHT_COLOR="${TRAY_ICON_LIGHT_COLOR:-#e8e6f0}"
TRAY_ICON_DARK_COLOR="${TRAY_ICON_DARK_COLOR:-#29263f}"

PNG_SIZES=(16 24 32 40 48 64 96 128 256 512 1024)
ICO_SIZES=(256 128 96 64 48 40 32 24 16)

require_source() {
  local source_path="$1"
  if [[ ! -f "${source_path}" ]]; then
    printf 'Missing icon source: %s\n' "${source_path}" >&2
    exit 1
  fi
}

generate_variant() {
  local variant_dir="$1"
  local source_path="$2"

  mkdir -p "${variant_dir}"

  for size in "${PNG_SIZES[@]}"; do
    magick \
      "${source_path}" \
      -background none \
      -filter Lanczos \
      -resize "${size}x${size}" \
      -gravity center \
      -extent "${size}x${size}" \
      "${variant_dir}/icon-${size}.png"
  done

  cp "${variant_dir}/icon-128.png" "${variant_dir}/linux-128x128.png"
  cp "${variant_dir}/icon-256.png" "${variant_dir}/linux-256x256.png"
  cp "${variant_dir}/icon-512.png" "${variant_dir}/linux-512x512.png"

  local ico_sizes
  ico_sizes="$(IFS=,; printf '%s' "${ICO_SIZES[*]}")"
  magick \
    "${source_path}" \
    -background none \
    -define icon:auto-resize="${ico_sizes}" \
    "${variant_dir}/icon.ico"

}

generate_tray_icon() {
  local output_path="$1"
  local foreground_color="$2"

  magick \
    "${TRAY_ICON_SOURCE}" \
    -trim \
    +repage \
    -filter Lanczos \
    -resize 20x22 \
    -channel RGB \
    -fill "${foreground_color}" \
    -colorize 100 \
    +channel \
    -gravity center \
    -background none \
    -extent 24x24 \
    -depth 8 \
    -strip \
    -define png:color-type=6 \
    -define png:exclude-chunks=bKGD,date,time \
    PNG32:"${output_path}"
}

if ! command -v magick &>/dev/null; then
  echo "Error: ImageMagick (magick) not found." >&2
  exit 1
fi

require_source "${BRAND_ICON_SOURCE}"
require_source "${TRAY_ICON_SOURCE}"

generate_variant "${OUT_DIR}" "${BRAND_ICON_SOURCE}"
generate_tray_icon "${OUT_DIR}/linux-tray-icon.png" "${TRAY_ICON_LIGHT_COLOR}"
generate_tray_icon "${OUT_DIR}/linux-tray-icon-light.png" "${TRAY_ICON_LIGHT_COLOR}"
generate_tray_icon "${OUT_DIR}/linux-tray-icon-dark.png" "${TRAY_ICON_DARK_COLOR}"

printf 'Generated Electron icons in %s\n' "${OUT_DIR}"
