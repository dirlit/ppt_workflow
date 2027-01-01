"""One-click environment bootstrapper & read-only doctor for pptwf (Layer L4)."""

from __future__ import annotations

import importlib.util
import json
import shutil
import subprocess
import sys
import tempfile
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Sequence

from pptwf.errors import EngineMissingError
from pptwf.models import EnginePaths
from pptwf.paths import current_platform_key, load_sidecar_lock, resolve_engine_paths, resolve_officecli_spec, verify_locked_binary

DownloaderFn = Callable[[str, Path], None]
GitRunnerFn = Callable[[Sequence[str], Path], subprocess.CompletedProcess[str]]
ComProbeFn = Callable[[], tuple[bool, str]]
WhichFn = Callable[[str], str | None]

_PPT_MASTER_REPO = "https://github.com/hugohe3/ppt-master.git"
_PPT_EFFECTS_REPO = "https://github.com/HY-hue113/ppt-effects.git"
_OFFICECLI_LATEST_API = "https://api.github.com/repos/iOfficeAI/OfficeCLI/releases/latest"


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
    req = urllib.request.Request(url, headers={"User-Agent": "ppt-workflow/3.2.0"})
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


def _parse_sha256sums(raw_text: str, asset_name: str) -> str:
    for line in raw_text.splitlines():
        parts = line.strip().split()
        if len(parts) >= 2 and parts[-1].lstrip("*") == asset_name and len(parts[0]) == 64:
            return parts[0].lower()
    return ""


def _resolve_latest_officecli_release(
    platform_name: str, machine: str | None, downloader: DownloaderFn
) -> tuple[str, str, str]:
    """Query GitHub latest OfficeCLI release and return (asset_url, sha256, tag_name)."""
    key = current_platform_key(platform_name, machine)
    asset = f"officecli-{'mac' if key.startswith('darwin-') else key.split('-')[0]}-{key.split('-')[1]}"
    if key.startswith("win-"):
        asset += ".exe"
    with tempfile.TemporaryDirectory(prefix="pptwf_rel_") as tmp:
        meta_path = Path(tmp) / "release.json"
        downloader(_OFFICECLI_LATEST_API, meta_path)
        rel = json.loads(meta_path.read_text(encoding="utf-8"))
        tag = str(rel.get("tag_name") or "latest")
        assets = {str(a.get("name")): str(a.get("browser_download_url")) for a in rel.get("assets", []) if isinstance(a, dict)}
        asset_url = assets.get(asset, "")
        if not asset_url:
            raise EngineMissingError(f"Latest OfficeCLI release {tag} missing asset {asset}")
        sha = ""
        sums_url = assets.get("SHA256SUMS") or assets.get("SHA256SUMS.txt") or ""
        if sums_url:
            sums_path = Path(tmp) / "SHA256SUMS"
            downloader(sums_url, sums_path)
            sha = _parse_sha256sums(sums_path.read_text(encoding="utf-8", errors="ignore"), asset)
        return asset_url, sha, tag


def _resolve_officecli_url(lock_data: dict[str, object], platform_name: str, machine: str | None = None) -> tuple[str, str]:
    spec = resolve_officecli_spec(lock_data, platform_name=platform_name, machine=machine)
    return spec["downloadUrl"], spec["sha256"]


def _check_officecli(
    paths: EnginePaths, lock_data: dict[str, object], platform_name: str, machine: str | None = None
) -> dict[str, object]:
    target = paths.officecli_bin
    version = str(lock_data.get("version") or "")
    if target is None or not target.is_file():
        return {"path": str(target) if target else None, "exists": False, "sha256_ok": False, "version": version, "status": "MISSING"}
    expected_sha = resolve_officecli_spec(lock_data, platform_name=platform_name, machine=machine).get("sha256", "")
    if not expected_sha:
        return {"path": str(target), "exists": True, "sha256_ok": False, "version": version, "status": "UNVERIFIED_SHA256"}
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
    machine: str | None = None,
    *,
    upgrade: bool = False,
) -> str | None:
    target = paths.officecli_bin
    if target is None:
        raise EngineMissingError("Cannot resolve OfficeCLI destination path without local_app_data")
    if not upgrade and _check_officecli(paths, lock_data, platform_name, machine)["status"] == "OK":
        return None
    if upgrade:
        url, expected_sha, tag = _resolve_latest_officecli_release(platform_name, machine, downloader)
        action_label = f"upgraded_officecli:{tag}:{target.name}"
    else:
        spec = resolve_officecli_spec(lock_data, platform_name=platform_name, machine=machine)
        url, expected_sha = spec["downloadUrl"], spec["sha256"]
        action_label = f"installed_officecli:{target.name}"
    if not url:
        raise EngineMissingError("Missing downloadUrl in sidecar.lock.json")
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target.with_name(target.name + ".part")
    try:
        downloader(url, tmp_path)
        if expected_sha:
            verify_locked_binary(tmp_path, expected_sha)
        tmp_path.replace(target)
        if platform_name != "win32":
            target.chmod(0o755)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise
    return action_label


def _clone_repo(url: str, dest: Path, git_runner: GitRunnerFn, label: str, *, ref: str = "") -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    cmd = ["git", "clone", "--depth", "1"]
    if ref:
        cmd.extend(["--branch", ref])
    cmd.extend([url, str(dest)])
    proc = git_runner(tuple(cmd), dest.parent)
    if proc.returncode != 0:
        raise EngineMissingError(f"Failed to clone {label}: {proc.stderr.strip() or proc.stdout.strip()}")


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


