"""L1 static preflight: OOXML integrity, CFF/missing fonts, speech rate, WCAG (Layer L1)."""

from __future__ import annotations

import re
import zipfile
from pathlib import Path
from typing import Iterable

try:
    from lxml import etree as ET
except ImportError:
    import xml.etree.ElementTree as ET  # type: ignore[no-redef]

from pptwf.errors import InvalidPptxError
from pptwf.models import PreflightIssue, PreflightReport
from pptwf.sfnt_check import (
    inspect_font_file,
    inspect_sfnt_bytes,
    is_font_installed,
    list_system_installed_fonts,
    normalize_font_key,
)

_NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
_NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
_NS_C = "http://schemas.openxmlformats.org/drawingml/2006/chart"
_NS_M = "http://schemas.openxmlformats.org/officeDocument/2006/math"
_NS_MC = "http://schemas.openxmlformats.org/markup-compatibility/2006"
_SLIDE_RE = re.compile(r"^ppt/slides/slide(\d+)\.xml$")
_THEME_RE = re.compile(r"^ppt/theme/theme\d+\.xml$")
_EMBED_FONT_RE = re.compile(r"^ppt/fonts/[^/]+\.(?:fntdata|otf|ttf|ttc)$", re.I)
_FONT_TAGS = (f"{{{_NS_A}}}latin", f"{{{_NS_A}}}ea", f"{{{_NS_A}}}cs")
_HEX6_RE = re.compile(r"^[0-9A-Fa-f]{6}$")
_CJK_RE = re.compile(r"[\u4e00-\u9fff]")
_LATIN_WORD_RE = re.compile(r"[A-Za-z0-9]+")


def estimate_speech_seconds(
    text: str, *, cjk_chars_per_min: float = 220.0, en_words_per_min: float = 140.0
) -> float:
    """Estimate defense narration duration in seconds for mixed CN/EN text."""
    cjk_count = len(_CJK_RE.findall(text))
    en_count = len(_LATIN_WORD_RE.findall(text))
    cjk_sec = (cjk_count / cjk_chars_per_min) * 60.0 if cjk_chars_per_min > 0 else 0.0
    en_sec = (en_count / en_words_per_min) * 60.0 if en_words_per_min > 0 else 0.0
    return round(cjk_sec + en_sec, 2)


def _channel_linear(channel_8bit: int) -> float:
    srgb = channel_8bit / 255.0
    return srgb / 12.92 if srgb <= 0.03928 else ((srgb + 0.055) / 1.055) ** 2.4


def _relative_luminance(rgb_hex: str) -> float:
    return (
        0.2126 * _channel_linear(int(rgb_hex[0:2], 16))
        + 0.7152 * _channel_linear(int(rgb_hex[2:4], 16))
        + 0.0722 * _channel_linear(int(rgb_hex[4:6], 16))
    )


def wcag_contrast_ratio(fg_hex: str, bg_hex: str) -> float:
    """Compute WCAG 2.1 contrast ratio between two #RRGGBB colors."""
    fg, bg = fg_hex.lstrip("#"), bg_hex.lstrip("#")
    if len(fg) != 6 or len(bg) != 6:
        raise ValueError(f"Expected 6-char hex colors, got {fg_hex!r} and {bg_hex!r}")
    lum_fg, lum_bg = _relative_luminance(fg), _relative_luminance(bg)
    return round((max(lum_fg, lum_bg) + 0.05) / (min(lum_fg, lum_bg) + 0.05), 2)


def check_wcag_pair(fg_hex: str, bg_hex: str, *, is_large_text: bool = False) -> tuple[bool, float]:
    """Check whether foreground/background pair meets WCAG AA."""
    ratio = wcag_contrast_ratio(fg_hex, bg_hex)
    return ratio >= (3.0 if is_large_text else 4.5), ratio


def _check_slide_xml(slide_index: int, xml_bytes: bytes) -> tuple[list[PreflightIssue], float, ET.Element]:
    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError as exc:
        raise InvalidPptxError(f"Malformed slide {slide_index}: {exc}") from exc
    issues: list[PreflightIssue] = []
    valid_ids = {n.attrib["id"] for n in root.iter(f"{{{_NS_P}}}cNvPr") if "id" in n.attrib}
    _check_dangling_spids(root, valid_ids, slide_index, issues)
    _check_duplicate_transitions(root, slide_index, issues)
    _check_chart_omml_morph(root, slide_index, issues)
    slide_text = " ".join(node.text or "" for node in root.iter(f"{{{_NS_A}}}t"))
    return issues, estimate_speech_seconds(slide_text), root


