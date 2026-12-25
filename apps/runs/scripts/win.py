#!/usr/bin/env python3
"""Windows build, check, run, and clean helper for apps/runs from WSL.

Runs Vite in WSL, runs Windows cargo.exe/rustc.exe with CARGO_TARGET_DIR on the
native Windows filesystem, and serializes heavy Rust/Windows work with the
shared browser/build lock.
"""

from __future__ import annotations

import argparse
import contextlib
import fcntl
import getpass
import json
import os
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import IO

APP_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = APP_ROOT.parent.parent
TAURI_DIR = APP_ROOT / "src-tauri"
# The lock every agent on this PC shares for Windows builds and app checks.
LOCK_PATH = Path(os.environ.get("RUNS_BUILD_LOCK") or Path.home() / "projects/.worktrees/.locks/browser.lock")


def windows_user() -> str:
    wsl_user = os.environ.get("USER") or getpass.getuser()
    if Path(f"/mnt/c/Users/{wsl_user}").is_dir():
        return wsl_user
    users_root = Path("/mnt/c/Users")
    if users_root.is_dir():
        for entry in sorted(users_root.iterdir()):
            if (entry / ".cargo" / "bin" / "cargo.exe").is_file():
                return entry.name
    return wsl_user


def cargo_exe() -> str:
    env_override = os.environ.get("RUNS_CARGO_EXE")
    if env_override:
        return env_override
    user = windows_user()
    candidate = Path(f"/mnt/c/Users/{user}/.cargo/bin/cargo.exe")
    if candidate.is_file():
        return str(candidate)
    found = shutil.which("cargo.exe")
    if found:
        return found
    raise FileNotFoundError(
        f"Could not find Windows cargo.exe at {candidate} or on PATH"
    )


def default_target_dir() -> str:
    override = os.environ.get("RUNS_CARGO_TARGET_DIR")
    if override:
        return override
    user = windows_user()
    return rf"C:\Users\{user}\AppData\Local\run-explorer-build\target"


def wsl_distro() -> str:
    return os.environ.get("WSL_DISTRO_NAME") or "Ubuntu"


def to_windows_path(path_str: str) -> str:
    if (
        len(path_str) >= 2
        and path_str[1] == ":"
        or path_str.startswith(r"\\")
    ):
        return path_str
    resolved = str(Path(path_str).expanduser().resolve())
    if resolved.startswith("/mnt/") and len(resolved) > 6 and resolved[6] == "/":
        drive = resolved[5].upper()
        rest = resolved[7:].replace("/", "\\")
        return f"{drive}:\\{rest}"
    distro = wsl_distro()
    return "\\\\wsl.localhost\\" + distro + resolved.replace("/", "\\")


def to_wsl_path(win_path: str) -> Path:
    if win_path.startswith("/") or len(win_path) < 2 or win_path[1] != ":":
        return Path(win_path)
    drive = win_path[0].lower()
    rest = win_path[2:].lstrip("\\/").replace("\\", "/")
    return Path(f"/mnt/{drive}/{rest}")


_lock_depth = 0


@contextlib.contextmanager
def build_lock():
    """Hold the shared lock that serializes Windows builds and browser runs.

    Reentrant within this process. Do not wrap this script in an outer
    `flock` on the same file: the inner lock would wait on the outer one forever.
    """
    global _lock_depth
    if _lock_depth > 0 or not LOCK_PATH.parent.is_dir():
        _lock_depth += 1
        try:
            yield
        finally:
            _lock_depth -= 1
        return
    with open(LOCK_PATH, "a+", encoding="utf-8") as fh:
        try:
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print(f"Waiting for shared build lock: {LOCK_PATH}", flush=True)
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        _lock_depth += 1
        try:
            yield
        finally:
            _lock_depth -= 1
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)

def cargo_env(
    target_dir: str,
    runs_profile: str | None = None,
    cdp_port: int | None = None,
) -> dict[str, str]:
    env = os.environ.copy()
    env["CARGO_TARGET_DIR"] = target_dir
    wslenv_parts = [p for p in env.get("WSLENV", "").split(":") if p]
    if "CARGO_TARGET_DIR" not in wslenv_parts:
        wslenv_parts.append("CARGO_TARGET_DIR")

    if runs_profile is not None and runs_profile.strip():
        env["RUNS_PROFILE"] = to_windows_path(runs_profile.strip())
        if "RUNS_PROFILE" not in wslenv_parts:
            wslenv_parts.append("RUNS_PROFILE")

    if cdp_port is not None:
        env["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = (
            f"--remote-debugging-port={cdp_port}"
        )
        if "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS" not in wslenv_parts:
            wslenv_parts.append("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS")

    env["WSLENV"] = ":".join(wslenv_parts)
    return env


