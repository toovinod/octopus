use semver::Version;
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tauri_plugin_updater::UpdaterExt;

const KEY: &str = match option_env!("OCTOPUS_UPDATE_PUBLIC_KEY") {
  Some(key) => key,
  None => "",
};
const URL: &str = "https://github.com/toovinod/octopus/releases";
static INSTALL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Deserialize)]
struct Release {
  tag_name: String,
}
#[derive(Serialize)]
pub struct Available {
  version: String,
  installable: bool,
}

fn newer(tag: &str, current: &Version) -> Result<Option<String>, String> {
  let version = Version::parse(tag.strip_prefix('v').unwrap_or(tag)).map_err(|_| "Invalid release version")?;
  Ok((version.pre.is_empty() && version > *current).then(|| version.to_string()))
}

#[tauri::command]
pub async fn check_release(app: tauri::AppHandle) -> Result<Option<Available>, String> {
  // Use the same TLS provider as the Tauri updater, including on manual checks.
  #[allow(deprecated)]
  let _ = rustls::crypto::ring::default_provider().install_default();
  let release = reqwest::Client::builder()
    .timeout(Duration::from_secs(15))
    .user_agent("Octopus-desktop")
    .build()
    .map_err(|_| "Could not initialize update checks")?
    .get("https://api.github.com/repos/toovinod/octopus/releases/latest")
    .send()
    .await
    .and_then(|r| r.error_for_status())
    .map_err(|_| "Could not reach GitHub Releases. Try again later.")?
    .json::<Release>()
    .await
    .map_err(|_| "Unexpected release response")?;
  Ok(
    newer(&release.tag_name, &app.package_info().version)?
      .map(|version| Available { version, installable: cfg!(target_os = "macos") && !KEY.trim().is_empty() }),
  )
}

#[tauri::command]
pub async fn install_release(app: tauri::AppHandle, version: String) -> Result<(), String> {
  let _lock = INSTALL.try_lock().map_err(|_| "Another update is in progress")?;
  if !cfg!(target_os = "macos")
    || KEY.trim().is_empty()
    || newer(&version, &app.package_info().version)?.as_deref() != Some(&version)
  {
    return Err("No supported upgrade available".into());
  }
  let arch = std::env::consts::ARCH;
  let base = format!("{URL}/download/v{version}/Octopus-{arch}");
  let endpoint = format!("{base}.json").parse().map_err(|_| "Invalid update location")?;
  let update = app
    .updater_builder()
    .pubkey(KEY.trim())
    .timeout(Duration::from_secs(90))
    .endpoints(vec![endpoint])
    .map_err(|_| "Invalid update endpoint")?
    .build()
    .map_err(|_| "Cannot configure updates")?
    .check()
    .await
    .map_err(|_| "Signed update unavailable. Check the release downloads.")?
    .ok_or("No update available")?;
  if update.version != version || update.download_url.as_str() != format!("{base}.app.tar.gz") {
    return Err("Unexpected update metadata".into());
  }
  update
    .download_and_install(|_, _| {}, || {})
    .await
    .map_err(|_| "Could not verify or install the update. Check the release downloads.".into())
}

#[cfg(test)]
mod tests {
  use super::*;
  #[test]
  fn accepts_only_new_stable_releases() {
    let current = Version::new(0, 2, 0);
    assert_eq!(newer("v0.10.0", &current).unwrap().as_deref(), Some("0.10.0"));
    for tag in ["v0.1.9", "v0.2.0", "v0.3.0-beta.1"] {
      assert!(newer(tag, &current).unwrap().is_none());
    }
    assert!(newer("../0.3.0", &current).is_err());
  }
}