def _check_dangling_spids(root: ET.Element, valid_ids: set[str], slide_index: int, issues: list[PreflightIssue]) -> None:
    for tag in (f"{{{_NS_P}}}spTgt", f"{{{_NS_P}}}bldP"):
        for node in root.iter(tag):
            spid = node.attrib.get("spid")
            if spid and spid not in valid_ids:
                issues.append(PreflightIssue("DANGLING_SPID", "error", f"Slide {slide_index} references missing spid={spid}", slide_index))


def _check_duplicate_transitions(root: ET.Element, slide_index: int, issues: list[PreflightIssue]) -> None:
    direct = len(root.findall(f"{{{_NS_P}}}transition"))
    alt = sum(1 for ac in root.findall(f"{{{_NS_MC}}}AlternateContent") if ac.find(f".//{{{_NS_P}}}transition") is not None)
    if direct + alt > 1:
        issues.append(PreflightIssue("DUPLICATE_TRANSITION", "error", f"Slide {slide_index} has {direct + alt} top-level <p:transition> slots", slide_index))


def _check_chart_omml_morph(root: ET.Element, slide_index: int, issues: list[PreflightIssue]) -> None:
    for frame in root.iter(f"{{{_NS_P}}}graphicFrame"):
        cnv = frame.find(f".//{{{_NS_P}}}cNvPr")
        name = cnv.attrib.get("name", "") if cnv is not None else ""
        if not name.startswith("!!"):
            continue
        has_chart = frame.find(f".//{{{_NS_C}}}chart") is not None
        has_math = frame.find(f".//{{{_NS_M}}}oMath") is not None or frame.find(f".//{{{_NS_M}}}oMathPara") is not None
        if has_chart or has_math:
            issues.append(PreflightIssue("FORBIDDEN_BANG_ON_CHART_OR_OMML", "error", f"Slide {slide_index} uses '!!' Morph name '{name}' on Chart/OMML", slide_index))


def _check_fonts_and_colors(
    font_files: Iterable[Path], color_pairs: Iterable[tuple[str, str, bool]], issues: list[PreflightIssue]
) -> None:
    for font_path in font_files:
        res = inspect_font_file(font_path)
        if res.is_cff:
            issues.append(PreflightIssue("CFF_OTF_FONT", "error", f"CFF OpenType font cannot embed in PowerPoint: {Path(font_path).name}"))
    for fg, bg, is_large in color_pairs:
        ok, ratio = check_wcag_pair(fg, bg, is_large_text=is_large)
        if not ok:
            issues.append(PreflightIssue("WCAG_CONTRAST_LOW", "error", f"Contrast {ratio}:1 too low for {fg} on {bg}"))


def _extract_slide_bg_hex(root: ET.Element) -> str | None:
    bg = root.find(f"{{{_NS_P}}}cSld/{{{_NS_P}}}bg")
    clr = bg.find(f".//{{{_NS_A}}}solidFill/{{{_NS_A}}}srgbClr") if bg is not None else None
    val = clr.attrib.get("val") if clr is not None else None
    return f"#{val}" if val and _HEX6_RE.match(val) else None


def _check_slide_srgb_contrast(root: ET.Element, slide_index: int, issues: list[PreflightIssue]) -> None:
    bg_hex = _extract_slide_bg_hex(root)
    if bg_hex is None:
        return
    checked: set[tuple[str, bool]] = set()
    for run in root.iter(f"{{{_NS_A}}}r"):
        rpr = run.find(f"{{{_NS_A}}}rPr")
        clr = rpr.find(f"{{{_NS_A}}}solidFill/{{{_NS_A}}}srgbClr") if rpr is not None else None
        val = clr.attrib.get("val") if clr is not None else None
        if not val or not _HEX6_RE.match(val) or rpr is None:
            continue
        key = (val.upper(), int(rpr.attrib.get("sz", "1800")) >= 1800)
        if key in checked:
            continue
        checked.add(key)
        ok, ratio = check_wcag_pair(f"#{val}", bg_hex, is_large_text=key[1])
        if not ok:
            issues.append(PreflightIssue("WCAG_CONTRAST_LOW", "warning", f"Slide {slide_index} text #{val} on {bg_hex} contrast {ratio}:1", slide_index))


