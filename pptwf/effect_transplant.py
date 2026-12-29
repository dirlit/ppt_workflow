"""Pure lxml/ET full-slide OPC effect transplant with dual layout modes (Layer L2)."""

from __future__ import annotations

import os
import posixpath
import re
import tempfile
import zipfile
from pathlib import Path
from typing import Mapping

try:
    from lxml import etree as ET
except ImportError:
    import xml.etree.ElementTree as ET  # type: ignore[no-redef]

from pptwf.errors import InvalidPptxError
from pptwf.models import TransplantSpec

_NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
_NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
_NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_NS_REL = "http://schemas.openxmlformats.org/package/2006/relationships"
_NS_CT = "http://schemas.openxmlformats.org/package/2006/content-types"

_SLIDE_REL_TYPE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide"
_LAYOUT_REL_TYPE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout"
_MASTER_REL_TYPE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster"
_NOTES_REL_TYPE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide"
_SLIDE_CT = "application/vnd.openxmlformats-officedocument.presentationml.slide+xml"
_LAYOUT_CT = "application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"

_SLIDE_NUM_RE = re.compile(r"^ppt/slides/slide(\d+)\.xml$")
_LAYOUT_NUM_RE = re.compile(r"^ppt/slideLayouts/slideLayout(\d+)\.xml$")
_RID_NUM_RE = re.compile(r"^rId(\d+)$")

_EXT_MIME: Mapping[str, str] = {
    "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "svg": "image/svg+xml",
    "wav": "audio/wav", "mp3": "audio/mpeg", "mp4": "video/mp4", "glb": "model/gltf-binary",
}
_OVERRIDE_CLR_MAP: Mapping[str, str] = {
    "bg1": "lt1", "tx1": "dk1", "bg2": "lt2", "tx2": "dk2", "accent1": "accent1", "accent2": "accent2",
    "accent3": "accent3", "accent4": "accent4", "accent5": "accent5", "accent6": "accent6",
    "hlink": "hlink", "folHlink": "folHlink",
}


def transplant_effect_slide(
    target_pptx: Path,
    spec: TransplantSpec,
    *,
    output_pptx: Path | None = None,
) -> tuple[Path, int]:
    """Transplant one full slide with OPC rels, timing spid remap, and font bindings."""
    if not target_pptx.is_file() or not spec.source_pptx.is_file():
        raise InvalidPptxError("Both target_pptx and source_pptx must exist")

    with zipfile.ZipFile(target_pptx, "r") as z_tgt, zipfile.ZipFile(spec.source_pptx, "r") as z_src:
        parts = {name: z_tgt.read(name) for name in z_tgt.namelist()}
        src_part = f"ppt/slides/slide{spec.source_slide_index}.xml"
        if src_part not in z_src.namelist():
            raise InvalidPptxError(f"Source slide not found: {src_part}")

        new_idx = _next_index(parts.keys(), _SLIDE_NUM_RE)
        slide_root = ET.fromstring(z_src.read(src_part))
        _remap_spids(slide_root, base_id=1000 + new_idx * 100)
        _dedupe_transitions(slide_root)
        _apply_font_bindings(slide_root, spec.font_bindings, spec.installed_fonts)

        new_rels_xml = _transplant_slide_rels(z_src, parts, spec, new_idx, slide_root)
        new_part = f"ppt/slides/slide{new_idx}.xml"
        parts[new_part] = ET.tostring(slide_root, encoding="utf-8", xml_declaration=True)
        parts[f"ppt/slides/_rels/slide{new_idx}.xml.rels"] = new_rels_xml
        pres_pos = _register_slide_in_presentation(parts, new_idx, spec.target_slide_index)
        _ensure_content_types(parts, new_part, _SLIDE_CT)

    dest = output_pptx or target_pptx
    _write_zip_atomic(dest, parts)
    return dest, pres_pos


def _next_index(names: object, pattern: re.Pattern[str]) -> int:
    nums = [int(m.group(1)) for n in names if (m := pattern.match(n))]  # type: ignore[attr-defined]
    return (max(nums) + 1) if nums else 1


def _remap_spids(slide_root: ET.Element, *, base_id: int) -> dict[str, str]:
    """Remap shape cNvPr/@id (keeping root spTree id='1') and sync spTgt/bldP."""
    sp_tree = slide_root.find(f".//{{{_NS_P}}}spTree")
    root_cnv = sp_tree.find(f"{{{_NS_P}}}nvGrpSpPr/{{{_NS_P}}}cNvPr") if sp_tree is not None else None
    spid_map: dict[str, str] = {}
    counter = base_id
    for cnv in slide_root.iter(f"{{{_NS_P}}}cNvPr"):
        if cnv is root_cnv:
            continue
        old_id = cnv.attrib.get("id")
        if old_id is None:
            continue
        new_id = str(counter)
        counter += 1
        spid_map[old_id] = new_id
        cnv.attrib["id"] = new_id

    for tag in (f"{{{_NS_P}}}spTgt", f"{{{_NS_P}}}bldP"):
        for node in slide_root.iter(tag):
            old_spid = node.attrib.get("spid")
            if old_spid in spid_map:
                node.attrib["spid"] = spid_map[old_spid]
    return spid_map


