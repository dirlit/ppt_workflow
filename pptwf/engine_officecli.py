"""Allowlisted DI adapter for external OfficeCLI + protected raw batch & pure-lxml fast paths (Layer L3)."""

from __future__ import annotations

import json
import os
import re
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

from pptwf.errors import EngineMissingError, ManualLockError, PolicyViolationError, PptwfError
from pptwf.models import DeckManifest, EnginePaths
from pptwf.ooxml_graft import detect_manual_locks
from pptwf.ooxml_guard import (
    restore_non_target_slides,
    snapshot_non_target_slides,
    snapshot_slide_cnvpr_names,
    snapshot_slides_except,
    stamp_new_model3d_anchor,
)
from pptwf.transitions import assert_morph_allowed, set_slide_transition

RunnerFn = Callable[[Sequence[str], Path], subprocess.CompletedProcess[str]]
_ALLOWED_SUBCOMMANDS = frozenset({"create", "add", "set", "remove", "move", "swap", "query", "get", "batch", "validate", "save", "close"})
_RAW_BATCH_VERBS = frozenset({"add", "set", "remove", "move", "swap", "query", "get"})
_MUTATING_VERBS = frozenset({"add", "set", "remove", "move", "swap"})
_SLIDE_SEL_RE = re.compile(r"/slide\[(\d+)\]")
_BARE_SLIDE_RE = re.compile(r"^/slide\[\d+\]$")
_PATH_FIELDS = ("parent", "path", "path2", "to", "after", "before", "selector")


@dataclass(frozen=True)
class OfficeCliResult:
    """Captured result from an allowlisted OfficeCLI or pure-lxml invocation."""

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
    return subprocess.run(list(cmd), cwd=str(cwd), capture_output=True, text=True, env=env, check=False)


def _action_to_batch_item(action: Mapping[str, Any]) -> tuple[int, dict[str, Any], str | None]:
    kind = str(action.get("type") or action.get("action") or "").strip().lower()
    if kind == "glb_3d":
        slide = int(action["slide"])
        glb = Path(str(action["glb_path"])).resolve()
        rx, ry, rz = action.get("rot_xyz", (0.0, 0.0, 0.0))
        x_cm, y_cm, w_cm, h_cm = action.get("box_cm", (10.0, 4.0, 10.0, 9.0))
        item = {
            "command": "add", "parent": f"/slide[{slide}]", "type": "model3d",
            "props": {"src": str(glb), "x": f"{x_cm}cm", "y": f"{y_cm}cm", "width": f"{w_cm}cm", "height": f"{h_cm}cm", "rotation": f"{rx},{ry},{rz}"},
        }
        return slide, item, str(action["model_id"])
    if kind == "slide_zoom":
        slide = int(action["source_slide"])
        x_cm, y_cm, w_cm, h_cm = action.get("box_cm", (18.0, 5.0, 8.0, 4.5))
        item = {
            "command": "add", "parent": f"/slide[{slide}]", "type": "zoom",
            "props": {"target": str(int(action["target_slide"])), "x": f"{x_cm}cm", "y": f"{y_cm}cm", "width": f"{w_cm}cm", "height": f"{h_cm}cm"},
        }
        return slide, item, None
    if kind == "chart_by_series":
        slide = int(action["slide"])
        chart_idx = int(action.get("chart_index", 1))
        item = {
            "command": "add", "parent": f"/slide[{slide}]/chart[{chart_idx}]", "type": "animation",
            "props": {"effect": str(action.get("effect", "wipe")), "class": "entrance", "chartBuild": "series", "trigger": "afterPrevious", "duration": str(int(action.get("duration_ms", 500)))},
        }
        return slide, item, None
    raise PolicyViolationError(f"Unsupported Stage 3 batch action: {kind!r}")


def _item_slide_indices(item: Mapping[str, Any]) -> set[int]:
    indices: set[int] = set()
    for field in _PATH_FIELDS:
        val = item.get(field)
        if isinstance(val, str):
            indices.update(int(m) for m in _SLIDE_SEL_RE.findall(val))
    return indices


def extract_raw_batch_slides(commands: Sequence[Mapping[str, Any]]) -> tuple[frozenset[int], bool, bool]:
    """Validate raw OfficeCLI batch commands and return (mutated_slides, has_mutating, structural)."""
    mutated: set[int] = set()
    has_mutating = False
    structural = False
    for item in commands:
        if not isinstance(item, Mapping):
            raise PolicyViolationError("Each OfficeCLI batch command must be a JSON object")
        verb = str(item.get("command") or "").strip().lower()
        if verb not in _RAW_BATCH_VERBS:
            raise PolicyViolationError(f"OfficeCLI batch verb not allowlisted: {verb!r}")
        if verb not in _MUTATING_VERBS:
            continue
        has_mutating = True
        mutated.update(_item_slide_indices(item))
        if verb == "add" and str(item.get("type") or "").strip().lower() == "slide":
            structural = True
        if verb in {"remove", "move", "swap"} and _BARE_SLIDE_RE.match(str(item.get("path") or "").strip()):
            structural = True
    return frozenset(mutated), has_mutating, structural


