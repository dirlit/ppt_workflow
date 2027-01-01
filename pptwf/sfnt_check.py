"""Pure-Python SFNT (TTF/TTC/OTF) magic detector and system font inventory (Layer L1)."""

from __future__ import annotations

import os
import re
import shutil
import struct
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable, Literal

FontFormat = Literal["truetype", "cff_otf", "ttc_truetype", "ttc_cff", "unknown"]

_TTF_TAGS = {b"\x00\x01\x00\x00", b"true", b"typ1"}
_CFF_TAG = b"OTTO"
_TTC_TAG = b"ttcf"
_FONT_SUFFIXES = {".ttf", ".ttc", ".otf"}
_REG_SUFFIX_RE = re.compile(r"\s*\((?:TrueType|OpenType|All res)\)\s*$", re.I)


@dataclass(frozen=True)
class FontCheckResult:
    """Result of inspecting a single font binary header."""

    path: Path
    fmt: FontFormat
    is_cff: bool
    embeddable_in_ppt: bool


def inspect_sfnt_bytes(data: bytes) -> FontFormat:
    """Inspect SFNT header bytes using struct to detect TrueType vs CFF OTF."""
    if len(data) < 4:
        return "unknown"
    tag = data[:4]
    if tag in _TTF_TAGS:
        return "truetype"
    if tag == _CFF_TAG:
        return "cff_otf"
    if tag == _TTC_TAG:
        return _inspect_ttc_header(data)
    return "unknown"


def _inspect_ttc_header(data: bytes) -> FontFormat:
    """Inspect a TrueType Collection (ttcf) header and its member tables."""
    if len(data) < 12:
        return "unknown"
    _, _, _, num_fonts = struct.unpack(">4sHHI", data[:12])
    if num_fonts == 0 or len(data) < 12 + num_fonts * 4:
        return "unknown"
    offsets = struct.unpack(f">{num_fonts}I", data[12 : 12 + num_fonts * 4])
    for offset in offsets:
        if offset + 4 <= len(data) and data[offset : offset + 4] == _CFF_TAG:
            return "ttc_cff"
    return "ttc_truetype"


def inspect_font_file(path: Path | str) -> FontCheckResult:
    """Inspect a font file on disk for PowerPoint embedding compatibility."""
    p = Path(path)
    if not p.is_file():
        return FontCheckResult(path=p, fmt="unknown", is_cff=False, embeddable_in_ppt=False)
    with p.open("rb") as handle:
        header = handle.read(4096)
    fmt = inspect_sfnt_bytes(header)
    is_cff = fmt in {"cff_otf", "ttc_cff"}
    embeddable = fmt in {"truetype", "ttc_truetype"}
    return FontCheckResult(path=p, fmt=fmt, is_cff=is_cff, embeddable_in_ppt=embeddable)


def normalize_font_key(name: str) -> str:
    """Normalize a font family or file stem for cross-platform matching."""
    return re.sub(r"[\s_\-]+", "", name.strip()).lower()


def _add_font_aliases(bucket: set[str], raw_name: str) -> None:
    cleaned = _REG_SUFFIX_RE.sub("", raw_name).strip()
    if not cleaned:
        return
    for part in cleaned.split("&"):
        piece = part.strip()
        if piece:
            bucket.add(piece.lower())
            bucket.add(normalize_font_key(piece))


def scan_installed_fonts(font_dirs: Iterable[Path]) -> frozenset[str]:
    """Return normalized stems of installed font files in injected directories."""
    names: set[str] = set()
    for directory in font_dirs:
        d = Path(directory)
        if not d.is_dir():
            continue
        for entry in d.rglob("*"):
            if entry.is_file() and entry.suffix.lower() in _FONT_SUFFIXES:
                _add_font_aliases(names, entry.stem)
    return frozenset(names)


def _read_winreg_hive(winreg_mod: object, hive: int, names: set[str]) -> None:
    subkey = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts"
    try:
        with winreg_mod.OpenKey(hive, subkey) as key:  # type: ignore[attr-defined]
            for idx in range(winreg_mod.QueryInfoKey(key)[1]):  # type: ignore[attr-defined]
                val_name, val_data, _ = winreg_mod.EnumValue(key, idx)  # type: ignore[attr-defined]
                _add_font_aliases(names, str(val_name))
                _add_font_aliases(names, Path(str(val_data)).stem)
    except OSError:
        return


def _windows_registry_fonts() -> set[str]:
    names: set[str] = set()
    try:
        import winreg
    except ImportError:
        return names
    for hive in (winreg.HKEY_LOCAL_MACHINE, winreg.HKEY_CURRENT_USER):
        _read_winreg_hive(winreg, hive, names)
    return names


def _posix_fclist_fonts() -> set[str]:
    fc = shutil.which("fc-list")
    if not fc:
        return set()
    try:
        proc = subprocess.run([fc, ":", "family"], capture_output=True, text=True, timeout=5, check=False)
    except OSError:
        return set()
    names: set[str] = set()
    for line in proc.stdout.splitlines():
        for family in line.split(","):
            _add_font_aliases(names, family)
    return names


def list_system_installed_fonts() -> frozenset[str]:
    """Enumerate installed fonts from Windows registry/Fonts or POSIX font dirs/fc-list."""
    if sys.platform == "win32":
        windir = Path(os.environ.get("WINDIR", r"C:\Windows"))
        local_app = Path(os.environ.get("LOCALAPPDATA", ""))
        dirs = [windir / "Fonts"]
        if str(local_app):
            dirs.append(local_app / "Microsoft" / "Windows" / "Fonts")
        return frozenset(set(scan_installed_fonts(dirs)) | _windows_registry_fonts())
    home = Path.home()
    posix_dirs = [
        Path("/usr/share/fonts"),
        Path("/usr/local/share/fonts"),
        home / ".local" / "share" / "fonts",
        home / ".fonts",
        Path("/System/Library/Fonts"),
        Path("/Library/Fonts"),
        home / "Library" / "Fonts",
    ]
    return frozenset(set(scan_installed_fonts(posix_dirs)) | _posix_fclist_fonts())


def is_font_installed(font_name: str, installed: frozenset[str]) -> bool:
    """Return True if font_name matches any installed font alias or normalized stem."""
    raw = font_name.strip().lower()
    return raw in installed or normalize_font_key(font_name) in installed
