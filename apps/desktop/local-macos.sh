#!/usr/bin/env bash
# Package a local build without replacing the distribution bundle or its signature.
set -euo pipefail
cd "$(dirname "$0")"
bundle=src-tauri/target/release/bundle
source_app="$bundle/macos/Octopus.app"
test -x "$source_app/Contents/MacOS/octopusd"
out=$(mktemp -d "$bundle/local.XXXXXX")
app="$out/Octopus.app"
ditto "$source_app" "$app"
codesign --force --sign - --timestamp=none "$app/Contents/MacOS/octopusd"
codesign --force --sign - --timestamp=none "$app"
codesign --verify --strict "$app/Contents/MacOS/octopusd"
codesign --verify --deep --strict "$app"
printf '%s\n' "$PWD/$app"