def _read_engine_field(lock_data: dict[str, object], engine_key: str, field: str) -> str:
    engines = lock_data.get("engines")
    if not isinstance(engines, dict):
        return ""
    entry = engines.get(engine_key)
    return str(entry.get(field) or "").strip() if isinstance(entry, dict) else ""


def _run_git_step(cmd: Sequence[str], cwd: Path, git_runner: GitRunnerFn, label: str) -> None:
    proc = git_runner(tuple(cmd), cwd)
    if proc.returncode != 0:
        raise EngineMissingError(f"Git step failed for {label}: {proc.stderr.strip() or proc.stdout.strip()}")


def _effects_needs_export(dest: Path, commit: str, *, refresh: bool) -> bool:
    if refresh or not dest.is_dir():
        return True
    if not commit:
        return False
    marker = dest / ".pinned_commit"
    return (not marker.is_file()) or marker.read_text(encoding="utf-8").strip() != commit


def _export_effects_recipes(dest: Path, git_runner: GitRunnerFn, commit: str) -> None:
    """Export only effects/ from ppt-effects at pinned commit (no dirty .git, no upstream SKILL.md)."""
    with tempfile.TemporaryDirectory(prefix="pptwf_effects_", ignore_cleanup_errors=True) as tmp:
        stage_repo = Path(tmp) / "repo"
        if commit:
            stage_repo.mkdir(parents=True, exist_ok=True)
            _run_git_step(("git", "init"), stage_repo, git_runner, "ppt-effects")
            _run_git_step(("git", "fetch", "--depth", "1", _PPT_EFFECTS_REPO, commit), stage_repo, git_runner, "ppt-effects")
            _run_git_step(("git", "checkout", "FETCH_HEAD"), stage_repo, git_runner, "ppt-effects")
        else:
            _clone_repo(_PPT_EFFECTS_REPO, stage_repo, git_runner, "ppt-effects")
        src_effects = stage_repo / "effects"
        if not src_effects.is_dir():
            raise EngineMissingError(f"Cloned ppt-effects missing effects/ directory: {stage_repo}")
        dest.mkdir(parents=True, exist_ok=True)
        target_effects = dest / "effects"
        if target_effects.is_dir():
            shutil.rmtree(target_effects)
        shutil.copytree(src_effects, target_effects)
        if (dest / "SKILL.md").is_file():
            (dest / "SKILL.md").unlink()
        if (dest / ".git").is_dir():
            shutil.rmtree(dest / ".git", ignore_errors=True)
        if commit:
            (dest / ".pinned_commit").write_text(commit + "\n", encoding="utf-8")


def _run_install_steps(
    paths: EnginePaths,
    lock_data: dict[str, object],
    *,
    platform_name: str,
    machine: str | None,
    with_effects: bool,
    refresh: bool,
    upgrade_officecli: bool,
    downloader: DownloaderFn,
    git_runner: GitRunnerFn,
) -> list[str]:
    actions: list[str] = []
    cli_action = _install_officecli(paths, lock_data, platform_name, downloader, machine, upgrade=upgrade_officecli)
    if cli_action:
        actions.append(cli_action)
    if paths.ppt_master_dir is not None and not paths.ppt_master_dir.is_dir():
        _clone_repo(_PPT_MASTER_REPO, paths.ppt_master_dir, git_runner, "ppt-master", ref=_read_engine_field(lock_data, "pptMaster", "version"))
        actions.append("cloned_ppt_master")
    ef_commit = _read_engine_field(lock_data, "pptEffects", "commit")
    if with_effects and paths.ppt_effects_dir is not None and _effects_needs_export(paths.ppt_effects_dir, ef_commit, refresh=refresh):
        _export_effects_recipes(paths.ppt_effects_dir, git_runner, ef_commit)
        actions.append("exported_ppt_effects")
    return actions


def run_bootstrap(
    repo_root: Path | str,
    *,
    local_app_data: Path | str,
    check_only: bool = False,
    with_effects: bool = False,
    refresh: bool = False,
    upgrade_officecli: bool = False,
    downloader: DownloaderFn | None = None,
    git_runner: GitRunnerFn | None = None,
    com_probe: ComProbeFn | None = None,
    which_fn: WhichFn | None = None,
    platform_name: str | None = None,
    machine: str | None = None,
) -> BootstrapReport:
    """Inspect or install external pptwf engines using pure DI."""
    plat = platform_name or sys.platform
    paths = resolve_engine_paths(Path(repo_root), local_app_data=Path(local_app_data), platform_name=plat, machine=machine)
    lock_data = load_sidecar_lock(paths.sidecar_lock) if paths.sidecar_lock else {}
    actions = (
        []
        if check_only
        else _run_install_steps(
            paths, lock_data, platform_name=plat, machine=machine, with_effects=with_effects,
            refresh=refresh, upgrade_officecli=upgrade_officecli,
            downloader=downloader or _default_downloader, git_runner=git_runner or _default_git_runner,
        )
    )
    pm_ok = bool(paths.ppt_master_dir and paths.ppt_master_dir.is_dir())
    ef_dir = paths.ppt_effects_dir
    ef_ok = bool(ef_dir and ef_dir.is_dir())
    return BootstrapReport(
        platform=plat, check_only=check_only,
        officecli=_check_officecli(paths, lock_data, plat, machine),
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
