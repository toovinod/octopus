#!/usr/bin/env bash
# Run from apps/desktop after bundling the macOS app.
set -euo pipefail
: "${TAURI_SIGNING_PRIVATE_KEY:?Missing updater signing key}"
version=$(jq -er '.version' src-tauri/tauri.conf.json)
if [[ -n "${TAG:-}" && "$TAG" != "v$version" ]]; then
  echo "Release tag and application version differ" >&2
  exit 1
fi
case "$(uname -m)" in
  arm64) arch=aarch64 ;;
  x86_64) arch=x86_64 ;;
  *) exit 1 ;;
esac
bundle=src-tauri/target/release/bundle
out="$bundle/updates"
mkdir -p "$out"
name="Octopus-$arch"
file="$name.app.tar.gz"
COPYFILE_DISABLE=1 tar -czf "$out/$file" -C "$bundle/macos" Octopus.app
bun run tauri signer sign --app-version "$version" "$out/$file" >/dev/null
jq -n --arg version "$version" --arg signature "$(cat "$out/$file.sig")" \
  --arg url "https://github.com/toovinod/octopus/releases/download/v$version/$file" \
  '{version:$version,signature:$signature,url:$url}' >"$out/$name.json"
