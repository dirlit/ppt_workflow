"""One-click environment bootstrapper & read-only doctor for pptwf (Layer L4)."""

from __future__ import annotations

import importlib.util
import platform
import shutil
import subprocess
import sys
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Sequence

from pptwf.errors import EngineMissingError
from pptwf.models import EnginePaths
from pptwf.paths import load_sidecar_lock, resolve_engine_paths, verify_locked_binary

DownloaderFn = Callable[[str, Path], None]
GitRunnerFn = Callable[[Sequence[str], Path], subprocess.CompletedProcess[str]]
ComProbeFn = Callable[[], tuple[bool, str]]
WhichFn = Callable[[str], str | None]

_PPT_MASTER_REPO = "https://github.com/hugohe3/ppt-master.git"
_PPT_EFFECTS_REPO = "https://github.com/HY-hue113/ppt-effects.git"
_PLATFORM_ASSET_MAP: dict[str, str] = {
    "win32": "officecli-win-x64.exe",
    "darwin": "officecli-mac-arm64",
    "linux": "officecli-linux-x64",
}


@dataclass(frozen=True)
class BootstrapReport:
    """Structured setup and health-check report for pptwf external engines."""

    platform: str
    check_only: bool
    officecli: dict[str, object]
    ppt_master: dict[str, object]
    ppt_effects: dict[str, object]
    optional_tools: dict[str, dict[str, object]]
    powerpoint_com: dict[str, object]
    actions_taken: tuple[str, ...] = ()


def _default_downloader(url: str, dest: Path) -> None:
    req = urllib.request.Request(url, headers={"User-Agent": "ppt-workflow/3.0.0"})
    with urllib.request.urlopen(req, timeout=60) as resp, dest.open("wb") as out:
        shutil.copyfileobj(resp, out)