def _validate_raw_batch_guards(
    pptx_path: Path, commands: Sequence[Mapping[str, Any]], mutated: frozenset[int], manifest: DeckManifest | None
) -> None:
    if manifest is None:
        return
    checked = detect_manual_locks(pptx_path, manifest)
    locked = {s.slide_index for s in checked.slides if s.motion_owner == "manual-locked"}
    blocked = sorted(idx for idx in mutated if idx in locked)
    if blocked:
        raise ManualLockError(f"Slides {blocked} are manual-locked; OfficeCLI batch refused")
    for item in commands:
        props = item.get("props")
        if not isinstance(props, Mapping):
            continue
        tr = str(props.get("transition") or "").strip().lower()
        if tr.startswith("morph"):
            for idx in sorted(_item_slide_indices(item)):
                assert_morph_allowed(checked, idx)


class OfficeCliEngine:
    """Strict allowlist wrapper for OfficeCLI offline OOXML enhancements."""

    def __init__(
        self,
        paths: EnginePaths,
        *,
        runner: RunnerFn | None = None,
        verify_sha256: bool = False,
        platform_name: str | None = None,
        machine: str | None = None,
    ) -> None:
        self._paths = paths
        self._runner = runner or _default_runner
        self._verify_sha256 = verify_sha256
        self._platform_name = platform_name
        self._machine = machine

    def _resolve_binary(self) -> Path:
        binary = self._paths.officecli_bin
        if binary is None or not binary.is_file():
            raise EngineMissingError("External OfficeCLI binary not found")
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
        return OfficeCliResult(command=cmd, returncode=proc.returncode, stdout=proc.stdout, stderr=proc.stderr)

    def close(self, pptx_path: Path | str) -> OfficeCliResult:
        """Flush and release any OfficeCLI background resident for pptx_path."""
        path = Path(pptx_path).resolve()
        return self._exec("close", [str(path)], path.parent)

    def validate(self, pptx_path: Path | str) -> OfficeCliResult:
        """Run OfficeCLI offline OOXML schema validation and release any resident handle."""
        path = Path(pptx_path).resolve()
        try:
            return self._exec("validate", [str(path)], path.parent)
        finally:
            self._runner((str(self._resolve_binary()), "close", str(path)), path.parent)

    def add_glb_3d(
        self,
        pptx_path: Path | str,
        slide_index: int,
        glb_path: Path | str,
        model_id: str,
        *,
        rot_xyz: tuple[float, float, float] = (0.0, 0.0, 0.0),
        box_cm: tuple[float, float, float, float] = (10.0, 4.0, 10.0, 9.0),
    ) -> OfficeCliResult:
        """Insert native .glb 3D model without redundant close(), stamping new !!wf3d_<id>."""
        path, glb = Path(pptx_path).resolve(), Path(glb_path).resolve()
        non_target = snapshot_non_target_slides(path, slide_index)
        before_ids = frozenset(snapshot_slide_cnvpr_names(path, slide_index).keys())
        rx, ry, rz = rot_xyz
        x_cm, y_cm, w_cm, h_cm = box_cm
        args = [
            str(path), f"/slide[{slide_index}]", "--type", "model3d",
            "--prop", f"src={glb}", "--prop", f"x={x_cm}cm", "--prop", f"y={y_cm}cm",
            "--prop", f"width={w_cm}cm", "--prop", f"height={h_cm}cm", "--prop", f"rotation={rx},{ry},{rz}",
        ]
        res = self._exec("add", args, path.parent)
        restore_non_target_slides(path, non_target)
        stamp_new_model3d_anchor(path, slide_index, before_ids, model_id)
        return res

    def add_slide_zoom(
        self,
        pptx_path: Path | str,
        source_slide: int,
        target_slide: int,
        *,
        box_cm: tuple[float, float, float, float] = (18.0, 5.0, 8.0, 4.5),
    ) -> OfficeCliResult:
        """Insert a native Slide Zoom navigation tile with non-target slide isolation."""
        path = Path(pptx_path).resolve()
        non_target = snapshot_non_target_slides(path, source_slide)
        x_cm, y_cm, w_cm, h_cm = box_cm
        args = [
            str(path), f"/slide[{source_slide}]", "--type", "zoom",
            "--prop", f"target={target_slide}", "--prop", f"x={x_cm}cm", "--prop", f"y={y_cm}cm",
            "--prop", f"width={w_cm}cm", "--prop", f"height={h_cm}cm",
        ]
        res = self._exec("add", args, path.parent)
        restore_non_target_slides(path, non_target)
        return res

    def set_chart_by_series(
        self, pptx_path: Path | str, slide_index: int, chart_index: int = 1, *, effect: str = "wipe", duration_ms: int = 500
    ) -> OfficeCliResult:
        """Apply native chartBuild=series reveal animation with non-target isolation."""
        path = Path(pptx_path).resolve()
        non_target = snapshot_non_target_slides(path, slide_index)
        args = [
            str(path), f"/slide[{slide_index}]/chart[{chart_idx}]" if False else f"/slide[{slide_index}]/chart[{chart_index}]",
            "--type", "animation", "--prop", f"effect={effect}", "--prop", "class=entrance",
            "--prop", "chartBuild=series", "--prop", "trigger=afterPrevious", "--prop", f"duration={duration_ms}",
        ]
        res = self._exec("add", args, path.parent)
        restore_non_target_slides(path, non_target)
        return res

    def set_transition(
        self,
        pptx_path: Path | str,
        slide_index: int,
        transition: str,
        *,
        manifest: DeckManifest | None = None,
        spd: str | None = None,
        adv_tm_ms: int | None = None,
        dur_ms: int | None = None,
    ) -> OfficeCliResult:
        """Set slide transition via pure-lxml single pass (~35ms vs 7s .NET cold start)."""
        path = Path(pptx_path).resolve()
        if self._runner is not _default_runner:
            if manifest is not None and transition.strip().lower().startswith("morph"):
                assert_morph_allowed(manifest, slide_index)
            return self._exec("set", [str(path), f"/slide[{slide_index}]", "--prop", f"transition={transition}"], path.parent)
        set_slide_transition(path, slide_index, transition, manifest=manifest, spd=spd, adv_tm_ms=adv_tm_ms, dur_ms=dur_ms)
        return OfficeCliResult(("lxml-transition", str(path), f"/slide[{slide_index}]", transition), 0, "ok", "")

    def apply_raw_batch(
        self,
        pptx_path: Path | str,
        commands: Sequence[Mapping[str, Any]],
        *,
        manifest: DeckManifest | None = None,
    ) -> OfficeCliResult:
        """Protected passthrough for OfficeCLI add/set/remove/move/swap/query batch commands."""
        path = Path(pptx_path).resolve()
        mutated, has_mutating, structural = extract_raw_batch_slides(commands)
        _validate_raw_batch_guards(path, commands, mutated, manifest)
        non_target = snapshot_slides_except(path, mutated) if (has_mutating and mutated and not structural) else {}
        payload = json.dumps(list(commands), ensure_ascii=False, separators=(",", ":"))
        res = self._exec("batch", [str(path), "--commands", payload], path.parent)
        if non_target:
            restore_non_target_slides(path, non_target)
        return res

    def apply_batch(
        self,
        pptx_path: Path | str,
        actions: Sequence[Mapping[str, Any]],
        *,
        manifest: DeckManifest | None = None,
    ) -> tuple[OfficeCliResult, ...]:
        """Route transitions to pure-lxml and batch Stage 3 OfficeCLI ops in 1 process."""
        path = Path(pptx_path).resolve()
        results: list[OfficeCliResult] = []
        cli_items: list[dict[str, Any]] = []
        target_slides: set[int] = set()
        glb_stamps: list[tuple[int, frozenset[str], str]] = []
        for act in actions:
            kind = str(act.get("type") or act.get("action") or "").strip().lower()
            if kind == "transition":
                results.append(self.set_transition(path, int(act["slide"]), str(act["transition"]), manifest=manifest, spd=act.get("spd"), adv_tm_ms=act.get("adv_tm_ms"), dur_ms=act.get("dur_ms")))
                continue
            slide, item, model_id = _action_to_batch_item(act)
            target_slides.add(slide)
            cli_items.append(item)
            if model_id is not None:
                glb_stamps.append((slide, frozenset(snapshot_slide_cnvpr_names(path, slide).keys()), model_id))
        if cli_items:
            non_target = snapshot_slides_except(path, frozenset(target_slides))
            payload = json.dumps(cli_items, ensure_ascii=False, separators=(",", ":"))
            results.append(self._exec("batch", [str(path), "--commands", payload], path.parent))
            restore_non_target_slides(path, non_target)
            for slide, before_ids, model_id in glb_stamps:
                stamp_new_model3d_anchor(path, slide, before_ids, model_id)
        return tuple(results)
