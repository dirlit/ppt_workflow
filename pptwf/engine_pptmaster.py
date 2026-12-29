"""DI subprocess adapter for external unmodified ppt-master v8.2 (Layer L3)."""

from __future__ import annotations

import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Sequence

from pptwf.errors import EngineMissingError, PptwfError
from pptwf.models import EnginePaths

RunnerFn = Callable[[Sequence[str], Path], subprocess.CompletedProcess[str]]

_SCRIPTS_ROOT = Path("skills") / "ppt-master" / "scripts"


@dataclass(frozen=True)
class PptMasterResult:
    """Captured result from invoking an external ppt-master CLI tool."""

    command: tuple[str, ...]
    returncode: int
    stdout: str
    stderr: str
    output_path: Path | None = None


def _default_runner(cmd: Sequence[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        list(cmd),
        cwd=str(cwd),
        capture_output=True,
        text=True,
        check=False,
    )


class PptMasterEngine:
    """Thin read-only wrapper around external intact ppt-master v8.2 scripts."""

    def __init__(
        self,
        paths: EnginePaths,
        *,
        python_exe: str = "python",
        runner: RunnerFn | None = None,
    ) -> None:
        self._paths = paths
        self._python_exe = python_exe
        self._runner = runner or _default_runner

    def _require_engine_dir(self) -> Path:
        engine_dir = self._paths.ppt_master_dir
        if engine_dir is None or not engine_dir.is_dir():
            raise EngineMissingError(
                "External ppt-master v8.2 directory not configured or missing"
            )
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
        return PptMasterResult(
            command=cmd,
            returncode=proc.returncode,
            stdout=proc.stdout,
            stderr=proc.stderr,
            output_path=output_path,
        )

    def check_svg_quality(
        self,
        project_dir: Path,
        *,
        quick_generate: bool = True,
    ) -> PptMasterResult:
        """Run ppt-master final SVG quality checker to generate export receipt."""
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
        return self._run_tool(
            "pptx_to_svg.py",
            [str(reference_pptx), "-o", str(output_dir)],
            output_path=output_dir,
        )

    def validate_opc(self, pptx_path: Path) -> PptMasterResult:
        """Run ppt-master OPC package structural validation."""
        return self._run_tool("pptx_opc_validation.py", [str(pptx_path)], output_path=pptx_path)
