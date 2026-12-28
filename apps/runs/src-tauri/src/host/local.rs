//! This computer as a source's host, when its own paths start with `/`: a Mac.
//!
//! An app opened from Finder gets a short `PATH` and no `HOSTNAME`, so git and the
//! computer's name are looked for by full path. `/usr/bin/git` is never run: with no
//! developer tools installed it is a stand-in that opens a window offering to install them.

use std::path::{Path, PathBuf};
use std::time::Duration;

use super::wsl::{run_program, DefaultRoot, DEFAULT_ROOTS};

/// Where Homebrew and MacPorts put git.
const PACKAGED_GITS: [&str; 3] = [
    "/opt/homebrew/bin/git",
    "/usr/local/bin/git",
    "/opt/local/bin/git",
];

/// Longest one of the Mac's own small tools may take.
const TOOL_TIMEOUT: Duration = Duration::from_secs(10);

/// The three default roots below `home`, each with whether it is a folder.
pub fn default_roots(home: &Path, is_dir: impl Fn(&Path) -> bool) -> Vec<DefaultRoot> {
    DEFAULT_ROOTS
        .iter()
        .map(|(runner, below)| {
            let path = home.join(below);
            DefaultRoot {
                runner: *runner,
                exists: is_dir(&path),
                path: path.to_string_lossy().into_owned(),
            }
        })
        .collect()
}

/// What `program` printed, trimmed; `None` when it failed or printed nothing.
fn printed(program: &str, args: &[&str]) -> Option<String> {
    run_program(program, args, &[], TOOL_TIMEOUT)
        .ok()
        .filter(|finished| finished.code == Some(0))
        .map(|finished| String::from_utf8_lossy(&finished.stdout).trim().to_owned())
        .filter(|text| !text.is_empty())
}

/// The name a Mac shows in Sharing settings.
pub fn computer_name() -> Option<String> {
    printed("/usr/sbin/scutil", &["--get", "ComputerName"])
}

/// A Mac's git: a packaged one, else the one inside the developer tools, whose folder
/// `developer_dir` gives.
fn mac_git(
    is_file: impl Fn(&Path) -> bool,
    developer_dir: impl FnOnce() -> Option<String>,
) -> Option<PathBuf> {
    PACKAGED_GITS
        .iter()
        .map(PathBuf::from)
        .find(|git| is_file(git))
        .or_else(|| {
            let git = Path::new(&developer_dir()?).join("usr/bin/git");
            is_file(&git).then_some(git)
        })
}

/// The git to run for folders on this computer.
pub fn git_program() -> Result<String, String> {
    if !cfg!(target_os = "macos") {
        return Ok("git".to_owned());
    }
    mac_git(Path::is_file, || printed("/usr/bin/xcode-select", &["-p"]))
        .map(|git| git.to_string_lossy().into_owned())
        .ok_or_else(|| "git is not installed on this Mac".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sources::Runner;

    #[test]
    fn lists_the_three_default_roots_below_a_mac_home() {
        let home = Path::new("/Users/ada");
        let roots = default_roots(home, |p| p.ends_with("projects"));
        let found: Vec<(Runner, PathBuf, bool)> = roots
            .iter()
            .map(|r| (r.runner, PathBuf::from(&r.path), r.exists))
            .collect();
        assert_eq!(
            found,
            vec![
                (Runner::ClaudeCode, home.join(".claude/projects"), true),
                (Runner::Codex, home.join(".codex/sessions"), false),
                (Runner::Agy, home.join(".gemini/antigravity-cli"), false),
            ]
        );
    }

    #[test]
    fn finds_git_outside_the_path_finder_gives_and_never_the_stand_in() {
        let tools = "/Library/Developer/CommandLineTools";
        let tools_git = Path::new(tools).join("usr/bin/git");
        let brew = Path::new("/opt/homebrew/bin/git");
        let stand_in = Path::new("/usr/bin/git");

        let all = |p: &Path| p == brew || p == tools_git || p == stand_in;
        assert_eq!(
            mac_git(all, || panic!("a packaged git needs no developer tools")),
            Some(brew.to_path_buf())
        );
        let no_brew = |p: &Path| p == tools_git || p == stand_in;
        assert_eq!(
            mac_git(no_brew, || Some(tools.into())),
            Some(tools_git.clone())
        );
        // A bare Mac: only the stand-in is there.
        assert_eq!(mac_git(|p: &Path| p == stand_in, || None), None);
        // The tools' folder is named but gone, as after some system updates.
        assert_eq!(
            mac_git(|p: &Path| p == stand_in, || Some(tools.into())),
            None
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_mac_gives_its_name_and_a_git_that_is_not_the_stand_in() {
        assert!(computer_name().is_some_and(|name| !name.is_empty()));
        assert_ne!(git_program().expect("git"), "/usr/bin/git");
    }
}
