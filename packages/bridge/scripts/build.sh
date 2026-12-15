#!/bin/sh
set -e

# ──────────────────────────────────────────────
# Broski Bridge — Native Binary Build Script
# ──────────────────────────────────────────────
# Usage:
#   sh scripts/build.sh              # build all platforms
#   sh scripts/build.sh --target darwin-arm64   # build one platform

ENTRY="./src/index.ts"
DIST="./dist"
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
LINK_DIR="${SCRIPT_DIR}/../../link"
# shellcheck source=../../../scripts/lib/rust-remap.sh
. "${SCRIPT_DIR}/../../../scripts/lib/rust-remap.sh"
broski_rust_remap "$LINK_DIR"

# Read version from package.json
VERSION=$(grep '"version"' package.json | head -1 | sed 's/.*"version": *"\([^"]*\)".*/\1/')

echo ""
echo "  Broski Bridge v${VERSION} — Build"
echo "  ================================="
echo ""

# Parse --target flag
TARGET_FILTER=""
while [ $# -gt 0 ]; do
  case "$1" in
    --target)
      TARGET_FILTER="$2"
      shift 2
      ;;
    --target=*)
      TARGET_FILTER="${1#*=}"
      shift
      ;;
    *)
      echo "Unknown option: $1"
      exit 1
      ;;
  esac
done

# Clean dist/
rm -rf "$DIST"
mkdir -p "$DIST"

detect_host_platform() {
  HOST_OS=$(uname -s | tr '[:upper:]' '[:lower:]')
  HOST_ARCH_RAW=$(uname -m)
  HOST_ARCH=""

  case "$HOST_ARCH_RAW" in
    arm64|aarch64)
      HOST_ARCH="arm64"
      ;;
    x86_64|amd64)
      HOST_ARCH="x64"
      ;;
    *)
      HOST_ARCH="$HOST_ARCH_RAW"
      ;;
  esac

  case "$HOST_OS" in
    darwin*) echo "darwin-${HOST_ARCH}" ;;
    *) echo "${HOST_OS}-${HOST_ARCH}" ;;
  esac
}

HOST_PLATFORM=$(detect_host_platform)

build_target() {
  BUN_TARGET="$1"
  OUTPUT_NAME="$2"

  # --bytecode caches the whole module graph as bytecode (~3x faster startup,
  # +25MB); it flips the default output format to cjs, so --format=esm keeps
  # import.meta, which the bridge reads, working.
  echo "  Building ${OUTPUT_NAME} (${BUN_TARGET})..."
  bun build --compile --bytecode --format=esm --target="$BUN_TARGET" "$ENTRY" --outfile "${DIST}/${OUTPUT_NAME}"
  echo "    Done."
}

TARGETS="
darwin-arm64:broski-darwin-arm64
darwin-x64:broski-darwin-x64
"

BUILT=0

for pair in $TARGETS; do
  PLATFORM=$(echo "$pair" | cut -d: -f1)
  OUTPUT=$(echo "$pair" | cut -d: -f2)
  BUN_TARGET="bun-${PLATFORM}"

  # If --target was specified, skip non-matching platforms
  if [ -n "$TARGET_FILTER" ] && [ "$PLATFORM" != "$TARGET_FILTER" ]; then
    continue
  fi

  build_target "$BUN_TARGET" "$OUTPUT"
  BUILT=$((BUILT + 1))
done

if [ "$BUILT" -eq 0 ]; then
  echo "  Error: No targets matched '${TARGET_FILTER}'"
  echo "  Valid targets: darwin-arm64, darwin-x64"
  exit 1
fi

# ──────────────────────────────────────────────
# broski-link (Rust daemon that supervises the bridge)
# ──────────────────────────────────────────────
# Built for the host target always, and for the other macOS target when its
# Rust target is already installed. Toolchains are never installed from here.

LINK_TARGETS="
darwin-arm64:aarch64-apple-darwin
darwin-x64:x86_64-apple-darwin
"

rustup_has_target() {
  command -v rustup >/dev/null 2>&1 || return 1
  rustup target list --installed 2>/dev/null | grep -qx "$1"
}

build_link_target() {
  LINK_PLATFORM="$1"
  TRIPLE="$2"
  OUTPUT="${DIST}/broski-link-${LINK_PLATFORM}"

  if [ "$LINK_PLATFORM" = "$HOST_PLATFORM" ]; then
    echo "  Building broski-link-${LINK_PLATFORM} (native)..."
    ( cd "$LINK_DIR" && cargo build --release -p broski-link-daemon --bin broski-link )
    cp "${LINK_DIR}/target/release/broski-link" "$OUTPUT"
    echo "    ✓ Built broski-link-${LINK_PLATFORM}"
    return 0
  fi

  if ! rustup_has_target "$TRIPLE"; then
    echo "  Skipping broski-link-${LINK_PLATFORM}: Rust target ${TRIPLE} is not installed"
    echo "    Add it with: rustup target add ${TRIPLE}"
    return 0
  fi

  echo "  Building broski-link-${LINK_PLATFORM} (${TRIPLE})..."
  if ( cd "$LINK_DIR" && cargo build --release -p broski-link-daemon --bin broski-link --target "$TRIPLE" ) &&
    [ -f "${LINK_DIR}/target/${TRIPLE}/release/broski-link" ]; then
    cp "${LINK_DIR}/target/${TRIPLE}/release/broski-link" "$OUTPUT"
    echo "    ✓ Built broski-link-${LINK_PLATFORM}"
  else
    echo "    ⚠ Skipping broski-link-${LINK_PLATFORM}: build failed (a ${TRIPLE} linker is missing?)"
  fi
}

