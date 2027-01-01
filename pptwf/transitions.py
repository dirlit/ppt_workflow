"""Pure-lxml single-pass ECMA-376 slide transition writer (Layer L2)."""

from __future__ import annotations

import zipfile
from pathlib import Path

try:
    from lxml import etree as ET
except ImportError:
    import xml.etree.ElementTree as ET  # type: ignore[no-redef]

from pptwf.errors import InvalidPptxError, PolicyViolationError
from pptwf.models import DeckManifest
from pptwf.ooxml_graft import _ordered_slide_parts, detect_manual_locks
from pptwf.zip_io import auto_write_tx, rewrite_zip_entries_atomic

_NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
_NS_P14 = "http://schemas.microsoft.com/office/powerpoint/2010/main"
_NS_MC = "http://schemas.openxmlformats.org/markup-compatibility/2006"
_NS_P159 = "http://schemas.microsoft.com/office/powerpoint/2015/09/main"
_PROTECTED_OWNERS = frozenset({"effect-transplant", "manual-locked"})
_SIMPLE_TRANSITIONS = frozenset({"fade", "push", "wipe", "cut", "cover", "uncover", "split", "zoom", "dissolve"})
_MORPH_OPTIONS = frozenset({"byObject", "byWord", "byChar"})
_VALID_SPEEDS = frozenset({"slow", "med", "fast"})


def assert_morph_allowed(manifest: DeckManifest, slide_index: int) -> None:
    """Block morph transition on effect-transplant or manual-locked slides."""
    for slide in manifest.slides:
        if slide.slide_index == slide_index and slide.motion_owner in _PROTECTED_OWNERS:
            raise PolicyViolationError(
                f"Slide {slide_index} is owned by {slide.motion_owner}; morph transition is forbidden"
            )


def _strip_existing_transitions(root: ET.Element) -> None:
    for child in list(root):
        if child.tag == f"{{{_NS_P}}}transition":
            root.remove(child)
        elif child.tag == f"{{{_NS_MC}}}AlternateContent" and child.find(f".//{{{_NS_P}}}transition") is not None:
            root.remove(child)


def _build_transition_attrs(spd: str | None, adv_tm_ms: int | None, dur_ms: int | None) -> dict[str, str]:
    attrs: dict[str, str] = {}
    if spd is not None:
        if spd not in _VALID_SPEEDS:
            raise InvalidPptxError(f"Invalid transition speed {spd!r}; expected slow/med/fast")
        attrs["spd"] = spd
    if adv_tm_ms is not None:
        if isinstance(adv_tm_ms, bool) or not isinstance(adv_tm_ms, int) or adv_tm_ms < 0:
            raise InvalidPptxError(f"Invalid adv_tm_ms: {adv_tm_ms}")
        attrs["advTm"] = str(adv_tm_ms)
    if dur_ms is not None:
        if isinstance(dur_ms, bool) or not isinstance(dur_ms, int) or dur_ms < 0:
            raise InvalidPptxError(f"Invalid dur_ms: {dur_ms}")
        attrs[f"{{{_NS_P14}}}dur"] = str(dur_ms)
    return attrs


def _new_transition_el(parent: ET.Element | None, attrs: dict[str, str], use_p14: bool) -> ET.Element:
    nsmap = {"p14": _NS_P14} if (use_p14 and hasattr(ET, "LxmlError")) else None
    if parent is None:
        return ET.Element(f"{{{_NS_P}}}transition", attrs, nsmap=nsmap) if nsmap else ET.Element(f"{{{_NS_P}}}transition", attrs)
    return ET.SubElement(parent, f"{{{_NS_P}}}transition", attrs, nsmap=nsmap) if nsmap else ET.SubElement(parent, f"{{{_NS_P}}}transition", attrs)


