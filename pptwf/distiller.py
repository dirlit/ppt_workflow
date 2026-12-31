"""Effect Distiller: reverse-engineer external .pptx slides into minimal recipes (Layer L4)."""

from __future__ import annotations

import hashlib
import io
import json
import os
import posixpath
import struct
import tempfile
import zipfile
from collections import defaultdict
from pathlib import Path
from typing import Any

try:
    from lxml import etree as ET
except ImportError:
    import xml.etree.ElementTree as ET  # type: ignore[no-redef]

from pptwf.com_bridge import PowerPointComBridge
from pptwf.errors import ComBridgeError, InvalidPptxError
from pptwf.models import DistillResult, LayoutMode
from pptwf.ooxml_graft import _ordered_slide_parts

_NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
_NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
_NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_NS_REL = "http://schemas.openxmlformats.org/package/2006/relationships"
_NS_CT = "http://schemas.openxmlformats.org/package/2006/content-types"

_SLIDE_W_EMU, _SLIDE_H_EMU = 12192000, 6858000
_SAFE_CJK = "Microsoft YaHei"
_SAFE_FONTS = frozenset({"microsoft yahei", "dengxian", "simhei", "arial", "calibri", "segoe ui"})
_CORE_CLEAN = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
    'xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>pptwf</dc:creator>'
    "<cp:lastModifiedBy>pptwf</cp:lastModifiedBy></cp:coreProperties>"
).encode("utf-8")
_APP_CLEAN = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">'
    "<Application>pptwf</Application><Company/></Properties>"
).encode("utf-8")


def parse_slide_range(spec: str, max_slides: int) -> tuple[int, ...]:
    """Parse 1-based slide range expressions such as '1-3' or '1,3-4'."""
    indices: set[int] = set()
    for part in (t.strip() for t in spec.split(",") if t.strip()):
        lo_s, _, hi_s = part.partition("-")
        lo, hi = int(lo_s), int(hi_s) if hi_s else int(lo_s)
        if lo < 1 or hi < lo or hi > max_slides:
            raise InvalidPptxError(f"Slide range {part!r} out of bounds 1..{max_slides}")
        indices.update(range(lo, hi + 1))
    if not indices:
        raise InvalidPptxError(f"Empty slide selection: {spec!r}")
    return tuple(sorted(indices))


def _probe_png_header(payload: bytes) -> tuple[int, int, float, bool]:
    if len(payload) >= 26 and payload[:8] == b"\x89PNG\r\n\x1a\n":
        w, h = struct.unpack(">II", payload[16:24])
        alpha = payload[25] in (4, 6) or (b"tRNS" in payload[:256])
        return w, h, round(w / h, 4) if h else 0.0, alpha
    return 0, 0, 0.0, False


def probe_image_meta(payload: bytes) -> tuple[int, int, float, bool]:
    """Return (width, height, aspect_ratio, has_alpha) via PIL or PNG header fallback."""
    try:
        from PIL import Image  # type: ignore[import-not-found]

        with Image.open(io.BytesIO(payload)) as img:
            w, h = img.size
            alpha = "A" in img.getbands() or "transparency" in img.info
            return w, h, round(w / h, 4) if h else 0.0, alpha
    except ImportError:
        return _probe_png_header(payload)


def _resolve_target(owner_dir: str, target: str) -> str:
    return target.lstrip("/") if target.startswith("/") else posixpath.normpath(posixpath.join(owner_dir, target))


def _rels_for_part(zf: zipfile.ZipFile, part: str) -> dict[str, str]:
    rels_path = posixpath.join(posixpath.dirname(part), "_rels", f"{posixpath.basename(part)}.rels")
    if rels_path not in zf.namelist():
        return {}
    root = ET.fromstring(zf.read(rels_path))
    owner_dir = posixpath.dirname(part)
    return {
        rel.attrib["Id"]: _resolve_target(owner_dir, rel.attrib["Target"])
        for rel in root.findall(f"{{{_NS_REL}}}Relationship")
        if rel.attrib.get("TargetMode") != "External" and "Id" in rel.attrib and "Target" in rel.attrib
    }


