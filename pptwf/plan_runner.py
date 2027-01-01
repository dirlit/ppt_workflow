"""Declarative plan runner and machine-readable Zero-Grep CLI schema (Layer L4)."""

from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path
from typing import Any, Mapping

from pptwf.errors import EngineMissingError, InvalidPptxError, PptwfError
from pptwf.models import DeckManifest, EnginePaths, SlideEntry, StreamConfig, TransplantSpec
from pptwf.paths import resolve_effect_dir, resolve_from_env_mapping

_REPO_ROOT = Path(__file__).resolve().parent.parent


def get_cli_schema() -> dict[str, Any]:
    """Return compact (<4500 chars) machine-readable schema for Zero-Grep AX."""
    return {
        "version": "3.1.0",
        "workflow": ["pptwf schema", "write plan.json", "pptwf run plan.json"],
        "commands": {
            "schema": "Print this JSON schema (<100ms, no args)",
            "run": "pptwf run <plan.json> -> execute declarative steps in 1 process with auto-snapshot",
            "setup": "pptwf setup [--check-only] [--with-effects] [--refresh] [--local-app-data DIR]",
            "ingest": "pptwf ingest <files...> -> asset inventory + resolved_effect_dirs",
            "transplant": "pptwf transplant <deck.pptx> (--effect-id ID | --source-pptx FILE) [--source-slide 1] [--target-slide N] [--layout-mode isolated_layout]",
            "patch-text": "pptwf patch-text <deck.pptx> --slide N --shape ID_OR_NAME --text STR",
            "transition": "pptwf transition <deck.pptx> --slide N --transition morph|fade|push|wipe|cut|none [--spd slow|med|fast] [--adv-tm MS]",
            "build": "pptwf build --workspaces-root DIR --stream research|competition|template --deck-id ID [--svg-dir DIR] [--hero-slides N...] [--live-reload N]",
            "graft": "pptwf graft --workspaces-root DIR --stream KIND --deck-id ID --source-pptx FILE --source-slide N --target-slide N",
            "unlock": "pptwf unlock --workspaces-root DIR --stream KIND --deck-id ID --slides N... [--owner ppt-master|effect-transplant|officecli]",
            "preflight": "pptwf preflight <deck.pptx> [--max-seconds S] [--with-officecli]",
            "qa": "pptwf qa <deck.pptx> --qa-dir DIR [--hero-slides N...] [--beat-slides N...] [--live]",
            "reload": "pptwf reload --workspaces-root DIR --stream KIND --deck-id ID --staged FILE [--goto-slide N]",
            "rollback": "pptwf rollback --workspaces-root DIR --stream KIND --deck-id ID [--snapshot FILE]",
            "distill": "pptwf distill <source.pptx> --slides 1-3 --name NAME [--out-dir DIR] [--smoke-live]",
            "style-clone": "pptwf style-clone <ref1.pptx> [ref2.pptx...] --out FILE.json",
            "manim-slice": "pptwf manim-slice --bg-hex #RRGGBB --steps N [--script PY] --out-dir DIR",
        },
        "plan_schema": {
            "deck_pptx": "Path to target .pptx (or provide workspace: {workspaces_root, stream, deck_id})",
            "steps": [
                {"action": "svg_build", "svg_dir": "DIR", "output_pptx": "optional"},
                {"action": "transplant", "effect_id": "016_sweep_glow", "source_pptx": "optional", "source_slide": 1, "target_slide": 2, "layout_mode": "isolated_layout"},
                {"action": "patch_text", "slide": 1, "shape": "Rectangle 1", "text": "New Title"},
                {"action": "transition", "slide": 3, "transition": "morph", "spd": "med", "adv_tm_ms": None},
                {"action": "stage3_batch", "actions": [{"type": "glb_3d|slide_zoom|chart_by_series|transition"}]},
                {"action": "preflight", "max_seconds": None, "with_officecli": False},
                {"action": "qa", "qa_dir": "DIR", "hero_slides": [], "beat_slides": [], "live": False},
                {"action": "reload", "staged": "FILE", "goto_slide": None},
            ],
        },
    }


def resolve_effect_reference_pptx(effects_root: Path | None, effect_id: str) -> Path:
    """Resolve effect_id (e.g. '016_sweep_glow') to its canonical reference/*.pptx."""
    effect_dir = resolve_effect_dir(effects_root, effect_id)
    ref_dir = effect_dir / "reference"
    candidates = sorted(ref_dir.glob("*.pptx")) if ref_dir.is_dir() else sorted(effect_dir.glob("*.pptx"))
    if not candidates:
        raise EngineMissingError(f"No reference .pptx found under {effect_dir}")
    return candidates[0]


