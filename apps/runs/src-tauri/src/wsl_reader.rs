//! The WSL reader: logs inside WSL are read by a Node
//! process inside WSL, which keeps its index as a file in the app's data folder.
//!
//! The app embeds the reader (`dist-wsl-reader/wsl-reader.mjs`, built by
//! `scripts/build-wsl-reader.mjs`) and writes it to the data folder, beside one job file
//! and one index file per distro. `wsl_reader_scan` starts it through `wsl.exe`, sends
//! each line it prints to the window as a `wsl-reader-line` event, and returns when it
//! exits. The reader stops, keeping what it finished, when its stdin closes:
//! `wsl_reader_stop` closes it. A reader that prints nothing for `idle_secs` is killed,
//! so a `wsl.exe` that hangs (as it did for 15 minutes on 2 Dec) never holds a scan.
//!
//! The window reads the index with `wsl_index_read`. It is the reader's own file: the app
//! never writes it, so the two never race.

use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::ipc::Response;
use tauri::{AppHandle, Emitter, State};

use crate::host::wsl::{decode_wsl_text, quiet, valid_distro};
use crate::ProfilePaths;

/// The reader, as the build bundled it.
pub const READER_SCRIPT: &str = include_str!("../../dist-wsl-reader/wsl-reader.mjs");
pub const READER_FILE: &str = "wsl-reader.mjs";
/// The job format `wsl-reader/job.ts` reads.
pub const JOB_FORMAT: u64 = 1;

/// Runs node from a login shell, which puts a user's own Node on `PATH`, with both paths
/// mapped by `wslpath`, which knows the distro's mount root. `exec` keeps one process, so
/// closing stdin reaches node.
pub const RUN_SH: &str = r#"exec node "$(wslpath -u "$1")" --job "$(wslpath -u "$2")""#;

pub fn index_file(data_dir: &Path, distro: &str) -> PathBuf {
    data_dir.join(format!("wsl-index-{distro}.json"))
}

pub fn job_file(data_dir: &Path, distro: &str) -> PathBuf {
    data_dir.join(format!("wsl-job-{distro}.json"))
}

/// The job the reader reads: the window's `mode` and `sources`, with the format and the
/// index file filled in here, so the window never names a path.
pub fn job_of(request: &serde_json::Value, index: &Path) -> Result<serde_json::Value, String> {
    let mode = request
        .get("mode")
        .and_then(serde_json::Value::as_str)
        .filter(|m| *m == "incremental" || *m == "full")
        .ok_or("the job has no mode")?;
    let sources = request
        .get("sources")
        .filter(|s| s.is_array())
        .ok_or("the job has no sources")?;
    // The distro's other saved sources, kept in the index; none when the app sends none.
    let keep = match request.get("keep") {
        None => serde_json::json!([]),
        Some(k) if k.is_array() => k.clone(),
        Some(_) => return Err("the job's keep list is not a list".into()),
    };
    Ok(serde_json::json!({
        "format": JOB_FORMAT,
        "mode": mode,
        "index": index.to_string_lossy(),
        "sources": sources,
        "keep": keep,
    }))
}

/// `wsl.exe`'s arguments for one run.
pub fn wsl_args(distro: &str, script: &Path, job: &Path) -> Vec<String> {
    vec![
        "-d".into(),
        distro.into(),
        "--exec".into(),
        "sh".into(),
        "-lc".into(),
        RUN_SH.into(),
        "sh".into(),
        script.to_string_lossy().into_owned(),
        job.to_string_lossy().into_owned(),
    ]
}

/// Writes `bytes` to `path` unless it already holds them.
fn write_if_changed(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if fs::read(path).ok().as_deref() == Some(bytes) {
        return Ok(());
    }
    // Each write has its own temp file: two distros' first scans write the script at once.
    static WRITES: AtomicU64 = AtomicU64::new(0);
    let name = path
        .file_name()
        .map_or_else(String::new, |n| n.to_string_lossy().into_owned());
    let temp = path.with_file_name(format!(
        "{name}.{}.{}.tmp",
        std::process::id(),
        WRITES.fetch_add(1, Ordering::Relaxed)
    ));
    fs::write(&temp, bytes).map_err(|e| format!("could not write {}: {e}", temp.display()))?;
    fs::rename(&temp, path).map_err(|e| format!("could not replace {}: {e}", path.display()))
}

