"""Zero-recompress atomic ZIP primitives & auto-transaction bridge (Layer L1)."""

from __future__ import annotations

import importlib
import os
import posixpath
import struct
import tempfile
import zipfile
import zlib
from contextlib import contextmanager
from pathlib import Path
from typing import Any, BinaryIO, Iterator, Mapping, Sequence

from pptwf.errors import InvalidPptxError

_LFH_SIG = 0x04034B50
_CD_SIG = 0x02014B50
_EOCD_SIG = 0x06054B50
_CHUNK_BYTES = 1024 * 1024
_PRECOMPRESSED_EXTS = frozenset({".png", ".jpg", ".jpeg", ".webp", ".gif", ".mp4", ".m4a", ".mp3", ".zip"})

_CdEntry = tuple[int, int, int, int, int, int, int, int, int, int, int, int, bytes]


def _dos_dt(dt: tuple[int, int, int, int, int, int]) -> tuple[int, int]:
    y, mo, d, h, mi, s = dt
    return ((h << 11) | (mi << 5) | (s // 2)), (((max(y, 1980) - 1980) << 9) | (mo << 5) | d)


def _copy_stream(fin: BinaryIO, fout: BinaryIO, remaining: int) -> None:
    while remaining > 0:
        chunk = fin.read(min(_CHUNK_BYTES, remaining))
        if not chunk:
            raise InvalidPptxError("Unexpected EOF while streaming ZIP entry")
        fout.write(chunk)
        remaining -= len(chunk)


def _write_raw_entry(fin: BinaryIO, fout: BinaryIO, info: zipfile.ZipInfo) -> _CdEntry:
    fin.seek(info.header_offset)
    lfh = fin.read(30)
    if len(lfh) != 30 or struct.unpack("<I", lfh[:4])[0] != _LFH_SIG:
        raise InvalidPptxError(f"Corrupt ZIP local header for {info.filename}")
    fn_len, ex_len = struct.unpack("<HH", lfh[26:30])
    raw_fname = fin.read(fn_len)
    if ex_len:
        fin.seek(ex_len, os.SEEK_CUR)
    offset = fout.tell()
    flags = info.flag_bits & ~0x08
    dtime, ddate = _dos_dt(info.date_time)
    fout.write(struct.pack(
        "<IHHHHHIIIHH",
        _LFH_SIG, info.extract_version, flags, info.compress_type,
        dtime, ddate, info.CRC, info.compress_size, info.file_size, len(raw_fname), 0,
    ))
    fout.write(raw_fname)
    _copy_stream(fin, fout, info.compress_size)
    return (
        info.create_version, info.extract_version, flags, info.compress_type,
        dtime, ddate, info.CRC, info.compress_size, info.file_size,
        info.internal_attr, info.external_attr, offset, raw_fname,
    )


def _write_payload_entry(fout: BinaryIO, name: str, payload: bytes, base_info: zipfile.ZipInfo | None = None) -> _CdEntry:
    raw_fname = name.encode("utf-8")
    flags = 0x800 if not name.isascii() else 0
    ext = posixpath.splitext(name)[1].lower()
    if ext in _PRECOMPRESSED_EXTS:
        method, comp = zipfile.ZIP_STORED, payload
    else:
        method = zipfile.ZIP_DEFLATED
        co = zlib.compressobj(zlib.Z_DEFAULT_COMPRESSION, zlib.DEFLATED, -15)
        comp = co.compress(payload) + co.flush()
    crc = zlib.crc32(payload) & 0xFFFFFFFF
    dtime, ddate = _dos_dt(base_info.date_time if base_info else (2026, 1, 1, 0, 0, 0))
    offset = fout.tell()
    fout.write(struct.pack(
        "<IHHHHHIIIHH",
        _LFH_SIG, 20, flags, method, dtime, ddate, crc, len(comp), len(payload), len(raw_fname), 0,
    ))
    fout.write(raw_fname)
    fout.write(comp)
    ext_attr = base_info.external_attr if base_info else 0
    return (20, 20, flags, method, dtime, ddate, crc, len(comp), len(payload), 0, ext_attr, offset, raw_fname)


def _write_central_dir(fout: BinaryIO, cd_entries: list[_CdEntry]) -> None:
    cd_offset = fout.tell()
    for cv, ev, fl, mt, dt, dd, crc, cs, fs, ia, ea, off, fn in cd_entries:
        fout.write(struct.pack(
            "<IHHHHHHIIIHHHHHII",
            _CD_SIG, cv, ev, fl, mt, dt, dd, crc, cs, fs, len(fn), 0, 0, 0, ia, ea, off,
        ))
        fout.write(fn)
    cd_size = fout.tell() - cd_offset
    count = len(cd_entries)
    fout.write(struct.pack("<IHHHHIIH", _EOCD_SIG, 0, 0, count, count, cd_size, cd_offset, 0))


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
        with open(tmp_path, "wb") as fout:
            cd = [_write_payload_entry(fout, name, payload) for name, payload in items]
            _write_central_dir(fout, cd)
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
        with open(tmp_path, "wb") as fout:
            cd = [_write_payload_entry(fout, info.filename, payload, info) for info, payload in entries]
            _write_central_dir(fout, cd)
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
    additions: Mapping[str, bytes] | None = None,
    prefix: str = ".pptwf_",
) -> Path:
    """Stream-copy untouched ZIP compressed bytes verbatim and replace only overridden parts."""
    with zipfile.ZipFile(source_zip, "r") as zin:
        infos = zin.infolist()
        existing = {info.filename for info in infos}
        missing = [p for p in part_overrides if p not in existing]
        if missing:
            raise InvalidPptxError(f"Slide parts not found in target deck: {missing}")
    dest_zip.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(dest_zip.parent), prefix=prefix, suffix=".pptx")
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        cd: list[_CdEntry] = []
        with open(source_zip, "rb") as fin, open(tmp_path, "wb") as fout:
            for info in infos:
                cd.append(
                    _write_payload_entry(fout, info.filename, part_overrides[info.filename], info)
                    if info.filename in part_overrides
                    else _write_raw_entry(fin, fout, info)
                )
            for name, payload in (additions or {}).items():
                cd.append(_write_payload_entry(fout, name, payload))
            _write_central_dir(fout, cd)
        os.replace(tmp_path, dest_zip)
    except BaseException:
        if tmp_path.exists():
            tmp_path.unlink()
        raise
    return dest_zip


@contextmanager
def auto_write_tx(
    target_pptx: Path,
    manifest: Any,
    reason: str,
    *,
    output_pptx: Path | str | None = None,
    copy_for_inplace_tool: bool = False,
) -> Iterator[Any]:
    """Join an active reentrant write tx or open one when sibling deck.manifest.json exists."""
    resolved = target_pptx.resolve()
    if output_pptx is not None and Path(output_pptx).resolve() != resolved:
        yield None
        return
    if not (resolved.parent / "deck.manifest.json").is_file():
        yield None
        return
    pipe = importlib.import_module("pptwf.pipeline")
    if manifest is not None and not pipe.has_active_transaction(resolved):
        yield None
        return
    with pipe.deck_write_transaction(resolved, reason=reason, copy_for_inplace_tool=copy_for_inplace_tool) as tx:
        yield tx