def _estimate_text_slot(sp: ET.Element, text: str, slide_idx: int) -> dict[str, Any]:
    cnv = sp.find(f"./{{{_NS_P}}}nvSpPr/{{{_NS_P}}}cNvPr")
    ext = sp.find(f".//{{{_NS_A}}}xfrm/{{{_NS_A}}}ext")
    cx = int(ext.attrib.get("cx", "3600000")) if ext is not None else 3600000
    cy = int(ext.attrib.get("cy", "900000")) if ext is not None else 900000
    rpr = sp.find(f".//{{{_NS_A}}}rPr")
    sz_pt = max(int(rpr.attrib.get("sz", "1800")) / 100.0, 8.0) if rpr is not None else 18.0
    emu_ch = sz_pt * 12700.0
    cap = max(1, int(cx / emu_ch)) * max(1, int(cy / (emu_ch * 1.25)))
    fonts = sorted({n.attrib["typeface"] for tag in (f"{{{_NS_A}}}latin", f"{{{_NS_A}}}ea") for n in sp.iter(tag) if n.attrib.get("typeface")})
    return {
        "slide": slide_idx, "spid": cnv.attrib.get("id", "") if cnv is not None else "",
        "name": cnv.attrib.get("name", "") if cnv is not None else "", "sample": text[:40],
        "max_chars_cjk": cap, "max_chars_latin": cap * 2,
        "color_source": "theme" if sp.find(f".//{{{_NS_A}}}schemeClr") is not None else "hardcoded",
        "fonts": fonts,
    }


def _extract_slide_images(root: ET.Element, slide_idx: int, rels_map: dict[str, str], zf: zipfile.ZipFile) -> list[dict[str, Any]]:
    slots: list[dict[str, Any]] = []
    bg = root.find(f"./{{{_NS_P}}}cSld/{{{_NS_P}}}bg")
    bg_blips = set(bg.iter(f"{{{_NS_A}}}blip")) if bg is not None else set()
    for blip in root.iter(f"{{{_NS_A}}}blip"):
        media = rels_map.get(blip.attrib.get(f"{{{_NS_R}}}embed", ""), "")
        if not media or media not in zf.namelist():
            continue
        raw = zf.read(media)
        w, h, ratio, alpha = probe_image_meta(raw)
        slots.append({"slide": slide_idx, "role": "bg" if blip in bg_blips else "pic", "media": media, "sha256": hashlib.sha256(raw).hexdigest(), "width": w, "height": h, "aspect_ratio": ratio, "has_alpha": alpha})
    return slots


def _has_offscreen_or_morph(root: ET.Element) -> bool:
    if any(n.attrib.get("name", "").startswith("!!") for n in root.iter(f"{{{_NS_P}}}cNvPr")):
        return True
    for off in root.iter(f"{{{_NS_A}}}off"):
        x, y = int(off.attrib.get("x", "0")), int(off.attrib.get("y", "0"))
        if x < 0 or y < 0 or x > _SLIDE_W_EMU or y > _SLIDE_H_EMU:
            return True
    return False


def _collect_slide_text(root: ET.Element, slide_idx: int) -> tuple[list[dict[str, Any]], list[dict[str, Any]], set[str]]:
    slots, by_text, fonts = [], defaultdict(list), set()
    for sp in root.iter(f"{{{_NS_P}}}sp"):
        text = "".join(n.text or "" for n in sp.iter(f"{{{_NS_A}}}t")).strip()
        if not text:
            continue
        slot = _estimate_text_slot(sp, text, slide_idx)
        slots.append(slot)
        by_text[text].append(slot["spid"])
        fonts.update(slot["fonts"])
    linked = [{"slide": slide_idx, "text": t, "spids": s} for t, s in by_text.items() if len(s) >= 2]
    return slots, linked, fonts


def _analyze_selected_slides(zf: zipfile.ZipFile, selected: list[tuple[int, str]], installed_fonts: frozenset[str] | None) -> dict[str, Any]:
    locked_spids, all_fonts = set(), set()
    text_slots, linked_pairs, image_slots = [], [], []
    offscreen, needs_isolated = False, False
    for idx, part in selected:
        root = ET.fromstring(zf.read(part))
        timing = root.find(f"{{{_NS_P}}}timing")
        if timing is not None:
            locked_spids.update(n.attrib["spid"] for tag in (f"{{{_NS_P}}}spTgt", f"{{{_NS_P}}}bldP") for n in timing.iter(tag) if "spid" in n.attrib)
        offscreen = offscreen or _has_offscreen_or_morph(root)
        needs_isolated = needs_isolated or any(n.attrib.get("useBgFill") in {"1", "true"} for n in root.iter()) or (root.find(f"./{{{_NS_P}}}cSld/{{{_NS_P}}}bg") is not None)
        t_slots, pairs, s_fonts = _collect_slide_text(root, idx)
        text_slots.extend(t_slots)
        linked_pairs.extend(pairs)
        all_fonts.update(s_fonts)
        image_slots.extend(_extract_slide_images(root, idx, _rels_for_part(zf, part), zf))
    by_sha: dict[str, set[int]] = defaultdict(set)
    for slot in image_slots:
        by_sha[slot["sha256"]].add(slot["slide"])
    for slot in image_slots:
        slot["shared_across_slides"] = sorted(by_sha[slot["sha256"]])
    known = installed_fonts if installed_fonts is not None else _SAFE_FONTS
    layout_mode: LayoutMode = "isolated_layout" if needs_isolated else "theme_bound"
    return {
        "layout_mode": layout_mode, "offscreen_staging": offscreen,
        "locked_spids": sorted(locked_spids), "linked_text_slots": linked_pairs,
        "text_slots": text_slots, "image_slots": image_slots,
        "font_bindings": {f: _SAFE_CJK for f in sorted(all_fonts) if f.lower() not in known},
    }


