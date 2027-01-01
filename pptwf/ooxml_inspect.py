"""Zero-unpack OOXML slide shape/group affine inspection and media inventory (Layer L2)."""

from __future__ import annotations

import posixpath
import re
import zipfile
from pathlib import Path
from typing import Any

import xml.etree.ElementTree as _STD_ET

try:
    from lxml import etree as ET
except ImportError:
    ET = _STD_ET  # type: ignore[assignment]

from pptwf.errors import InvalidPptxError

_NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
_NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
_NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_NS_REL = "http://schemas.openxmlformats.org/package/2006/relationships"
_SLIDE_PART_RE = re.compile(r"^ppt/slides/slide(\d+)\.xml$")
_DEFAULT_SLIDE_EMU = (12192000, 6858000)
_LOCK_ATTRS = frozenset(
    {"noMove", "noChangeShapeType", "noSelect", "noTextEdit", "noResize", "noRot", "noEditPoints", "noGrp", "noUngrp"}
)

AffineBox = tuple[float, float, float, float]
GroupTransform = tuple[float, float, float, float, float, float]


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


def _slide_size_emu(zf: zipfile.ZipFile) -> tuple[int, int]:
    if "ppt/presentation.xml" not in zf.namelist():
        return _DEFAULT_SLIDE_EMU
    pres = ET.fromstring(zf.read("ppt/presentation.xml"))
    sld_sz = pres.find(f".//{{{_NS_P}}}sldSz")
    if sld_sz is None:
        return _DEFAULT_SLIDE_EMU
    return int(sld_sz.attrib.get("cx", _DEFAULT_SLIDE_EMU[0])), int(sld_sz.attrib.get("cy", _DEFAULT_SLIDE_EMU[1]))


def _is_shape_locked(sp: ET.Element) -> bool:
    """Return True if shape has native <a:spLocks>/<a:picLocks> or @lock marker in name/descr."""
    cnv = sp.find(f".//{{{_NS_P}}}cNvPr")
    if cnv is not None and "@lock" in f"{cnv.attrib.get('name', '')} {cnv.attrib.get('descr', '')}".lower():
        return True
    locks = sp.find(f".//{{{_NS_A}}}spLocks")
    if locks is None:
        locks = sp.find(f".//{{{_NS_A}}}picLocks")
    if locks is None:
        return False
    return any(locks.attrib.get(attr, "").lower() in {"1", "true"} for attr in _LOCK_ATTRS)


def _extract_shape_text(sp: ET.Element) -> str:
    tx = sp.find(f"./{{{_NS_P}}}txBody")
    if tx is None:
        return ""
    return "\n".join("".join(t.text or "" for t in p.iter(f"{{{_NS_A}}}t")) for p in tx.findall(f"{{{_NS_A}}}p"))


def _read_xfrm_box(xfrm: ET.Element | None) -> AffineBox | None:
    if xfrm is None:
        return None
    off = xfrm.find(f"{{{_NS_A}}}off")
    ext = xfrm.find(f"{{{_NS_A}}}ext")
    if off is None or ext is None:
        return None
    return (
        float(off.attrib.get("x", 0)),
        float(off.attrib.get("y", 0)),
        float(ext.attrib.get("cx", 0)),
        float(ext.attrib.get("cy", 0)),
    )


def _read_xfrm_rot(xfrm: ET.Element | None) -> float:
    if xfrm is None:
        return 0.0
    raw = xfrm.attrib.get("rot")
    if not raw:
        return 0.0
    try:
        return float(raw)
    except ValueError:
        return 0.0


def _read_group_transform(grp: ET.Element) -> GroupTransform | None:
    xfrm = grp.find(f"./{{{_NS_P}}}grpSpPr/{{{_NS_A}}}xfrm")
    box = _read_xfrm_box(xfrm)
    if xfrm is None or box is None:
        return None
    ch_off = xfrm.find(f"{{{_NS_A}}}chOff")
    ch_ext = xfrm.find(f"{{{_NS_A}}}chExt")
    chx = float(ch_off.attrib.get("x", 0)) if ch_off is not None else 0.0
    chy = float(ch_off.attrib.get("y", 0)) if ch_off is not None else 0.0
    chcx = float(ch_ext.attrib.get("cx", 0)) if ch_ext is not None else 0.0
    chcy = float(ch_ext.attrib.get("cy", 0)) if ch_ext is not None else 0.0
    sx = box[2] / chcx if chcx > 0 else 1.0
    sy = box[3] / chcy if chcy > 0 else 1.0
    return (box[0], box[1], chx, chy, sx, sy)


