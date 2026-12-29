"""L1 static preflight: OOXML integrity, CFF fonts, speech rate, WCAG (Layer L1)."""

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
from pptwf.sfnt_check import inspect_font_file, inspect_sfnt_bytes

_NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
_NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
_NS_C = "http://schemas.openxmlformats.org/drawingml/2006/chart"
_NS_M = "http://schemas.openxmlformats.org/officeDocument/2006/math"
_SLIDE_RE = re.compile(r"^ppt/slides/slide(\d+)\.xml$")
_EMBED_FONT_RE = re.compile(r"^ppt/fonts/[^/]+\.(?:fntdata|otf|ttf|ttc)$", re.I)
_HEX6_RE = re.compile(r"^[0-9A-Fa-f]{6}$")
_CJK_RE = re.compile(r"[\u4e00-\u9fff]")
_LATIN_WORD_RE = re.compile(r"[A-Za-z0-9]+")


def estimate_speech_seconds(
    text: str,
    *,
    cjk_chars_per_min: float = 220.0,
    en_words_per_min: float = 140.0,
) -> float:
    """Estimate defense narration duration in seconds for mixed CN/EN text."""
    cjk_count = len(_CJK_RE.findall(text))
    en_count = len(_LATIN_WORD_RE.findall(text))
    cjk_sec = (cjk_count / cjk_chars_per_min) * 60.0 if cjk_chars_per_min > 0 else 0.0
    en_sec = (en_count / en_words_per_min) * 60.0 if en_words_per_min > 0 else 0.0
    return round(cjk_sec + en_sec, 2)


def _channel_linear(channel_8bit: int) -> float:
    srgb = channel_8bit / 255.0
    if srgb <= 0.03928:
        return srgb / 12.92
    return ((srgb + 0.055) / 1.055) ** 2.4


def wcag_contrast_ratio(fg_hex: str, bg_hex: str) -> float:
    """Compute WCAG 2.1 contrast ratio between two #RRGGBB colors."""
    fg = fg_hex.lstrip("#")
    bg = bg_hex.lstrip("#")
    if len(fg) != 6 or len(bg) != 6:
        raise ValueError(f"Expected 6-char hex colors, got {fg_hex!r} and {bg_hex!r}")
    lum_fg = _relative_luminance(fg)
    lum_bg = _relative_luminance(bg)
    lighter, darker = max(lum_fg, lum_bg), min(lum_fg, lum_bg)
    return round((lighter + 0.05) / (darker + 0.05), 2)


def _relative_luminance(rgb_hex: str) -> float:
    r = _channel_linear(int(rgb_hex[0:2], 16))
    g = _channel_linear(int(rgb_hex[2:4], 16))
    b = _channel_linear(int(rgb_hex[4:6], 16))
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def check_wcag_pair(
    fg_hex: str,
    bg_hex: str,
    *,
    is_large_text: bool = False,
) -> tuple[bool, float]:
    """Check whether foreground/background pair meets WCAG AA."""
    ratio = wcag_contrast_ratio(fg_hex, bg_hex)
    threshold = 3.0 if is_large_text else 4.5
    return ratio >= threshold, ratio


def _check_slide_xml(slide_index: int, xml_bytes: bytes) -> tuple[list[PreflightIssue], float]:
    """Run static OOXML checks on a single slide XML payload."""
    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError as exc:
        raise InvalidPptxError(f"Malformed slide {slide_index}: {exc}") from exc

    issues: list[PreflightIssue] = []
    valid_ids = _collect_shape_ids(root)
    _check_dangling_spids(root, valid_ids, slide_index, issues)
    _check_duplicate_transitions(root, slide_index, issues)
    _check_chart_omml_morph(root, slide_index, issues)
    slide_text = " ".join(node.text or "" for node in root.iter(f"{{{_NS_A}}}t"))
    return issues, estimate_speech_seconds(slide_text)


def _collect_shape_ids(root: ET.Element) -> set[str]:
    return {
        node.attrib["id"]
        for node in root.iter(f"{{{_NS_P}}}cNvPr")
        if "id" in node.attrib
    }


def _check_dangling_spids(
    root: ET.Element,
    valid_ids: set[str],
    slide_index: int,
    issues: list[PreflightIssue],
) -> None:
    for tag in (f"{{{_NS_P}}}spTgt", f"{{{_NS_P}}}bldP"):
        for node in root.iter(tag):
            spid = node.attrib.get("spid")
            if spid and spid not in valid_ids:
                issues.append(
                    PreflightIssue(
                        code="DANGLING_SPID",
                        severity="error",
                        message=f"Slide {slide_index} references missing spid={spid}",
                        slide_index=slide_index,
                    )
                )


_NS_MC = "http://schemas.openxmlformats.org/markup-compatibility/2006"


def _check_duplicate_transitions(
    root: ET.Element,
    slide_index: int,
    issues: list[PreflightIssue],
) -> None:
    direct_trans = len(root.findall(f"{{{_NS_P}}}transition"))
    alt_trans = sum(
        1
        for ac in root.findall(f"{{{_NS_MC}}}AlternateContent")
        if ac.find(f".//{{{_NS_P}}}transition") is not None
    )
    total = direct_trans + alt_trans
    if total > 1:
        issues.append(
            PreflightIssue(
                code="DUPLICATE_TRANSITION",
                severity="error",
                message=f"Slide {slide_index} has {total} top-level <p:transition> slots",
                slide_index=slide_index,
            )
        )


