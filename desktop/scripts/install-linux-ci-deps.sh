#!/usr/bin/env bash
# Install Linux CI build dependencies and ensure Clang >= 21 + libclang are active.
#
# Release sidecars and AppImages stay pinned on ubuntu-24.04 for glibc 2.39
# compatibility, while libwebrtc's hermetic libc++ requires Clang 21 or newer
# (webrtc-sys/build.rs). When the distribution's default clang is older than 21,
# this script installs Clang 21 from apt.llvm.org after verifying the signing
# key's exact primary GPG fingerprint, without overriding CC/CXX (so GCC stays
# the C compiler for FFmpeg and C crates).
set -euo pipefail

readonly MIN_CLANG_MAJOR=21
readonly LLVM_APT_MAJOR=21
readonly LLVM_APT_KEY_URL="https://apt.llvm.org/llvm-snapshot.gpg.key"
readonly LLVM_APT_KEY_FINGERPRINT="6084F3CF814B57C1CF12EFD515CF4D18AF4F7421"
readonly LLVM_APT_KEYRING="/usr/share/keyrings/llvm-archive-keyring.gpg"
readonly LLVM_APT_LIST="/etc/apt/sources.list.d/llvm-toolchain-${LLVM_APT_MAJOR}.list"
readonly LLVM_APT_PREFERENCES="/etc/apt/preferences.d/llvm-toolchain-${LLVM_APT_MAJOR}"
readonly APT_ENV=(env DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l)

readonly BASE_PACKAGES=(
  pkg-config
  libglib2.0-dev
  libx11-dev
  libxi-dev
  libva-dev
  libdrm-dev
  libgbm-dev
  libegl1-mesa-dev
  libpipewire-0.3-dev
  libspa-0.2-dev
  python3
  make
  gcc
  patch
)

TMP_DIR=""
cleanup() {
  if [[ -n "$TMP_DIR" ]]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

run_root() {
  if [[ "$(id -u)" -eq 0 ]]; then
    "$@"
  else
    sudo "$@"
  fi
}

first_line() {
  awk 'NR == 1 { print }'
}

apt_candidate_major() {
  local package="$1"
  local candidate version
  candidate="$(apt-cache policy "$package" | awk '/Candidate:/ && !found { print $2; found = 1 }')"
  if [[ -z "$candidate" || "$candidate" == "(none)" ]]; then
    return 1
  fi
  version="${candidate#*:}"
  if [[ "$version" =~ ^([0-9]+) ]]; then
    printf '%s\n' "${BASH_REMATCH[1]}"
    return 0
  fi
  return 1
}

compiler_clang_major() {
  local compiler="$1"
  local lang="$2"
  "$compiler" -dM -E -x "$lang" /dev/null | awk '$1 == "#define" && $2 == "__clang_major__" { print $3 }'
}

install_llvm_apt_toolchain() {
  local codename arch gnupg_home key_asc key_gpg actual_fpr llvm_prefix
  if [[ ! -r /etc/os-release ]]; then
    echo "Cannot determine Linux distribution codename: /etc/os-release is missing" >&2
    exit 1
  fi
  # shellcheck disable=SC1091
  codename="$(. /etc/os-release && printf '%s' "${VERSION_CODENAME:-}")"
  if [[ -z "$codename" ]]; then
    echo "Cannot determine VERSION_CODENAME from /etc/os-release" >&2
    exit 1
  fi
  arch="$(dpkg --print-architecture)"

  if ! command -v curl >/dev/null || ! command -v gpg >/dev/null || [[ ! -f /etc/ssl/certs/ca-certificates.crt ]]; then
    run_root "${APT_ENV[@]}" apt-get install -y --no-install-recommends ca-certificates curl gnupg
  fi

  TMP_DIR="$(mktemp -d)"
  gnupg_home="${TMP_DIR}/gnupg"
  mkdir -m 0700 "$gnupg_home"
  key_asc="${TMP_DIR}/llvm-snapshot.gpg.key"
  key_gpg="${TMP_DIR}/llvm-archive-keyring.gpg"

  curl --proto '=https' --tlsv1.2 -fsSL --retry 3 --retry-delay 2 "$LLVM_APT_KEY_URL" -o "$key_asc"

  actual_fpr="$(
    GNUPGHOME="$gnupg_home" gpg --batch --show-keys --with-colons "$key_asc" | awk -F: '
      $1 == "pub" {
        if ($2 == "r" || $2 == "e" || $2 == "d") {
          bad_key = 1
          exit 2
        }
        expect_pub_fpr = 1
        pub_count++
        next
      }
      $1 == "fpr" && expect_pub_fpr {
        print $10
        expect_pub_fpr = 0
      }
      END {
        if (bad_key) {
          exit 2
        }
        if (pub_count != 1) {
          exit 3
        }
      }
    '
  )"

  if [[ "$actual_fpr" != "$LLVM_APT_KEY_FINGERPRINT" ]]; then
    echo "Unexpected LLVM APT GPG key fingerprint: expected ${LLVM_APT_KEY_FINGERPRINT}, got '${actual_fpr}'" >&2
    exit 1
  fi

  GNUPGHOME="$gnupg_home" gpg --batch --dearmor --output "$key_gpg" "$key_asc"
  run_root install -d -m 0755 /usr/share/keyrings
  run_root install -m 0644 "$key_gpg" "$LLVM_APT_KEYRING"

  printf 'deb [arch=%s signed-by=%s] https://apt.llvm.org/%s/ llvm-toolchain-%s-%s main\n' \
    "$arch" "$LLVM_APT_KEYRING" "$codename" "$codename" "$LLVM_APT_MAJOR" \
    | run_root tee "$LLVM_APT_LIST" >/dev/null

  # Restrict apt.llvm.org so only LLVM 21 packages are candidates; unversioned
  # packages in that repo (e.g. libc++1, libomp5) must not displace Ubuntu packages.
  cat <<EOF | run_root tee "$LLVM_APT_PREFERENCES" >/dev/null
Package: *
Pin: origin apt.llvm.org
Pin-Priority: 100

Package: *-${LLVM_APT_MAJOR} *-${LLVM_APT_MAJOR}-* libllvm${LLVM_APT_MAJOR} libclang-cpp${LLVM_APT_MAJOR}
Pin: origin apt.llvm.org
Pin-Priority: 500
EOF

  run_root apt-get update -qq \
    -o "Dir::Etc::sourcelist=sources.list.d/llvm-toolchain-${LLVM_APT_MAJOR}.list" \
    -o "Dir::Etc::sourceparts=-" \
    -o "APT::Get::List-Cleanup=0"
  run_root "${APT_ENV[@]}" apt-get install -y --no-install-recommends \
    "${BASE_PACKAGES[@]}" \
    "clang-${LLVM_APT_MAJOR}" \
    "libclang-${LLVM_APT_MAJOR}-dev"

  llvm_prefix="/usr/lib/llvm-${LLVM_APT_MAJOR}"
  if [[ ! -x "${llvm_prefix}/bin/clang" || ! -x "${llvm_prefix}/bin/clang++" || ! -e "${llvm_prefix}/lib/libclang.so" ]]; then
    echo "Expected Clang ${LLVM_APT_MAJOR} binaries and libclang.so under ${llvm_prefix}" >&2
    exit 1
  fi

  run_root update-alternatives --install /usr/bin/clang clang "/usr/bin/clang-${LLVM_APT_MAJOR}" 200
  run_root update-alternatives --set clang "/usr/bin/clang-${LLVM_APT_MAJOR}"
  run_root update-alternatives --install /usr/bin/clang++ clang++ "/usr/bin/clang++-${LLVM_APT_MAJOR}" 200
  run_root update-alternatives --set clang++ "/usr/bin/clang++-${LLVM_APT_MAJOR}"

  export PATH="${llvm_prefix}/bin:${PATH}"
  export CLANG_PATH="${llvm_prefix}/bin/clang"
  export LIBCLANG_PATH="${llvm_prefix}/lib"

  if [[ -n "${GITHUB_PATH:-}" ]]; then
    printf '%s\n' "${llvm_prefix}/bin" >> "$GITHUB_PATH"
  fi
  if [[ -n "${GITHUB_ENV:-}" ]]; then
    printf '%s\n' "CLANG_PATH=${CLANG_PATH}" >> "$GITHUB_ENV"
    printf '%s\n' "LIBCLANG_PATH=${LIBCLANG_PATH}" >> "$GITHUB_ENV"
  fi
}

