"""ECMA-376 isolated slideMaster + theme + slideLayout OPC cloner (Layer L2)."""

from __future__ import annotations

import posixpath
import re
import zipfile
from pathlib import Path
from typing import Mapping

try:
    from lxml import etree as ET
except ImportError:
    import xml.etree.ElementTree as ET  # type: ignore[no-redef]

_NS_P, _NS_A = "http://schemas.openxmlformats.org/presentationml/2006/main", "http://schemas.openxmlformats.org/drawingml/2006/main"
_NS_R, _NS_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships", "http://schemas.openxmlformats.org/package/2006/relationships"
_NS_CT = "http://schemas.openxmlformats.org/package/2006/content-types"
_LAYOUT_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout"
_MASTER_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster"
_THEME_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme"
_LAYOUT_CT = "application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"
_MASTER_CT = "application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"
_THEME_CT = "application/vnd.openxmlformats-officedocument.theme+xml"
_LAYOUT_NUM_RE, _MASTER_NUM_RE = re.compile(r"^ppt/slideLayouts/slideLayout(\d+)\.xml$"), re.compile(r"^ppt/slideMasters/slideMaster(\d+)\.xml$")
_THEME_NUM_RE, _RID_NUM_RE = re.compile(r"^ppt/theme/theme(\d+)\.xml$"), re.compile(r"^rId(\d+)$")
_EXT_MIME: Mapping[str, str] = {"png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "svg": "image/svg+xml", "gif": "image/gif", "bmp": "image/bmp", "webp": "image/webp"}

_MINIMAL_THEME_XML = (
    f'<a:theme xmlns:a="{_NS_A}" name="ClonedTheme"><a:themeElements>'
    '<a:clrScheme name="Cloned"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>'
    '<a:dk2><a:srgbClr val="1F2937"/></a:dk2><a:lt2><a:srgbClr val="F3F4F6"/></a:lt2>'
    '<a:accent1><a:srgbClr val="2563EB"/></a:accent1><a:accent2><a:srgbClr val="10B981"/></a:accent2>'
    '<a:accent3><a:srgbClr val="F59E0B"/></a:accent3><a:accent4><a:srgbClr val="EF4444"/></a:accent4>'
    '<a:accent5><a:srgbClr val="8B5CF6"/></a:accent5><a:accent6><a:srgbClr val="06B6D4"/></a:accent6>'
    '<a:hlink><a:srgbClr val="2563EB"/></a:hlink><a:folHlink><a:srgbClr val="7C3AED"/></a:folHlink></a:clrScheme>'
    '<a:fontScheme name="Cloned"><a:majorFont><a:latin typeface="Calibri"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface=""/></a:majorFont>'
    '<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface=""/></a:minorFont></a:fontScheme>'
    '<a:fmtScheme name="Cloned"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>'
    '<a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>'
    '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>'
    '<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>'
    "</a:fmtScheme></a:themeElements></a:theme>"
).encode("utf-8")

_MINIMAL_MASTER_XML = (
    f'<p:sldMaster xmlns:p="{_NS_P}" xmlns:a="{_NS_A}" xmlns:r="{_NS_R}">'
    '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>'
    '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" '
    'accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>'
    "<p:sldLayoutIdLst/></p:sldMaster>"
).encode("utf-8")

_MINIMAL_LAYOUT_XML = (
    f'<p:sldLayout xmlns:p="{_NS_P}" xmlns:a="{_NS_A}" xmlns:r="{_NS_R}" type="blank">'
    '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sldLayout>'
).encode("utf-8")


def _next_unused_index(names: object, pattern: re.Pattern[str]) -> int:
    used = {int(m.group(1)) for n in names if (m := pattern.match(n))}  # type: ignore[attr-defined]
    idx = 1
    while idx in used:
        idx += 1
    return idx


def _rels_path_for(part_path: str) -> str:
    return posixpath.join(posixpath.dirname(part_path), "_rels", f"{posixpath.basename(part_path)}.rels")


def _find_rel_target(z_src: zipfile.ZipFile, part_path: str | None, rel_type: str) -> str | None:
    if not part_path or _rels_path_for(part_path) not in z_src.namelist():
        return None
    rels = ET.fromstring(z_src.read(_rels_path_for(part_path)))
    for rel in rels.findall(f"{{{_NS_REL}}}Relationship"):
        if rel.attrib.get("Type") == rel_type and rel.attrib.get("TargetMode") != "External":
            return posixpath.normpath(posixpath.join(posixpath.dirname(part_path), rel.attrib["Target"]))
    return None


def _ensure_ct(parts: dict[str, bytes], tag: str, key_attr: str, key_val: str, content_type: str) -> None:
    ct_root = ET.fromstring(parts["[Content_Types].xml"])
    if any(el.attrib.get(key_attr, "").lower() == key_val.lower() for el in ct_root.findall(f"{{{_NS_CT}}}{tag}")):
        return
    ET.SubElement(ct_root, f"{{{_NS_CT}}}{tag}", {key_attr: key_val, "ContentType": content_type})
    parts["[Content_Types].xml"] = ET.tostring(ct_root, encoding="utf-8", xml_declaration=True)


def _rewrite_rids(root: ET.Element, rid_map: Mapping[str, str]) -> None:
    attrs = (f"{{{_NS_R}}}id", f"{{{_NS_R}}}embed", f"{{{_NS_R}}}link")
    for node in root.iter():
        for attr in attrs:
            old_val = node.attrib.get(attr)
            if old_val in rid_map:
                node.attrib[attr] = rid_map[old_val]


def _copy_aux_rels(
    z_src: zipfile.ZipFile, parts: dict[str, bytes], src_part: str | None, rels_root: ET.Element,
    *, skip_types: frozenset[str], prefix: str, start_rid: int, owner_root: ET.Element,
) -> None:
    if not src_part or _rels_path_for(src_part) not in z_src.namelist():
        return
    src_dir, rid_map, seq = posixpath.dirname(src_part), {}, start_rid
    for rel in ET.fromstring(z_src.read(_rels_path_for(src_part))).findall(f"{{{_NS_REL}}}Relationship"):
        rtype = rel.attrib.get("Type", "")
        if rtype in skip_types:
            continue
        new_rid, seq = f"rId{seq}", seq + 1
        if rel.attrib.get("TargetMode") == "External":
            rid_map[rel.attrib["Id"]] = new_rid
            ET.SubElement(rels_root, f"{{{_NS_REL}}}Relationship", {"Id": new_rid, "Type": rtype, "Target": rel.attrib["Target"], "TargetMode": "External"})
            continue
        resolved = posixpath.normpath(posixpath.join(src_dir, rel.attrib["Target"]))
        if resolved not in z_src.namelist():
            continue
        rid_map[rel.attrib["Id"]] = new_rid
        name = f"{prefix}_{seq}_{posixpath.basename(resolved)}"
        parts[f"ppt/media/{name}"] = z_src.read(resolved)
        ext = Path(name).suffix.lstrip(".").lower()
        if ext in _EXT_MIME:
            _ensure_ct(parts, "Default", "Extension", ext, _EXT_MIME[ext])
        ET.SubElement(rels_root, f"{{{_NS_REL}}}Relationship", {"Id": new_rid, "Type": rtype, "Target": f"../media/{name}"})
    if rid_map:
        _rewrite_rids(owner_root, rid_map)


def _collect_digit_ids(xml_bytes: bytes, xpath: str) -> set[int]:
    root = ET.fromstring(xml_bytes)
    return {int(el.attrib["id"]) for el in root.findall(xpath) if el.attrib.get("id", "").isdigit()}


def _allocate_global_master_and_layout_ids(parts: Mapping[str, bytes]) -> tuple[int, int]:
    used = _collect_digit_ids(parts["ppt/presentation.xml"], f".//{{{_NS_P}}}sldMasterId") if "ppt/presentation.xml" in parts else set()
    for name, raw in parts.items():
        if _MASTER_NUM_RE.match(name):
            used |= _collect_digit_ids(raw, f".//{{{_NS_P}}}sldLayoutId")
    master_id = max(max(used, default=2147483647) + 1, 2147483648)
    return master_id, master_id + 1


def _register_master_in_presentation(parts: dict[str, bytes], master_idx: int, master_id: int) -> None:
    rels_key, pres_key = "ppt/_rels/presentation.xml.rels", "ppt/presentation.xml"
    rels_root = ET.fromstring(parts[rels_key])
    max_rid = max((int(m.group(1)) for r in rels_root.findall(f"{{{_NS_REL}}}Relationship") if (m := _RID_NUM_RE.match(r.attrib.get("Id", "")))), default=0)
    new_rid = f"rId{max_rid + 1}"
    ET.SubElement(rels_root, f"{{{_NS_REL}}}Relationship", {"Id": new_rid, "Type": _MASTER_REL, "Target": f"slideMasters/slideMaster{master_idx}.xml"})
    parts[rels_key] = ET.tostring(rels_root, encoding="utf-8", xml_declaration=True)
    pres_root = ET.fromstring(parts[pres_key])
    mst_lst = pres_root.find(f"{{{_NS_P}}}sldMasterIdLst")
    if mst_lst is None:
        mst_lst = ET.Element(f"{{{_NS_P}}}sldMasterIdLst")
        pres_root.insert(0, mst_lst)
    ET.SubElement(mst_lst, f"{{{_NS_P}}}sldMasterId", {"id": str(master_id), f"{{{_NS_R}}}id": new_rid})
    parts[pres_key] = ET.tostring(pres_root, encoding="utf-8", xml_declaration=True)


def _set_master_clr_mapping(slide_root: ET.Element) -> None:
    if slide_root.find(f"{{{_NS_P}}}clrMapOvr") is not None:
        return
    ovr = ET.Element(f"{{{_NS_P}}}clrMapOvr")
    ET.SubElement(ovr, f"{{{_NS_A}}}masterClrMapping")
    csld = slide_root.find(f"{{{_NS_P}}}cSld")
    slide_root.insert((list(slide_root).index(csld) + 1) if csld is not None else 0, ovr)


def _clone_master_part(
    z_src: zipfile.ZipFile, parts: dict[str, bytes], src_master: str | None,
    m_idx: int, t_idx: int, l_idx: int, master_id: int, layout_id: int,
) -> None:
    master_part = f"ppt/slideMasters/slideMaster{m_idx}.xml"
    master_root = ET.fromstring(z_src.read(src_master) if src_master and src_master in z_src.namelist() else _MINIMAL_MASTER_XML)
    m_rels = ET.Element(f"{{{_NS_REL}}}Relationships")
    ET.SubElement(m_rels, f"{{{_NS_REL}}}Relationship", {"Id": "rId1", "Type": _THEME_REL, "Target": f"../theme/theme{t_idx}.xml"})
    ET.SubElement(m_rels, f"{{{_NS_REL}}}Relationship", {"Id": "rId2", "Type": _LAYOUT_REL, "Target": f"../slideLayouts/slideLayout{l_idx}.xml"})
    _copy_aux_rels(z_src, parts, src_master, m_rels, skip_types=frozenset({_THEME_REL, _LAYOUT_REL}), prefix=f"mst_{m_idx}", start_rid=3, owner_root=master_root)
    lyt_lst = master_root.find(f"{{{_NS_P}}}sldLayoutIdLst")
    if lyt_lst is None:
        lyt_lst = ET.SubElement(master_root, f"{{{_NS_P}}}sldLayoutIdLst")
    lyt_lst.clear()
    ET.SubElement(lyt_lst, f"{{{_NS_P}}}sldLayoutId", {"id": str(layout_id), f"{{{_NS_R}}}id": "rId2"})
    parts[master_part] = ET.tostring(master_root, encoding="utf-8", xml_declaration=True)
    parts[_rels_path_for(master_part)] = ET.tostring(m_rels, encoding="utf-8", xml_declaration=True)
    _ensure_ct(parts, "Override", "PartName", f"/{master_part}", _MASTER_CT)
    _register_master_in_presentation(parts, m_idx, master_id)


def clone_isolated_layout_chain(
    z_src: zipfile.ZipFile, parts: dict[str, bytes], src_layout_rel: str, slide_root: ET.Element,
) -> str:
    """Clone full ECMA-376 slideLayout -> slideMaster -> theme chain into target parts."""
    src_names = set(z_src.namelist())
    src_layout = posixpath.normpath(posixpath.join("ppt/slides", src_layout_rel))
    src_master = _find_rel_target(z_src, src_layout if src_layout in src_names else None, _MASTER_REL)
    src_theme = _find_rel_target(z_src, src_master if src_master in src_names else None, _THEME_REL)
    t_idx, m_idx, l_idx = _next_unused_index(parts.keys(), _THEME_NUM_RE), _next_unused_index(parts.keys(), _MASTER_NUM_RE), _next_unused_index(parts.keys(), _LAYOUT_NUM_RE)
    master_id, layout_id = _allocate_global_master_and_layout_ids(parts)

    theme_part = f"ppt/theme/theme{t_idx}.xml"
    theme_root = ET.fromstring(z_src.read(src_theme) if src_theme and src_theme in src_names else _MINIMAL_THEME_XML)
    t_rels = ET.Element(f"{{{_NS_REL}}}Relationships")
    _copy_aux_rels(z_src, parts, src_theme, t_rels, skip_types=frozenset(), prefix=f"thm_{t_idx}", start_rid=1, owner_root=theme_root)
    parts[theme_part] = ET.tostring(theme_root, encoding="utf-8", xml_declaration=True)
    if len(t_rels):
        parts[_rels_path_for(theme_part)] = ET.tostring(t_rels, encoding="utf-8", xml_declaration=True)
    _ensure_ct(parts, "Override", "PartName", f"/{theme_part}", _THEME_CT)

    _clone_master_part(z_src, parts, src_master, m_idx, t_idx, l_idx, master_id, layout_id)

    layout_part = f"ppt/slideLayouts/slideLayout{l_idx}.xml"
    layout_root = ET.fromstring(z_src.read(src_layout) if src_layout in src_names else _MINIMAL_LAYOUT_XML)
    l_rels = ET.Element(f"{{{_NS_REL}}}Relationships")
    ET.SubElement(l_rels, f"{{{_NS_REL}}}Relationship", {"Id": "rId1", "Type": _MASTER_REL, "Target": f"../slideMasters/slideMaster{m_idx}.xml"})
    _copy_aux_rels(z_src, parts, src_layout if src_layout in src_names else None, l_rels, skip_types=frozenset({_MASTER_REL}), prefix=f"lyt_{l_idx}", start_rid=2, owner_root=layout_root)
    parts[layout_part] = ET.tostring(layout_root, encoding="utf-8", xml_declaration=True)
    parts[_rels_path_for(layout_part)] = ET.tostring(l_rels, encoding="utf-8", xml_declaration=True)
    _ensure_ct(parts, "Override", "PartName", f"/{layout_part}", _LAYOUT_CT)
    _set_master_clr_mapping(slide_root)
    return f"../slideLayouts/slideLayout{l_idx}.xml"