def _dedupe_transitions(slide_root: ET.Element) -> None:
    transitions = slide_root.findall(f"{{{_NS_P}}}transition")
    for extra in transitions[1:]:
        slide_root.remove(extra)


def _apply_font_bindings(
    slide_root: ET.Element,
    font_bindings: tuple[tuple[str, str], ...],
    installed_fonts: frozenset[str] | None,
) -> None:
    if not font_bindings:
        return
    binding_map = dict(font_bindings)
    for tag in (f"{{{_NS_A}}}latin", f"{{{_NS_A}}}ea", f"{{{_NS_A}}}cs"):
        for node in slide_root.iter(tag):
            face = node.attrib.get("typeface")
            if not face or face not in binding_map:
                continue
            if installed_fonts is not None and face.lower() in installed_fonts:
                continue
            node.attrib["typeface"] = binding_map[face]


def _transplant_slide_rels(
    z_src: zipfile.ZipFile,
    parts: dict[str, bytes],
    spec: TransplantSpec,
    new_idx: int,
    slide_root: ET.Element,
) -> bytes:
    """Remap slide relationships, preserve external links, skip notes, and bind layout."""
    src_rels_part = f"ppt/slides/_rels/slide{spec.source_slide_index}.xml.rels"
    rels_root = ET.Element(f"{{{_NS_REL}}}Relationships")
    rid_map: dict[str, str] = {}
    rid_counter = 1
    has_layout = False

    if src_rels_part in z_src.namelist():
        src_rels = ET.fromstring(z_src.read(src_rels_part))
        for rel in src_rels.findall(f"{{{_NS_REL}}}Relationship"):
            rel_type = rel.attrib["Type"]
            if rel_type == _NOTES_REL_TYPE:
                continue
            new_rid = f"rId{rid_counter}"
            rid_counter += 1
            rid_map[rel.attrib["Id"]] = new_rid
            attrs = _copy_rel_entry(z_src, parts, rel, spec, new_idx, rid_counter, slide_root, new_rid)
            has_layout = has_layout or (rel_type == _LAYOUT_REL_TYPE)
            ET.SubElement(rels_root, f"{{{_NS_REL}}}Relationship", attrs)

    if not has_layout:
        default_layout = _first_existing_layout(parts)
        ET.SubElement(rels_root, f"{{{_NS_REL}}}Relationship", {"Id": f"rId{rid_counter}", "Type": _LAYOUT_REL_TYPE, "Target": default_layout})
    _rewrite_rids_in_slide(slide_root, rid_map)
    return ET.tostring(rels_root, encoding="utf-8", xml_declaration=True)


def _copy_rel_entry(
    z_src: zipfile.ZipFile, parts: dict[str, bytes], rel: ET.Element, spec: TransplantSpec,
    new_idx: int, seq: int, slide_root: ET.Element, new_rid: str,
) -> dict[str, str]:
    rel_type, target = rel.attrib["Type"], rel.attrib["Target"]
    if rel.attrib.get("TargetMode") == "External":
        return {"Id": new_rid, "Type": rel_type, "Target": target, "TargetMode": "External"}
    new_target = (
        _resolve_layout_target(z_src, parts, target, spec.layout_mode, slide_root)
        if rel_type == _LAYOUT_REL_TYPE
        else _copy_related_part(z_src, parts, target, new_idx, seq)
    )
    return {"Id": new_rid, "Type": rel_type, "Target": new_target}


def _first_existing_layout(parts: Mapping[str, bytes]) -> str:
    layouts = sorted((int(m.group(1)), n) for n in parts if (m := _LAYOUT_NUM_RE.match(n)))
    return f"../slideLayouts/slideLayout{layouts[0][0]}.xml" if layouts else "../slideLayouts/slideLayout1.xml"


def _resolve_layout_target(
    z_src: zipfile.ZipFile, parts: dict[str, bytes], src_target: str, layout_mode: str, slide_root: ET.Element,
) -> str:
    """Bind target's theme layout or clone + register an isolated slideLayout."""
    if layout_mode == "theme_bound":
        return _first_existing_layout(parts)
    resolved_src = posixpath.normpath(posixpath.join("ppt/slides", src_target))
    layout_idx = _next_index(parts.keys(), _LAYOUT_NUM_RE)
    new_layout = f"ppt/slideLayouts/slideLayout{layout_idx}.xml"
    parts[new_layout] = _clone_layout_xml(z_src, resolved_src)
    parts[f"ppt/slideLayouts/_rels/slideLayout{layout_idx}.xml.rels"] = _clone_layout_rels(z_src, parts, resolved_src, layout_idx)
    _register_layout_in_master(parts, layout_idx)
    _ensure_content_types(parts, new_layout, _LAYOUT_CT)
    _ensure_override_clr_map(slide_root)
    return f"../slideLayouts/slideLayout{layout_idx}.xml"


