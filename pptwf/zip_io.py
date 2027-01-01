"""Shared atomic ZIP write/rewrite primitives for OOXML packages (Layer L1)."""

from __future__ import annotations

import os
import tempfile
import zipfile
from pathlib import Path
from typing import Mapping, Sequence

from pptwf.errors import InvalidPptxError


def write_zip_atomic(
    dest: Path,
    parts: Mapping[str, bytes],
    *,
    prefix: str = ".pptwf_",
    sort_keys: bool = False,
) -> Path:
    """Atomically write a complete ZIP archive from {part_name: bytes}."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(dest.parent), prefix=prefix, suffix=".pptx")
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        items = sorted(parts.items()) if sort_keys else parts.items()
        with zipfile.ZipFile(tmp_path, "w", compression=zipfile.ZIP_DEFLATED) as zout:
            for name, payload in items:
                zout.writestr(name, payload)
        os.replace(tmp_path, dest)
    except BaseException:
        if tmp_path.exists():
            tmp_path.unlink()
        raise
    return dest


def write_zip_info_entries_atomic(
    dest: Path,
    entries: Sequence[tuple[zipfile.ZipInfo, bytes]],
    *,
    prefix: str = ".pptwf_",
) -> Path:
    """Atomically write a ZIP preserving original ZipInfo metadata per entry."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(dest.parent), prefix=prefix, suffix=".pptx")
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        with zipfile.ZipFile(tmp_path, "w", compression=zipfile.ZIP_DEFLATED) as zout:
            for info, payload in entries:
                zout.writestr(info, payload)
        os.replace(tmp_path, dest)
    except BaseException:
        if tmp_path.exists():
            tmp_path.unlink()
        raise
    return dest


def rewrite_zip_entries_atomic(
    source_zip: Path,
    dest_zip: Path,
    part_overrides: Mapping[str, bytes],
    *,
    prefix: str = ".pptwf_",
) -> Path:
    """Copy untouched ZIP entries verbatim and atomically replace specified parts."""
    with zipfile.ZipFile(source_zip, "r") as zin:
        existing = set(zin.namelist())
        missing = [p for p in part_overrides if p not in existing]
        if missing:
            raise InvalidPptxError(f"Slide parts not found in target deck: {missing}")
        entries = [(info, part_overrides.get(info.filename, zin.read(info.filename))) for info in zin.infolist()]
    return write_zip_info_entries_atomic(dest_zip, entries, prefix=prefix)