def _resolve_plan_target(plan: Mapping[str, Any], base_dir: Path) -> tuple[Path, StreamConfig | None]:
    ws = plan.get("workspace")
    if isinstance(ws, Mapping):
        from pptwf.workspace import init_stream_workspace

        root = Path(str(ws["workspaces_root"]))
        if not root.is_absolute():
            root = (base_dir / root).resolve()
        cfg = init_stream_workspace(root, ws["stream"], str(ws["deck_id"]))  # type: ignore[arg-type]
        return cfg.deck_pptx, cfg
    raw_deck = plan.get("deck_pptx")
    if not raw_deck:
        raise InvalidPptxError("plan.json requires 'deck_pptx' or 'workspace'")
    deck = Path(str(raw_deck))
    return (deck if deck.is_absolute() else (base_dir / deck).resolve()), None


def _resolve_path(raw: str, base_dir: Path) -> Path:
    p = Path(raw)
    return p if p.is_absolute() else (base_dir / p).resolve()


def _exec_step(
    step: Mapping[str, Any],
    deck_pptx: Path,
    base_dir: Path,
    paths: EnginePaths,
    manifest: DeckManifest | None,
) -> dict[str, Any]:
    action = str(step.get("action") or "").strip().lower()
    if action == "svg_build":
        from pptwf.engine_pptmaster import PptMasterEngine

        svg_dir = _resolve_path(str(step["svg_dir"]), base_dir)
        out = _resolve_path(str(step["output_pptx"]), base_dir) if step.get("output_pptx") else deck_pptx
        PptMasterEngine(paths, python_exe=sys.executable).svg_to_pptx(svg_dir, out)
        return {"output_pptx": str(out)}
    if action == "transplant":
        from pptwf.effect_transplant import transplant_effect_slide

        src = _resolve_path(str(step["source_pptx"]), base_dir) if step.get("source_pptx") else resolve_effect_reference_pptx(paths.ppt_effects_dir, str(step["effect_id"]))
        spec = TransplantSpec(
            source_pptx=src,
            source_slide_index=int(step.get("source_slide", 1)),
            target_slide_index=int(step["target_slide"]) if step.get("target_slide") is not None else None,
            layout_mode=step.get("layout_mode", "isolated_layout"),  # type: ignore[arg-type]
        )
        _, inserted = transplant_effect_slide(deck_pptx, spec)
        return {"source_pptx": str(src), "inserted_slide": inserted}
    if action == "patch_text":
        from pptwf.ooxml_graft import patch_slide_text_inplace

        patch_slide_text_inplace(deck_pptx, int(step["slide"]), step["shape"], str(step["text"]), manifest=manifest)
        return {"slide": int(step["slide"]), "shape": step["shape"]}
    if action == "transition":
        from pptwf.transitions import set_slide_transition

        set_slide_transition(deck_pptx, int(step["slide"]), str(step["transition"]), manifest=manifest, spd=step.get("spd"), adv_tm_ms=step.get("adv_tm_ms"))
        return {"slide": int(step["slide"]), "transition": str(step["transition"])}
    return _exec_late_step(action, step, deck_pptx, base_dir, paths, manifest)


def _exec_late_step(
    action: str,
    step: Mapping[str, Any],
    deck_pptx: Path,
    base_dir: Path,
    paths: EnginePaths,
    manifest: DeckManifest | None,
) -> dict[str, Any]:
    if action == "stage3_batch":
        from pptwf.engine_officecli import OfficeCliEngine

        res = OfficeCliEngine(paths).apply_batch(deck_pptx, step.get("actions", ()), manifest=manifest)
        return {"executed": len(res)}
    if action == "preflight":
        from pptwf.preflight import run_preflight

        rep = run_preflight(deck_pptx, max_deck_seconds=step.get("max_seconds"))
        ocli_ok: bool | None = None
        if step.get("with_officecli"):
            from pptwf.engine_officecli import OfficeCliEngine

            OfficeCliEngine(paths).validate(deck_pptx)
            ocli_ok = True
        return {"passed": rep.passed, "officecli_validated": ocli_ok, "issues": len(rep.issues)}
    if action == "qa":
        from pptwf.com_bridge import PowerPointComBridge
        from pptwf.engine_officecli import OfficeCliEngine
        from pptwf.visual_qa import run_visual_qa

        qa_dir = _resolve_path(str(step["qa_dir"]), base_dir)
        ocli = OfficeCliEngine(paths) if paths.officecli_bin and paths.officecli_bin.is_file() else None
        bridge = PowerPointComBridge() if step.get("live") else None
        qa = run_visual_qa(deck_pptx, qa_dir, officecli=ocli, com_bridge=bridge, hero_slides=step.get("hero_slides", ()), beat_slides=step.get("beat_slides", ()))
        return {"passed": qa.preflight.passed, "live_status": qa.live_status}
    if action == "reload":
        from pptwf.com_bridge import PowerPointComBridge

        staged = _resolve_path(str(step["staged"]), base_dir)
        res = PowerPointComBridge().hot_reload(deck_pptx, staged, goto_slide=step.get("goto_slide"))
        return {"reloaded": str(deck_pptx), "did_quit": res.did_quit}
    raise PptwfError(f"Unsupported plan step action: {action!r}", code="INVALID_PLAN_ACTION")