def _clone_layout_xml(z_src: zipfile.ZipFile, resolved_src: str) -> bytes:
    if resolved_src in z_src.namelist():
        return z_src.read(resolved_src)
    return (
        f'<p:sldLayout xmlns:p="{_NS_P}" xmlns:a="{_NS_A}" type="blank">'
        '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/>'
        "<p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sldLayout>"
    ).encode("utf-8")


def _clone_layout_rels(z_src: zipfile.ZipFile, parts: dict[str, bytes], resolved_src: str, layout_idx: int) -> bytes:
    rels_root = ET.Element(f"{{{_NS_REL}}}Relationships")
    ET.SubElement(rels_root, f"{{{_NS_REL}}}Relationship", {"Id": "rId1", "Type": _MASTER_REL_TYPE, "Target": "../slideMasters/slideMaster1.xml"})
    src_rels_key = f"ppt/slideLayouts/_rels/{posixpath.basename(resolved_src)}.rels"
    if src_rels_key not in z_src.namelist():
        return ET.tostring(rels_root, encoding="utf-8", xml_declaration=True)
    src_rels = ET.fromstring(z_src.read(src_rels_key))
    seq = 2
    for rel in src_rels.findall(f"{{{_NS_REL}}}Relationship"):
        if rel.attrib.get("Type") == _MASTER_REL_TYPE:
            continue
        tgt = _copy_related_part(z_src, parts, rel.attrib["Target"], layout_idx, seq, base_dir="ppt/slideLayouts")
        ET.SubElement(rels_root, f"{{{_NS_REL}}}Relationship", {"Id": rel.attrib["Id"], "Type": rel.attrib["Type"], "Target": tgt})
        seq += 1
    return ET.tostring(rels_root, encoding="utf-8", xml_declaration=True)


def _register_layout_in_master(parts: dict[str, bytes], layout_idx: int) -> None:
    """Register cloned slideLayout in slideMaster1.xml + _rels so PowerPoint never repairs."""
    m_xml_key = "ppt/slideMasters/slideMaster1.xml"
    m_rel_key = "ppt/slideMasters/_rels/slideMaster1.xml.rels"
    if m_xml_key not in parts or m_rel_key not in parts:
        return
    m_rels = ET.fromstring(parts[m_rel_key])
    max_rid = max((int(m.group(1)) for r in m_rels.findall(f"{{{_NS_REL}}}Relationship") if (m := _RID_NUM_RE.match(r.attrib.get("Id", "")))), default=0)
    new_rid = f"rId{max_rid + 1}"
    ET.SubElement(m_rels, f"{{{_NS_REL}}}Relationship", {"Id": new_rid, "Type": _LAYOUT_REL_TYPE, "Target": f"../slideLayouts/slideLayout{layout_idx}.xml"})
    parts[m_rel_key] = ET.tostring(m_rels, encoding="utf-8", xml_declaration=True)

    m_root = ET.fromstring(parts[m_xml_key])
    lst = m_root.find(f"{{{_NS_P}}}sldLayoutIdLst")
    if lst is None:
        return
    max_lid = max((int(el.attrib.get("id", "2147483648")) for el in lst.findall(f"{{{_NS_P}}}sldLayoutId")), default=2147483648)
    ET.SubElement(lst, f"{{{_NS_P}}}sldLayoutId", {"id": str(max_lid + 1), f"{{{_NS_R}}}id": new_rid})
    parts[m_xml_key] = ET.tostring(m_root, encoding="utf-8", xml_declaration=True)


def _ensure_override_clr_map(slide_root: ET.Element) -> None:
    """Insert <p:clrMapOvr><a:overrideClrMapping .../></p:clrMapOvr> right after <p:cSld>."""
    existing = slide_root.find(f"{{{_NS_P}}}clrMapOvr")
    if existing is not None:
        slide_root.remove(existing)
    ovr = ET.Element(f"{{{_NS_P}}}clrMapOvr")
    ET.SubElement(ovr, f"{{{_NS_A}}}overrideClrMapping", dict(_OVERRIDE_CLR_MAP))
    csld = slide_root.find(f"{{{_NS_P}}}cSld")
    insert_pos = (list(slide_root).index(csld) + 1) if csld is not None else 0
    slide_root.insert(insert_pos, ovr)


