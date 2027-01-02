//! What the reader's worker needs from Rust.
//!
//! The worker cannot call Tauri, so the window relays its file reads here. Each read is
//! one IPC call instead of the fs plugin's four (`open`, `seek`, `read`, `close`), and a
//! folder listing carries each entry's size and modified time, so a rescan with nothing
//! new needs no `stat` per file. Every path must sit inside the fs plugin's scope, which
//! holds the source folders and nothing else (`sources.rs`): the same gate the plugin
//! applies, read through `fs_scope().is_allowed`, which resolves links first.
//!
//! The scan index snapshot lives in the app's data folder (`RUNS_PROFILE/data` under a
//! check). It is written to a temp file and renamed over the old one, so a crash leaves
//! the old snapshot or the new one, never half of one. The webview gets no write access.

use std::fs;
use std::io::{ErrorKind, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::OnceLock;
use std::time::UNIX_EPOCH;

use serde::Serialize;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Runtime, State};
use tauri_plugin_fs::FsExt;

use crate::ProfilePaths;

/// The snapshot's file name in the data folder.
pub const SNAPSHOT_FILE: &str = "scan-index.json";
/// The largest read one call may ask for.
pub const MAX_READ: u64 = 16 * 1024 * 1024;
/// The most reads a single worker bridge batch can contain.
pub const MAX_BATCH_READS: usize = 32;
/// The most requested bytes a single worker bridge batch can contain.
pub const MAX_BATCH_BYTES: u64 = 64 * 1024 * 1024;
/// How many files of one batch are open at once.
const BATCH_THREADS: usize = 16;

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadRequest {
    pub path: String,
    pub offset: u64,
    pub length: u64,
}

/// A failed read, in the words of the package's `FileAccessError` reasons.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadError {
    pub reason: &'static str,
    pub message: String,
}

impl ReadError {
    fn new(reason: &'static str, message: impl Into<String>) -> Self {
        Self {
            reason,
            message: message.into(),
        }
    }

    fn of_io(error: &std::io::Error, path: &Path) -> Self {
        let reason = match error.kind() {
            ErrorKind::NotFound => "not-found",
            ErrorKind::PermissionDenied => "permission-denied",
            ErrorKind::NotADirectory => "not-a-directory",
            ErrorKind::IsADirectory => "not-a-file",
            _ => "io",
        };
        Self::new(reason, format!("{}: {error}", path.display()))
    }

    fn refused(path: &Path) -> Self {
        Self::new(
            "permission-denied",
            format!("{} is outside the source folders", path.display()),
        )
    }
}

/// One entry of a folder, with what a rescan needs to tell whether it moved.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListedEntry {
    pub name: String,
    pub is_directory: bool,
    pub size_bytes: u64,
    pub mtime_ms: u64,
}

/// A file's size, modified time and kind.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileInfo {
    pub size_bytes: u64,
    pub mtime_ms: u64,
    pub is_directory: bool,
}

fn mtime_ms(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

/// `path` as given, once the scope allows it. A path with `..` is refused outright.
fn checked(path: &str, allowed: impl Fn(&Path) -> bool) -> Result<PathBuf, ReadError> {
    let path = PathBuf::from(path);
    if !path.is_absolute()
        || path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(ReadError::refused(&path));
    }
    if !allowed(&path) {
        // A missing path inside a source is missing, not refused: the scope cannot
        // resolve what is not there, so look at the nearest folder that is.
        if fs::symlink_metadata(&path).is_err() {
            if let Some(parent) = path.parent() {
                if allowed(parent) {
                    return Err(ReadError::new(
                        "not-found",
                        format!("Path not found: {}", path.display()),
                    ));
                }
            }
        }
        return Err(ReadError::refused(&path));
    }
    Ok(path)
}

/// A file's size and time; `None` when nothing is there.
pub fn stat_at(path: &Path) -> Result<Option<FileInfo>, ReadError> {
    match fs::metadata(path) {
        Ok(meta) => Ok(Some(FileInfo {
            size_bytes: meta.len(),
            mtime_ms: mtime_ms(&meta),
            is_directory: meta.is_dir(),
        })),
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => Ok(None),
        Err(e) => Err(ReadError::of_io(&e, path)),
    }
}

