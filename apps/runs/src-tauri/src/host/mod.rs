//! The host side of the app's `ScanHost`: four read-only commands the webview
//! cannot do itself. `git_common_dirs` folds worktrees, `agy_summaries` reads `agy`'s
//! database, `wsl_sources` finds the WSL distros and their default roots, and
//! `local_roots` finds the default roots in a Mac's home folder.
//!
//! Each command reads only. `agy_summaries` writes a temp copy of the database and
//! deletes it; nothing else writes. Each runs off the main thread, so a slow `wsl.exe`
//! never freezes the window.

pub mod agy;
pub mod git;
pub mod local;
pub mod wsl;

use std::path::Path;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

/// Where a source's logs live, and so where its paths make sense. A WSL source's logs
/// record Linux paths, so git runs inside its distro. This is the host mapping a source's
/// config keeps: `{ "kind": "wsl", "distro": "Ubuntu", "home": "/home/ada" }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SourceHost {
    /// The logs sit on the Windows disk and record Windows paths.
    Windows,
    /// The logs sit on this computer, whose own paths start with `/`: a Mac.
    Local,
    /// The logs sit in a WSL distro and record its POSIX paths.
    Wsl { distro: String, home: String },
}

async fn off_main<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| format!("the host task stopped: {e}"))?
}

/// git's common dir for each `cwd`, in order; `null` where git said no.
#[tauri::command]
pub async fn git_common_dirs(
    source: SourceHost,
    cwds: Vec<String>,
) -> Result<git::GitCommonDirs, String> {
    off_main(move || git::common_dirs(&source, &cwds)).await
}

/// The rows of `<root>/conversation_summaries.db`, read through a temp copy.
#[tauri::command]
pub async fn agy_summaries(root: String) -> Result<agy::AgySummaries, String> {
    off_main(move || {
        let root = Path::new(root.trim());
        if !root.is_absolute() {
            return Err("the agy root must be an absolute path".to_owned());
        }
        Ok(agy::read_agy_summaries(root, &std::env::temp_dir()))
    })
    .await
}

/// Every WSL distro, the home of each running one, and its three default roots.
#[tauri::command]
pub async fn wsl_sources() -> Result<Vec<wsl::WslSource>, String> {
    if !cfg!(windows) {
        return Ok(Vec::new());
    }
    off_main(wsl::find_wsl_sources).await
}

/// The three default roots in this computer's home folder. None on Windows, where the
/// logs' default roots are in WSL.
#[tauri::command]
pub async fn local_roots(app: AppHandle) -> Result<Vec<wsl::DefaultRoot>, String> {
    if cfg!(windows) {
        return Ok(Vec::new());
    }
    let home = app
        .path()
        .home_dir()
        .map_err(|e| format!("could not find the home folder: {e}"))?;
    off_main(move || Ok(local::default_roots(&home, Path::is_dir))).await
}

#[cfg(test)]
mod tests {
    use super::SourceHost;

    #[test]
    fn the_host_mapping_reads_and_writes_as_tagged_json() {
        let wsl: SourceHost =
            serde_json::from_str(r#"{"kind":"wsl","distro":"Ubuntu","home":"/home/ada"}"#)
                .expect("wsl");
        assert_eq!(
            wsl,
            SourceHost::Wsl {
                distro: "Ubuntu".into(),
                home: "/home/ada".into()
            }
        );
        let windows: SourceHost = serde_json::from_str(r#"{"kind":"windows"}"#).expect("windows");
        assert_eq!(windows, SourceHost::Windows);
        let local: SourceHost = serde_json::from_str(r#"{"kind":"local"}"#).expect("local");
        assert_eq!(local, SourceHost::Local);
        assert_eq!(
            serde_json::to_string(&wsl).expect("json"),
            r#"{"kind":"wsl","distro":"Ubuntu","home":"/home/ada"}"#
        );
    }
}
