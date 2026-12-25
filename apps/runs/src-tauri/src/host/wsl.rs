//! WSL paths and `wsl.exe`.
//!
//! A WSL source's logs record Linux paths (`/home/<user>/...`), but the Windows app
//! reaches them as `\\wsl.localhost\<distro>\...`. This file maps one to the other,
//! lists the distros, and runs a program inside one.

use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::sources::Runner;

/// The two UNC prefixes Windows uses for a WSL distro's files.
const WSL_PREFIXES: [&str; 2] = [r"\\wsl.localhost\", r"\\wsl$\"];

/// The three default roots, below a home folder, in the order the app lists them.
pub const DEFAULT_ROOTS: [(Runner, &str); 3] = [
    (Runner::ClaudeCode, ".claude/projects"),
    (Runner::Codex, ".codex/sessions"),
    (Runner::Agy, ".gemini/antigravity-cli"),
];

/// How many times to start `wsl.exe` when WSL itself fails to answer.
const INTEROP_ATTEMPTS: u32 = 4;

/// A path inside a distro, split from its UNC form.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WslPath {
    pub distro: String,
    pub posix: String,
}

/// `\\wsl.localhost\Ubuntu\home\u` becomes `Ubuntu` and `/home/u`. Takes `\\wsl$\` and
/// forward slashes too. Any other path gives `None`.
pub fn split_wsl_unc(path: &str) -> Option<WslPath> {
    let norm = path.replace('/', "\\");
    let lower = norm.to_ascii_lowercase();
    let rest = WSL_PREFIXES
        .iter()
        .find(|prefix| lower.starts_with(*prefix))
        .map(|prefix| &norm[prefix.len()..])?;
    let (distro, tail) = rest.split_once('\\').unwrap_or((rest, ""));
    if distro.is_empty() {
        return None;
    }
    let segments: Vec<&str> = tail.split('\\').filter(|s| !s.is_empty()).collect();
    Some(WslPath {
        distro: distro.to_owned(),
        posix: format!("/{}", segments.join("/")),
    })
}

/// A POSIX path as Windows reaches it: `/home/u/x` becomes `\\wsl.localhost\<distro>\home\u\x`,
/// and a drive mount `/mnt/c/x` becomes `C:\x`. A relative path gives `None`.
pub fn posix_to_windows(distro: &str, posix: &str) -> Option<String> {
    if !posix.starts_with('/') {
        return None;
    }
    let segments: Vec<&str> = posix.split('/').filter(|s| !s.is_empty()).collect();
    if let ["mnt", drive, rest @ ..] = segments.as_slice() {
        if drive.len() == 1 && drive.chars().all(|c| c.is_ascii_alphabetic()) {
            return Some(format!(
                "{}:\\{}",
                drive.to_ascii_uppercase(),
                rest.join("\\")
            ));
        }
    }
    Some(format!(r"\\wsl.localhost\{distro}\{}", segments.join("\\")))
}

/// A distro name is passed to `wsl.exe` as one argument; refuse one that could read as a flag.
pub fn valid_distro(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('-')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// `wsl.exe` writes its own messages in UTF-16LE; a Linux program's output is UTF-8.
pub fn decode_wsl_text(bytes: &[u8]) -> String {
    if !bytes.contains(&0) {
        return String::from_utf8_lossy(bytes).into_owned();
    }
    let (pairs, _) = bytes.as_chunks::<2>();
    let units: Vec<u16> = pairs.iter().map(|pair| u16::from_le_bytes(*pair)).collect();
    String::from_utf16_lossy(&units)
        .trim_start_matches('\u{feff}')
        .to_owned()
}

/// One row of `wsl.exe -l -v`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DistroListing {
    pub name: String,
    pub running: bool,
    pub is_default: bool,
}

/// Reads `wsl.exe -l -v`: a header line, then `[*] <name> <state> <version>` per distro.
/// The state is English on an English Windows; any other word reads as not running.
pub fn parse_distro_list(text: &str) -> Vec<DistroListing> {
    text.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .skip(1)
        .filter_map(|line| {
            let is_default = line.starts_with('*');
            let mut words = line.trim_start_matches('*').split_whitespace();
            let name = words.next()?;
            let state = words.next()?;
            Some(DistroListing {
                name: name.to_owned(),
                running: state.eq_ignore_ascii_case("running"),
                is_default,
            })
        })
        .collect()
}

/// One default root below a distro's home, as the app reaches it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DefaultRoot {
    pub runner: Runner,
    pub path: String,
    pub exists: bool,
}

/// A WSL distro, its home folder, and the three default roots under it.
/// `distro` and `home` are the host mapping a source's config keeps.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WslSource {
    pub distro: String,
    /// `None` when the distro is stopped (the app does not start it) or gave no home.
    pub home: Option<String>,
    pub is_default: bool,
    pub running: bool,
    pub roots: Vec<DefaultRoot>,
}