/// Every entry of `dir`, with sizes and times from the listing itself. A link is followed
/// only when the scope allows where it points; otherwise it reads as an empty file.
pub fn list_at(dir: &Path, allowed: impl Fn(&Path) -> bool) -> Result<Vec<ListedEntry>, ReadError> {
    let read = fs::read_dir(dir).map_err(|e| ReadError::of_io(&e, dir))?;
    let mut out = Vec::new();
    for entry in read {
        let entry = entry.map_err(|e| ReadError::of_io(&e, dir))?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let meta = if kind.is_symlink() {
            let target = entry.path();
            if !allowed(&target) {
                out.push(ListedEntry {
                    name,
                    is_directory: false,
                    size_bytes: 0,
                    mtime_ms: 0,
                });
                continue;
            }
            fs::metadata(&target)
        } else {
            // On Windows this comes from the folder listing, with no extra round trip.
            entry.metadata()
        };
        let Ok(meta) = meta else { continue };
        out.push(ListedEntry {
            name,
            is_directory: meta.is_dir(),
            size_bytes: meta.len(),
            mtime_ms: mtime_ms(&meta),
        });
    }
    Ok(out)
}

/// Up to `length` bytes from `offset`: fewer at the end of the file, none past it.
pub fn read_at(path: &Path, offset: u64, length: u64) -> Result<Vec<u8>, ReadError> {
    if length > MAX_READ {
        return Err(ReadError::new(
            "io",
            format!("A read of {length} bytes is over the {MAX_READ}-byte limit"),
        ));
    }
    let mut file = fs::File::open(path).map_err(|e| {
        // Windows refuses to open a folder with "Access is denied".
        if path.is_dir() {
            ReadError::new("not-a-file", format!("Not a file: {}", path.display()))
        } else {
            ReadError::of_io(&e, path)
        }
    })?;
    if offset > 0 {
        file.seek(SeekFrom::Start(offset))
            .map_err(|e| ReadError::of_io(&e, path))?;
    }
    let capacity = usize::try_from(length).unwrap_or(0);
    let mut out = Vec::with_capacity(capacity);
    file.take(length)
        .read_to_end(&mut out)
        .map_err(|e| ReadError::of_io(&e, path))?;
    Ok(out)
}

/// The snapshot's bytes, or none when there is no snapshot yet.
pub fn read_snapshot(dir: &Path) -> Result<Vec<u8>, String> {
    match fs::read(dir.join(SNAPSHOT_FILE)) {
        Ok(bytes) => Ok(bytes),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(format!("Could not read the scan index: {e}")),
    }
}

/// Writes the snapshot beside the old one, then renames it over the old one.
pub fn write_snapshot(dir: &Path, bytes: &[u8]) -> Result<u64, String> {
    fs::create_dir_all(dir).map_err(|e| format!("Could not make the data folder: {e}"))?;
    let temp = dir.join(format!("{SNAPSHOT_FILE}.tmp"));
    fs::write(&temp, bytes).map_err(|e| format!("Could not write the scan index: {e}"))?;
    fs::rename(&temp, dir.join(SNAPSHOT_FILE))
        .map_err(|e| format!("Could not replace the scan index: {e}"))?;
    Ok(bytes.len() as u64)
}

async fn off_main<T: Send + 'static, E: Send + 'static>(
    work: impl FnOnce() -> Result<T, E> + Send + 'static,
    stopped: impl FnOnce(String) -> E,
) -> Result<T, E> {
    match tauri::async_runtime::spawn_blocking(work).await {
        Ok(result) => result,
        Err(e) => Err(stopped(format!("the reader task stopped: {e}"))),
    }
}

fn scope_of<R: Runtime>(app: &AppHandle<R>) -> impl Fn(&Path) -> bool + Send + 'static {
    let scope = app.fs_scope();
    move |p: &Path| scope.is_allowed(p)
}