def _ensure_plan_snapshot(
    deck_pptx: Path,
    cfg: StreamConfig | None,
) -> tuple[str | None, DeckManifest | None]:
    if cfg is not None:
        from pptwf.ooxml_graft import detect_manual_locks
        from pptwf.workspace import create_snapshot, load_manifest

        manifest = load_manifest(cfg.manifest_path) if cfg.manifest_path.is_file() else None
        if manifest is not None and cfg.deck_pptx.is_file():
            manifest = detect_manual_locks(cfg.deck_pptx, manifest)
        snap = str(create_snapshot(cfg, reason="plan-run").snapshot_path) if cfg.deck_pptx.is_file() else None
        return snap, manifest
    if not deck_pptx.is_file():
        return None, None
    import shutil
    from datetime import datetime, timezone

    snap_dir = deck_pptx.parent / ".pptwf_snapshots"
    snap_dir.mkdir(parents=True, exist_ok=True)
    ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    snap_file = snap_dir / f"snap_{ts}_{deck_pptx.stem}.pptx"
    shutil.copy2(deck_pptx, snap_file)
    return str(snap_file), None


def _shift_manifest_for_insert(manifest: DeckManifest | None, ins: int) -> DeckManifest | None:
    if manifest is None:
        return None
    shifted = tuple(
        SlideEntry(
            slide_index=s.slide_index + (1 if s.slide_index >= ins else 0),
            slide_part=s.slide_part, motion_owner=s.motion_owner,
            xml_sha256=s.xml_sha256, timing_sha256=s.timing_sha256,
            layout_mode=s.layout_mode, notes=s.notes,
        )
        for s in manifest.slides
    )
    return DeckManifest(manifest.schema_version, manifest.stream, manifest.deck_id, shifted)


def _shift_indices(indices: set[int], ins: int) -> None:
    shifted = {i + (1 if i >= ins else 0) for i in indices}
    indices.clear()
    indices.update(shifted)


def _advance_step_manifest(
    cfg: StreamConfig | None, deck_pptx: Path, manifest: DeckManifest | None,
    step: Mapping[str, Any], detail: Mapping[str, Any],
    transplanted: set[int], officecli_touched: set[int],
) -> DeckManifest | None:
    action = str(step.get("action") or "").strip().lower()
    if action == "transplant":
        ins = int(detail["inserted_slide"])
        _shift_indices(transplanted, ins)
        _shift_indices(officecli_touched, ins)
        transplanted.add(ins)
        manifest = _shift_manifest_for_insert(manifest, ins)
    if action == "stage3_batch":
        for act in step.get("actions", ()):
            kind = str(act.get("type") or act.get("action") or "").strip().lower()
            if kind != "transition":
                officecli_touched.add(int(act.get("slide") or act.get("source_slide") or 0))
    if cfg is None or not deck_pptx.is_file() or action not in {"svg_build", "transplant", "patch_text", "transition", "stage3_batch"}:
        return manifest
    from pptwf.pipeline import sync_manifest_from_deck

    return sync_manifest_from_deck(
        cfg, deck_path=deck_pptx, pre_write_manifest=manifest,
        transplanted_indices=frozenset(transplanted), officecli_indices=frozenset(officecli_touched), save=False,
    )


def run_plan(plan: Mapping[str, Any] | Path, *, repo_root: Path | None = None) -> dict[str, Any]:
    """Execute a declarative plan.json in 1 process with pre-write immutable snapshot."""
    t0 = time.perf_counter()
    if isinstance(plan, Path):
        plan_path = plan.resolve()
        base_dir, data = plan_path.parent, json.loads(plan_path.read_text(encoding="utf-8"))
    else:
        base_dir, data = Path.cwd().resolve(), dict(plan)

    deck_pptx, cfg = _resolve_plan_target(data, base_dir)
    paths = resolve_from_env_mapping(repo_root or _REPO_ROOT, os.environ)
    snapshot_path, manifest = _ensure_plan_snapshot(deck_pptx, cfg)
    transplanted: set[int] = set()
    officecli_touched: set[int] = set()

    step_results: list[dict[str, Any]] = []
    for raw_step in data.get("steps", ()):
        st0 = time.perf_counter()
        detail = _exec_step(raw_step, deck_pptx, base_dir, paths, manifest)
        manifest = _advance_step_manifest(cfg, deck_pptx, manifest, raw_step, detail, transplanted, officecli_touched)
        step_results.append({"action": raw_step.get("action"), "ok": True, "elapsed_ms": round((time.perf_counter() - st0) * 1000, 2), "detail": detail})

    if cfg is not None and cfg.deck_pptx.is_file():
        from pptwf.pipeline import sync_manifest_from_deck

        sync_manifest_from_deck(
            cfg, pre_write_manifest=manifest,
            transplanted_indices=frozenset(transplanted), officecli_indices=frozenset(officecli_touched), save=True,
        )
    return {"ok": True, "deck_pptx": str(deck_pptx), "snapshot_path": snapshot_path, "elapsed_ms": round((time.perf_counter() - t0) * 1000, 2), "steps": step_results}
