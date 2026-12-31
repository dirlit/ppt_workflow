"""Slide SHA-256 fingerprinting, manual-lock detection, and RAW ZIP graft (Layer L2)."""

from __future__ import annotations

import hashlib
import os
import re
import tempfile
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Mapping

import xml.etree.ElementTree as _STD_ET

try:
    from lxml import etree as ET
except ImportError:
    ET = _STD_ET  # type: ignore[assignment]

from pptwf.errors import InvalidPptxError, ManualLockError
from pptwf.models import DeckManifest, SlideEntry

_NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
_NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_NS_REL = "http://schemas.openxmlformats.org/package/2006/relationships"
_SLIDE_PART_RE = re.compile(r"^ppt/slides/slide(\d+)\.xml$")


def _ordered_slide_parts(zf: zipfile.ZipFile) -> list[tuple[int, str]]:
    """Return (1-based presentation index, zip part path) in sldIdLst order."""
    names = set(zf.namelist())
    if "ppt/presentation.xml" in names and "ppt/_rels/presentation.xml.rels" in names:
        pres = ET.fromstring(zf.read("ppt/presentation.xml"))
        sld_ids = pres.findall(f".//{{{_NS_P}}}sldId")
        if sld_ids:
            rels = ET.fromstring(zf.read("ppt/_rels/presentation.xml.rels"))
            rid_to_part = {
                r.attrib["Id"]: (t if (t := r.attrib.get("Target", "").lstrip("/")).startswith("ppt/") else f"ppt/{t}")
                for r in rels.findall(f"{{{_NS_REL}}}Relationship")
                if "Id" in r.attrib
            }
            ordered = [
                (pos, part)
                for pos, el in enumerate(sld_ids, start=1)
                if (part := rid_to_part.get(el.attrib.get(f"{{{_NS_R}}}id", ""))) in names
            ]
            if ordered:
                return ordered
    return sorted(
        (int(m.group(1)), name)
        for name in names
        if (m := _SLIDE_PART_RE.match(name)) is not None
    )


@dataclass(frozen=True)
class SlideFingerprint:
    """Cryptographic hashes of a slide's full XML and its <p:timing> subtree."""

    slide_index: int
    slide_part: str
    xml_sha256: str
    timing_sha256: str


_XML_SPACE_ATTR = "{http://www.w3.org/XML/1998/namespace}space"
_MC_IGNORABLE_ATTR = "{http://schemas.openxmlformats.org/markup-compatibility/2006}Ignorable"
_TEXT_PRESERVE_TAGS = frozenset({
    "{http://schemas.openxmlformats.org/drawingml/2006/main}t",
    "{http://schemas.openxmlformats.org/drawingml/2006/main}fld",
})


def _sha256_bytes(payload: bytes) -> str:
    return hashlib.sha256(payload).hexdigest()


def _hash_semantic_tree(elem: ET.Element) -> bytes:
    """Compute Clark-expanded-name semantic tree digest invariant to xmlns/formatting."""
    digest = hashlib.sha256()
    digest.update(f"E:{elem.tag}\0".encode("utf-8"))
    for attr_name, attr_val in sorted(elem.attrib.items()):
        if attr_name == _MC_IGNORABLE_ATTR:
            continue
        digest.update(f"A:{attr_name}={attr_val}\0".encode("utf-8"))
    preserve = elem.attrib.get(_XML_SPACE_ATTR) == "preserve" or elem.tag in _TEXT_PRESERVE_TAGS
    raw_text = elem.text or ""
    text_val = raw_text if preserve else (raw_text.strip() if raw_text.strip() else "")
    digest.update(f"T:{len(text_val)}:{text_val}\0".encode("utf-8"))
    for child in elem:
        if not isinstance(child.tag, str):
            continue
        digest.update(b"C:")
        digest.update(_hash_semantic_tree(child))
        tail = child.tail or ""
        tail_val = tail if preserve else (tail.strip() if tail.strip() else "")
        if tail_val:
            digest.update(f"L:{len(tail_val)}:{tail_val}\0".encode("utf-8"))
    return digest.digest()


def _serialize_semantic_digest(elem: ET.Element) -> bytes:
    return b"semantic-tree-sha256:" + _hash_semantic_tree(elem).hex().encode("ascii")