def _make_morph_element(spec: str, attrs: dict[str, str], use_p14: bool) -> ET.Element:
    option = "byObject"
    if ":" in spec:
        candidate = spec.split(":", 1)[1].strip()
        if candidate not in _MORPH_OPTIONS:
            raise InvalidPptxError(f"Unsupported morph option: {candidate!r}")
        option = candidate
    if hasattr(ET, "LxmlError"):
        ac = ET.Element(f"{{{_NS_MC}}}AlternateContent", nsmap={"mc": _NS_MC})
        choice = ET.SubElement(ac, f"{{{_NS_MC}}}Choice", {"Requires": "p159"}, nsmap={"p159": _NS_P159})
    else:
        ac = ET.Element(f"{{{_NS_MC}}}AlternateContent")
        choice = ET.SubElement(ac, f"{{{_NS_MC}}}Choice", {"Requires": "p159"})
    tr_choice = _new_transition_el(choice, attrs, use_p14)
    ET.SubElement(tr_choice, f"{{{_NS_P159}}}morph", {"option": option})
    fb = ET.SubElement(ac, f"{{{_NS_MC}}}Fallback")
    tr_fb = _new_transition_el(fb, attrs, use_p14)
    ET.SubElement(tr_fb, f"{{{_NS_P}}}fade")
    return ac


def _make_transition_element(
    transition: str,
    spd: str | None,
    adv_tm_ms: int | None,
    dur_ms: int | None = None,
) -> ET.Element | None:
    spec = transition.strip()
    lower = spec.lower()
    if lower in {"", "none"}:
        return None
    attrs = _build_transition_attrs(spd, adv_tm_ms, dur_ms)
    use_p14 = dur_ms is not None
    if lower.startswith("morph"):
        return _make_morph_element(spec, attrs, use_p14)
    if lower not in _SIMPLE_TRANSITIONS:
        raise InvalidPptxError(f"Unsupported transition {transition!r}")
    tr = _new_transition_el(None, attrs, use_p14)
    ET.SubElement(tr, f"{{{_NS_P}}}{lower}")
    return tr


def _insert_in_schema_order(root: ET.Element, elem: ET.Element) -> None:
    """Insert <p:transition> / <mc:AlternateContent> before <p:timing>/<p:extLst>."""
    after_tags = {f"{{{_NS_P}}}cSld", f"{{{_NS_P}}}clrMapOvr"}
    insert_at = 0
    for idx, child in enumerate(root):
        if child.tag in after_tags:
            insert_at = idx + 1
    root.insert(insert_at, elem)


def set_slide_transition(
    pptx_path: Path | str,
    slide_index: int,
    transition: str,
    *,
    manifest: DeckManifest | None = None,
    spd: str | None = None,
    adv_tm_ms: int | None = None,
    dur_ms: int | None = None,
    output_pptx: Path | None = None,
) -> Path:
    """Set slide transition in a single pure-lxml pass with RAW ZIP non-target isolation."""
    pptx_path = Path(pptx_path).resolve()
    with auto_write_tx(pptx_path, manifest, "transition", output_pptx=output_pptx) as tx:
        eff_manifest = tx.manifest if tx is not None else manifest
        if eff_manifest is not None and transition.strip().lower().startswith("morph"):
            checked = detect_manual_locks(pptx_path, eff_manifest) if pptx_path.is_file() else eff_manifest
            assert_morph_allowed(checked, slide_index)
        if not pptx_path.is_file():
            raise InvalidPptxError(f"PPTX not found: {pptx_path}")
        with zipfile.ZipFile(pptx_path, "r") as zf:
            part = dict(_ordered_slide_parts(zf)).get(slide_index)
            if part is None:
                raise InvalidPptxError(f"Slide {slide_index} out of range")
            root = ET.fromstring(zf.read(part))
        _strip_existing_transitions(root)
        new_node = _make_transition_element(transition, spd, adv_tm_ms, dur_ms)
        if new_node is not None:
            _insert_in_schema_order(root, new_node)
        updated = ET.tostring(root, encoding="utf-8", xml_declaration=True)
        dest = (output_pptx or pptx_path).resolve()
        return rewrite_zip_entries_atomic(pptx_path, dest, {part: updated}, prefix=".tr_")