def _collect_embedded_font_names(zf: zipfile.ZipFile, issues: list[PreflightIssue]) -> frozenset[str]:
    embedded: set[str] = set()
    for name in zf.namelist():
        if not _EMBED_FONT_RE.match(name):
            continue
        stem = Path(name).stem
        embedded.update({stem.lower(), normalize_font_key(stem)})
        if inspect_sfnt_bytes(zf.read(name)[:4096]) in {"cff_otf", "ttc_cff"}:
            issues.append(PreflightIssue("CFF_OTF_FONT", "error", f"Embedded CFF OpenType font cannot embed cleanly: {name}"))
    if "ppt/presentation.xml" in zf.namelist():
        pres = ET.fromstring(zf.read("ppt/presentation.xml"))
        for el in pres.findall(f".//{{{_NS_P}}}embeddedFontLst/{{{_NS_P}}}embeddedFont/{{{_NS_P}}}font"):
            tf = el.attrib.get("typeface", "").strip()
            if tf:
                embedded.update({tf.lower(), normalize_font_key(tf)})
    return frozenset(embedded)


def _collect_root_fonts(root: ET.Element, refs: set[str]) -> None:
    for tag in _FONT_TAGS:
        for node in root.iter(tag):
            tf = node.attrib.get("typeface", "").strip()
            if tf and not tf.startswith(("+mj-", "+mn-")):
                refs.add(tf)


def _collect_referenced_fonts(roots: Iterable[ET.Element]) -> set[str]:
    refs: set[str] = set()
    for root in roots:
        _collect_root_fonts(root, refs)
    return refs


def _collect_theme_scheme_fonts(zf: zipfile.ZipFile, refs: set[str]) -> None:
    for name in [n for n in zf.namelist() if _THEME_RE.match(n)]:
        root = ET.fromstring(zf.read(name))
        for scheme in root.findall(f".//{{{_NS_A}}}fontScheme"):
            _collect_root_fonts(scheme, refs)


def _audit_missing_fonts(
    referenced: set[str], embedded: frozenset[str], installed: frozenset[str], issues: list[PreflightIssue]
) -> None:
    available = installed | embedded
    for font_name in sorted(referenced):
        if not is_font_installed(font_name, available):
            issues.append(PreflightIssue("MISSING_FONT", "warning", f"Referenced font not installed or embedded: {font_name}"))


def _scan_pptx_slides(
    pptx_path: Path, issues: list[PreflightIssue], installed_fonts: frozenset[str]
) -> float:
    total_seconds = 0.0
    slide_roots: list[ET.Element] = []
    try:
        with zipfile.ZipFile(pptx_path, "r") as zf:
            embedded = _collect_embedded_font_names(zf, issues)
            slide_entries = sorted(
                (int(m.group(1)), name)
                for name in zf.namelist()
                if (m := _SLIDE_RE.match(name)) is not None
            )
            for idx, name in slide_entries:
                slide_issues, slide_sec, root = _check_slide_xml(idx, zf.read(name))
                _check_slide_srgb_contrast(root, idx, slide_issues)
                issues.extend(slide_issues)
                slide_roots.append(root)
                total_seconds += slide_sec
            refs = _collect_referenced_fonts(slide_roots)
            _collect_theme_scheme_fonts(zf, refs)
            _audit_missing_fonts(refs, embedded, installed_fonts, issues)
    except zipfile.BadZipFile as exc:
        raise InvalidPptxError(f"Corrupt PPTX archive: {pptx_path}") from exc
    return round(total_seconds, 2)


def run_preflight(
    pptx_path: Path | str,
    *,
    font_files: Iterable[Path] = (),
    max_deck_seconds: float | None = None,
    color_pairs: Iterable[tuple[str, str, bool]] = (),
    installed_fonts: Iterable[str] | None = None,
) -> PreflightReport:
    """Run full L1 static preflight on a PPTX file and optional font/color inputs."""
    path = Path(pptx_path)
    if not path.is_file():
        raise InvalidPptxError(f"PPTX not found: {path}")
    issues: list[PreflightIssue] = []
    font_set = (
        frozenset(f.lower() for f in installed_fonts) | frozenset(normalize_font_key(f) for f in installed_fonts)
        if installed_fonts is not None
        else list_system_installed_fonts()
    )
    total_seconds = _scan_pptx_slides(path, issues, font_set)
    _check_fonts_and_colors(font_files, color_pairs, issues)
    if max_deck_seconds is not None and total_seconds > max_deck_seconds:
        issues.append(PreflightIssue("SPEECH_BUDGET_EXCEEDED", "warning", f"Estimated speech {total_seconds}s exceeds {max_deck_seconds}s budget"))
    passed = not any(item.severity == "error" for item in issues)
    return PreflightReport(passed=passed, issues=tuple(issues), estimated_seconds=total_seconds)
