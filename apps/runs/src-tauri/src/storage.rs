//! App-owned storage disk commands. Unlike source reads, every write is rooted in
//! `data_dir/storage`; the webview never supplies or widens that root.

use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};

use serde::Serialize;
use tauri::ipc::Response;
use tauri::State;

use crate::ProfilePaths;

const MAX_STORAGE_READ: u64 = 16 * 1024 * 1024;

async fn off_main<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    match tauri::async_runtime::spawn_blocking(work).await {
        Ok(result) => result,
        Err(error) => Err(format!("the storage task stopped: {error}")),
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageEntry {
    pub kind: &'static str,
    pub size_bytes: u64,
}

fn checked_path(root: &Path, raw: &str) -> Result<PathBuf, String> {
    let candidate = PathBuf::from(raw);
    if !candidate.is_absolute() {
        return Err("storage path must be absolute".to_owned());
    }
    let relative = candidate
        .strip_prefix(root)
        .map_err(|_| "storage path is outside app storage".to_owned())?;
    if relative
        .components()
        .any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err("storage path contains an unsafe component".to_owned());
    }

    let mut current = root.to_path_buf();
    for part in relative.components() {
        current.push(part.as_os_str());
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err("storage path crosses a symbolic link".to_owned())
            }
            Ok(meta) if current != candidate && !meta.is_dir() => {
                return Err("storage path parent is not a directory".to_owned())
            }
            Ok(_) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => break,
            Err(error) => return Err(format!("could not inspect app storage: {error}")),
        }
    }
    Ok(candidate)
}

fn entry_at(root: &Path, raw: &str) -> Result<Option<StorageEntry>, String> {
    let path = checked_path(root, raw)?;
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            let kind = if meta.file_type().is_symlink() {
                "link"
            } else if meta.is_dir() {
                "directory"
            } else if meta.is_file() {
                "file"
            } else {
                "other"
            };
            Ok(Some(StorageEntry {
                kind,
                size_bytes: meta.len(),
            }))
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("could not inspect app storage: {error}")),
    }
}

#[tauri::command]
pub fn storage_root(paths: State<'_, ProfilePaths>) -> String {
    paths
        .data_dir
        .join("storage")
        .to_string_lossy()
        .into_owned()
}

#[tauri::command]
pub async fn storage_entry(
    paths: State<'_, ProfilePaths>,
    path: String,
) -> Result<Option<StorageEntry>, String> {
    let root = paths.data_dir.join("storage");
    off_main(move || entry_at(&root, &path)).await
}

#[tauri::command]
pub async fn storage_names(
    paths: State<'_, ProfilePaths>,
    dir: String,
) -> Result<Vec<String>, String> {
    let root = paths.data_dir.join("storage");
    off_main(move || {
        let path = checked_path(&root, &dir)?;
        match fs::read_dir(path) {
            Ok(entries) => entries
                .map(|entry| {
                    entry
                        .map(|item| item.file_name().to_string_lossy().into_owned())
                        .map_err(|e| e.to_string())
                })
                .collect(),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(Vec::new()),
            Err(error) => Err(format!("could not list app storage: {error}")),
        }
    })
    .await
}

#[tauri::command]
pub async fn storage_make_root(paths: State<'_, ProfilePaths>) -> Result<(), String> {
    let root = paths.data_dir.join("storage");
    off_main(move || {
        fs::create_dir_all(root).map_err(|e| format!("could not make app storage: {e}"))
    })
    .await
}

#[tauri::command]
pub async fn storage_make_dir(paths: State<'_, ProfilePaths>, dir: String) -> Result<(), String> {
    let root = paths.data_dir.join("storage");
    off_main(move || {
        let path = checked_path(&root, &dir)?;
        match fs::create_dir(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == ErrorKind::AlreadyExists => Ok(()),
            Err(error) => Err(format!("could not make app storage folder: {error}")),
        }
    })
    .await
}

#[tauri::command]
pub async fn storage_create(
    paths: State<'_, ProfilePaths>,
    path: String,
    bytes: Vec<u8>,
) -> Result<(), String> {
    let root = paths.data_dir.join("storage");
    off_main(move || {
        let path = checked_path(&root, &path)?;
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .map_err(|e| format!("could not create app storage file: {e}"))?;
        file.write_all(&bytes)
            .map_err(|e| format!("could not write app storage file: {e}"))
    })
    .await
}

