"""Slide SHA-256 fingerprinting, manual-lock detection, and RAW ZIP graft (Layer L2)."""

from __future__ import annotations

import copy
import hashlib
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Mapping

import xml.etree.ElementTree as _STD_ET

try:
    from lxml import etree as ET
except ImportError:
    ET = _STD_ET  # type: ignore[assignment]

from pptwf.errors import InvalidPptxError, ManualLockError, PolicyViolationError
from pptwf.models import DeckManifest, SlideEntry
from pptwf.ooxml_inspect import (
    _extract_shape_text,
    _is_shape_locked,
    _ordered_slide_parts,
    list_slide_shapes,
)
from pptwf.zip_io import auto_write_tx, rewrite_zip_entries_atomic

__all__ = [
    "SlideFingerprint",
    "canonicalize_slide_xml",
    "detect_manual_locks",
    "extract_timing_bytes",
    "fingerprint_pptx",
    "graft_slides_raw_zip",
    "list_slide_shapes",
    "patch_slide_text_inplace",
]

_NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
_NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
_XML_SPACE_ATTR = "{http://www.w3.org/XML/1998/namespace}space"
_MC_IGNORABLE_ATTR = "{http://schemas.openxmlformats.org/markup-compatibility/2006}Ignorable"
_TEXT_PRESERVE_TAGS = frozenset({f"{{{_NS_A}}}t", f"{{{_NS_A}}}fld"})


@dataclass(frozen=True)
class SlideFingerprint:
    """Cryptographic hashes of a slide's full XML and its <p:timing> subtree."""

    slide_index: int
    slide_part: str
    xml_sha256: str
    timing_sha256: str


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
    return b"" if timing is None else _serialize_semantic_digest(timing)


def fingerprint_pptx(pptx_path: Path | str) -> tuple[SlideFingerprint, ...]:
    """Compute per-slide semantically canonical XML and <p:timing> SHA-256 fingerprints."""
    path = Path(pptx_path)
    if not path.is_file():
        raise InvalidPptxError(f"PPTX not found: {path}")
    results: list[SlideFingerprint] = []
    try:
        with zipfile.ZipFile(path, "r") as zf:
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
        raise InvalidPptxError(f"Corrupt PPTX archive: {path}") from exc
    return tuple(results)


def detect_manual_locks(pptx_path: Path | str, manifest: DeckManifest) -> DeckManifest:
    """Promote any slide whose XML or timing hash drifted from manifest to manual-locked."""
    path = Path(pptx_path)
    st = path.stat() if path.is_file() else None
    vstat = (str(path.resolve()), st.st_ino, st.st_mtime_ns, st.st_size) if st is not None else None
    if vstat is not None and manifest.verified_stat == vstat:
        return manifest
    live = {fp.slide_index: fp for fp in fingerprint_pptx(path)}
    updated: list[SlideEntry] = []
    for entry in manifest.slides:
        fp = live.get(entry.slide_index)
        if fp is None:
            updated.append(entry)
            continue
        drifted = fp.xml_sha256 != entry.xml_sha256 or fp.timing_sha256 != entry.timing_sha256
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
    return DeckManifest(manifest.schema_version, manifest.stream, manifest.deck_id, tuple(updated), verified_stat=vstat)


def graft_slides_raw_zip(
    target_pptx: Path | str,
    replacements: Mapping[int, bytes],
    *,
    manifest: DeckManifest | None = None,
    output_pptx: Path | str | None = None,
    allow_effect_transplant: bool = False,
) -> Path:
    """Replace only requested slide XML payloads while copying all other ZIP entries verbatim."""
    target = Path(target_pptx)
    if not target.is_file():
        raise InvalidPptxError(f"Target PPTX not found: {target}")
    if manifest is not None:
        _assert_not_manual_locked(target, manifest, replacements.keys(), block_effect_transplant=not allow_effect_transplant)
    with zipfile.ZipFile(target, "r") as zf:
        idx_to_part = dict(_ordered_slide_parts(zf))
    part_map = {idx_to_part.get(idx, f"ppt/slides/slide{idx}.xml"): xml for idx, xml in replacements.items()}
    dest = Path(output_pptx) if output_pptx is not None else target
    return rewrite_zip_entries_atomic(target, dest, part_map, prefix=".graft_")


