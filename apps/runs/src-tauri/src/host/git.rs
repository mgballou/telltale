//! Worktree folding: `git rev-parse --git-common-dir` for a batch of `cwd`s.
//!
//! `projectRootOf` (agent-logs) takes git's answer; the
//! webview cannot run git, so this does. For a WSL source, one `wsl.exe` call loops over
//! every `cwd` inside the distro, since each start of `wsl.exe` costs hundreds of
//! milliseconds and Windows `git` over `\\wsl.localhost` fails on "dubious ownership".
//! For a source on the Windows disk or on a Mac, git runs directly, once per `cwd`.

use std::fs;
use std::io::ErrorKind;
use std::path::Path;
use std::time::{Duration, Instant};

use serde::{Serialize, Serializer};

use super::local::git_program;
use super::wsl::{run_in_distro, run_program_with_env, split_wsl_unc, Finished};
use super::SourceHost;

/// How git, in English, starts the message that says a folder is in no repository.
const NOT_A_REPOSITORY: &str = "fatal: not a git repository (or any";

/// The question asked of git for each `cwd`.
pub const GIT_ARGS: [&str; 3] = ["rev-parse", "--path-format=absolute", "--git-common-dir"];

/// Reads one `cwd` per line and asks git about 16 of them at a time. Each answer line
/// starts with the `cwd`'s line number: `<n>\t+<common dir>`, `<n>\t-` for no repository,
/// or `<n>\t?` when git could not be asked. `-` needs git to say so in English with no
/// `.git` in any folder above, or the folder to be gone; anything else is `?`. git's stdin
/// is closed so it can never read the list. Sequential, 638 `cwd`s took 7.0 s inside WSL at
/// a load average of 19; this took 4.4 s, before a folder with no repository was asked
/// twice.
pub const WSL_LOOP: &str = r#"i=0; while IFS= read -r d; do printf '%s\0%s\0' "$i" "$d"; i=$((i+1)); done | xargs -0 -n 2 -P 16 sh -c 'q() { LC_ALL=C git -C "$1" rev-parse --path-format=absolute --git-common-dir </dev/null; }; if r=$(q "$2" 2>/dev/null); then printf "%s\t+%s\n" "$1" "$r"; exit 0; fi; a="?"; e=$(q "$2" 2>&1 >/dev/null); if [ $? = 128 ]; then case $e in "fatal: cannot change to "*": No such file or directory"|"fatal: cannot change to "*": Not a directory") a=-;; "fatal: not a git repository (or any"*) if p=$(cd "$2" && pwd -P); then a=-; v=$(stat -c %d "$p"); while :; do if [ -e "$p/.git" ] || [ -L "$p/.git" ]; then a="?"; break; fi; u=$(dirname "$p"); [ "$u" = "$p" ] && break; case $e in *"up to mount point"*) [ "$(stat -c %d "$u")" != "$v" ] && break;; esac; p=$u; done; fi;; esac; fi; printf "%s\t%s\n" "$1" "$a"' sh"#;

/// Longest one batch may take inside WSL.
const WSL_BATCH_TIMEOUT: Duration = Duration::from_secs(300);
/// Longest one `git.exe` may take.
const GIT_TIMEOUT: Duration = Duration::from_secs(30);

/// What Git said about one cwd. A failed lookup can be retried. An unsupported
/// path cannot be sent by this host, so it keeps its own project.
#[derive(Debug, Clone, PartialEq)]
pub enum GitAnswer {
    Dir(String),
    NoRepository,
    Unsupported,
    NotAsked,
}

/// The reply shape consumed by the app's Git batch decoder.
impl Serialize for GitAnswer {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Dir(dir) => serializer.serialize_str(dir),
            Self::NoRepository => serializer.serialize_none(),
            Self::Unsupported => serializer.serialize_str("unsupported"),
            Self::NotAsked => serializer.serialize_bool(false),
        }
    }
}

/// git's answers, in the order the `cwd`s were asked.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommonDirs {
    pub dirs: Vec<GitAnswer>,
    /// Time spent in the host command, without the IPC to and from the webview.
    pub elapsed_ms: f64,
}