/// How long a scan keeps trying a `wsl.exe` that fails to start the reader. Each failed
/// start takes about 10 s (`accept4 failed 110` is a timeout). On 4 Dec such failures went
/// on for about 85 s, so three tries back to back (30 s) gave up, and a first launch after a
/// `SCAN_INDEX_FORMAT` change, which has no saved runs to show, opened on an empty Index.
pub const START_WINDOW: Duration = Duration::from_secs(150);
/// The pause between two tries.
pub const START_PAUSE: Duration = Duration::from_secs(2);

/// `wsl.exe` could not start the program at all (`UtilAcceptVsock ... accept4 failed`),
/// as on 1 and 2 Dec; worth another try, unlike a reader that ran and failed.
pub fn start_failed(done: &Streamed) -> bool {
    let text = done.stderr.to_ascii_lowercase();
    matches!(done.code, None | Some(-1))
        || text.contains("utilacceptvsock")
        || text.contains("failed to respond")
}

/// Calls `attempt` until the reader starts, a stop comes, or `window` has passed since the
/// first try, with `pause` between tries; returns the last try. Only a run that printed
/// nothing and failed to start is tried again: a reader that ran, even one that failed,
/// is not. The window bounds when the last try starts, not when it ends: a try that hangs
/// runs until the idle kill, so a scan that never starts can take the window plus that.
pub fn start_with_retries(
    window: Duration,
    pause: Duration,
    elapsed: impl Fn() -> Duration,
    mut sleep: impl FnMut(Duration),
    stopped: impl Fn() -> bool,
    mut attempt: impl FnMut() -> Result<Streamed, String>,
) -> Result<Streamed, String> {
    loop {
        let result = attempt();
        let failed_start = matches!(&result, Ok(done) if done.lines == 0 && start_failed(done));
        if !failed_start || stopped() || elapsed() + pause >= window {
            return result;
        }
        sleep(pause);
        if stopped() {
            return result;
        }
    }
}

/// How a run ended.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Streamed {
    pub code: Option<i32>,
    /// How many lines it printed.
    pub lines: u64,
    /// The last of them, which says how the reader ended.
    pub last: Option<String>,
    pub stderr: String,
    pub elapsed_ms: f64,
}

/// A running reader's stdin, and whether a stop came for it. A stop that lands before
/// the child starts, or between start attempts, is kept here and honored on start.
#[derive(Default)]
pub struct Slot {
    stdin: Option<ChildStdin>,
    stopped: bool,
}

/// One scan's [`Slot`], shared by the scan and `wsl_reader_stop`.
pub type StdinSlot = Arc<Mutex<Slot>>;

/// The stdin of each running reader, by distro: dropping it stops that reader. One reader
/// runs per distro at a time: a window reloaded mid-scan leaves its reader running, and the
/// new window's scan waits for it, then reads only what changed.
#[derive(Default)]
pub struct WslReaders {
    stdins: Mutex<HashMap<String, StdinSlot>>,
    turns: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

impl WslReaders {
    /// The lock a scan of `distro` holds while its reader runs.
    pub fn turn(&self, distro: &str) -> Arc<Mutex<()>> {
        match self.turns.lock() {
            Ok(mut map) => Arc::clone(map.entry(distro.to_owned()).or_default()),
            Err(_) => Arc::new(Mutex::new(())),
        }
    }

    fn insert(&self, distro: &str, stdin: StdinSlot) {
        if let Ok(mut map) = self.stdins.lock() {
            map.insert(distro.to_owned(), stdin);
        }
    }