main() {
  run_root apt-get update -qq

  local distro_clang_major=0
  if distro_clang_major="$(apt_candidate_major clang)"; then
    :
  else
    distro_clang_major=0
  fi

  if [[ "$distro_clang_major" -ge "$MIN_CLANG_MAJOR" ]]; then
    run_root "${APT_ENV[@]}" apt-get install -y --no-install-recommends "${BASE_PACKAGES[@]}" clang libclang-dev
  else
    install_llvm_apt_toolchain
  fi

  local clangxx_major clang_major
  clangxx_major="$(compiler_clang_major clang++ c++)"
  if [[ -z "$clangxx_major" || "$clangxx_major" -lt "$MIN_CLANG_MAJOR" ]]; then
    echo "Expected clang++ >= ${MIN_CLANG_MAJOR}, got '${clangxx_major:-unknown}' ($(command -v clang++))" >&2
    exit 1
  fi

  clang_major="$(compiler_clang_major clang c)"
  if [[ -z "$clang_major" || "$clang_major" -lt "$MIN_CLANG_MAJOR" ]]; then
    echo "Expected clang >= ${MIN_CLANG_MAJOR}, got '${clang_major:-unknown}' ($(command -v clang))" >&2
    exit 1
  fi

  if ! ldconfig -p | awk '/libclang(-[0-9]+)?\.so/ { found = 1 } END { exit !found }'; then
    echo "Expected libclang shared library in ldconfig cache" >&2
    exit 1
  fi

  echo "Installed Linux CI dependencies:"
  echo "  clang++: $(command -v clang++) ($(clang++ --version | first_line))"
  echo "  clang:   $(command -v clang) ($(clang --version | first_line))"
  echo "  cc:      $(command -v cc) ($(cc --version | first_line))"
  echo "  env:     CC=${CC:-<unset>} CXX=${CXX:-<unset>} CLANG_PATH=${CLANG_PATH:-<unset>} LIBCLANG_PATH=${LIBCLANG_PATH:-<unset>}"

  run_root apt-get clean
  run_root rm -rf /var/lib/apt/lists/*
}

main "$@"
