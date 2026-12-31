"""DI path resolution and sidecar SHA-256 lock verification (Layer L1)."""

from __future__ import annotations

import hashlib
import json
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
        resolved_cli = resolved_cli or _resolve_lock_relpath(lock_data, local_app_data, "localRelativePath")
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


def resolve_from_env_mapping(repo_root: Path, env: Mapping[str, str]) -> EnginePaths:
    """Resolve EnginePaths from an explicit environment mapping (DI-friendly)."""
    raw_local = env.get("LOCALAPPDATA") or env.get("XDG_DATA_HOME") or ""
    local_dir = Path(raw_local) if raw_local.strip() else None
    return resolve_engine_paths(repo_root, local_app_data=local_dir)