    fn remove(&self, distro: &str) {
        if let Ok(mut map) = self.stdins.lock() {
            map.remove(distro);
        }
    }

    /// Closes the running reader's stdin. True when one was running.
    pub fn stop(&self, distro: &str) -> bool {
        let slot = self
            .stdins
            .lock()
            .ok()
            .and_then(|map| map.get(distro).cloned());
        match slot {
            Some(stdin) => {
                if let Ok(mut held) = stdin.lock() {
                    held.stopped = true;
                    held.stdin.take();
                }
                true
            }
            None => false,
        }
    }
}

/// Runs `program args`, hands each stdout line to `on_line`, and kills it after `idle`
/// with no line. Its stdin stays open, in `stdin`, until the caller takes it.
pub fn stream(
    program: &str,
    args: &[String],
    idle: Duration,
    stdin: &StdinSlot,
    mut on_line: impl FnMut(&str),
) -> Result<Streamed, String> {
    let started = Instant::now();
    let mut child = quiet(
        Command::new(program)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped()),
    )
    .spawn()
    .map_err(|e| format!("could not start {program}: {e}"))?;
    if let Ok(mut held) = stdin.lock() {
        let pipe = child.stdin.take();
        // Stopped before it started: its stdin closes at once, and it ends as a cancel.
        if !held.stopped {
            held.stdin = pipe;
        }
    }
    // A grandchild can hold the pipe open after the child dies, so stderr is read with a deadline.
    let (err_send, err_receive) = mpsc::channel::<Vec<u8>>();
    if let Some(mut err) = child.stderr.take() {
        thread::spawn(move || {
            let mut out = Vec::new();
            let _ = std::io::Read::read_to_end(&mut err, &mut out);
            let _ = err_send.send(out);
        });
    }
    let (send, receive) = mpsc::channel::<String>();
    if let Some(out) = child.stdout.take() {
        thread::spawn(move || {
            for line in BufReader::new(out).lines() {
                match line {
                    Ok(line) => {
                        if send.send(line).is_err() {
                            return;
                        }
                    }
                    Err(_) => return,
                }
            }
        });
    }

    let mut lines = 0_u64;
    let mut last = None;
    let mut idle_out = false;
    loop {
        match receive.recv_timeout(idle) {
            Ok(line) => {
                let line = line.trim_end_matches('\r').to_owned();
                if line.is_empty() {
                    continue;
                }
                lines += 1;
                on_line(&line);
                last = Some(line);
            }
            Err(RecvTimeoutError::Timeout) => {
                idle_out = true;
                let _ = child.kill();
                break;
            }
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }
    if let Ok(mut held) = stdin.lock() {
        held.stdin.take();
    }
    // Its stdout is closed; a `wsl.exe` that still does not exit must not hold the distro's turn.
    let status = wait_at_most(&mut child, Duration::from_secs(10))
        .map_err(|e| format!("could not wait for {program}: {e}"))?;
    let stderr = err_receive
        .recv_timeout(Duration::from_secs(2))
        .map(|b| decode_wsl_text(&b).trim().to_owned())
        .unwrap_or_default();
    if idle_out {
        return Err(format!(
            "the WSL reader printed nothing for {} s and was stopped{}",
            idle.as_secs(),
            if stderr.is_empty() {
                String::new()
            } else {
                format!(": {stderr}")
            }
        ));
    }
    Ok(Streamed {
        code: status.code(),
        lines,
        last,
        stderr,
        elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
    })
}

/// Waits for `child` up to `limit`, then kills it and waits for that.
fn wait_at_most(
    child: &mut std::process::Child,
    limit: Duration,
) -> std::io::Result<std::process::ExitStatus> {
    let until = Instant::now() + limit;
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(status);
        }
        if Instant::now() >= until {
            let _ = child.kill();
            return child.wait();
        }
        thread::sleep(Duration::from_millis(20));
    }
}

#[derive(Clone, Serialize)]
struct LineEvent<'a> {
    distro: &'a str,
    line: &'a str,
}