def _apply_group_stack(local_box: AffineBox | None, stack: list[GroupTransform]) -> list[int] | None:
    if local_box is None:
        return None
    x, y, cx, cy = local_box
    for gx, gy, chx, chy, sx, sy in reversed(stack):
        x = gx + (x - chx) * sx
        y = gy + (y - chy) * sy
        cx *= sx
        cy *= sy
    return [round(x), round(y), round(cx), round(cy)]


def _is_off_slide(abs_box: list[int] | None, sw: int, sh: int) -> bool:
    if abs_box is None:
        return False
    x, y, cx, cy = abs_box
    return (x + cx <= 0) or (y + cy <= 0) or (x >= sw) or (y >= sh)


def _build_shape_meta(
    child: ET.Element,
    kind: str,
    idx: int,
    sw: int,
    sh: int,
    group_path: list[str],
    xstack: list[GroupTransform],
    parent_rot: float,
    rels: dict[str, str],
) -> dict[str, Any] | None:
    nv_tag = "nvSpPr" if kind == "sp" else "nvPicPr"
    cnv = child.find(f"./{{{_NS_P}}}{nv_tag}/{{{_NS_P}}}cNvPr")
    if cnv is None:
        return None
    sid, name = cnv.attrib.get("id", ""), cnv.attrib.get("name", "")
    xfrm = child.find(f"./{{{_NS_P}}}spPr/{{{_NS_A}}}xfrm")
    box = _apply_group_stack(_read_xfrm_box(xfrm), xstack)
    media_part: str | None = None
    if kind == "pic":
        blip = child.find(f".//{{{_NS_A}}}blip")
        rid = blip.attrib.get(f"{{{_NS_R}}}embed", "") if blip is not None else ""
        media_part = rels.get(rid) if rid else None
    return {
        "slide": idx,
        "kind": kind,
        "id": sid,
        "shape_id": sid,
        "name": name,
        "group_path": list(group_path),
        "locked": _is_shape_locked(child),
        "abs_box_emu": box,
        "rot_deg": round((parent_rot + _read_xfrm_rot(xfrm)) / 60000.0, 2),
        "off_slide": _is_off_slide(box, sw, sh),
        "media_part": media_part,
        "text": _extract_shape_text(child) if kind == "sp" else "",
    }


def _walk_sp_tree(
    container: ET.Element,
    idx: int,
    sw: int,
    sh: int,
    group_path: list[str],
    xstack: list[GroupTransform],
    parent_rot: float,
    rels: dict[str, str],
    out: list[tuple[ET.Element, dict[str, Any]]],
) -> None:
    for child in container:
        if child.tag in (f"{{{_NS_P}}}sp", f"{{{_NS_P}}}pic"):
            kind = "sp" if child.tag == f"{{{_NS_P}}}sp" else "pic"
            meta = _build_shape_meta(child, kind, idx, sw, sh, group_path, xstack, parent_rot, rels)
            if meta is not None:
                out.append((child, meta))
        elif child.tag == f"{{{_NS_P}}}grpSp":
            cnv = child.find(f"./{{{_NS_P}}}nvGrpSpPr/{{{_NS_P}}}cNvPr")
            gname = cnv.attrib.get("name", "") if cnv is not None else ""
            gt = _read_group_transform(child)
            grp_rot = _read_xfrm_rot(child.find(f"./{{{_NS_P}}}grpSpPr/{{{_NS_A}}}xfrm"))
            next_stack = [*xstack, gt] if gt is not None else xstack
            _walk_sp_tree(child, idx, sw, sh, [*group_path, gname], next_stack, parent_rot + grp_rot, rels, out)


def iter_slide_shapes(
    root: ET.Element, idx: int, sw: int, sh: int, *, rels: dict[str, str] | None = None
) -> list[tuple[ET.Element, dict[str, Any]]]:
    """Return [(el, meta)] for <p:sp> and <p:pic> recursively across <p:spTree> and nested <p:grpSp>."""
    sp_tree = root.find(f".//{{{_NS_P}}}spTree")
    if sp_tree is None:
        return []
    out: list[tuple[ET.Element, dict[str, Any]]] = []
    _walk_sp_tree(sp_tree, idx, sw, sh, [], [], 0.0, rels or {}, out)
    return out


