"""Cross-slide Morph text sync and shared/isolated media replacement (Layer L2)."""

from __future__ import annotations

import importlib
import posixpath
import re
import zipfile
from pathlib import Path
from typing import Any, Collection

import xml.etree.ElementTree as _STD_ET

try:
    from lxml import etree as ET
except ImportError:
    ET = _STD_ET  # type: ignore[assignment]

from pptwf.errors import InvalidPptxError, ManualLockError, PolicyViolationError
from pptwf.models import DeckManifest
from pptwf.ooxml_graft import detect_manual_locks
from pptwf.ooxml_inspect import (
    _is_shape_locked,
    _ordered_slide_parts,
    _slide_size_emu,
    iter_slide_shapes,
    list_media,
)
from pptwf.zip_io import auto_write_tx, rewrite_zip_entries_atomic

_NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
_NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
_NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_NS_REL = "http://schemas.openxmlformats.org/package/2006/relationships"
_NS_CT = "http://schemas.openxmlformats.org/package/2006/content-types"
_IMG_REL_TYPE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image"
_MEDIA_NUM_RE = re.compile(r"^ppt/media/image(\d+)\.[A-Za-z0-9]+$")
_RID_NUM_RE = re.compile(r"^rId(\d+)$")
_MIME_BY_EXT: dict[str, str] = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".bmp": "image/bmp",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".tif": "image/tiff",
    ".tiff": "image/tiff",
}


def _replace_cross_run_span(t_nodes: list[ET.Element], start: int, end: int, repl: str) -> None:
    """Replace [start, end) across concatenated <a:t> nodes, merging into first hit run."""
    pos = 0
    first_hit: ET.Element | None = None
    for node in t_nodes:
        txt = node.text or ""
        node_end = pos + len(txt)
        if node_end > start and pos < end:
            pre = txt[: max(0, start - pos)]
            post = txt[max(0, end - pos) :]
            if first_hit is None:
                node.text = pre + repl + post
                first_hit = node
            else:
                node.text = post
        pos = node_end


def _replace_in_paragraph(para: ET.Element, find_text: str, replace_text: str, match: str) -> bool:
    t_nodes = [t for r in para.findall(f"{{{_NS_A}}}r") for t in r.findall(f"{{{_NS_A}}}t")]
    if not t_nodes:
        return False
    if match == "exact":
        for node in t_nodes:
            if (node.text or "") == find_text:
                node.text = replace_text
                return True
        full = "".join(t.text or "" for t in t_nodes)
        if full == find_text:
            _replace_cross_run_span(t_nodes, 0, len(full), replace_text)
            return True
        return False
    changed = False
    for node in t_nodes:
        txt = node.text or ""
        if find_text in txt:
            node.text = txt.replace(find_text, replace_text)
            changed = True
    if changed:
        return True
    full = "".join(t.text or "" for t in t_nodes)
    idx = full.find(find_text)
    if idx < 0:
        return False
    _replace_cross_run_span(t_nodes, idx, idx + len(find_text), replace_text)
    return True


def _replace_in_shape(sp: ET.Element, find_text: str, replace_text: str, match: str) -> bool:
    tx = sp.find(f"./{{{_NS_P}}}txBody")
    if tx is None:
        return False
    hit = False
    for para in tx.findall(f"{{{_NS_A}}}p"):
        if _replace_in_paragraph(para, find_text, replace_text, match):
            hit = True
    return hit


def _assert_unlocked_slides(path: Path, manifest: DeckManifest | None, slide_indices: Collection[int]) -> None:
    if manifest is None or not slide_indices:
        return
    checked = detect_manual_locks(path, manifest)
    locked = {s.slide_index for s in checked.slides if s.motion_owner == "manual-locked"}
    blocked = sorted(idx for idx in set(slide_indices) if idx in locked)
    if blocked:
        raise ManualLockError(f"Slides {blocked} are manual-locked; batch write refused")


def _collect_text_replacements(
    path: Path, find_text: str, replace_text: str, slide_filter: set[int] | None, match: str
) -> tuple[list[dict[str, Any]], dict[str, bytes]]:
    hits: list[dict[str, Any]] = []
    overrides: dict[str, bytes] = {}
    with zipfile.ZipFile(path, "r") as zf:
        sw, sh = _slide_size_emu(zf)
        for idx, part in _ordered_slide_parts(zf):
            if slide_filter is not None and idx not in slide_filter:
                continue
            root = ET.fromstring(zf.read(part))
            part_hits = _scan_and_replace_slide(root, idx, sw, sh, find_text, replace_text, match)
            if part_hits:
                hits.extend(part_hits)
                overrides[part] = ET.tostring(root, encoding="utf-8", xml_declaration=True)
    return hits, overrides