def canonicalize_slide_xml(xml_bytes: bytes) -> bytes:
    """Return Clark-expanded semantic digest bytes preserving <a:t>/<a:fld> verbatim."""
    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError as exc:
        raise InvalidPptxError(f"Invalid slide XML: {exc}") from exc
    return _serialize_semantic_digest(root)


def extract_timing_bytes(slide_xml: bytes) -> bytes:
    """Extract canonical semantic digest bytes of <p:timing> subtree, or empty bytes."""
    try:
        root = ET.fromstring(slide_xml)
    except ET.ParseError as exc:
        raise InvalidPptxError(f"Invalid slide XML: {exc}") from exc
    timing = root.find(f"{{{_NS_P}}}timing")
    if timing is None:
        return b""
    return _serialize_semantic_digest(timing)


def fingerprint_pptx(pptx_path: Path) -> tuple[SlideFingerprint, ...]:
    """Compute per-slide semantically canonical XML and <p:timing> SHA-256 fingerprints."""
    if not pptx_path.is_file():
        raise InvalidPptxError(f"PPTX not found: {pptx_path}")
    results: list[SlideFingerprint] = []
    try:
        with zipfile.ZipFile(pptx_path, "r") as zf:
            for idx, part in _ordered_slide_parts(zf):
                raw = zf.read(part)
                results.append(
                    SlideFingerprint(
                        slide_index=idx,
                        slide_part=part,
                        xml_sha256=_sha256_bytes(canonicalize_slide_xml(raw)),
                        timing_sha256=_sha256_bytes(extract_timing_bytes(raw)),
                    )
                )
    except zipfile.BadZipFile as exc:
        raise InvalidPptxError(f"Corrupt PPTX archive: {pptx_path}") from exc
    return tuple(results)


def detect_manual_locks(
    pptx_path: Path,
    manifest: DeckManifest,
) -> DeckManifest:
    """Promote any slide whose XML or timing hash drifted from manifest to manual-locked."""
    live = {fp.slide_index: fp for fp in fingerprint_pptx(pptx_path)}
    updated: list[SlideEntry] = []
    for entry in manifest.slides:
        fp = live.get(entry.slide_index)
        if fp is None:
            updated.append(entry)
            continue
        drifted = (
            fp.xml_sha256 != entry.xml_sha256
            or fp.timing_sha256 != entry.timing_sha256
        )
        owner = "manual-locked" if drifted else entry.motion_owner
        updated.append(
            SlideEntry(
                slide_index=entry.slide_index,
                slide_part=fp.slide_part,
                motion_owner=owner,
                xml_sha256=fp.xml_sha256,
                timing_sha256=fp.timing_sha256,
                layout_mode=entry.layout_mode,
                notes=entry.notes,
            )
        )
    return DeckManifest(
        schema_version=manifest.schema_version,
        stream=manifest.stream,
        deck_id=manifest.deck_id,
        slides=tuple(updated),
    )


def graft_slides_raw_zip(
    target_pptx: Path,
    replacements: Mapping[int, bytes],
    *,
    manifest: DeckManifest | None = None,
    output_pptx: Path | None = None,
) -> Path:
    """Replace only requested slide XML payloads while copying all other ZIP entries verbatim."""
    if not target_pptx.is_file():
        raise InvalidPptxError(f"Target PPTX not found: {target_pptx}")
    if manifest is not None:
        _assert_not_manual_locked(target_pptx, manifest, replacements.keys())

    with zipfile.ZipFile(target_pptx, "r") as zf:
        idx_to_part = dict(_ordered_slide_parts(zf))
    part_map = {idx_to_part.get(idx, f"ppt/slides/slide{idx}.xml"): xml for idx, xml in replacements.items()}
    dest = output_pptx or target_pptx
    dest.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(dest.parent), prefix=".graft_", suffix=".pptx")
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        _rewrite_zip_preserving_raw(target_pptx, tmp_path, part_map)
        os.replace(tmp_path, dest)
    except BaseException:
        if tmp_path.exists():
            tmp_path.unlink()
        raise
    return dest


