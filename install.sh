#!/bin/sh
# Standalone installer for @runwayml/cli from GitHub Releases.
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/runwayml/cli/main/install.sh | sh
#
# Environment overrides:
#   RUNWAY_CLI_REPO    GitHub owner/repo (default: runwayml/cli)
#   RUNWAY_VERSION     Release tag e.g. v0.1.0 or "latest" (default: latest)
#   RUNWAY_INSTALL_DIR Target bin directory (default: $HOME/.local/bin)

set -eu

REPO="${RUNWAY_CLI_REPO:-runwayml/cli}"
VERSION="${RUNWAY_VERSION:-latest}"
INSTALL_DIR="${RUNWAY_INSTALL_DIR:-$HOME/.local/bin}"

say() {
  printf '%s\n' "$*"
}

err() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

need_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    err "Required command not found: $1"
  fi
}

is_npm_shim() {
  candidate="$1"
  if [ -L "$candidate" ]; then
    link_target="$(readlink "$candidate" 2>/dev/null || true)"
    case "$link_target" in
      *node_modules* | *.js | *.mjs | *.cjs)
        return 0
        ;;
    esac
  fi
  if [ -f "$candidate" ]; then
    shebang="$(dd if="$candidate" bs=2 count=1 2>/dev/null || true)"
    if [ "$shebang" = "#!" ]; then
      return 0
    fi
  fi
  return 1
}

is_homebrew_link() {
  candidate="$1"
  if [ -L "$candidate" ]; then
    link_target="$(readlink "$candidate" 2>/dev/null || true)"
    case "$link_target" in
      *Cellar/runway/*)
        return 0
        ;;
    esac
  fi
  parent_dir="$(dirname "$candidate")"
  resolved_dir="$(cd "$parent_dir" 2>/dev/null && pwd -P || true)"
  case "$resolved_dir" in
    */Cellar/runway/* | */Cellar/runway)
      return 0
      ;;
  esac
  return 1
}

check_linux_libc() {
  is_musl=0
  if command -v ldd >/dev/null 2>&1; then
    if ldd --version 2>&1 | grep -qi musl; then
      is_musl=1
    fi
  elif [ -f /etc/alpine-release ]; then
    is_musl=1
  fi

  if [ "$is_musl" -eq 1 ]; then
    # Allow systems with a glibc compatibility loader (e.g. gcompat) to continue
    if [ ! -e /lib64/ld-linux-x86-64.so.2 ] && [ ! -e /lib/ld-linux-aarch64.so.1 ]; then
      err "Standalone Linux binaries require glibc (musl/Alpine detected). Install via npm instead: npm install -g @runwayml/cli"
    fi
  fi
}

detect_platform() {
  os="$(uname -s)"
  arch="$(uname -m)"

  case "$os" in
    Darwin)
      platform="darwin"
      ;;
    Linux)
      platform="linux"
      check_linux_libc
      ;;
    MINGW* | MSYS* | CYGWIN*)
      err "Windows is not supported by install.sh. Install via npm (npm install -g @runwayml/cli) or download runway-windows-x64.exe from https://github.com/${REPO}/releases"
      ;;
    *)
      err "Unsupported operating system: $os"
      ;;
  esac

  case "$arch" in
    arm64 | aarch64)
      arch_norm="arm64"
      ;;
    x86_64 | amd64)
      arch_norm="x64"
      ;;
    *)
      err "Unsupported CPU architecture: $arch"
      ;;
  esac

  BINARY_NAME="runway-${platform}-${arch_norm}"
}

compute_sha256() {
  file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  else
    err "Neither sha256sum nor shasum was found; cannot verify download checksum."
  fi
}

resolve_release_tag() {
  if [ "$VERSION" != "latest" ]; then
    case "$VERSION" in
      v*) TAG="$VERSION" ;;
      *) TAG="v${VERSION}" ;;
    esac
    return
  fi

  # Pin the exact latest tag once so binary and SHA256SUMS always come from the same release
  LATEST_URL="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/${REPO}/releases/latest")" \
    || err "Failed to resolve latest release for https://github.com/${REPO}"
  TAG="${LATEST_URL##*/releases/tag/}"
  if [ -z "$TAG" ] || [ "$TAG" = "$LATEST_URL" ]; then
    err "Could not determine latest release tag from ${LATEST_URL}"
  fi
}

