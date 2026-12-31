"""Allowlisted DI adapter for external OfficeCLI v1.0.169 (Layer L3)."""

from __future__ import annotations

import os
import subprocess
import tempfile
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Sequence

try:
    from lxml import etree as ET
except ImportError:
    import xml.etree.ElementTree as ET  # type: ignore[no-redef]

from pptwf.errors import EngineMissingError, PolicyViolationError, PptwfError
from pptwf.models import DeckManifest, EnginePaths
from pptwf.paths import load_sidecar_lock, resolve_officecli_spec, verify_locked_binary

RunnerFn = Callable[[Sequence[str], Path], subprocess.CompletedProcess[str]]
_PROTECTED_OWNERS = frozenset({"effect-transplant", "manual-locked"})
_ALLOWED_SUBCOMMANDS = frozenset({"create", "add", "set", "validate", "save", "close"})
_NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"


@dataclass(frozen=True)
class OfficeCliResult:
    """Captured result from an allowlisted OfficeCLI invocation."""

    command: tuple[str, ...]
    returncode: int
    stdout: str
    stderr: str


def _default_runner(cmd: Sequence[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    env = {
        **os.environ,
        "OFFICECLI_SKIP_UPDATE": "1",
        "OFFICECLI_NO_AUTO_RESIDENT": "1",
        "DOTNET_SYSTEM_GLOBALIZATION_INVARIANT": os.environ.get("DOTNET_SYSTEM_GLOBALIZATION_INVARIANT", "1"),
    }
    return subprocess.run(
        list(cmd),
        cwd=str(cwd),
        capture_output=True,
        text=True,
        env=env,
        check=False,
    )


class OfficeCliEngine:
    """Strict allowlist wrapper for OfficeCLI offline OOXML enhancements."""

    def __init__(
        self,
        paths: EnginePaths,
        *,
        runner: RunnerFn | None = None,
        verify_sha256: bool = True,
        platform_name: str | None = None,
        machine: str | None = None,
    ) -> None:
        self._paths = paths
        self._runner = runner or _default_runner
        self._verify_sha256 = verify_sha256
        self._platform_name = platform_name
        self._machine = machine
        self._verified_key: tuple[Path, int, int] | None = None

    def _resolve_binary(self) -> Path:
        binary = self._paths.officecli_bin
        if binary is None or not binary.is_file():
            raise EngineMissingError("External OfficeCLI binary not found")
        if self._verify_sha256 and self._paths.sidecar_lock is not None:
            st = binary.stat()
            cache_key = (binary, st.st_mtime_ns, st.st_size)
            if self._verified_key != cache_key:
                lock = load_sidecar_lock(self._paths.sidecar_lock)
                expected = resolve_officecli_spec(
                    lock, platform_name=self._platform_name, machine=self._machine
                ).get("sha256", "")
                if not expected:
                    raise EngineMissingError(f"No locked SHA-256 in sidecar.lock.json for {binary.name}")
                verify_locked_binary(binary, expected)
                self._verified_key = cache_key
        return binary

    def _exec(self, subcommand: str, args: Sequence[str], cwd: Path) -> OfficeCliResult:
        if subcommand not in _ALLOWED_SUBCOMMANDS:
            raise PolicyViolationError(f"OfficeCLI subcommand not allowlisted: {subcommand}")
        binary = self._resolve_binary()
        cmd = (str(binary), subcommand, *args)
        proc = self._runner(cmd, cwd)
        if proc.returncode != 0:
            detail = proc.stderr.strip() or proc.stdout.strip()
            raise PptwfError(f"OfficeCLI {subcommand} failed ({proc.returncode}): {detail}", code="OFFICECLI_FAILED")
        return OfficeCliResult(
            command=cmd,
            returncode=proc.returncode,
            stdout=proc.stdout,
            stderr=proc.stderr,
        )

    def close(self, pptx_path: Path) -> OfficeCliResult:
        """Flush and release any OfficeCLI background resident for pptx_path."""
        pptx_path = pptx_path.resolve()
        return self._exec("close", [str(pptx_path)], pptx_path.parent)

    def validate(self, pptx_path: Path) -> OfficeCliResult:
        """Run OfficeCLI offline OOXML schema validation and release any resident handle."""
        pptx_path = pptx_path.resolve()
        try:
            return self._exec("validate", [str(pptx_path)], pptx_path.parent)
        finally:
            self._runner((str(self._resolve_binary()), "close", str(pptx_path)), pptx_path.parent)

    def add_glb_3d(
        self,
        pptx_path: Path,
        slide_index: int,
        glb_path: Path,
        model_id: str,
        *,
        rot_xyz: tuple[float, float, float] = (0.0, 0.0, 0.0),
        box_cm: tuple[float, float, float, float] = (10.0, 4.0, 10.0, 9.0),
    ) -> OfficeCliResult:
        """Insert native .glb 3D model, flush resident, and tag !!wf3d_<id> for Morph."""
        pptx_path, glb_path = pptx_path.resolve(), glb_path.resolve()
        rx, ry, rz = rot_xyz
        x_cm, y_cm, w_cm, h_cm = box_cm
        args = [
            str(pptx_path),
            f"/slide[{slide_index}]",
            "--type",
            "model3d",
            "--prop",
            f"src={glb_path}",
            "--prop",
            f"x={x_cm}cm",
            "--prop",
            f"y={y_cm}cm",
            "--prop",
            f"width={w_cm}cm",
            "--prop",
            f"height={h_cm}cm",
            "--prop",
            f"rotation={rx},{ry},{rz}",
        ]
        res = self._exec("add", args, pptx_path.parent)
        self.close(pptx_path)
        _stamp_last_model3d_name(pptx_path, slide_index, f"!!wf3d_{model_id}")
        return res

    def add_slide_zoom(
        self,
        pptx_path: Path,
        source_slide: int,
        target_slide: int,
        *,
        box_cm: tuple[float, float, float, float] = (18.0, 5.0, 8.0, 4.5),
    ) -> OfficeCliResult:
        """Insert a native Slide Zoom navigation tile using verified target= prop."""
        pptx_path = pptx_path.resolve()
        x_cm, y_cm, w_cm, h_cm = box_cm
        args = [
            str(pptx_path),
            f"/slide[{source_slide}]",
            "--type",
            "zoom",
            "--prop",
            f"target={target_slide}",
            "--prop",
            f"x={x_cm}cm",
            "--prop",
            f"y={y_cm}cm",
            "--prop",
            f"width={w_cm}cm",
            "--prop",
            f"height={h_cm}cm",
        ]
        res = self._exec("add", args, pptx_path.parent)
        self.close(pptx_path)
        return res

    def set_chart_by_series(
        self,
        pptx_path: Path,
        slide_index: int,
        chart_index: int = 1,
        *,
        effect: str = "wipe",
        duration_ms: int = 500,
    ) -> OfficeCliResult:
        """Apply native chartBuild=series reveal animation on an embedded Excel chart."""
        pptx_path = pptx_path.resolve()
        args = [
            str(pptx_path),
            f"/slide[{slide_index}]/chart[{chart_index}]",
            "--type",
            "animation",
            "--prop",
            f"effect={effect}",
            "--prop",
            "class=entrance",
            "--prop",
            "chartBuild=series",
            "--prop",
            "trigger=afterPrevious",
            "--prop",
            f"duration={duration_ms}",
        ]
        res = self._exec("add", args, pptx_path.parent)
        self.close(pptx_path)
        return res

    def set_transition(
        self,
        pptx_path: Path,
        slide_index: int,
        transition: str,
        *,
        manifest: DeckManifest | None = None,
    ) -> OfficeCliResult:
        """Set slide transition while hard-blocking morph on protected slides."""
        pptx_path = pptx_path.resolve()
        if manifest is not None and transition.strip().lower().startswith("morph"):
            _assert_morph_allowed(manifest, slide_index)
        args = [
            str(pptx_path),
            f"/slide[{slide_index}]",
            "--prop",
            f"transition={transition}",
        ]
        res = self._exec("set", args, pptx_path.parent)
        self.close(pptx_path)
        return res


def _assert_morph_allowed(manifest: DeckManifest, slide_index: int) -> None:
    for slide in manifest.slides:
        if slide.slide_index == slide_index and slide.motion_owner in _PROTECTED_OWNERS:
            raise PolicyViolationError(
                f"Slide {slide_index} is owned by {slide.motion_owner}; morph transition is forbidden"
            )


def _resolve_slide_part_by_order(zin: zipfile.ZipFile, slide_index: int) -> str:
    """Map 1-based presentation slide order to actual ppt/slides/slideN.xml part."""
    fallback = f"ppt/slides/slide{slide_index}.xml"
    names = set(zin.namelist())
    if "ppt/presentation.xml" not in names or "ppt/_rels/presentation.xml.rels" not in names:
        return fallback
    pres = ET.fromstring(zin.read("ppt/presentation.xml"))
    sld_ids = pres.findall(f".//{{{_NS_P}}}sldId")
    if not (1 <= slide_index <= len(sld_ids)):
        return fallback
    rid = sld_ids[slide_index - 1].attrib.get("{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id")
    rels = ET.fromstring(zin.read("ppt/_rels/presentation.xml.rels"))
    for rel in rels:
        if rel.attrib.get("Id") == rid:
            tgt = rel.attrib.get("Target", "").lstrip("/")
            return tgt if tgt.startswith("ppt/") else f"ppt/{tgt}"
    return fallback


def _stamp_last_model3d_name(pptx_path: Path, slide_index: int, shape_name: str) -> None:
    """Stamp !!wf3d_<id> onto the most recently inserted 3D model element on slide."""
    if not pptx_path.is_file():
        return
    with zipfile.ZipFile(pptx_path, "r") as zin:
        part = _resolve_slide_part_by_order(zin, slide_index)
        if part not in zin.namelist():
            return
        root = ET.fromstring(zin.read(part))
        target_cnv = _find_last_model3d_cnvpr(root)
        if target_cnv is None:
            return
        target_cnv.attrib["name"] = shape_name
        updated = ET.tostring(root, encoding="utf-8", xml_declaration=True)
        entries = [(info, updated if info.filename == part else zin.read(info.filename)) for info in zin.infolist()]
    _write_entries_atomic(pptx_path, entries)


def _find_last_model3d_cnvpr(root: ET.Element) -> ET.Element | None:
    candidates: list[ET.Element] = []
    for node in root.iter():
        if node.tag.endswith("}model3d") or node.tag.endswith("}sp3d"):
            cnv = node.find(f".//{{{_NS_P}}}cNvPr")
            if cnv is not None:
                candidates.append(cnv)
    if candidates:
        return candidates[-1]
    pics = list(root.iter(f"{{{_NS_P}}}pic"))
    if pics:
        return pics[-1].find(f".//{{{_NS_P}}}cNvPr")
    return None


def _write_entries_atomic(pptx_path: Path, entries: Sequence[tuple[zipfile.ZipInfo, bytes]]) -> None:
    fd, tmp_name = tempfile.mkstemp(dir=str(pptx_path.parent), prefix=".m3d_", suffix=".pptx")
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        with zipfile.ZipFile(tmp_path, "w", compression=zipfile.ZIP_DEFLATED) as zout:
            for info, payload in entries:
                zout.writestr(info, payload)
        os.replace(tmp_path, pptx_path)
    except BaseException:
        if tmp_path.exists():
            tmp_path.unlink()
        raise