/// A `cwd` the loop cannot carry on one line, or no path at all, is not sent.
fn sendable(cwd: &str) -> bool {
    !cwd.is_empty() && !cwd.contains(['\n', '\r', '\0'])
}

/// Reads the loop's output, which arrives in any order: exactly one numbered answer for
/// each of the `expected` lines sent.
pub fn parse_answers(stdout: &str, expected: usize) -> Result<Vec<GitAnswer>, String> {
    let mut answers: Vec<Option<GitAnswer>> = vec![None; expected];
    for line in stdout.lines().filter(|l| !l.is_empty()) {
        let (index, answer) = line
            .split_once('\t')
            .ok_or_else(|| format!("git's loop printed a line with no number: {line:?}"))?;
        let slot = index
            .parse::<usize>()
            .ok()
            .and_then(|i| answers.get_mut(i))
            .ok_or_else(|| format!("git's loop printed an unknown line number {index:?}"))?;
        if slot.is_some() {
            return Err(format!("git's loop answered line {index} twice"));
        }
        *slot = Some(match answer.strip_prefix('+').map(str::trim_end) {
            Some(dir) if !dir.is_empty() => GitAnswer::Dir(dir.to_owned()),
            _ if answer == "-" => GitAnswer::NoRepository,
            _ => GitAnswer::NotAsked,
        });
    }
    let answered = answers.iter().filter(|a| a.is_some()).count();
    if answered != expected {
        return Err(format!("git answered {answered} of {expected} folders"));
    }
    Ok(answers.into_iter().flatten().collect())
}

/// Puts each answer back in the slot of the path it belongs to. A path that was never
/// sent gets an unsupported answer.
fn place(asked: &[Option<String>], answers: Vec<GitAnswer>) -> Vec<GitAnswer> {
    let mut answers = answers.into_iter();
    asked
        .iter()
        .map(|path| match path {
            Some(_) => answers.next().unwrap_or(GitAnswer::NotAsked),
            None => GitAnswer::Unsupported,
        })
        .collect()
}

/// The path git sees inside `distro` for a logged `cwd`: a POSIX path as it is, or a
/// `\\wsl.localhost\<distro>\...` path mapped back to POSIX. Any other path (a Windows
/// drive, another distro's share) or one the loop cannot carry gives `None`.
pub fn path_in_distro(distro: &str, cwd: &str) -> Option<String> {
    let posix = if cwd.starts_with('/') {
        cwd.to_owned()
    } else {
        let split = split_wsl_unc(cwd)?;
        if !split.distro.eq_ignore_ascii_case(distro) {
            return None;
        }
        split.posix
    };
    sendable(&posix).then_some(posix)
}

fn wsl_common_dirs(distro: &str, cwds: &[String]) -> Result<Vec<GitAnswer>, String> {
    let asked: Vec<Option<String>> = cwds.iter().map(|c| path_in_distro(distro, c)).collect();
    let sent: Vec<&str> = asked.iter().flatten().map(String::as_str).collect();
    if sent.is_empty() {
        return Ok(vec![GitAnswer::Unsupported; cwds.len()]);
    }
    let mut input = sent.join("\n");
    input.push('\n');
    let finished = run_in_distro(
        distro,
        &["sh", "-c", WSL_LOOP],
        input.as_bytes(),
        WSL_BATCH_TIMEOUT,
    )?;
    if finished.code != Some(0) {
        return Err(format!(
            "the git loop in {distro} exited {:?}: {}",
            finished.code,
            String::from_utf8_lossy(&finished.stderr).trim()
        ));
    }
    let answers = parse_answers(&String::from_utf8_lossy(&finished.stdout), sent.len())?;
    Ok(place(&asked, answers))
}

/// Windows git prints `C:/x/.git`; give it back in the form a Windows log records.
pub fn windows_slashes(dir: &str) -> String {
    let bytes = dir.as_bytes();
    if bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'/' {
        dir.replace('/', "\\")
    } else {
        dir.to_owned()
    }
}

/// The folder that is there only while the volume holding `cwd` is: a drive or share on
/// Windows, `/` on a Mac, or `/Volumes/<name>` for a Mac's other disks.
fn volume_of(cwd: &Path) -> Option<&Path> {
    let volumes = Path::new("/Volumes");
    cwd.ancestors()
        .find(|dir| cfg!(target_os = "macos") && dir.parent() == Some(volumes))
        .or_else(|| cwd.ancestors().last())
}