# Under heavy load, WSL can fail to start a Windows process and print
# "UtilAcceptVsock ... accept4 failed 110" before the program runs at all.
INTEROP_FAILURE = "UtilAcceptVsock"
INTEROP_ATTEMPTS = 4


def run_windows(
    cmd: list[str],
    cwd: Path,
    env: dict[str, str] | None = None,
    capture_stdout: bool = False,
) -> str:
    """Run a Windows program from WSL, retrying when interop fails to start it.

    Streams stderr live. Returns stdout when capture_stdout is set.
    """
    for attempt in range(1, INTEROP_ATTEMPTS + 1):
        proc = subprocess.Popen(
            cmd,
            cwd=cwd,
            env=env,
            stdout=subprocess.PIPE if capture_stdout else None,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        interop_failed = False
        assert proc.stderr is not None
        for line in proc.stderr:
            if INTEROP_FAILURE in line:
                interop_failed = True
            sys.stderr.write(line)
            sys.stderr.flush()
        stdout = proc.stdout.read() if proc.stdout is not None else ""
        code = proc.wait()
        if code == 0:
            return stdout
        if interop_failed and attempt < INTEROP_ATTEMPTS:
            print(
                f"WSL interop failed to start {Path(cmd[0]).name}; "
                f"retrying ({attempt}/{INTEROP_ATTEMPTS})",
                file=sys.stderr,
                flush=True,
            )
            time.sleep(2 * attempt)
            continue
        raise subprocess.CalledProcessError(code, cmd, output=stdout)
    raise AssertionError("unreachable")


def run_step(cmd: list[str], cwd: Path, env: dict[str, str] | None = None) -> None:
    print(f"+ {' '.join(cmd)}", flush=True)
    if cmd[0].lower().endswith(".exe"):
        run_windows(cmd, cwd, env)
    else:
        subprocess.run(cmd, cwd=cwd, env=env, check=True)


def build_frontend() -> float:
    t0 = time.monotonic()
    run_step(["pnpm", "--dir", str(APP_ROOT), "build"], cwd=REPO_ROOT)
    return time.monotonic() - t0


def build_rust(release: bool) -> tuple[float, Path]:
    target_dir = default_target_dir()
    env = cargo_env(target_dir)
    cargo = cargo_exe()
    cmd = [cargo, "build", "--features", "custom-protocol"]
    if release:
        cmd.append("--release")

    with build_lock():
        t0 = time.monotonic()
        run_step(cmd, cwd=TAURI_DIR, env=env)
        elapsed = time.monotonic() - t0

    profile = "release" if release else "debug"
    exe_win = rf"{target_dir}\{profile}\runs.exe"
    return elapsed, Path(exe_win)


def cmd_build(args: argparse.Namespace) -> int:
    fe_s = build_frontend()
    rust_s, exe_win = build_rust(args.release)
    exe_wsl = to_wsl_path(str(exe_win))
    print(
        f"Built Telltale in {fe_s + rust_s:.2f}s "
        f"(frontend {fe_s:.2f}s, rust {rust_s:.2f}s)"
    )
    print(f"Windows exe: {exe_win}")
    print(f"WSL path:    {exe_wsl}")
    if not exe_wsl.is_file():
        print(f"Error: expected executable not found at {exe_wsl}", file=sys.stderr)
        return 1
    return 0


def tauri_cli_version() -> str:
    """The pin in apps/runs/package.json, so the PC and CI build with one CLI."""
    package = json.loads((APP_ROOT / "package.json").read_text(encoding="utf-8"))
    return str(package["devDependencies"]["@tauri-apps/cli"])


def ensure_tauri_cli() -> str:
    """Install the Tauri CLI for Windows Node once, and return its script's Windows path.

    pnpm in WSL installs only the Linux build of the CLI.
    """
    version = tauri_cli_version()
    folder = rf"C:\Users\{windows_user()}\AppData\Local\run-explorer-build\tauri-cli"
    package = to_wsl_path(folder) / "node_modules" / "@tauri-apps" / "cli"
    try:
        installed = json.loads((package / "package.json").read_text(encoding="utf-8"))["version"]
    except (OSError, ValueError, KeyError):
        installed = None
    if installed != version:
        to_wsl_path(folder).mkdir(parents=True, exist_ok=True)
        npm = "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js"
        run_step(
            [win_node_exe(), npm, "install", "--no-audit", "--no-fund", "--no-progress",
             "--save-exact", f"@tauri-apps/cli@{version}"],
            cwd=to_wsl_path(folder),
        )
    return rf"{folder}\node_modules\@tauri-apps\cli\tauri.js"


def cmd_installer(_args: argparse.Namespace) -> int:
    target_dir = default_target_dir()
    env = cargo_env(target_dir)
    t0 = time.monotonic()
    fe_s = build_frontend()
    with build_lock():
        cli = ensure_tauri_cli()
        # The frontend is built already, in WSL: cmd.exe cannot run a hook in a WSL folder.
        hook = json.dumps({"build": {"beforeBuildCommand": ""}})
        started = time.time()
        bundle_t0 = time.monotonic()
        # @tauri-apps/api is a minor version ahead of the tauri crate, which the CLI refuses.
        run_step([win_node_exe(), cli, "build", "--ignore-version-mismatches", "--config", hook], cwd=APP_ROOT, env=env)
        bundle_s = time.monotonic() - bundle_t0
    out = to_wsl_path(rf"{target_dir}\release\bundle\nsis")
    built = [f for f in out.glob("*-setup.exe") if f.stat().st_mtime >= started - 2]
    if len(built) != 1:
        print(f"Error: expected one new setup file in {out}, found {len(built)}", file=sys.stderr)
        return 1
    size = built[0].stat().st_size
    print(f"Built the installer in {time.monotonic() - t0:.2f}s (frontend {fe_s:.2f}s, tauri build {bundle_s:.2f}s)")
    print(f"Installer: {built[0]}")
    print(f"Size:      {size} bytes ({size / 1024 / 1024:.1f} MiB), not signed")
    return 0


def cmd_check(_args: argparse.Namespace) -> int:
    target_dir = default_target_dir()
    env = cargo_env(target_dir)
    cargo = cargo_exe()
    # Rust embeds the WSL reader's bundle (src-tauri/src/wsl_reader.rs).
    run_step(["pnpm", "--dir", str(APP_ROOT), "build:wsl-reader"], cwd=REPO_ROOT)
    with build_lock():
        run_step([cargo, "fmt", "--check"], cwd=TAURI_DIR, env=env)
        run_step(
            [cargo, "clippy", "--all-targets", "--", "-D", "warnings"],
            cwd=TAURI_DIR,
            env=env,
        )
        run_step([cargo, "test"], cwd=TAURI_DIR, env=env)
    return 0


def cmd_run(args: argparse.Namespace) -> int:
    if not args.no_build:
        fe_s = build_frontend()
        rust_s, exe_win = build_rust(args.release)
        print(
            f"Built Telltale in {fe_s + rust_s:.2f}s "
            f"(frontend {fe_s:.2f}s, rust {rust_s:.2f}s)"
        )
    else:
        profile = "release" if args.release else "debug"
        exe_win = Path(rf"{default_target_dir()}\{profile}\runs.exe")

    exe_wsl = to_wsl_path(str(exe_win))
    if not exe_wsl.is_file():
        print(f"Error: executable not found at {exe_wsl}", file=sys.stderr)
        return 1

    profile_arg = args.profile or os.environ.get("RUNS_PROFILE")
    env = cargo_env(default_target_dir(), runs_profile=profile_arg, cdp_port=args.cdp_port)
    if profile_arg:
        print(f"RUNS_PROFILE={env['RUNS_PROFILE']}")

    proc = launch_exe(exe_wsl, env, detach=args.detach)
    print(f"Launched {exe_wsl} (pid {proc.pid})")
    if args.detach:
        return 0
    return proc.wait()


def win_node_exe() -> str:
    candidate = Path("/mnt/c/Program Files/nodejs/node.exe")
    if candidate.is_file():
        return str(candidate)
    raise FileNotFoundError(f"Could not find Windows node.exe at {candidate}")


def powershell(script: str) -> str:
    return run_windows(
        [
            "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            script,
        ],
        cwd=Path("/mnt/c/Windows"),
        capture_stdout=True,
    ).strip()


def ps_quote(text: str) -> str:
    return "'" + text.replace("'", "''") + "'"


def windows_process_titles(exe_win: Path) -> list[str]:
    """Return the OS window titles of runs.exe processes started from exe_win."""
    out = powershell(
        "Get-Process -Name runs -ErrorAction SilentlyContinue | "
        f"Where-Object {{ $_.Path -eq {ps_quote(str(exe_win))} -and $_.MainWindowTitle }} | "
        "ForEach-Object { $_.MainWindowTitle }; exit 0"
    )
    return [line.strip() for line in out.splitlines() if line.strip()]


def drain(stream: IO[bytes] | None) -> None:
    """Copy a running child's stderr through, so its pipe never fills."""
    if stream is None:
        return
    for chunk in iter(lambda: stream.readline(), b""):
        sys.stderr.write(chunk.decode("utf-8", "replace"))
        sys.stderr.flush()


def launch_exe(
    exe_wsl: Path, env: dict[str, str], detach: bool = False
) -> subprocess.Popen[bytes]:
    """Start runs.exe, retrying when WSL interop fails before the program runs.

    A detached app gets /dev/null for stdout, so a caller piping this script's
    output does not wait for the window to close.
    """
    for attempt in range(1, INTEROP_ATTEMPTS + 1):
        proc = subprocess.Popen(
            [str(exe_wsl)],
            cwd=APP_ROOT,
            env=env,
            stdout=subprocess.DEVNULL if detach else None,
            stderr=subprocess.PIPE,
        )
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            threading.Thread(target=drain, args=(proc.stderr,), daemon=True).start()
            return proc
        err = proc.stderr.read().decode("utf-8", "replace") if proc.stderr else ""
        sys.stderr.write(err)
        if INTEROP_FAILURE in err and attempt < INTEROP_ATTEMPTS:
            print(f"WSL interop failed to start runs.exe; retrying ({attempt}/{INTEROP_ATTEMPTS})",
                  file=sys.stderr, flush=True)
            time.sleep(2 * attempt)
            continue
        raise RuntimeError(f"runs.exe exited at once with code {proc.returncode}")
    raise AssertionError("unreachable")


def stop_exe(proc: subprocess.Popen[bytes], exe_win: Path) -> None:
    """Stop the launched app. Only processes started from exe_win are touched."""
    proc.terminate()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()
    # Ending the WSL proxy normally closes runs.exe too; this catches a straggler.
    # `exit 0` because Get-Process sets $? to false when nothing matches.
    try:
        powershell(
            "Get-Process -Name runs -ErrorAction SilentlyContinue | "
            f"Where-Object {{ $_.Path -eq {ps_quote(str(exe_win))} }} | "
            "Stop-Process -Force -ErrorAction SilentlyContinue; exit 0"
        )
    except subprocess.CalledProcessError as err:
        print(f"Warning: could not confirm runs.exe stopped: {err}", file=sys.stderr)


def cmd_smoke(args: argparse.Namespace) -> int:
    with build_lock():
        return smoke(args)


def smoke(args: argparse.Namespace) -> int:
    if not args.no_build:
        fe_s = build_frontend()
        rust_s, exe_win = build_rust(args.release)
        print(
            f"Built Telltale in {fe_s + rust_s:.2f}s "
            f"(frontend {fe_s:.2f}s, rust {rust_s:.2f}s)"
        )
    else:
        profile = "release" if args.release else "debug"
        exe_win = Path(rf"{default_target_dir()}\{profile}\runs.exe")

    exe_wsl = to_wsl_path(str(exe_win))
    if not exe_wsl.is_file():
        print(f"Error: executable not found at {exe_wsl}", file=sys.stderr)
        return 1

    user = windows_user()
    pid = os.getpid()
    profile_dir = args.profile or rf"C:\Users\{user}\AppData\Local\Temp\runs-smoke-{pid}"
    screenshot_path = (
        args.screenshot
        or rf"C:\Users\{user}\AppData\Local\Temp\runs-smoke-{pid}.png"
    )
    cdp_port = args.cdp_port or 19422
    env = cargo_env(default_target_dir(), runs_profile=profile_dir, cdp_port=cdp_port)
    win_profile = env["RUNS_PROFILE"]
    win_shot = to_windows_path(screenshot_path)
    win_cdp_script = to_windows_path(str(APP_ROOT / "driver" / "smoke-cdp.ts"))

    proc = launch_exe(exe_wsl, env)
    t_launch = time.monotonic()
    try:
        state = run_windows(
            [
                win_node_exe(),
                win_cdp_script,
                "--port",
                str(cdp_port),
                "--screenshot",
                win_shot,
            ],
            cwd=APP_ROOT,
            capture_stdout=True,
        ).strip()
        ready_s = time.monotonic() - t_launch
        window_title = windows_process_titles(exe_win)
    finally:
        stop_exe(proc, exe_win)

    shot_wsl = to_wsl_path(win_shot)
    profile_wsl = to_wsl_path(win_profile)
    dirs = {name: (profile_wsl / name).is_dir() for name in ("config", "data", "webview2")}
    print(f"RUNS_PROFILE={win_profile}")
    print("Profile dirs: " + " ".join(f"{k}={v}" for k, v in dirs.items()))
    print(f"OS window title: {window_title}")
    print(f"Launch to DOM ready: {ready_s:.2f}s")
    print(f"Screenshot: {shot_wsl} ({shot_wsl.stat().st_size} bytes)")
    print(f"Window state: {state}")
    if not all(dirs.values()):
        print("Error: a profile folder is missing", file=sys.stderr)
        return 1
    return 0


def cmd_clean(_args: argparse.Namespace) -> int:
    target_dir = default_target_dir()
    env = cargo_env(target_dir)
    cargo = cargo_exe()
    with build_lock():
        run_step([cargo, "clean"], cwd=TAURI_DIR, env=env)
    dist_dir = APP_ROOT / "dist"
    if dist_dir.exists():
        shutil.rmtree(dist_dir)
        print(f"Removed {dist_dir}")
    return 0


def main() -> int:
    # Flush each line so a log keeps progress even if the run is killed.
    sys.stdout.reconfigure(line_buffering=True)  # type: ignore[union-attr]
    parser = argparse.ArgumentParser(description="Windows build and run loop for Telltale")
    sub = parser.add_subparsers(dest="command", required=True)

    p_build = sub.add_parser("build", help="Build frontend and Windows Tauri exe")
    p_build.add_argument("--release", action="store_true", help="Build release profile")
    p_build.set_defaults(func=cmd_build)

    p_run = sub.add_parser("run", help="Build (unless --no-build) and launch runs.exe")
    p_run.add_argument("--release", action="store_true", help="Use release profile")
    p_run.add_argument("--no-build", action="store_true", help="Launch existing exe")
    p_run.add_argument("--profile", help="Scratch profile path (sets RUNS_PROFILE)")
    p_run.add_argument("--cdp-port", type=int, help="WebView2 remote debugging port")
    p_run.add_argument("--detach", action="store_true", help="Return immediately after spawn")
    p_run.set_defaults(func=cmd_run)

    p_installer = sub.add_parser("installer", help="Build the unsigned per-user Windows setup file")
    p_installer.set_defaults(func=cmd_installer)

    p_check = sub.add_parser("check", help="Run cargo fmt, clippy, and test")
    p_check.set_defaults(func=cmd_check)

    p_smoke = sub.add_parser("smoke", help="Launch runs.exe with scratch profile and verify via CDP")
    p_smoke.add_argument("--release", action="store_true", help="Use release profile")
    p_smoke.add_argument("--no-build", action="store_true", help="Launch existing exe")
    p_smoke.add_argument("--profile", help="Scratch profile path (sets RUNS_PROFILE)")
    p_smoke.add_argument("--cdp-port", type=int, help="WebView2 remote debugging port")
    p_smoke.add_argument("--screenshot", help="Output PNG path outside the repo")
    p_smoke.set_defaults(func=cmd_smoke)

    p_clean = sub.add_parser("clean", help="Clean Cargo target dir and Vite dist")
    p_clean.set_defaults(func=cmd_clean)

    # pnpm 11 forwards a literal `--` from `pnpm run x -- --flag`; drop it.
    argv = [a for a in sys.argv[1:] if a != "--"]
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    sys.exit(main())