/// One scan of `distro`'s sources by the reader inside it.
#[tauri::command]
pub async fn wsl_reader_scan(
    app: AppHandle,
    paths: State<'_, ProfilePaths>,
    readers: State<'_, Arc<WslReaders>>,
    distro: String,
    job: serde_json::Value,
    idle_secs: u64,
) -> Result<Streamed, String> {
    if !valid_distro(&distro) {
        return Err(format!("not a WSL distro name: {distro:?}"));
    }
    let data = paths.data_dir.clone();
    let readers = Arc::clone(&readers);
    tauri::async_runtime::spawn_blocking(move || {
        let turn = readers.turn(&distro);
        let _held = turn
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let script = data.join(READER_FILE);
        write_if_changed(&script, READER_SCRIPT.as_bytes())?;
        let job_path = job_file(&data, &distro);
        let job = job_of(&job, &index_file(&data, &distro))?;
        write_if_changed(&job_path, job.to_string().as_bytes())?;
        let stdin = StdinSlot::default();
        readers.insert(&distro, Arc::clone(&stdin));
        let args = wsl_args(&distro, &script, &job_path);
        let idle = Duration::from_secs(idle_secs.clamp(5, 600));
        let began = Instant::now();
        let result = start_with_retries(
            START_WINDOW,
            START_PAUSE,
            || began.elapsed(),
            thread::sleep,
            || stdin.lock().is_ok_and(|held| held.stopped),
            || {
                stream("wsl.exe", &args, idle, &stdin, |line| {
                    let _ = app.emit(
                        "wsl-reader-line",
                        LineEvent {
                            distro: &distro,
                            line,
                        },
                    );
                })
            },
        );
        readers.remove(&distro);
        result
    })
    .await
    .map_err(|e| format!("the WSL reader task stopped: {e}"))?
}

/// Closes the running reader's stdin; it saves what it finished and exits.
#[tauri::command]
pub fn wsl_reader_stop(readers: State<'_, Arc<WslReaders>>, distro: String) -> bool {
    readers.stop(&distro)
}