/// Whether git's refusal means there is no repository: the folder is gone on a
/// reachable volume, or git says so and no ancestor holds a `.git` it passed over.
fn no_repository(cwd: &Path, code: Option<i32>, diagnostic: &str) -> bool {
    match fs::metadata(cwd) {
        Ok(_) => {}
        Err(e) => {
            // Windows can report a missing path for an unavailable drive or share.
            return matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory)
                && volume_of(cwd).is_some_and(|root| root != cwd && fs::metadata(root).is_ok());
        }
    }
    code == Some(128)
        && diagnostic.starts_with(NOT_A_REPOSITORY)
        && cwd.ancestors().all(|dir| {
            matches!(fs::symlink_metadata(dir.join(".git")), Err(e) if e.kind() == ErrorKind::NotFound)
        })
}

/// Reads one run of git on this computer. Only git being absent fails the whole batch.
fn direct_answer(cwd: &str, run: Result<Finished, String>) -> Result<GitAnswer, String> {
    let finished = match run {
        Ok(finished) => finished,
        Err(e) if e.starts_with("could not start") => {
            return Err(format!("git is not installed or not on PATH: {e}"))
        }
        Err(_) => return Ok(GitAnswer::NotAsked),
    };
    if finished.code != Some(0) {
        let diagnostic = String::from_utf8_lossy(&finished.stderr);
        return Ok(
            if no_repository(Path::new(cwd), finished.code, diagnostic.trim()) {
                GitAnswer::NoRepository
            } else {
                GitAnswer::NotAsked
            },
        );
    }
    let dir = String::from_utf8_lossy(&finished.stdout).trim().to_owned();
    Ok(if dir.is_empty() {
        GitAnswer::NotAsked
    } else {
        GitAnswer::Dir(windows_slashes(&dir))
    })
}

fn direct_common_dir(git: &str, cwd: &str) -> Result<GitAnswer, String> {
    if !sendable(cwd) {
        return Ok(GitAnswer::Unsupported);
    }
    let mut args = vec!["-C", cwd];
    args.extend_from_slice(&GIT_ARGS);
    // English, so `no_repository` can read the message.
    direct_answer(
        cwd,
        run_program_with_env(git, &args, &[("LC_ALL", "C")], &[], GIT_TIMEOUT),
    )
}

fn direct_common_dirs(git: &str, cwds: &[String]) -> Result<Vec<GitAnswer>, String> {
    cwds.iter().map(|cwd| direct_common_dir(git, cwd)).collect()
}

/// git's common dir for each `cwd`, answered in the source's own system.
pub fn common_dirs(source: &SourceHost, cwds: &[String]) -> Result<GitCommonDirs, String> {
    let started = Instant::now();
    let dirs = match source {
        SourceHost::Wsl { distro, .. } => wsl_common_dirs(distro, cwds)?,
        SourceHost::Windows if cfg!(windows) => direct_common_dirs("git", cwds)?,
        SourceHost::Local if !cfg!(windows) => direct_common_dirs(&git_program()?, cwds)?,
        // The other system's paths name nothing here.
        SourceHost::Windows | SourceHost::Local => vec![GitAnswer::Unsupported; cwds.len()],
    };
    Ok(GitCommonDirs {
        dirs,
        elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
    })
}

