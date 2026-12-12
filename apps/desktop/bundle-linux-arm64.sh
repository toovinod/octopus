#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
test "$(uname -m)" = aarch64
export NO_STRIP=true ARCH=aarch64 APPIMAGE_EXTRACT_AND_RUN=1
bundle="$PWD/src-tauri/target/release/bundle"
daemon="$PWD/../daemon/dist/octopusd-aarch64-unknown-linux-gnu"
test -x "$daemon"
bun run tauri bundle --bundles deb
test -s "$bundle"/deb/*_arm64.deb

# linuxdeploy's RPATH rewrite breaks the compiled ARM64 Bun executable. Let GTK
# deploy its dependencies first, then add the original executable before compression.
bun run tauri bundle --bundles appimage --config '{"bundle":{"externalBin":[]}}' --verbose
images=("$bundle"/appimage/*_aarch64.AppImage)
test "${#images[@]}" = 1 && test -s "${images[0]}" || exit 1
image=${images[0]}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
"$image" --appimage-extract >/dev/null
# AppImage extraction creates private directories. Restore traversal for installed users.
find squashfs-root -type d -exec chmod 755 {} +
install -m755 "$daemon" squashfs-root/usr/bin/octopusd
plugin=$(find "${XDG_CACHE_HOME:-$HOME/.cache}/tauri" -type f -name 'linuxdeploy-plugin-appimage*' -perm /111 -print -quit)
test -n "$plugin"
OUTPUT="$tmp/repacked.AppImage" "$plugin" --appimage-extract-and-run --appdir "$tmp/squashfs-root"
mkdir check
cd check
"$tmp/repacked.AppImage" --appimage-extract usr/bin/octopusd >/dev/null
cmp "$daemon" squashfs-root/usr/bin/octopusd
OCTOPUS_DATA_DIR="$tmp/data" timeout 15s squashfs-root/usr/bin/octopusd <<< "$(openssl rand -hex 32)" >"$tmp/startup.log"
grep -q 'OCTOPUS_DAEMON_READY' "$tmp/startup.log"
mv "$tmp/repacked.AppImage" "$image"
