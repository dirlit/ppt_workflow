"""Allowlisted DI adapter for external OfficeCLI v1.0.169 (Layer L3)."""

from __future__ import annotations

import os
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Sequence

from pptwf.errors import EngineMissingError, PolicyViolationError, PptwfError
from pptwf.models import DeckManifest, EnginePaths
from pptwf.ooxml_guard import (
    restore_implicit_morph_renames,
    restore_non_target_slides,
    snapshot_non_target_slides,
    snapshot_slide_cnvpr_names,
    stamp_new_model3d_anchor,
)
from pptwf.paths import load_sidecar_lock, resolve_officecli_spec, verify_locked_binary

RunnerFn = Callable[[Sequence[str], Path], subprocess.CompletedProcess[str]]
_PROTECTED_OWNERS = frozenset({"effect-transplant", "manual-locked"})
_ALLOWED_SUBCOMMANDS = frozenset({"create", "add", "set", "validate", "save", "close"})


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
        """Insert native .glb 3D model, isolate blast radius, and stamp new !!wf3d_<id>."""
        pptx_path, glb_path = pptx_path.resolve(), glb_path.resolve()
        non_target = snapshot_non_target_slides(pptx_path, slide_index)
        before_ids = frozenset(snapshot_slide_cnvpr_names(pptx_path, slide_index).keys())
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
        restore_non_target_slides(pptx_path, non_target)
        stamp_new_model3d_anchor(pptx_path, slide_index, before_ids, model_id)
        return res

    def add_slide_zoom(
        self,
        pptx_path: Path,
        source_slide: int,
        target_slide: int,
        *,
        box_cm: tuple[float, float, float, float] = (18.0, 5.0, 8.0, 4.5),
    ) -> OfficeCliResult:
        """Insert a native Slide Zoom navigation tile with non-target slide isolation."""
        pptx_path = pptx_path.resolve()
        non_target = snapshot_non_target_slides(pptx_path, source_slide)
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
        restore_non_target_slides(pptx_path, non_target)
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
        """Apply native chartBuild=series reveal animation with non-target isolation."""
        pptx_path = pptx_path.resolve()
        non_target = snapshot_non_target_slides(pptx_path, slide_index)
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
        restore_non_target_slides(pptx_path, non_target)
        return res

    def set_transition(
        self,
        pptx_path: Path,
        slide_index: int,
        transition: str,
        *,
        manifest: DeckManifest | None = None,
    ) -> OfficeCliResult:
        """Set slide transition with blast-radius isolation and morph !! rename guard."""
        pptx_path = pptx_path.resolve()
        is_morph = transition.strip().lower().startswith("morph")
        if manifest is not None and is_morph:
            _assert_morph_allowed(manifest, slide_index)
        non_target = snapshot_non_target_slides(pptx_path, slide_index)
        orig_names = snapshot_slide_cnvpr_names(pptx_path, slide_index) if is_morph else {}
        args = [
            str(pptx_path),
            f"/slide[{slide_index}]",
            "--prop",
            f"transition={transition}",
        ]
        res = self._exec("set", args, pptx_path.parent)
        self.close(pptx_path)
        restore_non_target_slides(pptx_path, non_target)
        if is_morph and orig_names:
            restore_implicit_morph_renames(pptx_path, slide_index, orig_names)
        return res


def _assert_morph_allowed(manifest: DeckManifest, slide_index: int) -> None:
    for slide in manifest.slides:
        if slide.slide_index == slide_index and slide.motion_owner in _PROTECTED_OWNERS:
            raise PolicyViolationError(
                f"Slide {slide_index} is owned by {slide.motion_owner}; morph transition is forbidden"
            )
