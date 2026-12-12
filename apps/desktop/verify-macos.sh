#!/usr/bin/env bash
set -euo pipefail
if [[ $# -ne 1 || ! -f "$1" ]]; then
  echo "Expected one macOS disk image" >&2
  exit 1
fi
version=$(jq -er '.version' "$(dirname "$0")/src-tauri/tauri.conf.json")
mount=$(mktemp -d)
attached=false
cleanup() {
  if [[ "$attached" == true ]]; then hdiutil detach "$mount"; fi
  rmdir "$mount"
}
trap cleanup EXIT
hdiutil verify "$1"
hdiutil attach -readonly -nobrowse -mountpoint "$mount" "$1"
attached=true
app="$mount/Octopus.app"
codesign --verify --deep --strict --verbose "$app"
codesign --verify --strict "$app/Contents/MacOS/octopusd"
[[ "$(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist")" == "$version" ]]
for binary in octopus octopusd; do
  lipo "$app/Contents/MacOS/$binary" -verify_arch "$(uname -m)"
done
