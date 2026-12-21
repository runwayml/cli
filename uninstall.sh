#!/bin/sh
# Uninstaller for standalone @runwayml/cli binary (https://github.com/runwayml/cli).
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/runwayml/cli/main/uninstall.sh | sh
#   ./uninstall.sh [--purge]
#
# Environment overrides:
#   RUNWAY_INSTALL_DIR Target bin directory (default: $HOME/.local/bin)

set -eu

INSTALL_DIR="${RUNWAY_INSTALL_DIR:-$HOME/.local/bin}"
PURGE=0

for arg in "$@"; do
  case "$arg" in
    --purge)
      PURGE=1
      ;;
    -h | --help)
      printf 'Usage: uninstall.sh [--purge]\n'
      printf '  --purge  Also remove Runway CLI config (config.json) and cache files\n'
      exit 0
      ;;
    *)
      printf 'Error: unknown option "%s"\n' "$arg" >&2
      exit 1
      ;;
  esac
done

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

TARGET="${INSTALL_DIR}/runway"

if [ -f "$TARGET" ] || [ -L "$TARGET" ]; then
  if is_homebrew_link "$TARGET"; then
    printf 'Skipped %s (appears to be a Homebrew install; run `brew uninstall runway` instead).\n' "$TARGET"
  elif is_npm_shim "$TARGET"; then
    printf 'Skipped %s (appears to be an npm/script install; run `npm uninstall -g @runwayml/cli` instead).\n' "$TARGET"
  else
    rm -f "$TARGET"
    printf 'Removed %s\n' "$TARGET"
  fi
else
  printf 'No standalone runway binary found at %s\n' "$TARGET"
  if command -v runway >/dev/null 2>&1; then
    OTHER="$(command -v runway)"
    if is_homebrew_link "$OTHER"; then
      printf 'Note: a Homebrew `runway` install exists at %s (run `brew uninstall runway` to remove it).\n' "$OTHER"
    elif is_npm_shim "$OTHER"; then
      printf 'Note: an npm/script `runway` install exists at %s (run `npm uninstall -g @runwayml/cli` to remove it).\n' "$OTHER"
    else
      OTHER_DIR="$(dirname "$OTHER")"
      printf 'Note: another `runway` binary exists at %s. Re-run with RUNWAY_INSTALL_DIR="%s" to remove it.\n' "$OTHER" "$OTHER_DIR"
    fi
  fi
fi

CONFIG_DIR="${RUNWAY_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/runway}"
CACHE_DIR="${RUNWAY_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/runway-cli}"

if [ "$PURGE" -eq 1 ]; then
  if [ -f "${CONFIG_DIR}/config.json" ]; then
    rm -f "${CONFIG_DIR}/config.json"
    printf 'Removed %s\n' "${CONFIG_DIR}/config.json"
  fi
  rmdir "$CONFIG_DIR" 2>/dev/null || true

  if [ -d "$CACHE_DIR" ]; then
    rm -f "${CACHE_DIR}/update-check.json"
    for cache_file in "${CACHE_DIR}"/catalog-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f].json; do
      if [ -f "$cache_file" ]; then
        rm -f "$cache_file"
      fi
    done
    printf 'Cleared Runway CLI cache files in %s\n' "$CACHE_DIR"
    rmdir "$CACHE_DIR" 2>/dev/null || true
  fi
else
  printf 'Local config (%s) and cache (%s) were preserved. Pass --purge to delete Runway CLI files.\n' "$CONFIG_DIR" "$CACHE_DIR"
fi
