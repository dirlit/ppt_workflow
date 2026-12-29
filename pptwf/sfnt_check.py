"""Pure-Python SFNT (TTF/TTC/OTF) magic detector and font inventory (Layer L1)."""

from __future__ import annotations

import struct
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable, Literal

FontFormat = Literal["truetype", "cff_otf", "ttc_truetype", "ttc_cff", "unknown"]

_TTF_TAGS = {b"\x00\x01\x00\x00", b"true", b"typ1"}
_CFF_TAG = b"OTTO"
_TTC_TAG = b"ttcf"
_FONT_SUFFIXES = {".ttf", ".ttc", ".otf"}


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


def inspect_font_file(path: Path) -> FontCheckResult:
    """Inspect a font file on disk for PowerPoint embedding compatibility."""
    if not path.is_file():
        return FontCheckResult(path=path, fmt="unknown", is_cff=False, embeddable_in_ppt=False)
    with path.open("rb") as handle:
        header = handle.read(4096)
    fmt = inspect_sfnt_bytes(header)
    is_cff = fmt in {"cff_otf", "ttc_cff"}
    embeddable = fmt in {"truetype", "ttc_truetype"}
    return FontCheckResult(path=path, fmt=fmt, is_cff=is_cff, embeddable_in_ppt=embeddable)


def scan_installed_fonts(font_dirs: Iterable[Path]) -> frozenset[str]:
    """Return normalized stems of installed font files in injected directories."""
    names: set[str] = set()
    for directory in font_dirs:
        if not directory.is_dir():
            continue
        for entry in directory.iterdir():
            if entry.is_file() and entry.suffix.lower() in _FONT_SUFFIXES:
                names.add(entry.stem.lower())
    return frozenset(names)