/// The three default roots below `home`, each with whether it is a folder.
pub fn default_roots(distro: &str, home: &str, is_dir: impl Fn(&str) -> bool) -> Vec<DefaultRoot> {
    DEFAULT_ROOTS
        .iter()
        .filter_map(|(runner, below)| {
            let posix = format!("{}/{below}", home.trim_end_matches('/'));
            let path = posix_to_windows(distro, &posix)?;
            let exists = is_dir(&path);
            Some(DefaultRoot {
                runner: *runner,
                path,
                exists,
            })
        })
        .collect()
}

/// What a finished program printed.
#[derive(Debug)]
pub struct Finished {
    pub code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

pub fn quiet(command: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        /// Keeps a console window from flashing up for each child.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

fn drain<R: Read + Send + 'static>(mut stream: R) -> thread::JoinHandle<Vec<u8>> {
    thread::spawn(move || {
        let mut out = Vec::new();
        let _ = stream.read_to_end(&mut out);
        out
    })
}

/// Runs `program` with `args`, feeds it `input`, and kills it after `timeout`.
pub fn run_program(
    program: &str,
    args: &[&str],
    input: &[u8],
    timeout: Duration,
) -> Result<Finished, String> {
    run_program_with_env(program, args, &[], input, timeout)
}

/// `run_program` with `env` added to what the app's own environment holds.
pub fn run_program_with_env(
    program: &str,
    args: &[&str],
    env: &[(&str, &str)],
    input: &[u8],
    timeout: Duration,
) -> Result<Finished, String> {
    let mut child = quiet(
        Command::new(program)
            .args(args)
            .envs(env.iter().copied())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped()),
    )
    .spawn()
    .map_err(|e| format!("could not start {program}: {e}"))?;

    let stdout = child.stdout.take().map(drain);
    let stderr = child.stderr.take().map(drain);
    if let Some(mut stdin) = child.stdin.take() {
        let input = input.to_vec();
        thread::spawn(move || {
            let _ = stdin.write_all(&input);
        });
    }

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!(
                    "{program} took longer than {} s",
                    timeout.as_secs()
                ));
            }
            Ok(None) => thread::sleep(Duration::from_millis(10)),
            Err(e) => return Err(format!("could not wait for {program}: {e}")),
        }
    };
    let join = |handle: Option<thread::JoinHandle<Vec<u8>>>| {
        handle.and_then(|h| h.join().ok()).unwrap_or_default()
    };
    Ok(Finished {
        code: status.code(),
        stdout: join(stdout),
        stderr: join(stderr),
    })
}

/// WSL failed to start the program at all (`UtilAcceptVsock`, "failed to respond",
/// exit 4294967295), as opposed to the program failing. Worth another try.
fn interop_failure(finished: &Finished) -> bool {
    let text = decode_wsl_text(&finished.stderr).to_ascii_lowercase();
    matches!(finished.code, None | Some(-1))
        || text.contains("utilacceptvsock")
        || text.contains("failed to respond")
}

/// Runs `program args...` inside `distro` with no shell of its own (`--exec`).
pub fn run_in_distro(
    distro: &str,
    program_and_args: &[&str],
    input: &[u8],
    timeout: Duration,
) -> Result<Finished, String> {
    if !valid_distro(distro) {
        return Err(format!("not a WSL distro name: {distro:?}"));
    }
    let mut args = vec!["-d", distro, "--exec"];
    args.extend_from_slice(program_and_args);
    let mut last = None;
    for _ in 0..INTEROP_ATTEMPTS {
        let finished = run_program("wsl.exe", &args, input, timeout)?;
        if !interop_failure(&finished) {
            return Ok(finished);
        }
        last = Some(finished);
    }
    let detail = last
        .map(|f| decode_wsl_text(&f.stderr).trim().to_owned())
        .unwrap_or_default();
    Err(format!(
        "wsl.exe could not start a program in {distro} after {INTEROP_ATTEMPTS} tries: {detail}"
    ))
}