def _assert_not_manual_locked(
    pptx_path: Path, manifest: DeckManifest, target_indices: object, *, block_effect_transplant: bool = False
) -> None:
    checked = detect_manual_locks(pptx_path, manifest)
    owners = {s.slide_index: s.motion_owner for s in checked.slides}
    for idx in target_indices:  # type: ignore[attr-defined]
        owner = owners.get(idx)
        if owner == "manual-locked":
            raise ManualLockError(f"Slide {idx} is manual-locked; AI overwrite refused to protect user edits")
        if block_effect_transplant and owner == "effect-transplant":
            raise PolicyViolationError(
                f"Slide {idx} is owned by effect-transplant; run 'pptwf unlock --slides {idx}' before whole-slide graft"
            )


def _find_target_shape(root: ET.Element, shape_id_or_name: str | int) -> ET.Element:
    key = str(shape_id_or_name)
    candidates: list[tuple[str, str, str]] = []
    for sp in root.iter(f"{{{_NS_P}}}sp"):
        cnv = sp.find(f"./{{{_NS_P}}}nvSpPr/{{{_NS_P}}}cNvPr")
        if cnv is None:
            continue
        sid, name = cnv.attrib.get("id", ""), cnv.attrib.get("name", "")
        if sid == key or name == key:
            return sp
        candidates.append((sid, name, _extract_shape_text(sp)[:30]))
    raise InvalidPptxError(f"Shape {shape_id_or_name!r} not found on slide; candidates={candidates}")


def _set_paragraph_text(p: ET.Element, line: str) -> None:
    runs = p.findall(f"{{{_NS_A}}}r")
    if runs:
        t_el = runs[0].find(f"{{{_NS_A}}}t")
        if t_el is None:
            t_el = ET.SubElement(runs[0], f"{{{_NS_A}}}t")
        t_el.text = line
        for extra in runs[1:]:
            for t in extra.findall(f"{{{_NS_A}}}t"):
                t.text = ""
        return
    new_run = ET.Element(f"{{{_NS_A}}}r")
    end_rpr = p.find(f"{{{_NS_A}}}endParaRPr")
    if end_rpr is not None:
        rpr = ET.SubElement(new_run, f"{{{_NS_A}}}rPr", dict(end_rpr.attrib))
        for child in end_rpr:
            rpr.append(copy.deepcopy(child))
    ET.SubElement(new_run, f"{{{_NS_A}}}t").text = line
    insert_idx = list(p).index(end_rpr) if end_rpr is not None else len(p)
    p.insert(insert_idx, new_run)


def _patch_shape_paragraphs(sp: ET.Element, new_text: str, label: str | int) -> None:
    tx = sp.find(f"./{{{_NS_P}}}txBody")
    paras = list(tx.findall(f"{{{_NS_A}}}p")) if tx is not None else []
    if tx is None or not paras or not list(sp.iter(f"{{{_NS_A}}}t")):
        raise InvalidPptxError(f"Shape {label!r} has no <a:t> text runs")
    lines = new_text.split("\n")
    while len(paras) < len(lines):
        clone = copy.deepcopy(paras[-1])
        tx.append(clone)
        paras.append(clone)
    while len(paras) > len(lines):
        tx.remove(paras.pop())
    for p, line in zip(paras, lines):
        _set_paragraph_text(p, line)


def patch_slide_text_inplace(
    target_pptx: Path | str,
    slide_index: int,
    shape_id_or_name: str | int,
    new_text: str,
    *,
    manifest: DeckManifest | None = None,
    output_pptx: Path | str | None = None,
) -> Path:
    """Paragraph-aware in-place text update preserving cNvPr/@id, <a:pPr>, <a:rPr>, and <a:spLocks>."""
    target = Path(target_pptx)
    if not target.is_file():
        raise InvalidPptxError(f"Target PPTX not found: {target}")
    with auto_write_tx(target, manifest, "patch-text", output_pptx=output_pptx) as tx:
        eff_manifest = tx.manifest if tx is not None else manifest
        if eff_manifest is not None:
            _assert_not_manual_locked(target, eff_manifest, (slide_index,))
        with zipfile.ZipFile(target, "r") as zf:
            part = dict(_ordered_slide_parts(zf)).get(slide_index)
            if part is None:
                raise InvalidPptxError(f"Slide {slide_index} out of range")
            root = ET.fromstring(zf.read(part))
        sp = _find_target_shape(root, shape_id_or_name)
        if _is_shape_locked(sp):
            raise ManualLockError(f"Shape {shape_id_or_name!r} on slide {slide_index} is locked via <a:spLocks>/@lock")
        _patch_shape_paragraphs(sp, new_text, shape_id_or_name)
        updated = ET.tostring(root, encoding="utf-8", xml_declaration=True)
        return graft_slides_raw_zip(
            target, {slide_index: updated}, manifest=eff_manifest, output_pptx=output_pptx, allow_effect_transplant=True
        )