main() {
  need_cmd curl
  need_cmd awk
  detect_platform

  case "$INSTALL_DIR" in
    /*) ;;
    *) INSTALL_DIR="$(pwd)/${INSTALL_DIR}" ;;
  esac

  TARGET="${INSTALL_DIR}/runway"
  if [ -d "$TARGET" ]; then
    err "Cannot install to ${TARGET}: a directory already exists at that path."
  fi
  if is_homebrew_link "$TARGET"; then
    err "Cannot overwrite ${TARGET}: it appears to be a Homebrew install. Upgrade with \`brew upgrade runwayml/tap/runway\`, uninstall it first (\`brew uninstall runway\`), or set RUNWAY_INSTALL_DIR to a separate directory."
  fi
  if { [ -f "$TARGET" ] || [ -L "$TARGET" ]; } && is_npm_shim "$TARGET"; then
    err "Cannot overwrite ${TARGET}: it appears to be an npm/script install. Uninstall it first (\`npm uninstall -g @runwayml/cli\`) or set RUNWAY_INSTALL_DIR to a separate directory."
  fi

  resolve_release_tag
  BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"

  TMP_DIR="$(mktemp -d)"
  STAGE_PATH=""
  cleanup() {
    rm -rf "$TMP_DIR"
    if [ -n "${STAGE_PATH:-}" ]; then
      rm -f "$STAGE_PATH"
    fi
  }
  trap cleanup EXIT INT TERM

  BINARY_PATH="${TMP_DIR}/${BINARY_NAME}"
  SUMS_PATH="${TMP_DIR}/SHA256SUMS"

  say "Downloading ${BINARY_NAME} from https://github.com/${REPO} (${TAG})..."
  curl -fsSL "${BASE_URL}/${BINARY_NAME}" -o "$BINARY_PATH" \
    || err "Failed to download ${BASE_URL}/${BINARY_NAME}"

  say "Downloading SHA256SUMS for verification..."
  curl -fsSL "${BASE_URL}/SHA256SUMS" -o "$SUMS_PATH" \
    || err "Failed to download ${BASE_URL}/SHA256SUMS"

  EXPECTED_HASH="$(awk -v target="$BINARY_NAME" '$2 == target || $2 == ("*" target) || $2 == ("./" target) { print $1; exit }' "$SUMS_PATH")"
  if [ -z "$EXPECTED_HASH" ]; then
    err "Checksum entry for ${BINARY_NAME} not found in SHA256SUMS."
  fi

  ACTUAL_HASH="$(compute_sha256 "$BINARY_PATH")"
  if [ "$ACTUAL_HASH" != "$EXPECTED_HASH" ]; then
    err "Checksum verification failed for ${BINARY_NAME} (expected ${EXPECTED_HASH}, got ${ACTUAL_HASH})."
  fi
  say "Checksum verified (${ACTUAL_HASH})."

  mkdir -p "$INSTALL_DIR"
  INSTALL_DIR="$(cd "$INSTALL_DIR" && pwd)"
  TARGET="${INSTALL_DIR}/runway"

  # Stage inside INSTALL_DIR before executing so noexec /tmp mounts do not block verification
  # and the final rename into TARGET stays atomic on the same filesystem.
  STAGE_PATH="${INSTALL_DIR}/.runway.tmp.$$"
  mv "$BINARY_PATH" "$STAGE_PATH"
  chmod 0755 "$STAGE_PATH"

  INSTALLED_VERSION="$("$STAGE_PATH" --version 2>/dev/null)" \
    || err "Downloaded binary failed to run on this system. Install via npm instead: npm install -g @runwayml/cli"

  mv -f "$STAGE_PATH" "$TARGET"
  STAGE_PATH=""
  say "Installed runway v${INSTALLED_VERSION} to ${TARGET}"

  case ":${PATH}:" in
    *":${INSTALL_DIR}:"*)
      FOUND="$(command -v runway 2>/dev/null || true)"
      if [ -n "$FOUND" ] && [ "$FOUND" != "$TARGET" ]; then
        say ""
        say "Warning: \`runway\` currently resolves to ${FOUND} earlier on your PATH."
        say "Run \`${TARGET}\` directly or prepend ${INSTALL_DIR} to your PATH:"
        say "  export PATH=\"${INSTALL_DIR}:\$PATH\""
      fi
      ;;
    *)
      say ""
      say "Add ${INSTALL_DIR} to your PATH to run \`runway\` from anywhere:"
      say "  export PATH=\"${INSTALL_DIR}:\$PATH\""
      ;;
  esac
}

main "$@"
