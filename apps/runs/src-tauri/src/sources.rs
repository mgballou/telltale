//! The source folders the webview may read.
//!
//! The capability file grants the read commands of the fs plugin with no path
//! in scope. A folder joins the plugin's scope only here, through
//! `fs_scope().allow_directory(path, true)`, when a source is added, so the
//! app reads its source folders and nothing else. A folder added while the app
//! runs is readable at once, with no restart.
//!
//! The saved sources config: the reader's worker owns its contents (labels,
//! removal, the saved list) and keeps it as JSON in the profile's config folder through
//! `sources_config_read` and `sources_config_write`; on launch it opens each saved folder
//! here again. `remove_source_folder` takes a folder off the list. The fs plugin's scope
//! cannot narrow at run time, so a removed folder stays readable until the app restarts;
//! the reader no longer asks for it.

use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};
use tauri_plugin_fs::FsExt;

use crate::host::local::computer_name;
use crate::ProfilePaths;

/// The sources config's file name in the config folder.
pub const SOURCES_FILE: &str = "sources.json";

/// The event the webview hears after the list changes. Its payload is the whole list.
pub const SOURCES_CHANGED: &str = "sources-changed";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Runner {
    ClaudeCode,
    Codex,
    Agy,
    /// A folder the user added that is no runner's default root.
    Mixed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceFolder {
    pub path: String,
    pub runner: Runner,
}

#[derive(Debug, Default)]
pub struct SourceFolders(Mutex<Vec<SourceFolder>>);

#[derive(Debug, PartialEq, Eq)]
pub enum FolderRefusal {
    NotAbsolute,
    ClimbsOut,
    WholeDrive,
    TooBroad,
    NotAFolder,
}

impl std::fmt::Display for FolderRefusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::NotAbsolute => "A source folder must be an absolute path.",
            Self::ClimbsOut => "A source folder may not contain \"..\".",
            Self::WholeDrive => "A source folder may not be a whole drive or share.",
            Self::TooBroad => {
                "A source folder must sit at least two folders down, and not be a mounted drive."
            }
            Self::NotAFolder => "No folder is at that path.",
        })
    }
}

/// Refuses a folder that would open too much: one named folder below a drive or share
/// (`C:\Users`, `\\wsl.localhost\Ubuntu\home`), a WSL drive mount (`.../mnt/c`), or one of
/// a Mac's other disks (`/Volumes/Backup`).
fn check_breadth(path: &Path) -> Result<(), FolderRefusal> {
    let names: Vec<String> = path
        .components()
        .filter_map(|c| match c {
            Component::Normal(name) => Some(name.to_string_lossy().to_lowercase()),
            _ => None,
        })
        .collect();
    let mac = cfg!(target_os = "macos");
    let names = match names.as_slice() {
        // The longer path of the Mac volume that holds `/Users`.
        [system, volumes, data, rest @ ..]
            if mac && system == "system" && volumes == "volumes" && data == "data" =>
        {
            rest
        }
        all => all,
    };
    match names {
        [] => Err(FolderRefusal::WholeDrive),
        [_] => Err(FolderRefusal::TooBroad),
        [mnt, _] if mnt == "mnt" => Err(FolderRefusal::TooBroad),
        [volumes, _] if mac && volumes == "volumes" => Err(FolderRefusal::TooBroad),
        [system, volumes] if mac && system == "system" && volumes == "volumes" => {
            Err(FolderRefusal::TooBroad)
        }
        _ => Ok(()),
    }
}

/// Checks the shape of a folder path before it widens the scope. Needs no disk.
pub fn checked_folder_shape(raw: &str) -> Result<PathBuf, FolderRefusal> {
    let path = Path::new(raw.trim());
    if !path.is_absolute() {
        return Err(FolderRefusal::NotAbsolute);
    }
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(FolderRefusal::ClimbsOut);
    }
    check_breadth(path)?;
    Ok(path.components().collect())
}

impl SourceFolders {
    pub fn list(&self) -> Vec<SourceFolder> {
        self.0.lock().map(|list| list.clone()).unwrap_or_default()
    }