def _collect_closure(zf: zipfile.ZipFile, roots: list[str]) -> tuple[dict[str, bytes], dict[str, str]]:
    names, queue, visited = set(zf.namelist()), list(roots), set()
    parts, sha_to_media, media_remap = {}, {}, {}
    while queue:
        part = queue.pop(0)
        if part in visited or part not in names or part.startswith(("ppt/fonts/", "ppt/notesSlides/")):
            continue
        visited.add(part)
        raw = zf.read(part)
        if part.startswith("ppt/media/"):
            canonical = sha_to_media.setdefault(hashlib.sha256(raw).hexdigest(), part)
            media_remap[part] = canonical
            parts[canonical] = raw
            continue
        parts[part] = raw
        rels_path = posixpath.join(posixpath.dirname(part), "_rels", f"{posixpath.basename(part)}.rels")
        if rels_path in names:
            parts[rels_path] = zf.read(rels_path)
            queue.extend(_rels_for_part(zf, part).values())
    return parts, media_remap


def _rewrite_all_rels(parts: dict[str, bytes], media_remap: dict[str, str]) -> None:
    """Remap deduped media and drop any non-external rel whose target is absent from parts."""
    for key in [k for k in parts if k.endswith(".rels")]:
        owner_dir = "" if key == "_rels/.rels" else posixpath.dirname(posixpath.dirname(key))
        root = ET.fromstring(parts[key])
        for rel in list(root.findall(f"{{{_NS_REL}}}Relationship")):
            if rel.attrib.get("TargetMode") == "External":
                continue
            resolved = _resolve_target(owner_dir, rel.attrib.get("Target", ""))
            if resolved in media_remap and media_remap[resolved] != resolved:
                resolved = media_remap[resolved]
                rel.attrib["Target"] = posixpath.relpath(resolved, owner_dir) if owner_dir else resolved
            if resolved.startswith("ppt/fonts/") or resolved not in parts:
                root.remove(rel)
        parts[key] = ET.tostring(root, encoding="utf-8", xml_declaration=True)


def _prune_pres_rels(zf: zipfile.ZipFile, parts: dict[str, bytes], keep_set: set[str]) -> tuple[set[str], list[str]]:
    kept_rids, extra_roots = set(), []
    if "ppt/_rels/presentation.xml.rels" not in zf.namelist():
        return kept_rids, extra_roots
    rels = ET.fromstring(zf.read("ppt/_rels/presentation.xml.rels"))
    for rel in list(rels.findall(f"{{{_NS_REL}}}Relationship")):
        if rel.attrib.get("TargetMode") == "External":
            continue
        full = _resolve_target("ppt", rel.attrib.get("Target", ""))
        is_slide = rel.attrib.get("Type", "").endswith("/slide")
        if full.startswith(("ppt/fonts/", "ppt/notesSlides/")) or (is_slide and full not in keep_set):
            rels.remove(rel)
        elif is_slide:
            kept_rids.add(rel.attrib["Id"])
        else:
            extra_roots.append(full)
    parts["ppt/_rels/presentation.xml.rels"] = ET.tostring(rels, encoding="utf-8", xml_declaration=True)
    return kept_rids, extra_roots


def _prune_presentation_xml(zf: zipfile.ZipFile, parts: dict[str, bytes], kept_rids: set[str]) -> None:
    if "ppt/presentation.xml" not in zf.namelist():
        return
    pres = ET.fromstring(zf.read("ppt/presentation.xml"))
    lst = pres.find(f"{{{_NS_P}}}sldIdLst")
    if lst is not None:
        for el in list(lst.findall(f"{{{_NS_P}}}sldId")):
            if el.attrib.get(f"{{{_NS_R}}}id") not in kept_rids:
                lst.remove(el)
    for emb in list(pres.findall(f"{{{_NS_P}}}embeddedFontLst")):
        pres.remove(emb)
    parts["ppt/presentation.xml"] = ET.tostring(pres, encoding="utf-8", xml_declaration=True)


def _prune_content_types(zf: zipfile.ZipFile, parts: dict[str, bytes]) -> None:
    if "[Content_Types].xml" not in zf.namelist():
        return
    ct = ET.fromstring(zf.read("[Content_Types].xml"))
    for ov in list(ct.findall(f"{{{_NS_CT}}}Override")):
        if ov.attrib.get("PartName", "").lstrip("/") not in parts:
            ct.remove(ov)
    parts["[Content_Types].xml"] = ET.tostring(ct, encoding="utf-8", xml_declaration=True)