#[tauri::command]
pub async fn reader_stat(app: AppHandle, path: String) -> Result<Option<FileInfo>, ReadError> {
    let allowed = scope_of(&app);
    off_main(
        move || match checked(&path, allowed) {
            Ok(path) => stat_at(&path),
            Err(e) if e.reason == "not-found" => Ok(None),
            Err(e) => Err(e),
        },
        |m| ReadError::new("io", m),
    )
    .await
}

#[tauri::command]
pub async fn reader_list(app: AppHandle, path: String) -> Result<Vec<ListedEntry>, ReadError> {
    let allowed = scope_of(&app);
    off_main(
        move || {
            let dir = checked(&path, &allowed)?;
            list_at(&dir, &allowed)
        },
        |m| ReadError::new("io", m),
    )
    .await
}

#[tauri::command]
pub async fn reader_read(
    app: AppHandle,
    path: String,
    offset: u64,
    length: u64,
) -> Result<Response, ReadError> {
    let allowed = scope_of(&app);
    let bytes = off_main(
        move || read_at(&checked(&path, allowed)?, offset, length),
        |m| ReadError::new("io", m),
    )
    .await?;
    Ok(Response::new(bytes))
}

/// How a read in a batch went: the first byte of its row. `bridge.ts` reads the same.
const ROW_READ: u8 = 0;
const ROW_FAILED: u8 = 1;

/// Several reads at once, as one row each, in order: a byte that says how it went, the length as
/// four little-endian bytes, then the bytes read or the error as JSON. Each path is checked
/// against `allowed`, and a read that is refused or fails takes no other with it. The whole
/// batch fails only when it asks for too much.
pub fn read_batch_at(
    requests: &[ReadRequest],
    allowed: impl Fn(&Path) -> bool + Sync,
) -> Result<Vec<u8>, ReadError> {
    if requests.len() > MAX_BATCH_READS {
        return Err(ReadError::new("io", "Too many reads in one batch"));
    }
    let requested_bytes = requests.iter().try_fold(0_u64, |total, row| {
        total
            .checked_add(row.length)
            .ok_or_else(|| ReadError::new("io", "Batched read size overflow"))
    })?;
    if requested_bytes > MAX_BATCH_BYTES {
        return Err(ReadError::new(
            "io",
            "Batched read exceeds the 64 MiB limit",
        ));
    }
    let read = |request: &ReadRequest| -> Result<Vec<u8>, ReadError> {
        read_at(
            &checked(&request.path, &allowed)?,
            request.offset,
            request.length,
        )
    };
    let next = AtomicUsize::new(0);
    let rows: Vec<OnceLock<Result<Vec<u8>, ReadError>>> =
        requests.iter().map(|_| OnceLock::new()).collect();
    std::thread::scope(|scope| {
        for _ in 0..requests.len().min(BATCH_THREADS) {
            scope.spawn(|| {
                while let Some((request, row)) = {
                    let at = next.fetch_add(1, Ordering::Relaxed);
                    requests.get(at).zip(rows.get(at))
                } {
                    let _ = row.set(read(request));
                }
            });
        }
    });
    let mut out = Vec::new();
    for row in rows {
        let (kind, body) = match row.into_inner() {
            Some(Ok(bytes)) => (ROW_READ, bytes),
            Some(Err(e)) => (
                ROW_FAILED,
                serde_json::to_vec(&e).map_err(|e| ReadError::new("io", e.to_string()))?,
            ),
            None => return Err(ReadError::new("io", "A batched read never ran")),
        };
        let size = u32::try_from(body.len())
            .map_err(|_| ReadError::new("io", "Read result is too large"))?;
        out.push(kind);
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&body);
    }
    Ok(out)
}

#[tauri::command]
pub async fn reader_read_batch(
    app: AppHandle,
    requests: Vec<ReadRequest>,
) -> Result<Response, ReadError> {
    let allowed = scope_of(&app);
    let bytes = off_main(
        move || read_batch_at(&requests, allowed),
        |m| ReadError::new("io", m),
    )
    .await?;
    Ok(Response::new(bytes))
}

