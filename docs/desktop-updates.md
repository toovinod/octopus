# macOS updates

Settings → Updates checks the latest stable release on GitHub on demand. The user chooses when to install and can finish work before quitting and reopening Octopus. A build without an embedded public key offers manual downloads only.

## Release configuration

Generate a Tauri signing keypair in a secure environment. Keep the private key outside the checkout. Set the repository variable `OCTOPUS_UPDATE_PUBLIC_KEY` to the contents of the public key file and the Actions secrets `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` to the private key contents and password. Preserve a secure backup. Existing clients trust the public key embedded when they were built.

The release job builds each architecture separately. The updater signing step runs after DMG bundling and uses the bundled app. Developer ID signing and notarization still use the separate Apple credentials. Verify both before publishing production builds. The release tag must match the Tauri version prefixed with v.

For each architecture, publish the corresponding JSON manifest, app archive and detached signature alongside the DMG. Keep the archive name and URL unchanged. The client checks the target version, architecture-specific URL and version-bound signature. It does not install a disk image through this path.

Test before release with a disposable installation of a previous signed build. Check the version after relaunch and verify that a damaged archive and a mismatched signed version both fail without replacing the app. Older builds without the updater need one manual upgrade.