/// Lists the distros, then asks each running one for its home folder.
/// A stopped distro is listed with no home: reading must not start it.
pub fn find_wsl_sources() -> Result<Vec<WslSource>, String> {
    let listing = run_program("wsl.exe", &["-l", "-v"], &[], Duration::from_secs(30))?;
    if listing.code != Some(0) {
        return Err(format!(
            "wsl.exe -l -v failed: {}",
            decode_wsl_text(&listing.stderr).trim()
        ));
    }
    let distros = parse_distro_list(&decode_wsl_text(&listing.stdout));
    let is_dir = |path: &str| std::path::Path::new(path).is_dir();
    Ok(distros
        .into_iter()
        .map(|d| {
            let home = if d.running && valid_distro(&d.name) {
                run_in_distro(
                    &d.name,
                    &["sh", "-c", "printf %s \"$HOME\""],
                    &[],
                    Duration::from_secs(30),
                )
                .ok()
                .filter(|f| f.code == Some(0))
                .map(|f| String::from_utf8_lossy(&f.stdout).trim().to_owned())
                .filter(|h| h.starts_with('/'))
            } else {
                None
            };
            let roots = home
                .as_deref()
                .map(|h| default_roots(&d.name, h, is_dir))
                .unwrap_or_default();
            WslSource {
                distro: d.name,
                home,
                is_default: d.is_default,
                running: d.running,
                roots,
            }
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_a_wsl_unc_path_into_distro_and_posix_path() {
        let want = Some(WslPath {
            distro: "Ubuntu".into(),
            posix: "/home/ada/.claude/projects".into(),
        });
        assert_eq!(
            split_wsl_unc(r"\\wsl.localhost\Ubuntu\home\ada\.claude\projects"),
            want
        );
        assert_eq!(
            split_wsl_unc(r"\\WSL$\Ubuntu\home\ada\.claude\projects\"),
            want
        );
        assert_eq!(
            split_wsl_unc("//wsl.localhost/Ubuntu/home/ada/.claude/projects"),
            want
        );
        assert_eq!(
            split_wsl_unc(r"\\wsl.localhost\Debian"),
            Some(WslPath {
                distro: "Debian".into(),
                posix: "/".into()
            })
        );
        assert_eq!(split_wsl_unc(r"C:\Users\ada"), None);
        assert_eq!(split_wsl_unc(r"\\server\share\x"), None);
        assert_eq!(split_wsl_unc(r"\\wsl.localhost\"), None);
    }

    #[test]
    fn maps_a_posix_cwd_to_the_distro_share_or_a_drive() {
        assert_eq!(
            posix_to_windows("Ubuntu", "/home/ada/projects/orchard"),
            Some(r"\\wsl.localhost\Ubuntu\home\ada\projects\orchard".into())
        );
        assert_eq!(
            posix_to_windows("Ubuntu", "/mnt/c/Users/ada/src"),
            Some(r"C:\Users\ada\src".into())
        );
        assert_eq!(
            posix_to_windows("Ubuntu", "/mnt/wsl/shared"),
            Some(r"\\wsl.localhost\Ubuntu\mnt\wsl\shared".into())
        );
        assert_eq!(posix_to_windows("Ubuntu", "relative/path"), None);
    }

    #[test]
    fn a_mapped_path_splits_back_to_the_same_posix_path() {
        let posix = "/home/ada/.codex/sessions";
        let unc = posix_to_windows("Ubuntu-24.04", posix).expect("absolute");
        assert_eq!(
            split_wsl_unc(&unc),
            Some(WslPath {
                distro: "Ubuntu-24.04".into(),
                posix: posix.into()
            })
        );
    }

    #[test]
    fn lists_the_three_default_roots_below_home() {
        let roots = default_roots("Ubuntu", "/home/ada/", |p| p.ends_with("projects"));
        let paths: Vec<(&Runner, &str, bool)> = roots
            .iter()
            .map(|r| (&r.runner, r.path.as_str(), r.exists))
            .collect();
        assert_eq!(
            paths,
            vec![
                (
                    &Runner::ClaudeCode,
                    r"\\wsl.localhost\Ubuntu\home\ada\.claude\projects",
                    true
                ),
                (
                    &Runner::Codex,
                    r"\\wsl.localhost\Ubuntu\home\ada\.codex\sessions",
                    false
                ),
                (
                    &Runner::Agy,
                    r"\\wsl.localhost\Ubuntu\home\ada\.gemini\antigravity-cli",
                    false
                ),
            ]
        );
    }

    #[test]
    fn reads_the_utf16_distro_list() {
        let text = "  NAME      STATE           VERSION\r\n* Ubuntu    Running         2\r\n  docker-desktop    Stopped    2\r\n";
        let bytes: Vec<u8> = text.encode_utf16().flat_map(u16::to_le_bytes).collect();
        let decoded = decode_wsl_text(&bytes);
        assert_eq!(decoded, text);
        assert_eq!(
            parse_distro_list(&decoded),
            vec![
                DistroListing {
                    name: "Ubuntu".into(),
                    running: true,
                    is_default: true
                },
                DistroListing {
                    name: "docker-desktop".into(),
                    running: false,
                    is_default: false
                },
            ]
        );
        assert_eq!(decode_wsl_text(b"/home/ada"), "/home/ada");
    }

    #[test]
    fn refuses_a_distro_name_that_reads_as_a_flag() {
        assert!(valid_distro("Ubuntu-24.04"));
        assert!(!valid_distro("--exec"));
        assert!(!valid_distro(""));
        assert!(!valid_distro("Ubuntu; rm"));
    }
}
