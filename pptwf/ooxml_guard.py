"""Blast-radius slide isolation and morph/3D OOXML mutation guards (Layer L2)."""

from __future__ import annotations

import os
import re
import tempfile
import zipfile
from pathlib import Path
from typing import Mapping, Sequence

try:
    from lxml import etree as ET
except ImportError:
    import xml.etree.ElementTree as ET  # type: ignore[no-redef]

from pptwf.ooxml_graft import _ordered_slide_parts

_NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
_SLIDE_PART_RE = re.compile(r"^ppt/slides/slide\d+\.xml$")


def _is_real_zip(pptx_path: Path) -> bool:
    return pptx_path.is_file() and zipfile.is_zipfile(pptx_path)


def _resolve_target_part(zf: zipfile.ZipFile, slide_index: int) -> str:
    return dict(_ordered_slide_parts(zf)).get(slide_index, f"ppt/slides/slide{slide_index}.xml")


def _write_zip_atomic(pptx_path: Path, entries: Sequence[tuple[zipfile.ZipInfo, bytes]]) -> None:
    fd, tmp_name = tempfile.mkstemp(dir=str(pptx_path.parent), prefix=".guard_", suffix=".pptx")
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        with zipfile.ZipFile(tmp_path, "w", compression=zipfile.ZIP_DEFLATED) as zout:
            for info, payload in entries:
                zout.writestr(info, payload)
        os.replace(tmp_path, pptx_path)
    except BaseException:
        if tmp_path.exists():
            tmp_path.unlink()
        raise


def snapshot_non_target_slides(pptx_path: Path, slide_index: int) -> dict[str, bytes]:
    """Capture raw ZIP bytes of all ppt/slides/slide*.xml parts except target slide."""
    if not _is_real_zip(pptx_path):
        return {}
    with zipfile.ZipFile(pptx_path, "r") as zf:
        target = _resolve_target_part(zf, slide_index)
        return {n: zf.read(n) for n in zf.namelist() if _SLIDE_PART_RE.match(n) and n != target}


def restore_non_target_slides(pptx_path: Path, snapshot: Mapping[str, bytes]) -> int:
    """Restore any non-target slide XML modified during a single-slide write."""
    if not snapshot or not _is_real_zip(pptx_path):
        return 0
    with zipfile.ZipFile(pptx_path, "r") as zin:
        entries: list[tuple[zipfile.ZipInfo, bytes]] = []
        restored = 0
        for info in zin.infolist():
            current = zin.read(info.filename)
            orig = snapshot.get(info.filename)
            if orig is not None and orig != current:
                entries.append((info, orig))
                restored += 1
            else:
                entries.append((info, current))
    if restored:
        _write_zip_atomic(pptx_path, entries)
    return restored


def snapshot_slide_cnvpr_names(pptx_path: Path, slide_index: int) -> dict[str, str]:
    """Record {cNvPr/@id: cNvPr/@name} for all shapes on target slide."""
    if not _is_real_zip(pptx_path):
        return {}
    with zipfile.ZipFile(pptx_path, "r") as zf:
        part = _resolve_target_part(zf, slide_index)
        if part not in zf.namelist():
            return {}
        root = ET.fromstring(zf.read(part))
    return {c.attrib["id"]: c.attrib.get("name", "") for c in root.iter(f"{{{_NS_P}}}cNvPr") if "id" in c.attrib}


def restore_implicit_morph_renames(pptx_path: Path, slide_index: int, original_names: Mapping[str, str]) -> int:
    """Revert implicit !! prefixes injected by OfficeCLI morph on non-!! shapes."""
    if not original_names or not _is_real_zip(pptx_path):
        return 0
    with zipfile.ZipFile(pptx_path, "r") as zin:
        part = _resolve_target_part(zin, slide_index)
        if part not in zin.namelist():
            return 0
        root = ET.fromstring(zin.read(part))
        reverted = _revert_cnvpr_nodes(root, original_names)
        if not reverted:
            return 0
        updated = ET.tostring(root, encoding="utf-8", xml_declaration=True)
        entries = [(i, updated if i.filename == part else zin.read(i.filename)) for i in zin.infolist()]
    _write_zip_atomic(pptx_path, entries)
    return reverted


def _revert_cnvpr_nodes(root: ET.Element, original_names: Mapping[str, str]) -> int:
    reverted = 0
    for cnv in root.iter(f"{{{_NS_P}}}cNvPr"):
        cid = cnv.attrib.get("id")
        if cid is None or cid not in original_names:
            continue
        orig, curr = original_names[cid], cnv.attrib.get("name", "")
        if not orig.startswith("!!") and curr.startswith("!!"):
            cnv.attrib["name"] = orig
            reverted += 1
    return reverted


def stamp_new_model3d_anchor(pptx_path: Path, slide_index: int, before_ids: frozenset[str], model_id: str) -> bool:
    """Stamp !!wf3d_<id> ONLY onto newly inserted cNvPr id(s), never old shapes."""
    if not _is_real_zip(pptx_path):
        return False
    anchor = model_id if model_id.startswith("!!wf3d_") else f"!!wf3d_{model_id}"
    with zipfile.ZipFile(pptx_path, "r") as zin:
        part = _resolve_target_part(zin, slide_index)
        if part not in zin.namelist():
            return False
        root = ET.fromstring(zin.read(part))
        new_nodes = [c for c in root.iter(f"{{{_NS_P}}}cNvPr") if (cid := c.attrib.get("id")) and cid not in before_ids]
        if not new_nodes:
            return False
        for cnv in new_nodes:
            cnv.attrib["name"] = anchor
        updated = ET.tostring(root, encoding="utf-8", xml_declaration=True)
        entries = [(i, updated if i.filename == part else zin.read(i.filename)) for i in zin.infolist()]
    _write_zip_atomic(pptx_path, entries)
    return True