def replace_text_across_slides(
    pptx_path: Path | str,
    find_text: str,
    replace_text: str,
    *,
    slides: Collection[int] | None = None,
    match: str = "exact",
    dry_run: bool = False,
    manifest: DeckManifest | None = None,
) -> list[dict[str, Any]]:
    """Sync text across slides (including <p:grpSp> & off-slide Morph copies) with fail-fast lock check."""
    path = Path(pptx_path)
    if not path.is_file():
        raise InvalidPptxError(f"PPTX not found: {path}")
    if not find_text:
        raise PolicyViolationError("find_text must be non-empty")
    if match not in {"exact", "substring"}:
        raise PolicyViolationError(f"Unsupported match mode: {match!r}")
    slide_filter = set(slides) if slides is not None else None
    if dry_run:
        eff_manifest = manifest
        sibling = path.resolve().parent / "deck.manifest.json"
        if eff_manifest is None and sibling.is_file():
            eff_manifest = importlib.import_module("pptwf.workspace").load_manifest(sibling)
        hits, _ = _collect_text_replacements(path, find_text, replace_text, slide_filter, match)
        _assert_unlocked_slides(path, eff_manifest, [int(h["slide"]) for h in hits])
        return hits
    with auto_write_tx(path, manifest, "replace-text") as tx:
        eff_manifest = tx.manifest if tx is not None else manifest
        hits, overrides = _collect_text_replacements(path, find_text, replace_text, slide_filter, match)
        _assert_unlocked_slides(path, eff_manifest, [int(h["slide"]) for h in hits])
        if overrides:
            rewrite_zip_entries_atomic(path, path, overrides, prefix=".rep_txt_")
        return hits


def _scan_and_replace_slide(
    root: ET.Element, idx: int, sw: int, sh: int, find_text: str, replace_text: str, match: str
) -> list[dict[str, Any]]:
    found: list[dict[str, Any]] = []
    for sp, meta in iter_slide_shapes(root, idx, sw, sh):
        if meta.get("kind") != "sp" or not _replace_in_shape(sp, find_text, replace_text, match):
            continue
        if meta["locked"]:
            raise ManualLockError(f"Locked shape {meta['name']!r} (id={meta['shape_id']}) on slide {idx} matched")
        found.append({
            "slide": idx,
            "shape_id": meta["shape_id"],
            "name": meta["name"],
            "group_path": meta["group_path"],
            "off_slide": meta["off_slide"],
        })
    return found


def _sync_content_types(ct_bytes: bytes, ext: str, mime: str, override_part: str | None = None) -> bytes:
    root = ET.fromstring(ct_bytes)
    ext_clean = ext.lstrip(".").lower()
    if override_part is not None:
        part_uri = f"/{override_part.lstrip('/')}"
        for ov in root.findall(f"{{{_NS_CT}}}Override"):
            if ov.attrib.get("PartName") == part_uri:
                ov.attrib["ContentType"] = mime
                return ET.tostring(root, encoding="utf-8", xml_declaration=True)
        ET.SubElement(root, f"{{{_NS_CT}}}Override", {"PartName": part_uri, "ContentType": mime})
        return ET.tostring(root, encoding="utf-8", xml_declaration=True)
    for df in root.findall(f"{{{_NS_CT}}}Default"):
        if df.attrib.get("Extension", "").lower() == ext_clean:
            return ct_bytes
    ET.SubElement(root, f"{{{_NS_CT}}}Default", {"Extension": ext_clean, "ContentType": mime})
    return ET.tostring(root, encoding="utf-8", xml_declaration=True)


def _replace_media_in_place(
    path: Path, new_bytes: bytes, new_ext: str, new_mime: str, media_part: str, manifest: DeckManifest | None
) -> dict[str, Any]:
    norm_part = media_part if media_part.startswith("ppt/media/") else f"ppt/media/{media_part.lstrip('/')}"
    inv = {item["media_part"]: item for item in list_media(path)}
    if norm_part not in inv:
        raise InvalidPptxError(f"Media part not found in deck: {norm_part}")
    item = inv[norm_part]
    affected = sorted({*item["bg_slides"], *(r["slide"] for r in item["pic_refs"])})
    _assert_unlocked_slides(path, manifest, affected)
    old_ext = posixpath.splitext(norm_part)[1].lower()
    with zipfile.ZipFile(path, "r") as zf:
        ct_raw = zf.read("[Content_Types].xml")
    override = norm_part if old_ext != new_ext else None
    ct_updated = _sync_content_types(ct_raw, new_ext, new_mime, override_part=override)
    rewrite_zip_entries_atomic(path, path, {norm_part: new_bytes, "[Content_Types].xml": ct_updated}, prefix=".rep_med_")
    return {"pptx": str(path), "mode": "in_place", "media_part": norm_part, "affected_slides": affected}