/// Only so the tests can make a repository; the commands never write.
#[cfg(test)]
fn git_init(dir: &std::path::Path) -> bool {
    std::process::Command::new("git")
        .args(["init", "--quiet"])
        .arg(dir)
        .stdin(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    /// The host of a folder on the computer the tests run on, and of the other kind.
    const HERE: SourceHost = if cfg!(windows) {
        SourceHost::Windows
    } else {
        SourceHost::Local
    };
    const ELSEWHERE: SourceHost = if cfg!(windows) {
        SourceHost::Local
    } else {
        SourceHost::Windows
    };

    fn temp_dir(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("runs-git-test-{name}-{nanos}"));
        fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    #[test]
    fn reads_numbered_answers_in_any_order() {
        let out = "2\t+/home/ada/lab/.git\n0\t+/home/ada/orchard/.git\n1\t-\n";
        assert_eq!(
            parse_answers(out, 3),
            Ok(vec![
                GitAnswer::Dir("/home/ada/orchard/.git".into()),
                GitAnswer::NoRepository,
                GitAnswer::Dir("/home/ada/lab/.git".into())
            ])
        );
        assert!(parse_answers(out, 4).is_err(), "one line unanswered");
        assert!(parse_answers(out, 2).is_err(), "a number out of range");
        assert!(
            parse_answers("0\t-\n0\t-\n", 1).is_err(),
            "a line answered twice"
        );
        assert!(parse_answers("+/x/.git\n", 1).is_err(), "no number");
        assert_eq!(
            parse_answers("0\t+\n1\t?\n2\t\n", 3),
            Ok(vec![GitAnswer::NotAsked; 3])
        );
    }

    #[test]
    fn a_cwd_that_cannot_be_sent_keeps_its_slot() {
        let cwds = [
            "/home/ada/orchard",
            "",
            "/home/ada/bad\nname",
            r"\\wsl.localhost\Ubuntu\home\ada\lab",
            r"\\wsl.localhost\Debian\home\ada\lab",
            r"C:\src\orchard",
        ];
        let asked: Vec<Option<String>> = cwds.iter().map(|c| path_in_distro("Ubuntu", c)).collect();
        assert_eq!(
            asked,
            vec![
                Some("/home/ada/orchard".into()),
                None,
                None,
                Some("/home/ada/lab".into()),
                None,
                None
            ]
        );
        let placed = place(
            &asked,
            vec![
                GitAnswer::Dir("/home/ada/orchard/.git".into()),
                GitAnswer::Dir("/x/.git".into()),
            ],
        );
        assert_eq!(
            placed,
            vec![
                GitAnswer::Dir("/home/ada/orchard/.git".into()),
                GitAnswer::Unsupported,
                GitAnswer::Unsupported,
                GitAnswer::Dir("/x/.git".into()),
                GitAnswer::Unsupported,
                GitAnswer::Unsupported
            ]
        );
    }

    #[test]
    fn gives_windows_git_answers_backslashes() {
        assert_eq!(
            windows_slashes("C:/src/orchard/.git"),
            r"C:\src\orchard\.git"
        );
        assert_eq!(windows_slashes("/home/ada/.git"), "/home/ada/.git");
    }

    #[test]
    fn a_cwd_that_is_not_a_repository_gets_no_common_dir() {
        let plain = temp_dir("plain");
        let missing = plain.join("gone");
        let cwds = vec![
            plain.to_string_lossy().into_owned(),
            missing.to_string_lossy().into_owned(),
        ];
        let answer = common_dirs(&HERE, &cwds).expect("git runs");
        assert_eq!(answer.dirs, vec![GitAnswer::NoRepository; 2]);
        let _ = fs::remove_dir_all(&plain);
    }

    #[test]
    fn a_folder_git_cannot_read_is_not_answered_none() {
        let broken = temp_dir("broken");
        fs::write(broken.join(".git"), "not a gitdir line\n").expect("a .git file");
        // git passes over an empty .git folder and says there is no repository.
        let skipped = temp_dir("skipped");
        fs::create_dir_all(skipped.join(".git")).expect(".git folder");
        let cwds = vec![
            broken.to_string_lossy().into_owned(),
            skipped.to_string_lossy().into_owned(),
        ];
        let answer = common_dirs(&HERE, &cwds).expect("git runs");
        assert_eq!(answer.dirs, vec![GitAnswer::NotAsked; 2]);
        let _ = fs::remove_dir_all(&broken);
        let _ = fs::remove_dir_all(&skipped);
    }

    #[test]
    fn a_timeout_or_an_unexplained_exit_is_not_answered_none() {
        let plain = temp_dir("exits");
        let cwd = plain.to_string_lossy().into_owned();
        let exit = |code: i32, stderr: &str| {
            Ok(Finished {
                code: Some(code),
                stdout: Vec::new(),
                stderr: stderr.as_bytes().to_vec(),
            })
        };
        let not_asked = Ok(GitAnswer::NotAsked);
        let timed_out = Err("git took longer than 30 s".to_owned());
        assert_eq!(direct_answer(&cwd, timed_out), not_asked);
        assert_eq!(direct_answer(&cwd, exit(1, "")), not_asked);
        let refused = "fatal: detected dubious ownership in repository";
        assert_eq!(direct_answer(&cwd, exit(128, refused)), not_asked);
        let none = "fatal: not a git repository (or any of the parent directories): .git";
        assert_eq!(
            direct_answer(&cwd, exit(128, none)),
            Ok(GitAnswer::NoRepository)
        );
        assert!(direct_answer(&cwd, Err("could not start git: gone".into())).is_err());
        let _ = fs::remove_dir_all(&plain);
    }

    #[test]
    fn serializes_each_git_answer() {
        let dirs = vec![
            GitAnswer::Dir("/x/.git".into()),
            GitAnswer::NoRepository,
            GitAnswer::Unsupported,
            GitAnswer::NotAsked,
        ];
        assert_eq!(
            serde_json::to_string(&dirs).expect("json"),
            r#"["/x/.git",null,"unsupported",false]"#
        );
    }

    #[test]
    fn a_repository_and_its_subfolder_share_one_common_dir() {
        let repo = temp_dir("repo");
        assert!(git_init(&repo), "git init failed");
        let sub = repo.join("src");
        fs::create_dir_all(&sub).expect("subfolder");
        let cwds = vec![
            repo.to_string_lossy().into_owned(),
            sub.to_string_lossy().into_owned(),
        ];
        let answer = common_dirs(&HERE, &cwds).expect("git runs");
        let GitAnswer::Dir(first) = &answer.dirs[0] else {
            panic!("no common dir: {:?}", answer.dirs[0]);
        };
        assert!(first.ends_with(".git"), "{first}");
        assert_eq!(answer.dirs[1], answer.dirs[0]);
        let _ = fs::remove_dir_all(&repo);
    }

    #[test]
    fn a_worktree_has_its_repositorys_common_dir() {
        let parent = temp_dir("worktree");
        let repo = parent.join("orchard");
        assert!(git_init(&repo), "git init failed");
        let git = |args: &[&str]| {
            std::process::Command::new("git")
                .arg("-C")
                .arg(&repo)
                .args(["-c", "user.name=Ada", "-c", "user.email=ada@example.com"])
                .args(["-c", "core.hooksPath=", "-c", "commit.gpgsign=false"])
                .args(args)
                .status()
                .is_ok_and(|s| s.success())
        };
        assert!(git(&["commit", "--quiet", "--allow-empty", "-m", "start"]));
        let tree = parent.join("orchard-docs");
        let tree_arg = tree.to_string_lossy().into_owned();
        assert!(git(&["worktree", "add", "--quiet", "--detach", &tree_arg]));
        let cwds = vec![repo.to_string_lossy().into_owned(), tree_arg];
        let answer = common_dirs(&HERE, &cwds).expect("git runs");
        assert!(matches!(answer.dirs[0], GitAnswer::Dir(_)));
        assert_eq!(answer.dirs[1], answer.dirs[0]);
        let _ = fs::remove_dir_all(&parent);
    }

    #[test]
    fn the_other_systems_folders_cannot_be_asked_about() {
        let cwds = vec![
            r"C:\src\orchard".to_owned(),
            "/Users/ada/orchard".to_owned(),
        ];
        let answer = common_dirs(&ELSEWHERE, &cwds).expect("nothing to run");
        assert_eq!(answer.dirs, vec![GitAnswer::Unsupported; 2]);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_folder_on_a_disk_that_is_not_mounted_is_not_answered_none() {
        let cwds = vec![
            "/Volumes/runs-no-such-disk/orchard".to_owned(),
            "/Volumes/runs-no-such-disk".to_owned(),
            // Another computer's home: this disk is here, so the folder is gone.
            "/home/ada/orchard".to_owned(),
        ];
        let answer = common_dirs(&HERE, &cwds).expect("git runs");
        assert_eq!(
            answer.dirs,
            vec![
                GitAnswer::NotAsked,
                GitAnswer::NotAsked,
                GitAnswer::NoRepository
            ]
        );
    }
}