def _assert_not_manual_locked(
    pptx_path: Path,
    manifest: DeckManifest,
    target_indices: object,
) -> None:
    checked = detect_manual_locks(pptx_path, manifest)
    locked = {s.slide_index for s in checked.slides if s.motion_owner == "manual-locked"}
    for idx in target_indices:  # type: ignore[attr-defined]
        if idx in locked:
            raise ManualLockError(
                f"Slide {idx} is manual-locked; AI overwrite refused to protect user edits"
            )


def _rewrite_zip_preserving_raw(
    source_zip: Path,
    dest_zip: Path,
    part_overrides: Mapping[str, bytes],
) -> None:
    """Copy untouched ZIP entries verbatim and write replaced entries cleanly."""
    with zipfile.ZipFile(source_zip, "r") as zin:
        existing = set(zin.namelist())
        missing = [p for p in part_overrides if p not in existing]
        if missing:
            raise InvalidPptxError(f"Slide parts not found in target deck: {missing}")
        with zipfile.ZipFile(dest_zip, "w", compression=zipfile.ZIP_DEFLATED) as zout:
            for info in zin.infolist():
                payload = part_overrides.get(info.filename, zin.read(info.filename))
                zout.writestr(info, payload)


_NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
_LOCK_ATTRS = frozenset(
    {"noMove", "noChangeShapeType", "noSelect", "noTextEdit", "noResize", "noRot", "noEditPoints", "noGrp", "noUngrp"}
)


def _is_shape_locked(sp: ET.Element) -> bool:
    """Return True if shape has native <a:spLocks> or @lock marker in name/descr."""
    cnv = sp.find(f".//{{{_NS_P}}}cNvPr")
    if cnv is not None:
        marker = f"{cnv.attrib.get('name', '')} {cnv.attrib.get('descr', '')}".lower()
        if "@lock" in marker:
            return True
    locks = sp.find(f".//{{{_NS_A}}}spLocks")
    if locks is None:
        return False
    return any(
        locks.attrib.get(attr, "").lower() in {"1", "true"}
        for attr in _LOCK_ATTRS
    )


def _find_target_shape(root: ET.Element, shape_id_or_name: str | int) -> ET.Element:
    key = str(shape_id_or_name)
    for sp in root.iter(f"{{{_NS_P}}}sp"):
        cnv = sp.find(f"./{{{_NS_P}}}nvSpPr/{{{_NS_P}}}cNvPr")
        if cnv is not None and (cnv.attrib.get("id") == key or cnv.attrib.get("name") == key):
            return sp
    raise InvalidPptxError(f"Shape {shape_id_or_name!r} not found on slide")


def patch_slide_text_inplace(
    target_pptx: Path,
    slide_index: int,
    shape_id_or_name: str | int,
    new_text: str,
    *,
    manifest: DeckManifest | None = None,
    output_pptx: Path | None = None,
) -> Path:
    """In-place replace <a:t> text while preserving cNvPr/@id, <a:rPr>, and <a:spLocks>."""
    if not target_pptx.is_file():
        raise InvalidPptxError(f"Target PPTX not found: {target_pptx}")
    if manifest is not None:
        _assert_not_manual_locked(target_pptx, manifest, (slide_index,))
    with zipfile.ZipFile(target_pptx, "r") as zf:
        idx_to_part = dict(_ordered_slide_parts(zf))
        part = idx_to_part.get(slide_index)
        if part is None:
            raise InvalidPptxError(f"Slide {slide_index} out of range")
        root = ET.fromstring(zf.read(part))
    sp = _find_target_shape(root, shape_id_or_name)
    if _is_shape_locked(sp):
        raise ManualLockError(f"Shape {shape_id_or_name!r} on slide {slide_index} is locked via <a:spLocks>/@lock")
    text_nodes = list(sp.iter(f"{{{_NS_A}}}t"))
    if not text_nodes:
        raise InvalidPptxError(f"Shape {shape_id_or_name!r} has no <a:t> text runs")
    text_nodes[0].text = new_text
    for extra in text_nodes[1:]:
        extra.text = ""
    updated = ET.tostring(root, encoding="utf-8", xml_declaration=True)
    return graft_slides_raw_zip(target_pptx, {slide_index: updated}, manifest=manifest, output_pptx=output_pptx)
