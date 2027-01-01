"""DI subprocess adapter for external unmodified ppt-master v8.2 (Layer L3)."""

from __future__ import annotations

import json
import subprocess
import sys
import zipfile
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Sequence

try:
    from lxml import etree as ET
except ImportError:
    import xml.etree.ElementTree as ET  # type: ignore[no-redef]

from pptwf.errors import EngineMissingError, InvalidPptxError, PptwfError
from pptwf.models import EnginePaths, MultiRefStylePlan, RefStyleProfile

RunnerFn = Callable[[Sequence[str], Path], subprocess.CompletedProcess[str]]

_SCRIPTS_ROOT = Path("skills") / "ppt-master" / "scripts"
_NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
_NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
_PALETTE_SLOTS = ("dk1", "lt1", "dk2", "lt2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6")


@dataclass(frozen=True)
class PptMasterResult:
    """Captured result from invoking an external ppt-master CLI tool."""

    command: tuple[str, ...]
    returncode: int
    stdout: str
    stderr: str
    output_path: Path | None = None


def _default_runner(cmd: Sequence[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(list(cmd), cwd=str(cwd), capture_output=True, text=True, check=False)


def _resolve_project_dir(path: Path, *, require_svgs: bool = True) -> Path:
    """Resolve either project root (containing svg_output/*.svg) or svg_output dir itself."""
    resolved = path.resolve()
    if not resolved.is_dir():
        raise InvalidPptxError(
            f"SVG project directory not found: {resolved}; expected a project root containing svg_output/*.svg"
        )
    sub = resolved / "svg_output"
    if sub.is_dir() and any(sub.glob("*.svg")):
        return resolved
    if any(resolved.glob("*.svg")) and not sub.is_dir() and (resolved.parent / "svg_output").is_dir():
        return resolved.parent
    if not require_svgs:
        return resolved
    raise InvalidPptxError(
        f"No *.svg files found under {resolved / 'svg_output'}; pass a project root containing svg_output/*.svg"
    )


class PptMasterEngine:
    """Thin read-only wrapper around external intact ppt-master v8.2 scripts."""

    def __init__(
        self,
        paths: EnginePaths,
        *,
        python_exe: str = sys.executable,
        runner: RunnerFn | None = None,
    ) -> None:
        self._paths = paths
        self._python_exe = python_exe
        self._runner = runner or _default_runner

    def _require_engine_dir(self) -> Path:
        engine_dir = self._paths.ppt_master_dir
        if engine_dir is None or not engine_dir.is_dir():
            raise EngineMissingError("External ppt-master v8.2 directory not configured or missing")
        return engine_dir

    def _run_tool(
        self,
        script_name: str,
        args: Sequence[str],
        *,
        output_path: Path | None = None,
    ) -> PptMasterResult:
        engine_dir = self._require_engine_dir()
        script_path = engine_dir / _SCRIPTS_ROOT / script_name
        if not script_path.is_file():
            raise EngineMissingError(f"ppt-master script not found: {script_path}")
        cmd = (self._python_exe, str(script_path), *args)
        proc = self._runner(cmd, engine_dir)
        if proc.returncode != 0:
            detail = proc.stderr.strip() or proc.stdout.strip()
            raise PptwfError(f"ppt-master failed ({proc.returncode}): {detail}", code="PPT_MASTER_FAILED")
        return PptMasterResult(cmd, proc.returncode, proc.stdout, proc.stderr, output_path)

    def check_svg_quality(self, project_dir: Path, *, quick_generate: bool = True) -> PptMasterResult:
        """Run ppt-master final SVG quality checker to generate export receipt."""
        project_dir = _resolve_project_dir(project_dir, require_svgs=self._runner is _default_runner)
        args = [str(project_dir), "--canonical-authoring", "--stage", "final", "--receipt", "json"]
        if quick_generate:
            args.insert(1, "--quick-generate")
        return self._run_tool("svg_quality_checker.py", args)

    def svg_to_pptx(
        self,
        project_dir: Path,
        output_pptx: Path,
        *,
        native_charts_and_tables: bool = True,
        transition: str = "fade",
        animation: str | None = None,
        source_subdir: str | None = None,
        quick_generate: bool | None = None,
        primary_language: str = "zh-CN",
    ) -> PptMasterResult:
        """Compile SVG project directory to native DrawingML PPTX via ppt-master."""
        project_dir = _resolve_project_dir(project_dir, require_svgs=self._runner is _default_runner)
        output_pptx = output_pptx.resolve()
        use_quick = (not (project_dir / "spec_lock.md").is_file()) if quick_generate is None else quick_generate
        if use_quick:
            self.check_svg_quality(project_dir, quick_generate=True)
        args = [str(project_dir), "-o", str(output_pptx), "-t", transition, "-q", "--primary-language", primary_language]
        if use_quick:
            args.append("--quick-generate")
        if native_charts_and_tables:
            args.append("--native-charts-and-tables")
        if animation:
            args.extend(["-a", animation])
        if source_subdir:
            args.extend(["-s", source_subdir])
        return self._run_tool("svg_to_pptx.py", args, output_path=output_pptx)

    def clone_reference(self, reference_pptx: Path, output_dir: Path) -> PptMasterResult:
        """Extract reference template structure to SVG via ppt-master without mutating source."""
        reference_pptx, output_dir = reference_pptx.resolve(), output_dir.resolve()
        return self._run_tool("pptx_to_svg.py", [str(reference_pptx), "-o", str(output_dir)], output_path=output_dir)

    def validate_opc(self, pptx_path: Path) -> PptMasterResult:
        """Run ppt-master OPC package structural validation."""
        pptx_path = pptx_path.resolve()
        return self._run_tool("pptx_opc_validation.py", [str(pptx_path)], output_path=pptx_path)

    def apply_style_blend(self, plan: MultiRefStylePlan, project_dir: Path, output_pptx: Path) -> PptMasterResult:
        """Serialize MultiRefStylePlan to style_blend.json and invoke ppt-master compile."""
        project_dir, output_pptx = project_dir.resolve(), output_pptx.resolve()
        project_dir.mkdir(parents=True, exist_ok=True)
        write_style_blend_json(plan, project_dir / "style_blend.json")
        return self.svg_to_pptx(project_dir, output_pptx)


def _extract_color_hex(slot_el: ET.Element | None) -> str:
    if slot_el is None:
        return ""
    srgb = slot_el.find(f"{{{_NS_A}}}srgbClr")
    if srgb is not None and srgb.attrib.get("val"):
        return f"#{srgb.attrib['val'].upper()}"
    sys_clr = slot_el.find(f"{{{_NS_A}}}sysClr")
    if sys_clr is not None and sys_clr.attrib.get("lastClr"):
        return f"#{sys_clr.attrib['lastClr'].upper()}"
    return ""


def _extract_font_face(group_el: ET.Element | None) -> str:
    if group_el is None:
        return ""
    for tag in (f"{{{_NS_A}}}ea", f"{{{_NS_A}}}latin"):
        node = group_el.find(tag)
        if node is not None and node.attrib.get("typeface"):
            return node.attrib["typeface"]
    return ""


def _parse_theme_xml(xml_bytes: bytes) -> tuple[tuple[tuple[str, str], ...], str, str]:
    t_root = ET.fromstring(xml_bytes)
    palette: list[tuple[str, str]] = []
    clr = t_root.find(f".//{{{_NS_A}}}clrScheme")
    if clr is not None:
        for slot in _PALETTE_SLOTS:
            val = _extract_color_hex(clr.find(f"{{{_NS_A}}}{slot}"))
            if val:
                palette.append((slot, val))
    f_scheme = t_root.find(f".//{{{_NS_A}}}fontScheme")
    major = _extract_font_face(f_scheme.find(f"{{{_NS_A}}}majorFont")) if f_scheme is not None else ""
    minor = _extract_font_face(f_scheme.find(f"{{{_NS_A}}}minorFont")) if f_scheme is not None else ""
    return tuple(palette), major, minor


def _parse_slide_size(xml_bytes: bytes) -> tuple[int, int]:
    p_root = ET.fromstring(xml_bytes)
    sz = p_root.find(f"{{{_NS_P}}}sldSz")
    if sz is None:
        return (12192000, 6858000)
    return (int(sz.attrib.get("cx", "12192000")), int(sz.attrib.get("cy", "6858000")))


def _parse_layout_names(zf: zipfile.ZipFile, names: set[str]) -> tuple[str, ...]:
    out: list[str] = []
    for name in sorted(n for n in names if n.startswith("ppt/slideLayouts/slideLayout") and n.endswith(".xml")):
        l_root = ET.fromstring(zf.read(name))
        csld = l_root.find(f"{{{_NS_P}}}cSld")
        label = csld.attrib.get("name", "") if csld is not None else ""
        out.append(label or Path(name).stem)
    return tuple(out)


def _collect_slide_counts(s_root: ET.Element, colors: Counter[str], fonts: Counter[str]) -> None:
    for clr in s_root.iter(f"{{{_NS_A}}}srgbClr"):
        val = (clr.attrib.get("val") or "").strip().upper()
        if val:
            colors[f"#{val}"] += 1
    for node in (*s_root.iter(f"{{{_NS_A}}}latin"), *s_root.iter(f"{{{_NS_A}}}ea")):
        tf = (node.attrib.get("typeface") or "").strip()
        if tf and not tf.startswith("+"):
            fonts[tf] += 1


def _scan_slide_styles(zf: zipfile.ZipFile, names: set[str]) -> tuple[tuple[tuple[str, int], ...], tuple[tuple[str, int], ...]]:
    colors: Counter[str] = Counter()
    fonts: Counter[str] = Counter()
    for part in sorted(n for n in names if n.startswith("ppt/slides/slide") and n.endswith(".xml")):
        _collect_slide_counts(ET.fromstring(zf.read(part)), colors, fonts)
    top_colors = tuple(sorted(colors.items(), key=lambda kv: (-kv[1], kv[0]))[:16])
    top_fonts = tuple(sorted(fonts.items(), key=lambda kv: (-kv[1], kv[0]))[:16])
    return top_colors, top_fonts


def extract_ref_style(pptx_path: Path | str) -> RefStyleProfile:
    """Extract theme palette/fonts, slide hardcoded colors/fonts, slide size, and layout names."""
    path = Path(pptx_path)
    if not path.is_file():
        raise InvalidPptxError(f"Reference PPTX not found: {path}")
    palette: tuple[tuple[str, str], ...] = ()
    major_font, minor_font, slide_size = "", "", (12192000, 6858000)
    with zipfile.ZipFile(path, "r") as zf:
        names = set(zf.namelist())
        if "ppt/theme/theme1.xml" in names:
            palette, major_font, minor_font = _parse_theme_xml(zf.read("ppt/theme/theme1.xml"))
        if "ppt/presentation.xml" in names:
            slide_size = _parse_slide_size(zf.read("ppt/presentation.xml"))
        layouts = _parse_layout_names(zf, names)
        slide_colors, slide_fonts = _scan_slide_styles(zf, names)
    return RefStyleProfile(path, palette, major_font, minor_font, slide_size, layouts, slide_colors, slide_fonts)


def _merge_palette(profiles: list[RefStyleProfile], conflicts: list[str]) -> tuple[tuple[str, str], ...]:
    merged: dict[str, str] = {}
    owners: dict[str, str] = {}
    for idx, prof in enumerate(profiles):
        for slot, color in prof.palette:
            if slot not in merged:
                merged[slot] = color
                owners[slot] = prof.source_pptx.name
                continue
            if merged[slot] != color:
                conflicts.append(
                    f"palette.{slot}: kept {merged[slot]} from {owners[slot]}, "
                    f"skipped {color} from {prof.source_pptx.name} (ref#{idx + 1})"
                )
    return tuple(merged.items())


def _merge_font(current: str, candidate: str, field: str, source_name: str, ref_num: int, conflicts: list[str]) -> str:
    if not candidate:
        return current
    if not current:
        return candidate
    if candidate != current:
        conflicts.append(f"{field}: kept {current}, skipped {candidate} from {source_name} (ref#{ref_num})")
    return current


def _merge_counts(profiles: list[RefStyleProfile], attr: str) -> tuple[tuple[str, int], ...]:
    merged: Counter[str] = Counter()
    for prof in profiles:
        for key, cnt in getattr(prof, attr):
            merged[key] += cnt
    return tuple(sorted(merged.items(), key=lambda kv: (-kv[1], kv[0]))[:16])


def blend_ref_styles(ref_paths: Sequence[Path], *, weights: Sequence[float] | None = None) -> MultiRefStylePlan:
    """Blend 1..N reference .pptx styles (primary wins, secondaries fill gaps, log conflicts)."""
    if not ref_paths:
        raise InvalidPptxError("At least one reference .pptx is required")
    ordered_paths = [Path(p) for p in ref_paths]
    if weights is not None:
        if len(weights) != len(ref_paths):
            raise ValueError("weights length must match ref_paths length")
        ordered_paths = [p for _, p in sorted(zip(weights, ordered_paths), key=lambda pair: pair[0], reverse=True)]
    profiles = [extract_ref_style(p) for p in ordered_paths]
    conflicts: list[str] = []
    palette = _merge_palette(profiles, conflicts)
    major, minor, size = profiles[0].major_font, profiles[0].minor_font, profiles[0].slide_size_emu
    layouts = list(dict.fromkeys(profiles[0].layout_names))
    for idx, prof in enumerate(profiles[1:], start=2):
        major = _merge_font(major, prof.major_font, "major_font", prof.source_pptx.name, idx, conflicts)
        minor = _merge_font(minor, prof.minor_font, "minor_font", prof.source_pptx.name, idx, conflicts)
        if prof.slide_size_emu != size:
            conflicts.append(f"slide_size_emu: kept {size}, skipped {prof.slide_size_emu} from {prof.source_pptx.name} (ref#{idx})")
        layouts.extend(name for name in prof.layout_names if name not in layouts)
    slide_colors = _merge_counts(profiles, "slide_colors")
    slide_fonts = _merge_counts(profiles, "slide_fonts")
    return MultiRefStylePlan(tuple(ordered_paths), palette, major, minor, size, tuple(layouts), tuple(conflicts), slide_colors, slide_fonts)


def write_style_blend_json(plan: MultiRefStylePlan, out_json: Path) -> Path:
    """Serialize MultiRefStylePlan to a JSON artifact for ppt-master consumption."""
    out_json = Path(out_json)
    out_json.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "sources": [str(p) for p in plan.sources],
        "palette": dict(plan.palette),
        "major_font": plan.major_font,
        "minor_font": plan.minor_font,
        "slide_size_emu": list(plan.slide_size_emu),
        "layout_names": list(plan.layout_names),
        "conflicts": list(plan.conflicts),
        "slide_colors": dict(plan.slide_colors),
        "slide_fonts": dict(plan.slide_fonts),
    }
    out_json.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return out_json