def _find_target_blip(root: ET.Element, slide_index: int, target: str) -> ET.Element:
    if target.strip().lower() == "bg":
        bg = root.find(f"./{{{_NS_P}}}cSld/{{{_NS_P}}}bg")
        blip = bg.find(f".//{{{_NS_A}}}blip") if bg is not None else None
        if blip is None:
            raise InvalidPptxError(f"Slide {slide_index} has no <p:bg> image blip")
        return blip
    key = str(target)
    for pic in root.iter(f"{{{_NS_P}}}pic"):
        cnv = pic.find(f"./{{{_NS_P}}}nvPicPr/{{{_NS_P}}}cNvPr")
        if cnv is None:
            continue
        if cnv.attrib.get("id", "") == key or cnv.attrib.get("name", "") == key:
            if _is_shape_locked(pic):
                raise ManualLockError(f"Picture {target!r} on slide {slide_index} is locked")
            blip = pic.find(f".//{{{_NS_A}}}blip")
            if blip is None:
                raise InvalidPptxError(f"Picture {target!r} on slide {slide_index} has no <a:blip>")
            return blip
    raise InvalidPptxError(f"Picture target {target!r} not found on slide {slide_index}")


def _next_media_and_rid(zf: zipfile.ZipFile, rels_root: ET.Element, new_ext: str) -> tuple[str, str]:
    max_m = max((int(m.group(1)) for n in zf.namelist() if (m := _MEDIA_NUM_RE.match(n))), default=0)
    max_r = max((int(m.group(1)) for r in rels_root if (m := _RID_NUM_RE.match(r.attrib.get("Id", "")))), default=0)
    return f"ppt/media/image{max_m + 1}{new_ext}", f"rId{max_r + 1}"


def _replace_media_isolated(
    path: Path, new_bytes: bytes, new_ext: str, new_mime: str, slide_index: int, target: str, manifest: DeckManifest | None
) -> dict[str, Any]:
    _assert_unlocked_slides(path, manifest, (slide_index,))
    with zipfile.ZipFile(path, "r") as zf:
        slide_part = dict(_ordered_slide_parts(zf)).get(slide_index)
        if slide_part is None:
            raise InvalidPptxError(f"Slide {slide_index} out of range")
        rels_part = f"ppt/slides/_rels/{posixpath.basename(slide_part)}.rels"
        s_root = ET.fromstring(zf.read(slide_part))
        r_root = ET.fromstring(zf.read(rels_part)) if rels_part in zf.namelist() else ET.Element(f"{{{_NS_REL}}}Relationships")
        blip = _find_target_blip(s_root, slide_index, target)
        new_media, new_rid = _next_media_and_rid(zf, r_root, new_ext)
        blip.attrib[f"{{{_NS_R}}}embed"] = new_rid
        ET.SubElement(r_root, f"{{{_NS_REL}}}Relationship", {"Id": new_rid, "Type": _IMG_REL_TYPE, "Target": f"../media/{posixpath.basename(new_media)}"})
        ct_updated = _sync_content_types(zf.read("[Content_Types].xml"), new_ext, new_mime)
        rels_exists = rels_part in zf.namelist()
    overrides = {slide_part: ET.tostring(s_root, encoding="utf-8", xml_declaration=True), "[Content_Types].xml": ct_updated}
    additions = {new_media: new_bytes}
    rels_xml = ET.tostring(r_root, encoding="utf-8", xml_declaration=True)
    (overrides if rels_exists else additions)[rels_part] = rels_xml
    rewrite_zip_entries_atomic(path, path, overrides, additions=additions, prefix=".rep_med_")
    return {"pptx": str(path), "mode": "isolated_clone", "media_part": new_media, "affected_slides": [slide_index]}


def replace_media(
    pptx_path: Path | str,
    new_image_path: Path | str,
    *,
    media_part: str | None = None,
    slide_index: int | None = None,
    target: str | None = None,
    manifest: DeckManifest | None = None,
) -> dict[str, Any]:
    """Replace shared media in-place or clone an isolated media part for a single slide bg/pic."""
    path, img = Path(pptx_path), Path(new_image_path)
    if not path.is_file():
        raise InvalidPptxError(f"PPTX not found: {path}")
    if not img.is_file():
        raise InvalidPptxError(f"Image file not found: {img}")
    new_ext = img.suffix.lower()
    if new_ext not in _MIME_BY_EXT:
        raise PolicyViolationError(f"Unsupported image extension: {new_ext!r}")
    new_bytes, new_mime = img.read_bytes(), _MIME_BY_EXT[new_ext]
    if media_part is None and (slide_index is None or not target):
        raise PolicyViolationError("replace_media requires media_part or (slide_index + target)")
    with auto_write_tx(path, manifest, "replace-media") as tx:
        eff_manifest = tx.manifest if tx is not None else manifest
        if media_part is not None:
            return _replace_media_in_place(path, new_bytes, new_ext, new_mime, media_part, eff_manifest)
        assert slide_index is not None and target is not None
        return _replace_media_isolated(path, new_bytes, new_ext, new_mime, slide_index, target, eff_manifest)