    /// Adds `folder` unless the same path is there already. Returns whether it was new.
    pub fn insert(&self, folder: SourceFolder) -> bool {
        let Ok(mut list) = self.0.lock() else {
            return false;
        };
        if list.iter().any(|known| known.path == folder.path) {
            return false;
        }
        list.push(folder);
        true
    }

    /// Takes the folder at `path` off the list. Returns whether it was there.
    pub fn remove(&self, path: &str) -> bool {
        let Ok(mut list) = self.0.lock() else {
            return false;
        };
        let before = list.len();
        list.retain(|known| known.path != path);
        list.len() != before
    }
}

/// The config's bytes, or none when there is no config yet.
pub fn read_sources_config(dir: &Path) -> Result<Vec<u8>, String> {
    match fs::read(dir.join(SOURCES_FILE)) {
        Ok(bytes) => Ok(bytes),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(format!("Could not read the sources config: {e}")),
    }
}

/// Writes the config beside the old one, then renames it over the old one.
pub fn write_sources_config(dir: &Path, bytes: &[u8]) -> Result<u64, String> {
    fs::create_dir_all(dir).map_err(|e| format!("Could not make the config folder: {e}"))?;
    let temp = dir.join(format!("{SOURCES_FILE}.tmp"));
    fs::write(&temp, bytes).map_err(|e| format!("Could not write the sources config: {e}"))?;
    fs::rename(&temp, dir.join(SOURCES_FILE))
        .map_err(|e| format!("Could not replace the sources config: {e}"))?;
    Ok(bytes.len() as u64)
}

/// The machine's name, a new source's default label: `COMPUTERNAME` on Windows.
pub fn machine_name_from(var: impl Fn(&str) -> Option<String>) -> Option<String> {
    ["COMPUTERNAME", "HOSTNAME"]
        .iter()
        .filter_map(|key| var(key))
        .map(|name| name.trim().to_owned())
        .find(|name| !name.is_empty())
}

/// Opens `path` (and everything under it) to the fs plugin and records it as a source.
pub fn add_source_folder_to<R: Runtime>(
    app: &AppHandle<R>,
    folders: &SourceFolders,
    path: &str,
    runner: Runner,
) -> Result<Vec<SourceFolder>, String> {
    let folder = checked_folder_shape(path).map_err(|e| e.to_string())?;
    if !folder.is_dir() {
        return Err(FolderRefusal::NotAFolder.to_string());
    }
    // The scope also allows the canonical path, so a link or junction to a drive root
    // must not slip through: check the breadth of where the folder really is.
    let real = folder
        .canonicalize()
        .map_err(|_| FolderRefusal::NotAFolder.to_string())?;
    check_breadth(&real).map_err(|e| e.to_string())?;
    app.fs_scope()
        .allow_directory(&folder, true)
        .map_err(|e| format!("Could not open the folder to the reader: {e}"))?;
    let entry = SourceFolder {
        path: folder.to_string_lossy().into_owned(),
        runner,
    };
    if folders.insert(entry) {
        let list = folders.list();
        // A webview that misses the event still sees the list on its next `source_folders` call.
        let _ = app.emit(SOURCES_CHANGED, &list);
    }
    Ok(folders.list())
}

/// Runs off the main thread: checking a `\\wsl.localhost` folder touches the share, which
/// hangs while WSL does, and a hang here must not freeze the window (the record page opens a
/// WSL source's folder on its first run).
#[tauri::command]
pub async fn add_source_folder(
    app: AppHandle,
    path: String,
    runner: Runner,
) -> Result<Vec<SourceFolder>, String> {
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let folders = handle.state::<SourceFolders>();
        add_source_folder_to(&handle, &folders, &path, runner)
    })
    .await
    .map_err(|e| format!("Could not open the folder to the reader: {e}"))?
}

#[tauri::command]
pub fn source_folders(folders: State<'_, SourceFolders>) -> Vec<SourceFolder> {
    folders.list()
}

/// Takes a folder off the reader's list and emits the new list. The scope keeps it until restart.
#[tauri::command]
pub fn remove_source_folder(
    app: AppHandle,
    folders: State<'_, SourceFolders>,
    path: String,
) -> Vec<SourceFolder> {
    let key = checked_folder_shape(&path)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or(path);
    if folders.remove(&key) {
        let _ = app.emit(SOURCES_CHANGED, folders.list());
    }
    folders.list()
}