def _default_git_runner(cmd: Sequence[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(list(cmd), cwd=str(cwd), capture_output=True, text=True, check=False)


def _default_com_probe() -> tuple[bool, str]:
    if importlib.util.find_spec("win32com") is None:
        return False, "pywin32 not installed"
    try:
        import winreg

        with winreg.OpenKey(winreg.HKEY_CLASSES_ROOT, r"PowerPoint.Application\CLSID"):
            return True, "PowerPoint.Application COM registered (read-only registry probe)"
    except OSError as exc:
        return False, f"PowerPoint.Application not registered: {exc}"


def _resolve_officecli_url(lock_data: dict[str, object], platform_name: str) -> tuple[str, str]:
    version = str(lock_data.get("version") or "v1.0.169")
    repo = str(lock_data.get("repo") or "iOfficeAI/OfficeCLI")
    if platform_name == "win32":
        url = str(lock_data.get("downloadUrl") or "")
        sha = str(lock_data.get("sha256") or "")
        return url, sha
    if platform_name == "darwin":
        arch = "arm64" if platform.machine().lower() in {"arm64", "aarch64"} else "x64"
        return f"https://github.com/{repo}/releases/download/{version}/officecli-mac-{arch}", ""
    asset = _PLATFORM_ASSET_MAP.get(platform_name, "officecli-linux-x64")
    return f"https://github.com/{repo}/releases/download/{version}/{asset}", ""


def _check_officecli(paths: EnginePaths, lock_data: dict[str, object], platform_name: str) -> dict[str, object]:
    target = paths.officecli_bin
    version = str(lock_data.get("version") or "")
    if target is None or not target.is_file():
        return {"path": str(target) if target else None, "exists": False, "sha256_ok": False, "version": version, "status": "MISSING"}
    expected_sha = str(lock_data.get("sha256") or "") if platform_name == "win32" else ""
    if not expected_sha:
        return {"path": str(target), "exists": True, "sha256_ok": True, "version": version, "status": "OK"}
    try:
        verify_locked_binary(target, expected_sha)
        return {"path": str(target), "exists": True, "sha256_ok": True, "version": version, "status": "OK"}
    except EngineMissingError:
        return {"path": str(target), "exists": True, "sha256_ok": False, "version": version, "status": "SHA256_MISMATCH"}


def _install_officecli(
    paths: EnginePaths,
    lock_data: dict[str, object],
    platform_name: str,
    downloader: DownloaderFn,
) -> str | None:
    target = paths.officecli_bin
    if target is None:
        raise EngineMissingError("Cannot resolve OfficeCLI destination path without local_app_data")
    status = _check_officecli(paths, lock_data, platform_name)
    if status["status"] == "OK":
        return None
    url, expected_sha = _resolve_officecli_url(lock_data, platform_name)
    if not url:
        raise EngineMissingError("Missing downloadUrl in sidecar.lock.json")
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target.with_name(target.name + ".part")
    try:
        downloader(url, tmp_path)
        if expected_sha:
            verify_locked_binary(tmp_path, expected_sha)
        tmp_path.replace(target)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise
    return f"installed_officecli:{target.name}"


def _clone_repo(
    url: str, dest: Path, git_runner: GitRunnerFn, label: str, *, ref: str = ""
) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    cmd = ["git", "clone", "--depth", "1"]
    if ref:
        cmd.extend(["--branch", ref])
    cmd.extend([url, str(dest)])
    proc = git_runner(tuple(cmd), dest.parent)
    if proc.returncode != 0:
        detail = proc.stderr.strip() or proc.stdout.strip()
        raise EngineMissingError(f"Failed to clone {label}: {detail}")


def _strip_effects_skill_md(effects_dir: Path) -> None:
    if not effects_dir.is_dir():
        return
    for entry in effects_dir.iterdir():
        if entry.is_file() and entry.name.lower() == "skill.md":
            entry.unlink()


def _count_effect_recipes(effects_dir: Path | None) -> int:
    if effects_dir is None or not effects_dir.is_dir():
        return 0
    sub = effects_dir / "effects"
    root = sub if sub.is_dir() else effects_dir
    return sum(1 for item in root.iterdir() if item.is_dir() and not item.name.startswith("."))


def _probe_powerpoint_com(platform_name: str, com_probe: ComProbeFn | None) -> dict[str, object]:
    if platform_name != "win32":
        return {"ready": False, "status": "NON_WINDOWS_OFFLINE_ONLY", "detail": "Stage 1-3 offline OOXML ready; Stage 4 COM requires Windows"}
    ok, detail = (com_probe or _default_com_probe)()
    return {"ready": ok, "status": "READY" if ok else "UNAVAILABLE", "detail": detail}


def _check_optional_tools(paths: EnginePaths, which_fn: WhichFn) -> dict[str, dict[str, object]]:
    pp_bin = paths.powerpointcli_bin
    pp_ok = bool(pp_bin and pp_bin.is_file())
    manim_path, ffmpeg_path = which_fn("manim"), which_fn("ffmpeg")
    return {
        "powerpointcli": {"available": pp_ok, "path": str(pp_bin) if pp_bin else None, "status": "OK" if pp_ok else "OPTIONAL_BINARY_NOT_INSTALLED"},
        "manim": {"available": bool(manim_path), "path": manim_path, "status": "OK" if manim_path else "OPTIONAL_BINARY_NOT_INSTALLED"},
        "ffmpeg": {"available": bool(ffmpeg_path), "path": ffmpeg_path, "status": "OK" if ffmpeg_path else "OPTIONAL_BINARY_NOT_INSTALLED"},
    }


def _read_ppt_master_ref(lock_data: dict[str, object]) -> str:
    engines = lock_data.get("engines")
    if not isinstance(engines, dict):
        return ""
    pm = engines.get("pptMaster")
    return str(pm.get("version") or "").strip() if isinstance(pm, dict) else ""


def _run_install_steps(
    paths: EnginePaths, lock_data: dict[str, object], *, platform_name: str, with_effects: bool, downloader: DownloaderFn, git_runner: GitRunnerFn
) -> list[str]:
    actions: list[str] = []
    cli_action = _install_officecli(paths, lock_data, platform_name, downloader)
    if cli_action:
        actions.append(cli_action)
    if paths.ppt_master_dir is not None and not paths.ppt_master_dir.is_dir():
        _clone_repo(_PPT_MASTER_REPO, paths.ppt_master_dir, git_runner, "ppt-master", ref=_read_ppt_master_ref(lock_data))
        actions.append("cloned_ppt_master")
    if with_effects and paths.ppt_effects_dir is not None:
        if not paths.ppt_effects_dir.is_dir():
            _clone_repo(_PPT_EFFECTS_REPO, paths.ppt_effects_dir, git_runner, "ppt-effects")
            actions.append("cloned_ppt_effects")
        _strip_effects_skill_md(paths.ppt_effects_dir)
    return actions


def run_bootstrap(
    repo_root: Path,
    *,
    local_app_data: Path,
    check_only: bool = False,
    with_effects: bool = False,
    downloader: DownloaderFn | None = None,
    git_runner: GitRunnerFn | None = None,
    com_probe: ComProbeFn | None = None,
    which_fn: WhichFn | None = None,
    platform_name: str | None = None,
) -> BootstrapReport:
    """Inspect or install external pptwf engines using pure DI."""
    plat = platform_name or sys.platform
    paths = resolve_engine_paths(repo_root, local_app_data=local_app_data)
    lock_data = load_sidecar_lock(paths.sidecar_lock) if paths.sidecar_lock else {}
    actions = (
        []
        if check_only
        else _run_install_steps(
            paths, lock_data, platform_name=plat, with_effects=with_effects,
            downloader=downloader or _default_downloader, git_runner=git_runner or _default_git_runner,
        )
    )
    pm_ok = bool(paths.ppt_master_dir and paths.ppt_master_dir.is_dir())
    ef_dir = paths.ppt_effects_dir
    ef_ok = bool(ef_dir and ef_dir.is_dir())
    return BootstrapReport(
        platform=plat,
        check_only=check_only,
        officecli=_check_officecli(paths, lock_data, plat),
        ppt_master={"path": str(paths.ppt_master_dir) if paths.ppt_master_dir else None, "exists": pm_ok, "status": "OK" if pm_ok else "MISSING"},
        ppt_effects={
            "path": str(ef_dir) if ef_dir else None, "exists": ef_ok,
            "recipe_count": _count_effect_recipes(ef_dir),
            "skill_md_present": bool(ef_dir and (ef_dir / "SKILL.md").exists()),
            "status": "OK" if ef_ok else "OPTIONAL_NOT_INSTALLED",
        },
        optional_tools=_check_optional_tools(paths, which_fn or shutil.which),
        powerpoint_com=_probe_powerpoint_com(plat, com_probe),
        actions_taken=tuple(actions),
    )


def report_to_dict(report: BootstrapReport) -> dict[str, object]:
    """Serialize BootstrapReport to a plain JSON-safe dict."""
    return {
        "platform": report.platform, "check_only": report.check_only,
        "officecli": report.officecli, "ppt_master": report.ppt_master,
        "ppt_effects": report.ppt_effects, "optional_tools": report.optional_tools,
        "powerpoint_com": report.powerpoint_com, "actions_taken": list(report.actions_taken),
    }
