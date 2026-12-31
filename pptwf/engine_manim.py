"""Optional Manim theme-blended video slice engine with native Morph fallback (Layer L3)."""

from __future__ import annotations

import json
import re
import shutil
import subprocess
from pathlib import Path
from typing import Callable, Sequence

from pptwf.errors import PolicyViolationError, PptwfError
from pptwf.models import ManimSliceResult

RunnerFn = Callable[[Sequence[str], Path], subprocess.CompletedProcess[str]]
WhichFn = Callable[[str], str | None]

_HEX_RE = re.compile(r"^#[0-9A-Fa-f]{6}$")
_FORBIDDEN_MORPH_TARGETS = frozenset({"chart", "omml", "math"})


def _default_runner(cmd: Sequence[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(list(cmd), cwd=str(cwd), capture_output=True, text=True, check=False)


def _validate_bg_hex(bg_hex: str) -> str:
    norm = bg_hex.strip()
    if not _HEX_RE.match(norm):
        raise ValueError(f"Expected #RRGGBB theme background color, got {bg_hex!r}")
    return norm.upper()


def _build_morph_fallback_steps(bg_hex: str, steps: int) -> tuple[dict[str, object], ...]:
    """Build deterministic multi-slide native Morph steps with unique !!wfm_<id> anchors."""
    return tuple(
        {
            "step_index": idx,
            "anchor": f"!!wfm_{idx:02d}",
            "transition": "morph",
            "duration_ms": 600,
            "bg_hex": bg_hex,
            "delta_state": f"step_{idx}_of_{steps}",
            "allowed_target": "vector_shape_only",
        }
        for idx in range(1, steps + 1)
    )


def _write_theme_stub_script(out_dir: Path, bg_hex: str, scene_name: str, steps: int) -> Path:
    script = out_dir / "theme_slice_scene.py"
    body = (
        "from manim import Scene, Text, FadeIn, config\n"
        f'config.background_color = "{bg_hex}"\n'
        f"class {scene_name}(Scene):\n"
        "    def construct(self):\n"
        f'        self.play(FadeIn(Text("Step 1/{steps}")))\n'
    )
    script.write_text(body, encoding="utf-8")
    return script


def _write_manim_cfg(out_dir: Path, norm_bg: str) -> Path:
    cfg_path = out_dir / "manim.cfg"
    cfg_path.write_text(f"[CLI]\nbackground_color = {norm_bg}\n", encoding="utf-8")
    return cfg_path


def _build_manim_cmd(
    manim_bin: str, cfg_path: Path, out_dir: Path, output_name: str, src_script: Path, scene_name: str
) -> tuple[str, ...]:
    return (
        manim_bin,
        "-ql",
        "-c",
        str(cfg_path),
        "--media_dir",
        str(out_dir),
        "-o",
        output_name,
        str(src_script),
        scene_name,
    )


def _locate_rendered_mp4(out_dir: Path, output_name: str) -> Path:
    videos_dir = out_dir / "videos"
    matches = sorted(
        (p for p in (videos_dir.rglob(output_name) if videos_dir.is_dir() else ()) if p.is_file()),
        key=lambda p: p.stat().st_mtime_ns,
        reverse=True,
    )
    if matches:
        return matches[0]
    direct = out_dir / output_name
    if direct.is_file():
        return direct
    raise PptwfError(f"Manim exited 0 but no rendered {output_name} found under {out_dir}", code="MANIM_NO_OUTPUT")


class ManimEngine:
    """Renders theme-blended Manim MP4 slices or silently downgrades to native Morph."""

    def __init__(
        self,
        *,
        which_fn: WhichFn | None = None,
        runner: RunnerFn | None = None,
    ) -> None:
        self._which = which_fn or shutil.which
        self._runner = runner or _default_runner

    def check_environment(self) -> tuple[bool, str]:
        """Return (available, reason) by checking both manim and ffmpeg binaries."""
        has_manim = bool(self._which("manim"))
        has_ffmpeg = bool(self._which("ffmpeg"))
        if has_manim and has_ffmpeg:
            return True, ""
        missing = [name for name, ok in (("manim", has_manim), ("ffmpeg", has_ffmpeg)) if not ok]
        return False, f"OPTIONAL_BINARY_NOT_INSTALLED: missing {', '.join(missing)}"

    def render_or_fallback(
        self,
        bg_hex: str,
        steps: int,
        out_dir: Path,
        *,
        script_path: Path | None = None,
        scene_name: str = "ThemeScene",
        target_kind: str = "vector",
    ) -> ManimSliceResult:
        """Render Manim video matching bg_hex, or downgrade silently to native Morph steps."""
        norm_bg = _validate_bg_hex(bg_hex)
        if steps < 1:
            raise ValueError(f"steps must be >= 1, got {steps}")
        if target_kind.strip().lower() in _FORBIDDEN_MORPH_TARGETS:
            raise PolicyViolationError(f"Cannot attach !! Morph anchors to {target_kind!r}")

        out_dir = out_dir.resolve()
        script_path = script_path.resolve() if script_path is not None else None
        out_dir.mkdir(parents=True, exist_ok=True)
        available, reason = self.check_environment()
        if not available:
            return self._fallback_to_morph(norm_bg, steps, out_dir, reason)

        src_script = script_path or _write_theme_stub_script(out_dir, norm_bg, scene_name, steps)
        cfg_path = _write_manim_cfg(out_dir, norm_bg)
        output_name = f"{scene_name}.mp4"
        cmd = _build_manim_cmd(str(self._which("manim")), cfg_path, out_dir, output_name, src_script, scene_name)
        proc = self._runner(cmd, out_dir)
        if proc.returncode != 0:
            detail = proc.stderr.strip() or proc.stdout.strip()
            raise PptwfError(f"Manim render failed ({proc.returncode}): {detail}", code="MANIM_FAILED")
        rendered = _locate_rendered_mp4(out_dir, output_name)
        return ManimSliceResult(
            mode="manim_video",
            bg_hex=norm_bg,
            video_path=rendered,
            morph_steps=(),
            fallback_reason="",
        )

    def _fallback_to_morph(
        self,
        bg_hex: str,
        steps: int,
        out_dir: Path,
        reason: str,
    ) -> ManimSliceResult:
        morph_steps = _build_morph_fallback_steps(bg_hex, steps)
        plan_path = out_dir / "morph_fallback_plan.json"
        payload = {"mode": "native_morph_fallback", "bg_hex": bg_hex, "fallback_reason": reason, "steps": list(morph_steps)}
        plan_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        return ManimSliceResult(
            mode="native_morph_fallback",
            bg_hex=bg_hex,
            video_path=None,
            morph_steps=morph_steps,
            fallback_reason=reason,
        )