def _copy_related_part(
    z_src: zipfile.ZipFile, parts: dict[str, bytes], src_target: str,
    new_idx: int, seq: int, *, base_dir: str = "ppt/slides",
) -> str:
    resolved = posixpath.normpath(posixpath.join(base_dir, src_target))
    if resolved not in z_src.namelist():
        return src_target
    base_name = posixpath.basename(resolved)
    new_rel_path = f"ppt/media/tx_{new_idx}_{seq}_{base_name}"
    parts[new_rel_path] = z_src.read(resolved)
    ext = Path(base_name).suffix.lstrip(".").lower()
    if ext in _EXT_MIME:
        _ensure_default_extension(parts, ext, _EXT_MIME[ext])
    return f"../media/tx_{new_idx}_{seq}_{base_name}"


def _rewrite_rids_in_slide(slide_root: ET.Element, rid_map: Mapping[str, str]) -> None:
    rid_attrs = (f"{{{_NS_R}}}id", f"{{{_NS_R}}}embed", f"{{{_NS_R}}}link")
    for node in slide_root.iter():
        for attr in rid_attrs:
            old_val = node.attrib.get(attr)
            if old_val in rid_map:
                node.attrib[attr] = rid_map[old_val]


def _register_slide_in_presentation(parts: dict[str, bytes], new_idx: int, insert_at: int | None) -> int:
    rels_key = "ppt/_rels/presentation.xml.rels"
    pres_key = "ppt/presentation.xml"
    rels_root = ET.fromstring(parts[rels_key])
    max_rid = max((int(m.group(1)) for r in rels_root.findall(f"{{{_NS_REL}}}Relationship") if (m := _RID_NUM_RE.match(r.attrib.get("Id", "")))), default=0)
    new_rid = f"rId{max_rid + 1}"
    ET.SubElement(rels_root, f"{{{_NS_REL}}}Relationship", {"Id": new_rid, "Type": _SLIDE_REL_TYPE, "Target": f"slides/slide{new_idx}.xml"})
    parts[rels_key] = ET.tostring(rels_root, encoding="utf-8", xml_declaration=True)

    pres_root = ET.fromstring(parts[pres_key])
    sld_id_lst = pres_root.find(f"{{{_NS_P}}}sldIdLst")
    if sld_id_lst is None:
        sld_id_lst = ET.SubElement(pres_root, f"{{{_NS_P}}}sldIdLst")
    next_sld_id = max((int(el.attrib.get("id", "255")) for el in sld_id_lst.findall(f"{{{_NS_P}}}sldId")), default=255) + 1
    new_el = ET.Element(f"{{{_NS_P}}}sldId", {"id": str(next_sld_id), f"{{{_NS_R}}}id": new_rid})
    if insert_at is not None and 0 <= insert_at <= len(sld_id_lst):
        sld_id_lst.insert(insert_at, new_el)
        pos_1based = insert_at + 1
    else:
        sld_id_lst.append(new_el)
        pos_1based = len(sld_id_lst)
    parts[pres_key] = ET.tostring(pres_root, encoding="utf-8", xml_declaration=True)
    return pos_1based


def _ensure_content_types(parts: dict[str, bytes], part_name: str, content_type: str) -> None:
    ct_root = ET.fromstring(parts["[Content_Types].xml"])
    target = f"/{part_name.lstrip('/')}"
    if any(ov.attrib.get("PartName") == target for ov in ct_root.findall(f"{{{_NS_CT}}}Override")):
        return
    ET.SubElement(ct_root, f"{{{_NS_CT}}}Override", {"PartName": target, "ContentType": content_type})
    parts["[Content_Types].xml"] = ET.tostring(ct_root, encoding="utf-8", xml_declaration=True)


def _ensure_default_extension(parts: dict[str, bytes], ext: str, content_type: str) -> None:
    ct_root = ET.fromstring(parts["[Content_Types].xml"])
    if any(df.attrib.get("Extension", "").lower() == ext.lower() for df in ct_root.findall(f"{{{_NS_CT}}}Default")):
        return
    ET.SubElement(ct_root, f"{{{_NS_CT}}}Default", {"Extension": ext, "ContentType": content_type})
    parts["[Content_Types].xml"] = ET.tostring(ct_root, encoding="utf-8", xml_declaration=True)


def _write_zip_atomic(dest: Path, parts: Mapping[str, bytes]) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(dest.parent), prefix=".tx_", suffix=".pptx")
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        with zipfile.ZipFile(tmp_path, "w", compression=zipfile.ZIP_DEFLATED) as zout:
            for name, payload in parts.items():
                zout.writestr(name, payload)
        os.replace(tmp_path, dest)
    except BaseException:
        if tmp_path.exists():
            tmp_path.unlink()
        raise