#[tauri::command]
pub async fn reader_snapshot_read(paths: State<'_, ProfilePaths>) -> Result<Response, String> {
    let dir = paths.data_dir.clone();
    Ok(Response::new(
        off_main(move || read_snapshot(&dir), |m| m).await?,
    ))
}

#[tauri::command]
pub async fn reader_snapshot_write(
    paths: State<'_, ProfilePaths>,
    request: Request<'_>,
) -> Result<u64, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("The scan index must arrive as raw bytes".to_owned());
    };
    let bytes = bytes.clone();
    let dir = paths.data_dir.clone();
    off_main(move || write_snapshot(&dir, &bytes), |m| m).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("runs-reader-{name}-{nanos}"));
        fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    #[test]
    fn reads_a_range_and_stops_at_the_end() {
        let dir = temp_dir("read");
        let file = dir.join("a.jsonl");
        fs::write(&file, b"0123456789").unwrap();
        assert_eq!(read_at(&file, 2, 3).unwrap(), b"234");
        assert_eq!(read_at(&file, 8, 10).unwrap(), b"89");
        assert_eq!(read_at(&file, 20, 4).unwrap(), b"");
        assert_eq!(
            read_at(&dir.join("gone"), 0, 4).unwrap_err().reason,
            "not-found"
        );
        assert_eq!(read_at(&dir, 0, 4).unwrap_err().reason, "not-a-file");
        assert_eq!(read_at(&file, 0, MAX_READ + 1).unwrap_err().reason, "io");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn lists_with_sizes_and_times() {
        let dir = temp_dir("list");
        fs::write(dir.join("a.jsonl"), b"abc").unwrap();
        fs::create_dir(dir.join("sub")).unwrap();
        let mut entries = list_at(&dir, |_| true).unwrap();
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].name, "a.jsonl");
        assert_eq!(entries[0].size_bytes, 3);
        assert!(!entries[0].is_directory);
        assert!(entries[0].mtime_ms > 0);
        assert!(entries[1].is_directory);
        assert_eq!(
            list_at(&dir.join("a.jsonl"), |_| true).unwrap_err().reason,
            "not-a-directory"
        );
        assert_eq!(
            list_at(&dir.join("gone"), |_| true).unwrap_err().reason,
            "not-found"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn stat_says_none_for_a_missing_path() {
        let dir = temp_dir("stat");
        fs::write(dir.join("a"), b"abcd").unwrap();
        let info = stat_at(&dir.join("a")).unwrap().unwrap();
        assert_eq!(info.size_bytes, 4);
        assert!(!info.is_directory);
        assert_eq!(stat_at(&dir.join("gone")).unwrap(), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_paths_outside_the_scope() {
        let dir = temp_dir("scope");
        let inside = dir.join("src");
        fs::create_dir(&inside).unwrap();
        let inside_str = inside.to_string_lossy().into_owned();
        // Like the real scope, which resolves a path first: nothing there is not allowed.
        let allowed = |p: &Path| p.exists() && p.starts_with(&inside);
        assert!(checked(&inside_str, allowed).is_ok());
        let outside = dir.to_string_lossy().into_owned();
        assert_eq!(
            checked(&outside, allowed).unwrap_err().reason,
            "permission-denied"
        );
        let climbing = format!("{inside_str}{}..", std::path::MAIN_SEPARATOR);
        assert_eq!(
            checked(&climbing, allowed).unwrap_err().reason,
            "permission-denied"
        );
        assert_eq!(
            checked("relative", allowed).unwrap_err().reason,
            "permission-denied"
        );
        let missing = inside.join("gone.jsonl").to_string_lossy().into_owned();
        assert_eq!(checked(&missing, allowed).unwrap_err().reason, "not-found");
        let _ = fs::remove_dir_all(&dir);
    }

    /// A batch's rows: how each went, and its bytes.
    fn rows_of(mut reply: &[u8]) -> Vec<(u8, Vec<u8>)> {
        let mut rows = Vec::new();
        while let [kind, a, b, c, d, rest @ ..] = reply {
            let size = usize::try_from(u32::from_le_bytes([*a, *b, *c, *d])).unwrap();
            rows.push((*kind, rest[..size].to_vec()));
            reply = &rest[size..];
        }
        assert!(reply.is_empty());
        rows
    }

    fn request(path: &Path, offset: u64, length: u64) -> ReadRequest {
        ReadRequest {
            path: path.to_string_lossy().into_owned(),
            offset,
            length,
        }
    }

    #[test]
    fn a_batch_answers_every_read_in_order() {
        let dir = temp_dir("batch");
        let requests: Vec<_> = (0..MAX_BATCH_READS)
            .map(|i| {
                let file = dir.join(format!("{i}.jsonl"));
                fs::write(&file, format!("log {i}")).unwrap();
                request(&file, 4, 10)
            })
            .collect();
        let rows = rows_of(&read_batch_at(&requests, |_| true).unwrap());
        let expected: Vec<_> = (0..MAX_BATCH_READS)
            .map(|i| (ROW_READ, i.to_string().into_bytes()))
            .collect();
        assert_eq!(rows, expected);
        assert!(read_batch_at(&[], |_| true).unwrap().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_read_that_fails_or_is_refused_takes_no_other_with_it() {
        let dir = temp_dir("batch-fails");
        let inside = dir.join("src");
        fs::create_dir(&inside).unwrap();
        let good = inside.join("a.jsonl");
        let outside = dir.join("private.txt");
        fs::write(&good, b"abc").unwrap();
        fs::write(&outside, b"not a log").unwrap();
        let climbing = inside.join("..").join("private.txt");
        let requests = [
            request(&inside.join("gone.jsonl"), 0, 10),
            request(&good, 0, 10),
            request(&outside, 0, 10),
            request(&climbing, 0, 10),
            request(&inside, 0, 10),
            request(&good, 0, MAX_READ + 1),
            request(&good, 1, 1),
        ];
        let allowed = |p: &Path| p.exists() && p.starts_with(&inside);
        let rows = rows_of(&read_batch_at(&requests, allowed).unwrap());
        let reason = |i: usize| -> String {
            assert_eq!(rows[i].0, ROW_FAILED);
            let error: serde_json::Value = serde_json::from_slice(&rows[i].1).unwrap();
            error["reason"].as_str().unwrap().to_owned()
        };
        assert_eq!(reason(0), "not-found");
        assert_eq!(rows[1], (ROW_READ, b"abc".to_vec()));
        assert_eq!(reason(2), "permission-denied");
        assert_eq!(reason(3), "permission-denied");
        assert_eq!(reason(4), "not-a-file");
        assert_eq!(reason(5), "io");
        assert_eq!(rows[6], (ROW_READ, b"b".to_vec()));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_batch_that_asks_for_too_much_fails_whole() {
        let path = Path::new("/home/dev/a.jsonl");
        let many = vec![request(path, 0, 1); MAX_BATCH_READS + 1];
        assert_eq!(read_batch_at(&many, |_| true).unwrap_err().reason, "io");
        let large = vec![request(path, 0, MAX_READ); 5];
        assert_eq!(read_batch_at(&large, |_| true).unwrap_err().reason, "io");
        let endless = vec![request(path, 0, u64::MAX); 2];
        assert_eq!(read_batch_at(&endless, |_| true).unwrap_err().reason, "io");
    }

    #[test]
    fn a_snapshot_is_replaced_whole() {
        let dir = temp_dir("snapshot");
        assert_eq!(read_snapshot(&dir).unwrap(), b"");
        assert_eq!(write_snapshot(&dir, b"{\"a\":1}").unwrap(), 7);
        assert_eq!(write_snapshot(&dir, b"{\"b\":2}").unwrap(), 7);
        assert_eq!(read_snapshot(&dir).unwrap(), b"{\"b\":2}");
        assert!(!dir.join(format!("{SNAPSHOT_FILE}.tmp")).exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