#[tauri::command]
pub fn sources_config_read(paths: State<'_, ProfilePaths>) -> Result<Response, String> {
    read_sources_config(&paths.config_dir).map(Response::new)
}

#[tauri::command]
pub fn sources_config_write(
    paths: State<'_, ProfilePaths>,
    request: Request<'_>,
) -> Result<u64, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("The sources config must arrive as raw bytes".to_owned());
    };
    write_sources_config(&paths.config_dir, bytes)
}

/// A Mac app gets no `HOSTNAME`, so the Mac is asked for its name, off the main thread.
#[tauri::command]
pub async fn machine_name() -> Option<String> {
    let named = machine_name_from(|key| std::env::var(key).ok());
    if named.is_some() || !cfg!(target_os = "macos") {
        return named;
    }
    tauri::async_runtime::spawn_blocking(computer_name)
        .await
        .ok()
        .flatten()
}

#[cfg(test)]
mod tests {
    #[cfg(target_os = "macos")]
    use super::{add_source_folder_to, FsExt};
    use super::{
        checked_folder_shape, machine_name_from, read_sources_config, write_sources_config,
        FolderRefusal, Runner, SourceFolder, SourceFolders,
    };

    #[test]
    fn refuses_relative_climbing_and_whole_drive_paths() {
        assert_eq!(
            checked_folder_shape("logs/claude"),
            Err(FolderRefusal::NotAbsolute)
        );
        assert_eq!(checked_folder_shape(""), Err(FolderRefusal::NotAbsolute));
        #[cfg(windows)]
        {
            assert_eq!(
                checked_folder_shape(r"C:\logs\..\Windows"),
                Err(FolderRefusal::ClimbsOut)
            );
            assert_eq!(checked_folder_shape(r"C:\"), Err(FolderRefusal::WholeDrive));
            assert_eq!(
                checked_folder_shape(r"C:\Users"),
                Err(FolderRefusal::TooBroad)
            );
            assert_eq!(
                checked_folder_shape(r"\\wsl.localhost\Ubuntu\home"),
                Err(FolderRefusal::TooBroad)
            );
            assert_eq!(
                checked_folder_shape(r"\\wsl.localhost\Ubuntu\mnt\c"),
                Err(FolderRefusal::TooBroad)
            );
            assert_eq!(
                checked_folder_shape(r"\\?\UNC\wsl.localhost\Ubuntu\mnt\c"),
                Err(FolderRefusal::TooBroad)
            );
            assert_eq!(
                checked_folder_shape(r"\\wsl.localhost\Ubuntu\"),
                Err(FolderRefusal::WholeDrive)
            );
        }
        #[cfg(not(windows))]
        {
            assert_eq!(
                checked_folder_shape("/home/dev/../root"),
                Err(FolderRefusal::ClimbsOut)
            );
            assert_eq!(checked_folder_shape("/"), Err(FolderRefusal::WholeDrive));
            assert_eq!(checked_folder_shape("/home"), Err(FolderRefusal::TooBroad));
            assert_eq!(checked_folder_shape("/mnt/c"), Err(FolderRefusal::TooBroad));
        }
    }

    #[test]
    fn accepts_a_drive_folder_and_a_wsl_share_folder() {
        #[cfg(windows)]
        {
            assert!(checked_folder_shape(r"C:\Users\dev\.claude\projects").is_ok());
            let unc = checked_folder_shape(r"\\wsl.localhost\Ubuntu\home\dev\.codex\sessions")
                .expect("a folder on the WSL share is a source folder");
            assert_eq!(
                unc.to_string_lossy(),
                r"\\wsl.localhost\Ubuntu\home\dev\.codex\sessions"
            );
            assert!(checked_folder_shape(r"C:\Users\dev\.claude\projects\").is_ok());
        }
        #[cfg(not(windows))]
        assert!(checked_folder_shape("/home/dev/.claude/projects").is_ok());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn refuses_a_macs_other_disks_and_the_long_path_of_its_own() {
        for whole in [
            "/Volumes",
            "/Volumes/Backup",
            "/volumes/backup",
            "/System/Volumes",
            "/System/Volumes/Data/Users",
            "/System/Volumes/Data/Volumes/Backup",
        ] {
            assert_eq!(
                checked_folder_shape(whole),
                Err(FolderRefusal::TooBroad),
                "{whole}"
            );
        }
        assert_eq!(
            checked_folder_shape("/System/Volumes/Data"),
            Err(FolderRefusal::WholeDrive)
        );
        assert!(checked_folder_shape("/Volumes/Backup/logs").is_ok());
        assert!(checked_folder_shape("/Users/ada/.claude/projects").is_ok());
    }

    /// `agy` keeps its transcripts under `.system_generated`, and Tauri hides dot folders
    /// on a Mac unless `tauri.macos.conf.json` says otherwise.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_source_opens_the_dot_folders_inside_it() {
        let root = std::env::temp_dir().join(format!("runs-dots-{}", std::process::id()));
        let logs = root.join("source/brain/one/.system_generated/logs");
        std::fs::create_dir_all(&logs).expect("folders");
        let transcript = logs.join("transcript.jsonl");
        std::fs::write(&transcript, b"{}\n").expect("transcript");
        std::fs::write(root.join("outside.jsonl"), b"{}\n").expect("outside");

        let app = tauri::test::mock_builder()
            .plugin(tauri_plugin_fs::init())
            .build(tauri::generate_context!(test = true))
            .expect("app");
        let source = root.join("source");
        add_source_folder_to(
            app.handle(),
            &SourceFolders::default(),
            &source.to_string_lossy(),
            Runner::Agy,
        )
        .expect("the folder opens");
        assert!(app.fs_scope().is_allowed(&transcript));
        assert!(!app.fs_scope().is_allowed(root.join("outside.jsonl")));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn keeps_each_folder_once_in_the_order_added() {
        let folders = SourceFolders::default();
        let claude = SourceFolder {
            path: "/a".into(),
            runner: Runner::ClaudeCode,
        };
        let codex = SourceFolder {
            path: "/b".into(),
            runner: Runner::Codex,
        };
        assert!(folders.insert(claude.clone()));
        assert!(folders.insert(codex.clone()));
        assert!(!folders.insert(claude.clone()));
        assert_eq!(folders.list(), vec![claude, codex]);
    }

    #[test]
    fn removes_a_folder_once() {
        let folders = SourceFolders::default();
        let claude = SourceFolder {
            path: "/a".into(),
            runner: Runner::ClaudeCode,
        };
        assert!(folders.insert(claude));
        assert!(folders.remove("/a"));
        assert!(!folders.remove("/a"));
        assert!(folders.list().is_empty());
    }

    #[test]
    fn keeps_the_config_whole_across_a_rewrite() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("runs-sources-{nanos}"));
        assert_eq!(
            read_sources_config(&dir).expect("no config yet"),
            Vec::<u8>::new()
        );
        write_sources_config(&dir, b"{\"format\":1}").expect("first write");
        write_sources_config(&dir, b"{\"format\":1,\"sources\":[]}").expect("second write");
        assert_eq!(
            read_sources_config(&dir).expect("read back"),
            b"{\"format\":1,\"sources\":[]}".to_vec()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn names_the_machine_from_the_environment() {
        let vars = |key: &str| match key {
            "COMPUTERNAME" => Some("  ".to_owned()),
            "HOSTNAME" => Some("devbox".to_owned()),
            _ => None,
        };
        assert_eq!(machine_name_from(vars), Some("devbox".to_owned()));
        assert_eq!(machine_name_from(|_| None), None);
    }

    #[test]
    fn runner_names_match_the_package() {
        assert_eq!(
            serde_json::to_string(&Runner::ClaudeCode).unwrap(),
            "\"claude_code\""
        );
        assert_eq!(serde_json::to_string(&Runner::Agy).unwrap(), "\"agy\"");
        assert_eq!(serde_json::to_string(&Runner::Mixed).unwrap(), "\"mixed\"");
    }
}
