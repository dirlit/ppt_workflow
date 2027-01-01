"""Declarative plan runner and machine-readable Zero-Grep CLI schema (Layer L4)."""

from __future__ import annotations

import json
import os
import time
from pathlib import Path
from typing import Any, Mapping

import pptwf
from pptwf.errors import EngineMissingError, InvalidPptxError, PptwfError
from pptwf.models import DeckManifest, EnginePaths, StreamConfig, TransplantSpec
from pptwf.paths import resolve_effect_dir, resolve_from_env_mapping
from pptwf.pipeline import DeckWriteTransaction, deck_write_transaction

_REPO_ROOT = Path(__file__).resolve().parent.parent


def get_cli_schema() -> dict[str, Any]:
    """Return compact (<4500 chars) machine-readable schema for Zero-Grep AX."""
    return {
        "version": pptwf.__version__,
        "workflow": ["pptwf schema", "officecli help pptx (generic edits)", "pptwf run plan.json"],
        "commands": {
            "schema": "Print this JSON schema (<100ms)",
            "run": "pptwf run <plan.json> -> execute steps in 1 process with auto-snapshot",
            "setup": "pptwf setup [--check-only] [--with-effects] [--refresh] [--upgrade-officecli] [--local-app-data DIR]",
            "ingest": "pptwf ingest <files...> -> asset inventory + resolved_effect_dirs",
            "shapes": "pptwf shapes <deck.pptx> [--slide N] -> sp+pic [{slide, kind, shape_id, name, group_path, locked, abs_box_emu, rot_deg, off_slide, media_part, text}]",
            "media": "pptwf media <deck.pptx> -> [{media_part, size_bytes, bg_slides, pic_refs, ref_count}]",
            "replace-text": "pptwf replace-text <deck.pptx> --find STR --replace STR [--slides N...] [--match exact|substring] [--dry-run]",
            "replace-media": "pptwf replace-media <deck.pptx> --image FILE (--media-part PART | --slide N --target bg|ID_OR_NAME)",
            "ocli-batch": "pptwf ocli-batch <deck.pptx> <commands.json> -> protected OfficeCLI add/set/remove/move/swap/query",
            "transplant": "pptwf transplant <deck.pptx> (--effect-id ID | --source-pptx FILE) [--source-slide 1] [--target-slide N] [--layout-mode isolated_layout]",
            "patch-text": "pptwf patch-text <deck.pptx> --slide N --shape ID_OR_NAME --text STR",
            "transition": "pptwf transition <deck.pptx> --slide N --transition morph|fade|push|wipe|cut|none [--spd slow|med|fast] [--adv-tm MS] [--dur-ms MS]",
            "build": "pptwf build --workspaces-root DIR --stream KIND --deck-id ID [--svg-dir DIR] [--hero-slides N...] [--live-reload N]",
            "graft": "pptwf graft --workspaces-root DIR --stream KIND --deck-id ID --source-pptx FILE --source-slide N --target-slide N",
            "unlock": "pptwf unlock --workspaces-root DIR --stream KIND --deck-id ID --slides N... [--owner ppt-master|effect-transplant|officecli]",
            "preflight": "pptwf preflight <deck.pptx> [--max-seconds S] [--with-officecli]",
            "qa": "pptwf qa <deck.pptx> --qa-dir DIR [--hero-slides N...] [--beat-slides N...] [--live] (--hero-slides --live auto outputs l3_frames)",
            "reload": "pptwf reload --workspaces-root DIR --stream KIND --deck-id ID --staged FILE [--goto-slide N]",
            "rollback": "pptwf rollback --workspaces-root DIR --stream KIND --deck-id ID [--snapshot FILE]",
            "distill": "pptwf distill <source.pptx> --slides 1-3 --name NAME [--out-dir DIR] [--smoke-live]",
            "style-clone": "pptwf style-clone <ref1.pptx> [ref2.pptx...] --out FILE.json",
            "manim-slice": "pptwf manim-slice --bg-hex #RRGGBB --steps N [--script PY] --out-dir DIR",
        },
        "plan_schema": {
            "deck_pptx": "Path to target .pptx (or workspace: {workspaces_root, stream, deck_id})",
            "steps": [
                {"action": "svg_build", "project_dir": "DIR", "output_pptx": "optional"},
                {"action": "transplant", "effect_id": "016_sweep_glow", "source_pptx": "optional", "source_slide": 1, "target_slide": 2, "layout_mode": "isolated_layout"},
                {"action": "patch_text", "slide": 1, "shape": "Rectangle 1", "text": "Line1\\nLine2"},
                {"action": "replace_text", "find": "Old", "replace": "New", "slides": None, "match": "exact", "dry_run": False},
                {"action": "replace_media", "image": "bg.png", "media_part": "ppt/media/image1.png", "slide": None, "target": None},
                {"action": "transition", "slide": 3, "transition": "morph", "spd": "med", "adv_tm_ms": None, "dur_ms": 1500},
                {"action": "stage3_batch", "actions": [{"type": "glb_3d|slide_zoom|chart_by_series|transition"}], "commands": [{"command": "add|set|remove|move|swap|query"}]},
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
    step: Mapping[str, Any], deck_pptx: Path, base_dir: Path, paths: EnginePaths, tx: DeckWriteTransaction
) -> dict[str, Any]:
    action = str(step.get("action") or "").strip().lower()
    if action == "svg_build":
        from pptwf.engine_pptmaster import PptMasterEngine

        raw_dir = step.get("project_dir") or step.get("svg_dir")
        if not raw_dir:
            raise InvalidPptxError("svg_build step requires 'project_dir' or 'svg_dir'")
        out = _resolve_path(str(step["output_pptx"]), base_dir) if step.get("output_pptx") else deck_pptx
        with deck_write_transaction(out, reason="plan-svg-build"):
            PptMasterEngine(paths).svg_to_pptx(_resolve_path(str(raw_dir), base_dir), out)
        return {"output_pptx": str(out)}
    if action == "transplant":
        from pptwf.effect_transplant import transplant_effect_slide

        src = _resolve_path(str(step["source_pptx"]), base_dir) if step.get("source_pptx") else resolve_effect_reference_pptx(paths.ppt_effects_dir, str(step["effect_id"]))
        spec = TransplantSpec(src, int(step.get("source_slide", 1)), int(step["target_slide"]) if step.get("target_slide") is not None else None, step.get("layout_mode", "isolated_layout"))  # type: ignore[arg-type]
        _, inserted = transplant_effect_slide(deck_pptx, spec)
        return {"source_pptx": str(src), "inserted_slide": inserted}
    if action == "patch_text":
        from pptwf.ooxml_graft import patch_slide_text_inplace

        patch_slide_text_inplace(deck_pptx, int(step["slide"]), step["shape"], str(step["text"]), manifest=tx.manifest)
        return {"slide": int(step["slide"]), "shape": step["shape"]}
    if action == "replace_text":
        from pptwf.ooxml_edit import replace_text_across_slides

        hits = replace_text_across_slides(
            deck_pptx, str(step["find"]), str(step["replace"]),
            slides=step.get("slides"), match=str(step.get("match", "exact")), dry_run=bool(step.get("dry_run", False)), manifest=tx.manifest,
        )
        return {"count": len(hits), "hits": hits}
    if action == "replace_media":
        from pptwf.ooxml_edit import replace_media

        img = _resolve_path(str(step["image"]), base_dir)
        return replace_media(deck_pptx, img, media_part=step.get("media_part"), slide_index=step.get("slide"), target=step.get("target"), manifest=tx.manifest)
    return _exec_late_step(action, step, deck_pptx, base_dir, paths, tx)


def _exec_stage3_batch(step: Mapping[str, Any], deck_pptx: Path, paths: EnginePaths, tx: DeckWriteTransaction) -> dict[str, Any]:
    from pptwf.engine_officecli import OfficeCliEngine, extract_raw_batch_slides

    engine = OfficeCliEngine(paths)
    with deck_write_transaction(deck_pptx, reason="plan-stage3", copy_for_inplace_tool=True):
        if step.get("commands"):
            cmds = step["commands"]
            mutated, _, _ = extract_raw_batch_slides(cmds)
            res = engine.apply_raw_batch(deck_pptx, cmds, manifest=tx.manifest)
            for idx in mutated:
                tx.record_officecli(int(idx))
            return {"executed": len(cmds), "mutated_slides": sorted(mutated), "stdout": res.stdout.strip()}
        acts = step.get("actions", ())
        done = engine.apply_batch(deck_pptx, acts, manifest=tx.manifest)
        for act in acts:
            if str(act.get("type") or act.get("action") or "").strip().lower() != "transition":
                tx.record_officecli(int(act.get("slide") or act.get("source_slide") or 0))
        return {"executed": len(done)}


def _exec_stage3_or_qa(action: str, step: Mapping[str, Any], deck_pptx: Path, base_dir: Path, paths: EnginePaths, tx: DeckWriteTransaction) -> dict[str, Any]:
    if action == "stage3_batch":
        return _exec_stage3_batch(step, deck_pptx, paths, tx)
    if action == "qa":
        from pptwf.com_bridge import PowerPointComBridge
        from pptwf.engine_officecli import OfficeCliEngine
        from pptwf.visual_qa import run_visual_qa

        ocli = OfficeCliEngine(paths) if paths.officecli_bin and paths.officecli_bin.is_file() else None
        bridge = PowerPointComBridge() if step.get("live") else None
        qa = run_visual_qa(deck_pptx, _resolve_path(str(step["qa_dir"]), base_dir), officecli=ocli, com_bridge=bridge, hero_slides=step.get("hero_slides", ()), beat_slides=step.get("beat_slides", ()))
        return {"passed": qa.preflight.passed, "live_status": qa.live_status, "l3_frames": [str(p) for p in qa.l3_frames]}
    from pptwf.com_bridge import PowerPointComBridge

    with deck_write_transaction(deck_pptx, reason="plan-reload", copy_for_inplace_tool=True):
        res = PowerPointComBridge().hot_reload(deck_pptx, _resolve_path(str(step["staged"]), base_dir), goto_slide=step.get("goto_slide"))
    return {"reloaded": str(deck_pptx), "did_quit": res.did_quit}


def _exec_late_step(action: str, step: Mapping[str, Any], deck_pptx: Path, base_dir: Path, paths: EnginePaths, tx: DeckWriteTransaction) -> dict[str, Any]:
    if action == "transition":
        from pptwf.transitions import set_slide_transition

        set_slide_transition(deck_pptx, int(step["slide"]), str(step["transition"]), manifest=tx.manifest, spd=step.get("spd"), adv_tm_ms=step.get("adv_tm_ms"), dur_ms=step.get("dur_ms"))
        return {"slide": int(step["slide"]), "transition": str(step["transition"])}
    if action == "preflight":
        from pptwf.preflight import run_preflight

        rep = run_preflight(deck_pptx, max_deck_seconds=step.get("max_seconds"))
        ocli_ok: bool | None = None
        if step.get("with_officecli"):
            from pptwf.engine_officecli import OfficeCliEngine

            OfficeCliEngine(paths).validate(deck_pptx)
            ocli_ok = True
        return {"passed": rep.passed, "officecli_validated": ocli_ok, "issues": len(rep.issues)}
    if action in {"stage3_batch", "qa", "reload"}:
        return _exec_stage3_or_qa(action, step, deck_pptx, base_dir, paths, tx)
    raise PptwfError(f"Unsupported plan step action: {action!r}", code="INVALID_PLAN_ACTION")


def run_plan(plan: Mapping[str, Any] | Path | str, *, repo_root: Path | None = None) -> dict[str, Any]:
    """Execute a declarative plan.json in 1 process via the reentrant write-transaction gate."""
    t0 = time.perf_counter()
    if isinstance(plan, (Path, str)):
        plan_path = Path(plan).resolve()
        base_dir, data = plan_path.parent, json.loads(plan_path.read_text(encoding="utf-8"))
    else:
        base_dir, data = Path.cwd().resolve(), dict(plan)
    deck_pptx, cfg = _resolve_plan_target(data, base_dir)
    paths = resolve_from_env_mapping(repo_root or _REPO_ROOT, os.environ)
    steps = data.get("steps", ())
    needs_copy = any(str(s.get("action") or "").strip().lower() in {"stage3_batch", "reload"} for s in steps)
    step_results: list[dict[str, Any]] = []
    with deck_write_transaction(deck_pptx, config=cfg, reason="plan-run", bare_snapshot=True, copy_for_inplace_tool=needs_copy) as tx:
        for raw_step in steps:
            st0 = time.perf_counter()
            detail = _exec_step(raw_step, deck_pptx, base_dir, paths, tx)
            step_results.append({"action": raw_step.get("action"), "ok": True, "elapsed_ms": round((time.perf_counter() - st0) * 1000, 2), "detail": detail})
    return {
        "ok": True, "deck_pptx": str(deck_pptx),
        "snapshot_path": str(tx.snapshot_path) if tx.snapshot_path else None,
        "elapsed_ms": round((time.perf_counter() - t0) * 1000, 2), "steps": step_results,
    }
