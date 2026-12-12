#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
test "$(uname -m)" = aarch64
# Preserve Bun's embedded daemon payload and avoid host strip on deploy dependencies.
export NO_STRIP=true ARCH=aarch64 APPIMAGE_EXTRACT_AND_RUN=1
bun run tauri bundle --bundles deb,appimage --verbose
test -s src-tauri/target/release/bundle/deb/*_arm64.deb
test -s src-tauri/target/release/bundle/appimage/*_aarch64.AppImage