/// The reader's index for `distro`, as bytes; empty when there is none yet.
#[tauri::command]
pub async fn wsl_index_read(
    paths: State<'_, ProfilePaths>,
    distro: String,
) -> Result<Response, String> {
    if !valid_distro(&distro) {
        return Err(format!("not a WSL distro name: {distro:?}"));
    }
    let path = index_file(&paths.data_dir, &distro);
    let bytes = tauri::async_runtime::spawn_blocking(move || match fs::read(&path) {
        Ok(bytes) => Ok(bytes),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(format!("could not read {}: {e}", path.display())),
    })
    .await
    .map_err(|e| format!("the index read stopped: {e}"))??;
    Ok(Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_job_takes_the_windows_mode_and_sources_and_names_the_index() {
        let request = serde_json::json!({ "mode": "full", "sources": [{ "id": "a" }], "index": "C:\\elsewhere" });
        let job = job_of(&request, Path::new("C:\\data\\wsl-index-Ubuntu.json")).unwrap();
        assert_eq!(job["format"], 1);
        assert_eq!(job["mode"], "full");
        assert_eq!(job["index"], "C:\\data\\wsl-index-Ubuntu.json");
        assert_eq!(job["sources"][0]["id"], "a");
        // No keep list from an older window means keep nothing.
        assert_eq!(job["keep"], serde_json::json!([]));
        // The distro's other sources reach the reader, or a scan of some drops the rest.
        let kept = job_of(
            &serde_json::json!({ "mode": "incremental", "sources": [{ "id": "a" }], "keep": ["b", "c"] }),
            Path::new("x"),
        )
        .unwrap();
        assert_eq!(kept["keep"], serde_json::json!(["b", "c"]));
        assert!(job_of(
            &serde_json::json!({ "mode": "full", "sources": [], "keep": "b" }),
            Path::new("x")
        )
        .is_err());
        assert!(job_of(
            &serde_json::json!({ "mode": "all", "sources": [] }),
            Path::new("x")
        )
        .is_err());
        assert!(job_of(&serde_json::json!({ "mode": "full" }), Path::new("x")).is_err());
    }

    #[test]
    fn wsl_runs_node_from_a_login_shell_with_both_paths_as_arguments() {
        let args = wsl_args(
            "Ubuntu",
            Path::new("C:\\d\\wsl-reader.mjs"),
            Path::new("C:\\d\\wsl-job-Ubuntu.json"),
        );
        assert_eq!(&args[..6], ["-d", "Ubuntu", "--exec", "sh", "-lc", RUN_SH]);
        assert_eq!(
            &args[6..],
            ["sh", "C:\\d\\wsl-reader.mjs", "C:\\d\\wsl-job-Ubuntu.json"]
        );
        assert_eq!(
            index_file(Path::new("d"), "Ubuntu"),
            Path::new("d").join("wsl-index-Ubuntu.json")
        );
    }

    #[test]
    fn the_embedded_reader_is_the_bundle() {
        assert!(READER_SCRIPT.len() > 10_000);
        assert!(READER_SCRIPT.contains("--job"));
    }

    /// A try as `wsl.exe` ends it: `lines` printed, then exit `code`.
    fn ended(lines: u64, code: i32) -> Result<Streamed, String> {
        Ok(Streamed {
            code: Some(code),
            lines,
            last: (lines > 0).then(|| "{\"type\":\"done\"}".to_owned()),
            stderr: String::new(),
            elapsed_ms: 10_000.0,
        })
    }

    /// `start_with_retries` on a clock where each try takes 10 s, as a failed start did on
    /// 4 Dec; the first `failures` tries fail to start. Returns the result and the tries.
    fn tries_with(failures: u32, stop_after: Option<u32>) -> (Result<Streamed, String>, u32) {
        use std::cell::Cell;
        let now = Cell::new(Duration::ZERO);
        let tries = Cell::new(0_u32);
        let result = start_with_retries(
            START_WINDOW,
            START_PAUSE,
            || now.get(),
            |d| now.set(now.get() + d),
            || stop_after.is_some_and(|n| tries.get() >= n),
            || {
                tries.set(tries.get() + 1);
                now.set(now.get() + Duration::from_secs(10));
                if tries.get() <= failures {
                    ended(0, -1)
                } else {
                    ended(3, 0)
                }
            },
        );
        (result, tries.get())
    }

    #[test]
    fn a_start_that_fails_for_85_seconds_is_tried_until_the_reader_runs() {
        // Seven failed starts and their pauses take 84 s; the eighth runs.
        let (result, tries) = tries_with(7, None);
        assert_eq!(tries, 8);
        assert_eq!(result.unwrap().lines, 3);
    }

    #[test]
    fn a_start_that_never_works_gives_up_once_the_window_has_passed() {
        let (result, tries) = tries_with(u32::MAX, None);
        // 12 s a try with its pause: the 13th ends at 154 s, past the 150 s window.
        assert_eq!(tries, 13);
        let done = result.unwrap();
        assert_eq!((done.lines, done.code), (0, Some(-1)));
    }

    #[test]
    fn a_reader_that_ran_or_a_stop_is_not_tried_again() {
        // A reader that printed a line ran, however it ended: with a failure, or killed
        // (`-1`, which on its own reads as a failed start).
        // Each try takes 10 s, so a wrong retry ends at the window instead of looping.
        for code in [1, -1] {
            let now = std::cell::Cell::new(Duration::ZERO);
            let tries = std::cell::Cell::new(0_u32);
            let ran = start_with_retries(
                START_WINDOW,
                START_PAUSE,
                || now.get(),
                |d| now.set(now.get() + d),
                || false,
                || {
                    tries.set(tries.get() + 1);
                    now.set(now.get() + Duration::from_secs(10));
                    ended(1, code)
                },
            );
            assert_eq!(ran.unwrap().code, Some(code));
            assert_eq!(tries.get(), 1, "exit {code}");
        }
        let (stopped, tries) = tries_with(u32::MAX, Some(1));
        assert_eq!(stopped.unwrap().lines, 0);
        assert_eq!(tries, 1);
    }

    #[test]
    fn a_stop_during_the_pause_ends_the_tries() {
        use std::cell::Cell;
        let stop = Cell::new(false);
        let now = Cell::new(Duration::ZERO);
        let tries = Cell::new(0_u32);
        let result = start_with_retries(
            START_WINDOW,
            START_PAUSE,
            || now.get(),
            |d| {
                now.set(now.get() + d);
                stop.set(true);
            },
            || stop.get(),
            || {
                tries.set(tries.get() + 1);
                now.set(now.get() + Duration::from_secs(10));
                ended(0, -1)
            },
        );
        assert_eq!(result.unwrap().lines, 0);
        assert_eq!(tries.get(), 1);
    }

    #[test]
    fn one_scan_per_distro_at_a_time() {
        let readers = WslReaders::default();
        let first = readers.turn("Ubuntu");
        let held = first.lock().unwrap();
        assert!(readers.turn("Ubuntu").try_lock().is_err());
        assert!(readers.turn("Debian").try_lock().is_ok());
        drop(held);
        assert!(readers.turn("Ubuntu").try_lock().is_ok());
    }

    #[cfg(windows)]
    fn cmd(script: &str) -> Vec<String> {
        vec!["/D".into(), "/C".into(), script.into()]
    }

    #[cfg(windows)]
    #[test]
    fn streams_each_line_and_keeps_the_last() {
        let stdin = StdinSlot::default();
        let mut seen = Vec::new();
        let done = stream(
            "cmd.exe",
            &cmd("echo one&& echo two"),
            Duration::from_secs(20),
            &stdin,
            |l| {
                seen.push(l.trim().to_owned());
            },
        )
        .unwrap();
        assert_eq!(seen, ["one", "two"]);
        assert_eq!(done.lines, 2);
        assert_eq!(done.code, Some(0));
    }

    #[cfg(windows)]
    #[test]
    fn a_run_that_prints_nothing_for_too_long_is_killed() {
        let stdin = StdinSlot::default();
        let started = Instant::now();
        let failed = stream(
            "cmd.exe",
            &cmd("ping -n 30 127.0.0.1 >NUL"),
            Duration::from_secs(1),
            &stdin,
            |_| {},
        );
        assert!(failed.unwrap_err().contains("printed nothing for 1 s"));
        assert!(started.elapsed() < Duration::from_secs(15));
    }

    #[cfg(windows)]
    #[test]
    fn closing_stdin_ends_a_run_that_reads_it() {
        let readers = Arc::new(WslReaders::default());
        let stdin = StdinSlot::default();
        readers.insert("Test", Arc::clone(&stdin));
        let stopper = Arc::clone(&readers);
        let stop = thread::spawn(move || {
            thread::sleep(Duration::from_millis(500));
            stopper.stop("Test")
        });
        // `findstr` echoes stdin until it closes.
        let done = stream(
            "findstr.exe",
            &["x*".into()],
            Duration::from_secs(20),
            &stdin,
            |_| {},
        )
        .unwrap();
        assert!(stop.join().unwrap());
        assert!(done.elapsed_ms < 15_000.0);
    }

    #[cfg(windows)]
    #[test]
    fn a_stop_before_the_start_closes_stdin_at_once() {
        let readers = WslReaders::default();
        let stdin = StdinSlot::default();
        readers.insert("Test", Arc::clone(&stdin));
        assert!(readers.stop("Test"));
        // `findstr` would echo stdin for the whole 20 s if it stayed open.
        let done = stream(
            "findstr.exe",
            &["x*".into()],
            Duration::from_secs(20),
            &stdin,
            |_| {},
        )
        .unwrap();
        assert!(done.elapsed_ms < 10_000.0);
        assert!(stdin.lock().unwrap().stdin.is_none());
    }
}