def list_slide_shapes(pptx_path: Path | str, slide_index: int | None = None) -> list[dict[str, object]]:
    """Return JSON-serializable sp+pic metadata with group affine coords, rot_deg, off_slide, and media_part."""
    path = Path(pptx_path)
    if not path.is_file():
        raise InvalidPptxError(f"PPTX not found: {path}")
    out: list[dict[str, object]] = []
    with zipfile.ZipFile(path, "r") as zf:
        sw, sh = _slide_size_emu(zf)
        ordered = _ordered_slide_parts(zf)
        if slide_index is not None:
            ordered = [(i, p) for i, p in ordered if i == slide_index]
            if not ordered:
                raise InvalidPptxError(f"Slide {slide_index} out of range")
        for idx, part in ordered:
            root = ET.fromstring(zf.read(part))
            rels = _slide_rels_map(zf, part)
            out.extend(meta for _, meta in iter_slide_shapes(root, idx, sw, sh, rels=rels))
    return out


def _slide_rels_map(zf: zipfile.ZipFile, slide_part: str) -> dict[str, str]:
    rels_part = f"ppt/slides/_rels/{posixpath.basename(slide_part)}.rels"
    if rels_part not in zf.namelist():
        return {}
    rels = ET.fromstring(zf.read(rels_part))
    base_dir = posixpath.dirname(slide_part)
    mapping: dict[str, str] = {}
    for rel in rels.findall(f"{{{_NS_REL}}}Relationship"):
        rid, target = rel.attrib.get("Id", ""), rel.attrib.get("Target", "")
        if rid and target and not rel.attrib.get("TargetMode"):
            mapping[rid] = posixpath.normpath(posixpath.join(base_dir, target)).lstrip("/")
    return mapping


def _collect_slide_media_refs(
    root: ET.Element, idx: int, rels: dict[str, str], inventory: dict[str, dict[str, Any]]
) -> None:
    bg = root.find(f"./{{{_NS_P}}}cSld/{{{_NS_P}}}bg")
    if bg is not None:
        for blip in bg.iter(f"{{{_NS_A}}}blip"):
            part = rels.get(blip.attrib.get(f"{{{_NS_R}}}embed", ""), "")
            if part in inventory and idx not in inventory[part]["bg_slides"]:
                inventory[part]["bg_slides"].append(idx)
    for pic in root.iter(f"{{{_NS_P}}}pic"):
        cnv = pic.find(f"./{{{_NS_P}}}nvPicPr/{{{_NS_P}}}cNvPr")
        sid = cnv.attrib.get("id", "") if cnv is not None else ""
        name = cnv.attrib.get("name", "") if cnv is not None else ""
        for blip in pic.iter(f"{{{_NS_A}}}blip"):
            part = rels.get(blip.attrib.get(f"{{{_NS_R}}}embed", ""), "")
            if part in inventory:
                inventory[part]["pic_refs"].append({"slide": idx, "shape_id": sid, "name": name})


def list_media(pptx_path: Path | str) -> list[dict[str, object]]:
    """Inventory all ppt/media/* parts with byte sizes and slide bg/pic references."""
    path = Path(pptx_path)
    if not path.is_file():
        raise InvalidPptxError(f"PPTX not found: {path}")
    with zipfile.ZipFile(path, "r") as zf:
        inventory: dict[str, dict[str, Any]] = {
            info.filename: {
                "media_part": info.filename,
                "size_bytes": info.file_size,
                "bg_slides": [],
                "pic_refs": [],
            }
            for info in zf.infolist()
            if info.filename.startswith("ppt/media/") and not info.filename.endswith("/")
        }
        for idx, slide_part in _ordered_slide_parts(zf):
            rels = _slide_rels_map(zf, slide_part)
            _collect_slide_media_refs(ET.fromstring(zf.read(slide_part)), idx, rels, inventory)
    for item in inventory.values():
        item["ref_count"] = len(item["bg_slides"]) + len(item["pic_refs"])
    return [inventory[k] for k in sorted(inventory)]
