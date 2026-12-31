"""DI path resolution and sidecar SHA-256 lock verification (Layer L1)."""

from __future__ import annotations

import hashlib
import json
import platform
import re
import sys
from pathlib import Path
from typing import Mapping

from pptwf.errors import EngineMissingError
from pptwf.models import EnginePaths

SHA256_CHUNK_SIZE = 65536


def sha256_file(path: Path) -> str:
    """Return lowercase hex SHA-256 digest of a file."""
    if not path.is_file():
        raise EngineMissingError(f"File not found for hashing: {path}")
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while chunk := handle.read(SHA256_CHUNK_SIZE):
            digest.update(chunk)
    return digest.hexdigest()


def load_sidecar_lock(lock_path: Path) -> dict[str, object]:
    """Load and minimally validate sidecar.lock.json."""
    if not lock_path.is_file():
        raise EngineMissingError(f"sidecar.lock.json not found: {lock_path}")
    try:
        raw = json.loads(lock_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise EngineMissingError(f"Invalid sidecar.lock.json: {exc}") from exc
    if not isinstance(raw, dict):
        raise EngineMissingError("sidecar.lock.json root must be a JSON object")
    return raw


def verify_locked_binary(binary_path: Path, expected_sha256: str) -> str:
    """Verify binary exists and matches expected SHA-256 hex digest."""
    actual = sha256_file(binary_path)
    normalized = expected_sha256.strip().lower()
    if actual.lower() != normalized:
        raise EngineMissingError(
            f"SHA-256 mismatch for {binary_path.name}: expected {normalized}, got {actual}"
        )
    return actual


def current_platform_key(platform_name: str | None = None, machine: str | None = None) -> str:
    """Map OS + CPU architecture to sidecar.lock.json platform keys."""
    plat = (platform_name or sys.platform).lower()
    arch_raw = (machine or platform.machine()).lower()
    arch = "arm64" if arch_raw in {"arm64", "aarch64"} else "x64"
    if plat.startswith("win"):
        return f"win-{arch}"
    if plat == "darwin":
        return f"darwin-{arch}"
    return f"linux-{arch}"


def default_local_app_data(env: Mapping[str, str]) -> Path:
    """Single source of truth for per-user engine storage across Windows/macOS/Linux."""
    raw = env.get("LOCALAPPDATA") or env.get("XDG_DATA_HOME") or ""
    return Path(raw) if raw.strip() else Path.home() / ".local" / "share"


def resolve_officecli_spec(
    lock_data: dict[str, object],
    *,
    platform_name: str | None = None,
    machine: str | None = None,
) -> dict[str, str]:
    """Return platform-specific OfficeCLI asset/url/sha256/localRelativePath from lockfile."""
    key = current_platform_key(platform_name, machine)
    platforms = lock_data.get("platforms")
    if isinstance(platforms, dict) and isinstance(platforms.get(key), dict):
        entry = platforms[key]
        return {k: str(entry.get(k) or "") for k in ("asset", "downloadUrl", "sha256", "localRelativePath")}
    legacy_plat = str(lock_data.get("platform") or "win-x64").lower()
    if key == legacy_plat:
        return {k: str(lock_data.get(k) or "") for k in ("asset", "downloadUrl", "sha256", "localRelativePath")}
    version = str(lock_data.get("version") or "v1.0.169")
    repo = str(lock_data.get("repo") or "iOfficeAI/OfficeCLI")
    asset = f"officecli-{'mac' if key.startswith('darwin-') else key.split('-')[0]}-{key.split('-')[1]}"
    if key.startswith("win-"):
        asset += ".exe"
    return {
        "asset": asset,
        "downloadUrl": f"https://github.com/{repo}/releases/download/{version}/{asset}",
        "sha256": "",
        "localRelativePath": f"ppt_workflow/sidecar/officecli/{version}/{asset}",
    }


def _resolve_lock_relpath(lock_data: dict[str, object], local_app_data: Path, *keys: str) -> Path | None:
    cur: object = lock_data
    for key in keys:
        if not isinstance(cur, dict):
            return None
        cur = cur.get(key)
    if isinstance(cur, str) and cur.strip():
        return local_app_data.resolve() / Path(cur.replace("\\", "/"))
    return None


def resolve_engine_paths(
    repo_root: Path,
    *,
    local_app_data: Path | None = None,
    workspaces_root: Path | None = None,
    officecli_bin: Path | None = None,
    ppt_master_dir: Path | None = None,
    ppt_effects_dir: Path | None = None,
    powerpointcli_bin: Path | None = None,
    platform_name: str | None = None,
    machine: str | None = None,
) -> EnginePaths:
    """Resolve workspace and external engine paths purely via injected arguments."""
    root = repo_root.resolve()
    ws_root = (workspaces_root or (root / "workspaces")).resolve()
    lock_path = root / "sidecar.lock.json"
    lock_data = load_sidecar_lock(lock_path) if lock_path.is_file() else {}

    resolved_cli = officecli_bin
    resolved_master = ppt_master_dir
    resolved_effects = ppt_effects_dir
    resolved_ppcli = powerpointcli_bin

    if local_app_data is not None:
        base = local_app_data.resolve() / "ppt_workflow"
        spec = resolve_officecli_spec(lock_data, platform_name=platform_name, machine=machine) if lock_data else {}
        cli_rel = spec.get("localRelativePath", "")
        resolved_cli = resolved_cli or (local_app_data.resolve() / Path(cli_rel.replace("\\", "/")) if cli_rel else None)
        resolved_ppcli = resolved_ppcli or _resolve_lock_relpath(
            lock_data, local_app_data, "optionalSidecars", "powerpointcli", "localRelativePath"
        )
        resolved_master = resolved_master or (base / "engines" / "ppt-master")
        resolved_effects = resolved_effects or (base / "assets" / "ppt-effects")

    return EnginePaths(
        repo_root=root,
        workspaces_root=ws_root,
        officecli_bin=resolved_cli,
        ppt_master_dir=resolved_master,
        ppt_effects_dir=resolved_effects,
        sidecar_lock=lock_path if lock_path.is_file() else None,
        powerpointcli_bin=resolved_ppcli,
    )


def resolve_from_env_mapping(
    repo_root: Path,
    env: Mapping[str, str],
    *,
    platform_name: str | None = None,
    machine: str | None = None,
) -> EnginePaths:
    """Resolve EnginePaths from an explicit environment mapping (DI-friendly)."""
    return resolve_engine_paths(
        repo_root,
        local_app_data=default_local_app_data(env),
        platform_name=platform_name,
        machine=machine,
    )


def resolve_effect_dir(effects_root: Path | None, effect_id: str) -> Path:
    """Resolve ASCII alias or numeric prefix (e.g. '016_sweep_glow') to real effect dir."""
    if effects_root is None or not effects_root.is_dir():
        raise EngineMissingError(f"Effects root not found for effect '{effect_id}': {effects_root}")
    search_roots = [p for p in (effects_root / "effects", effects_root) if p.is_dir()]
    for base in search_roots:
        exact = base / effect_id
        if exact.is_dir():
            return exact
    match = re.match(r"^(\d+)_", effect_id.strip())
    prefix = f"{match.group(1)}_" if match else ""
    if prefix:
        for base in search_roots:
            hits = sorted(d for d in base.iterdir() if d.is_dir() and d.name.startswith(prefix))
            if hits:
                return hits[0]
    raise EngineMissingError(f"Effect recipe '{effect_id}' not found under {effects_root}")