if [ ! -f "${LINK_DIR}/Cargo.toml" ]; then
  echo ""
  echo "  broski-link source not found at ${LINK_DIR}; skipping"
elif ! command -v cargo >/dev/null 2>&1; then
  echo ""
  echo "  cargo not found; skipping broski-link (install Rust: https://rustup.rs)"
else
  echo ""
  echo "  broski-link (host: ${HOST_PLATFORM}):"
  for pair in $LINK_TARGETS; do
    LINK_PLATFORM=$(echo "$pair" | cut -d: -f1)
    TRIPLE=$(echo "$pair" | cut -d: -f2)

    if [ -n "$TARGET_FILTER" ] && [ "$LINK_PLATFORM" != "$TARGET_FILTER" ]; then
      continue
    fi

    build_link_target "$LINK_PLATFORM" "$TRIPLE"
  done
fi

# ──────────────────────────────────────────────
# macOS ad-hoc codesign
# ──────────────────────────────────────────────
# Ad-hoc signing (codesign -s -) doesn't require an Apple Developer
# certificate. Without it, macOS Gatekeeper kills the binary with "Killed: 9".

echo ""
echo "  Signing macOS binaries..."
for binary in "$DIST"/broski-*darwin*; do
  [ -f "$binary" ] || continue

  if command -v codesign >/dev/null 2>&1; then
    codesign -f -s - "$binary" 2>/dev/null
    echo "    ✓ $(basename "$binary"): ad-hoc signed"
  else
    echo "    ⚠ $(basename "$binary"): codesign not available (not on macOS?)"
  fi
done

# ──────────────────────────────────────────────
# Compressed release copies (.tar.xz, .gz)
# ──────────────────────────────────────────────
# install.sh takes .tar.xz (a third smaller than .gz; macOS tar reads it). The .gz copies are what
# v0.1.2's in-binary updater downloads, and the raw files are what v0.1.0 and v0.1.1 download.

echo ""
echo "  Compressing macOS binaries (.tar.xz, .gz)..."
for binary in "$DIST"/broski-*darwin*; do
  [ -f "$binary" ] || continue
  case "$binary" in *.gz|*.xz) continue ;; esac
  name=$(basename "$binary")
  if command -v xz >/dev/null 2>&1; then
    ( cd "$DIST" && tar --no-mac-metadata --no-xattrs -cf - "$name" | xz -T0 -9 -c > "${name}.tar.xz" ) &
  else
    ( cd "$DIST" && tar --no-mac-metadata --no-xattrs --options xz:compression-level=9 -cJf "${name}.tar.xz" "$name" ) &
  fi
  xz_pid=$!
  gzip -6 -n -c "$binary" > "${binary}.gz" &
  gz_pid=$!
  wait "$xz_pid"
  wait "$gz_pid"
  raw_sha=$(shasum -a 256 "$binary" | awk '{print $1}')
  if [ "$(tar -xOf "${binary}.tar.xz" | shasum -a 256 | awk '{print $1}')" != "$raw_sha" ] ||
    [ "$(gzip -dc "${binary}.gz" | shasum -a 256 | awk '{print $1}')" != "$raw_sha" ]; then
    echo "    ✗ ${name}: a compressed copy does not unpack to the binary"
    exit 1
  fi
  echo "    ✓ ${name}.tar.xz ($(du -h "${binary}.tar.xz" | awk '{print $1}')), ${name}.gz ($(du -h "${binary}.gz" | awk '{print $1}'))"
done

# ──────────────────────────────────────────────
# SHA256SUMS (release artifact verification)
# ──────────────────────────────────────────────
# Generated after signing: codesign rewrites the binary, so hashes taken
# before it would not match the published files.

echo ""
HASH_TOOL="shasum -a 256"

if ! command -v shasum >/dev/null 2>&1; then
  echo "  ⚠ shasum not found; skipping SHA256SUMS"
else
  : > "${DIST}/SHA256SUMS"
  for artifact in "$DIST"/broski-*; do
    [ -f "$artifact" ] || continue
    ( cd "$DIST" && $HASH_TOOL "$(basename "$artifact")" ) >> "${DIST}/SHA256SUMS"
  done
  echo "  Checksums (${DIST}/SHA256SUMS):"
  while read -r sums_line; do
    echo "    $sums_line"
  done < "${DIST}/SHA256SUMS"
fi

# Print file sizes
echo ""
echo "  Build output (${DIST}/):"
echo "  ────────────────────────────────────"
ls -lh "$DIST"/ | tail -n +2 | while read -r line; do
  echo "    $line"
done
echo ""
echo "  Build complete. ${BUILT} binary(ies) built."
echo ""