def _check_chart_omml_morph(
    root: ET.Element,
    slide_index: int,
    issues: list[PreflightIssue],
) -> None:
    for frame in root.iter(f"{{{_NS_P}}}graphicFrame"):
        cnv = frame.find(f".//{{{_NS_P}}}cNvPr")
        name = cnv.attrib.get("name", "") if cnv is not None else ""
        if not name.startswith("!!"):
            continue
        has_chart = frame.find(f".//{{{_NS_C}}}chart") is not None
        has_math = (
            frame.find(f".//{{{_NS_M}}}oMath") is not None
            or frame.find(f".//{{{_NS_M}}}oMathPara") is not None
        )
        if has_chart or has_math:
            issues.append(
                PreflightIssue(
                    code="FORBIDDEN_BANG_ON_CHART_OR_OMML",
                    severity="error",
                    message=f"Slide {slide_index} uses '!!' Morph name '{name}' on Chart/OMML",
                    slide_index=slide_index,
                )
            )


def _check_fonts_and_colors(
    font_files: Iterable[Path],
    color_pairs: Iterable[tuple[str, str, bool]],
    issues: list[PreflightIssue],
) -> None:
    for font_path in font_files:
        res = inspect_font_file(font_path)
        if res.is_cff:
            issues.append(
                PreflightIssue(
                    code="CFF_OTF_FONT",
                    severity="error",
                    message=f"CFF OpenType font cannot embed in PowerPoint: {font_path.name}",
                )
            )
    for fg, bg, is_large in color_pairs:
        ok, ratio = check_wcag_pair(fg, bg, is_large_text=is_large)
        if not ok:
            issues.append(
                PreflightIssue(
                    code="WCAG_CONTRAST_LOW",
                    severity="error",
                    message=f"Contrast {ratio}:1 too low for {fg} on {bg}",
                )
            )


def _extract_slide_bg_hex(root: ET.Element) -> str | None:
    bg = root.find(f"{{{_NS_P}}}cSld/{{{_NS_P}}}bg")
    if bg is None:
        return None
    clr = bg.find(f".//{{{_NS_A}}}solidFill/{{{_NS_A}}}srgbClr")
    val = clr.attrib.get("val") if clr is not None else None
    return f"#{val}" if val and _HEX6_RE.match(val) else None


def _check_slide_srgb_contrast(root: ET.Element, slide_index: int, issues: list[PreflightIssue]) -> None:
    bg_hex = _extract_slide_bg_hex(root)
    if bg_hex is None:
        return
    checked: set[tuple[str, bool]] = set()
    for run in root.iter(f"{{{_NS_A}}}r"):
        rpr = run.find(f"{{{_NS_A}}}rPr")
        if rpr is None:
            continue
        clr = rpr.find(f"{{{_NS_A}}}solidFill/{{{_NS_A}}}srgbClr")
        val = clr.attrib.get("val") if clr is not None else None
        if not val or not _HEX6_RE.match(val):
            continue
        sz = int(rpr.attrib.get("sz", "1800"))
        key = (val.upper(), sz >= 1800)
        if key in checked:
            continue
        checked.add(key)
        ok, ratio = check_wcag_pair(f"#{val}", bg_hex, is_large_text=key[1])
        if not ok:
            issues.append(PreflightIssue("WCAG_CONTRAST_LOW", "warning", f"Slide {slide_index} text #{val} on {bg_hex} contrast {ratio}:1", slide_index))


def _check_embedded_fonts_in_zip(zf: zipfile.ZipFile, issues: list[PreflightIssue]) -> None:
    for name in zf.namelist():
        if not _EMBED_FONT_RE.match(name):
            continue
        fmt = inspect_sfnt_bytes(zf.read(name)[:4096])
        if fmt in {"cff_otf", "ttc_cff"}:
            issues.append(PreflightIssue("CFF_OTF_FONT", "error", f"Embedded CFF OpenType font cannot embed cleanly: {name}"))


def _scan_pptx_slides(pptx_path: Path, issues: list[PreflightIssue]) -> float:
    total_seconds = 0.0
    try:
        with zipfile.ZipFile(pptx_path, "r") as zf:
            _check_embedded_fonts_in_zip(zf, issues)
            slide_entries = sorted(
                (int(m.group(1)), name)
                for name in zf.namelist()
                if (m := _SLIDE_RE.match(name)) is not None
            )
            for idx, name in slide_entries:
                xml_bytes = zf.read(name)
                slide_issues, slide_sec = _check_slide_xml(idx, xml_bytes)
                _check_slide_srgb_contrast(ET.fromstring(xml_bytes), idx, slide_issues)
                issues.extend(slide_issues)
                total_seconds += slide_sec
    except zipfile.BadZipFile as exc:
        raise InvalidPptxError(f"Corrupt PPTX archive: {pptx_path}") from exc
    return round(total_seconds, 2)


def run_preflight(
    pptx_path: Path,
    *,
    font_files: Iterable[Path] = (),
    max_deck_seconds: float | None = None,
    color_pairs: Iterable[tuple[str, str, bool]] = (),
) -> PreflightReport:
    """Run full L1 static preflight on a PPTX file and optional font/color inputs."""
    if not pptx_path.is_file():
        raise InvalidPptxError(f"PPTX not found: {pptx_path}")
    issues: list[PreflightIssue] = []
    total_seconds = _scan_pptx_slides(pptx_path, issues)
    _check_fonts_and_colors(font_files, color_pairs, issues)
    if max_deck_seconds is not None and total_seconds > max_deck_seconds:
        issues.append(
            PreflightIssue(
                code="SPEECH_BUDGET_EXCEEDED",
                severity="warning",
                message=f"Estimated speech {total_seconds}s exceeds {max_deck_seconds}s budget",
            )
        )
    passed = not any(item.severity == "error" for item in issues)
    return PreflightReport(passed=passed, issues=tuple(issues), estimated_seconds=total_seconds)