#[tauri::command]
pub async fn storage_append(
    paths: State<'_, ProfilePaths>,
    path: String,
    bytes: Vec<u8>,
) -> Result<(), String> {
    let root = paths.data_dir.join("storage");
    off_main(move || {
        let path = checked_path(&root, &path)?;
        let mut file = OpenOptions::new()
            .append(true)
            .open(path)
            .map_err(|e| format!("could not open app storage file: {e}"))?;
        file.write_all(&bytes)
            .map_err(|e| format!("could not append app storage file: {e}"))
    })
    .await
}

#[tauri::command]
pub async fn storage_read_range(
    paths: State<'_, ProfilePaths>,
    path: String,
    offset: u64,
    length: u64,
) -> Result<Response, String> {
    if length > MAX_STORAGE_READ {
        return Err("app storage read exceeds the chunk limit".to_owned());
    }
    let root = paths.data_dir.join("storage");
    let bytes = off_main(move || {
        let path = checked_path(&root, &path)?;
        let mut file =
            fs::File::open(path).map_err(|e| format!("could not read app storage file: {e}"))?;
        file.seek(SeekFrom::Start(offset))
            .map_err(|e| format!("could not seek app storage file: {e}"))?;
        let mut bytes = vec![0; length as usize];
        let count = file
            .read(&mut bytes)
            .map_err(|e| format!("could not read app storage file: {e}"))?;
        bytes.truncate(count);
        Ok(bytes)
    })
    .await?;
    Ok(Response::new(bytes))
}

#[tauri::command]
pub async fn storage_rename(
    paths: State<'_, ProfilePaths>,
    from: String,
    to: String,
) -> Result<(), String> {
    let root = paths.data_dir.join("storage");
    off_main(move || {
        let from = checked_path(&root, &from)?;
        let to = checked_path(&root, &to)?;
        fs::rename(from, to).map_err(|e| format!("could not replace app storage file: {e}"))
    })
    .await
}

#[tauri::command]
pub async fn storage_remove_file(
    paths: State<'_, ProfilePaths>,
    path: String,
) -> Result<(), String> {
    let root = paths.data_dir.join("storage");
    off_main(move || {
        let path = checked_path(&root, &path)?;
        match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(error) => Err(format!("could not remove app storage file: {error}")),
        }
    })
    .await
}

#[tauri::command]
pub async fn storage_remove_empty_dir(
    paths: State<'_, ProfilePaths>,
    dir: String,
) -> Result<(), String> {
    let root = paths.data_dir.join("storage");
    off_main(move || {
        let path = checked_path(&root, &dir)?;
        if path == root {
            return Err("refusing to remove the app storage root".to_owned());
        }
        match fs::remove_dir(path) {
            Ok(()) => Ok(()),
            Err(error)
                if matches!(
                    error.kind(),
                    ErrorKind::NotFound | ErrorKind::DirectoryNotEmpty
                ) =>
            {
                Ok(())
            }
            Err(error) => Err(format!("could not remove app storage folder: {error}")),
        }
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir() -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("runs-storage-{stamp}"));
        fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn accepts_only_paths_below_storage_and_refuses_symlinks() {
        let parent = temp_dir();
        let root = parent.join("storage");
        let outside = parent.join("outside.txt");
        fs::create_dir_all(&root).unwrap();
        fs::write(&outside, b"keep").unwrap();
        assert!(checked_path(&root, root.join("nested/file").to_str().unwrap()).is_ok());
        assert!(checked_path(&root, outside.to_str().unwrap()).is_err());
        assert!(checked_path(&root, root.join("../outside.txt").to_str().unwrap()).is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&parent, root.join("escape")).unwrap();
            assert!(
                checked_path(&root, root.join("escape/outside.txt").to_str().unwrap()).is_err()
            );
        }
        assert_eq!(fs::read(&outside).unwrap(), b"keep");
        let _ = fs::remove_dir_all(parent);
    }
}
