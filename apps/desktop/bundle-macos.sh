#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
bundle_args=(--ci --bundles app,dmg)
signing_variables=(APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_SIGNING_IDENTITY APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID)
if [ -z "${APPLE_CERTIFICATE:-}" ]; then
  # Tauri treats a set but empty variable as a certificate to import, so unset them all.
  unset "${signing_variables[@]}"
  bundle_args+=(--config '{"bundle":{"macOS":{"signingIdentity":"-"}}}')
  echo "::notice::Using an ad hoc signature without Apple notarization."
else
  for name in "${signing_variables[@]}"; do
    if [ -z "${!name:-}" ]; then
      echo "::error::APPLE_CERTIFICATE is set but $name is not. Set every signing secret, or none."
      exit 1
    fi
  done
fi
bundle_log=$(mktemp)
trap 'rm -f "$bundle_log"' EXIT
for attempt in 1 2 3; do
  if bun run tauri bundle "${bundle_args[@]}" >"$bundle_log" 2>&1; then
    cat "$bundle_log"
    exit 0
  else
    status=$?
  fi
  cat "$bundle_log"
  # Hosted macOS runners can temporarily hold a file open during hdiutil create.
  if [[ "$attempt" -eq 3 ]] || ! grep -Fq 'hdiutil: create failed - Resource busy' "$bundle_log"; then
    exit "$status"
  fi
  echo "::warning::hdiutil reported a busy resource on attempt $attempt. Retrying the DMG bundle."
  sleep "$((attempt * 5))"
done