def _slice_minimal_pptx(src_pptx: Path, selected: list[tuple[int, str]], dest_pptx: Path) -> None:
    keep_list = [p for _, p in selected]
    keep_set = set(keep_list)
    with zipfile.ZipFile(src_pptx, "r") as zf:
        pres_parts: dict[str, bytes] = {}
        kept_rids, extra_roots = _prune_pres_rels(zf, pres_parts, keep_set)
        parts, media_remap = _collect_closure(zf, [*keep_list, *extra_roots])
        parts.update(pres_parts)
        if "_rels/.rels" in zf.namelist():
            parts["_rels/.rels"] = zf.read("_rels/.rels")
        _prune_presentation_xml(zf, parts, kept_rids)
        parts["docProps/core.xml"], parts["docProps/app.xml"] = _CORE_CLEAN, _APP_CLEAN
        _rewrite_all_rels(parts, media_remap)
        _prune_content_types(zf, parts)
    dest_pptx.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(dest_pptx.parent), prefix=".distill_", suffix=".pptx")
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        with zipfile.ZipFile(tmp_path, "w", compression=zipfile.ZIP_DEFLATED) as zout:
            for name, payload in sorted(parts.items()):
                zout.writestr(name, payload)
        os.replace(tmp_path, dest_pptx)
    except BaseException:
        if tmp_path.exists():
            tmp_path.unlink()
        raise


def _render_recipe_md(name: str, spec: dict[str, Any]) -> str:
    lines = [
        f"# Effect Recipe: {name}",
        f"- Slides: {spec['source_slides']} | Layout: `{spec['layout_mode']}` | Offscreen: `{spec['offscreen_staging']}`",
        f"- Verified: `{spec['verified']}` ({spec['verify_status']})",
        f"- Locked SPIDs ({len(spec['locked_spids'])}): {', '.join(spec['locked_spids'][:8]) or 'none'}",
        f"- Linked Pairs: {len(spec['linked_text_slots'])} | Text: {len(spec['text_slots'])} | Images: {len(spec['image_slots'])}",
        f"- Font Bindings: {json.dumps(spec['font_bindings'], ensure_ascii=False)}",
        "- Reference: `reference/effect.pptx` (fonts stripped, PII scrubbed, media SHA-256 deduped)",
    ]
    return "\n".join(lines) + "\n"


def _run_smoke_gate(ref_pptx: Path, out_dir: Path, smoke_live: bool, com_bridge: PowerPointComBridge | None) -> tuple[bool, str]:
    if not smoke_live:
        return False, "WIN_COM_LIVE_PENDING"
    bridge = com_bridge or PowerPointComBridge()
    try:
        imgs, _ = bridge.export_shadow_copy_pngs(ref_pptx, out_dir / ".smoke_png")
        return (True, "VERIFIED") if imgs else (False, "SMOKE_NO_OUTPUT")
    except ComBridgeError as exc:
        if "WIN_COM_LIVE_PENDING" in str(exc):
            return False, "WIN_COM_LIVE_PENDING"
        raise


def distill_effect_recipe(
    source_pptx: Path, slides_spec: str, name: str, out_dir: Path, *,
    installed_fonts: frozenset[str] | None = None, smoke_live: bool = False,
    com_bridge: PowerPointComBridge | None = None,
) -> DistillResult:
    """Distill selected slides into reference/effect.pptx + spec.json + <=15-line recipe.md."""
    if not source_pptx.is_file():
        raise InvalidPptxError(f"Source PPTX not found: {source_pptx}")
    with zipfile.ZipFile(source_pptx, "r") as zf:
        ordered = _ordered_slide_parts(zf)
        chosen_ids = parse_slide_range(slides_spec, len(ordered))
        selected = [(idx, part) for idx, part in ordered if idx in chosen_ids]
        analysis = _analyze_selected_slides(zf, selected, installed_fonts)
    ref_pptx = out_dir / "reference" / "effect.pptx"
    _slice_minimal_pptx(source_pptx, selected, ref_pptx)
    verified, verify_status = _run_smoke_gate(ref_pptx, out_dir, smoke_live, com_bridge)
    spec_data: dict[str, Any] = {"schema_version": "3.0", "name": name, "source_slides": list(chosen_ids), "verified": verified, "verify_status": verify_status, **analysis}
    spec_json, recipe_md = out_dir / "spec.json", out_dir / "recipe.md"
    spec_json.write_text(json.dumps(spec_data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    recipe_md.write_text(_render_recipe_md(name, spec_data), encoding="utf-8")
    return DistillResult(name=name, out_dir=out_dir, reference_pptx=ref_pptx, spec_json=spec_json, recipe_md=recipe_md, layout_mode=analysis["layout_mode"], verified=verified, verify_status=verify_status)
