"""Single lazy-loading CLI entrypoint for pptwf v3.1 (Layer L5)."""

from __future__ import annotations

import argparse
import json
import os
from dataclasses import asdict
from pathlib import Path
from typing import Any, Sequence

from pptwf.errors import PptwfError

_REPO_ROOT = Path(__file__).resolve().parent.parent
run_four_stage_pipeline: Any = None
run_visual_qa: Any = None


def _add_ws_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--workspaces-root", type=Path, required=True)
    parser.add_argument("--stream", choices=("research", "competition", "template"), required=True)
    parser.add_argument("--deck-id", required=True)


def _register_core_subparsers(sub: argparse._SubParsersAction[argparse.ArgumentParser]) -> None:
    sub.add_parser("schema", help="Print compact machine-readable CLI & plan.json schema")
    p_run = sub.add_parser("run", help="Execute declarative plan.json in 1 process with auto-snapshot")
    p_run.add_argument("plan_json", type=Path)

    p_ing = sub.add_parser("ingest", help="Inventory assets and compute vector/photo routing")
    p_ing.add_argument("files", nargs="+", type=Path)

    p_pre = sub.add_parser("preflight", help="Run L1 static OOXML/font/WCAG/speech preflight")
    p_pre.add_argument("pptx", type=Path)
    p_pre.add_argument("--max-seconds", type=float, default=None)
    p_pre.add_argument("--with-officecli", action="store_true")

    p_tx = sub.add_parser("transplant", help="Transplant an effect slide by --effect-id or --source-pptx")
    p_tx.add_argument("target_pptx", type=Path)
    p_tx.add_argument("--effect-id", default=None)
    p_tx.add_argument("--source-pptx", type=Path, default=None)
    p_tx.add_argument("--source-slide", type=int, default=1)
    p_tx.add_argument("--target-slide", type=int, default=None)
    p_tx.add_argument("--layout-mode", choices=("isolated_layout", "theme_bound"), default="isolated_layout")

    p_pt = sub.add_parser("patch-text", help="In-place replace <a:t> text honoring <a:spLocks>/@lock")
    p_pt.add_argument("target_pptx", type=Path)
    p_pt.add_argument("--slide", type=int, required=True)
    p_pt.add_argument("--shape", required=True)
    p_pt.add_argument("--text", required=True)

    p_tr = sub.add_parser("transition", help="Set ECMA-376 slide transition via pure-lxml (<50ms)")
    p_tr.add_argument("target_pptx", type=Path)
    p_tr.add_argument("--slide", type=int, required=True)
    p_tr.add_argument("--transition", required=True)
    p_tr.add_argument("--spd", choices=("slow", "med", "fast"), default=None)
    p_tr.add_argument("--adv-tm", type=int, default=None)


def _register_stream_subparsers(sub: argparse._SubParsersAction[argparse.ArgumentParser]) -> None:
    p_bld = sub.add_parser("build", help="Run unidirectional 4-Stage pipeline into stream deck")
    _add_ws_args(p_bld)
    p_bld.add_argument("--svg-dir", type=Path, default=None)
    p_bld.add_argument("--hero-slides", nargs="*", type=int, default=[])
    p_bld.add_argument("--live-reload", type=int, default=None)

    p_grf = sub.add_parser("graft", help="RAW ZIP graft one slide from source.pptx into stream deck")
    _add_ws_args(p_grf)
    p_grf.add_argument("--source-pptx", type=Path, required=True)
    p_grf.add_argument("--source-slide", type=int, required=True)
    p_grf.add_argument("--target-slide", type=int, required=True)

    p_unl = sub.add_parser("unlock", help="Explicitly unlock manual-locked slides and refresh hashes")
    _add_ws_args(p_unl)
    p_unl.add_argument("--slides", nargs="+", type=int, required=True)
    p_unl.add_argument("--owner", choices=("ppt-master", "effect-transplant", "officecli"), default="ppt-master")

    p_rld = sub.add_parser("reload", help="Safely hot-reload staged.pptx into open PowerPoint")
    _add_ws_args(p_rld)
    p_rld.add_argument("--staged", type=Path, required=True)
    p_rld.add_argument("--goto-slide", type=int, default=None)

    p_rb = sub.add_parser("rollback", help="Restore deck.pptx from latest or specified snapshot")
    _add_ws_args(p_rb)
    p_rb.add_argument("--snapshot", type=Path, default=None)


def _register_tool_subparsers(sub: argparse._SubParsersAction[argparse.ArgumentParser]) -> None:
    p_qa = sub.add_parser("qa", help="Run zero-ffmpeg L1/L2/L3 visual QA on a PPTX")
    p_qa.add_argument("pptx", type=Path)
    p_qa.add_argument("--qa-dir", type=Path, required=True)
    p_qa.add_argument("--hero-slides", nargs="*", type=int, default=[])
    p_qa.add_argument("--beat-slides", nargs="*", type=int, default=[])
    p_qa.add_argument("--live", action="store_true")

    p_dis = sub.add_parser("distill", help="Distill external .pptx slides into an effect recipe")
    p_dis.add_argument("source_pptx", type=Path)
    p_dis.add_argument("--slides", required=True)
    p_dis.add_argument("--name", required=True)
    p_dis.add_argument("--out-dir", type=Path, default=None)
    p_dis.add_argument("--smoke-live", action="store_true")

    p_sc = sub.add_parser("style-clone", help="Blend theme palette/fonts/layouts from 1..N reference .pptx files")
    p_sc.add_argument("refs", nargs="+", type=Path)
    p_sc.add_argument("--out", type=Path, required=True)

    p_mn = sub.add_parser("manim-slice", help="Render Manim theme-blended MP4 or silently downgrade to native Morph")
    p_mn.add_argument("--bg-hex", required=True)
    p_mn.add_argument("--steps", type=int, required=True)
    p_mn.add_argument("--script", type=Path, default=None)
    p_mn.add_argument("--out-dir", type=Path, required=True)

    p_set = sub.add_parser("setup", help="Install/verify external engines or run read-only health check")
    p_set.add_argument("--check-only", action="store_true")
    p_set.add_argument("--with-effects", action="store_true")
    p_set.add_argument("--refresh", action="store_true")
    p_set.add_argument("--local-app-data", type=Path, default=None)


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="pptwf", description="Pure-Python native PowerPoint workflow CLI (v3.1)")
    sub = parser.add_subparsers(dest="command", required=True)
    _register_core_subparsers(sub)
    _register_stream_subparsers(sub)
    _register_tool_subparsers(sub)
    return parser


def _emit(payload: object) -> int:
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0


def _cmd_schema() -> int:
    from pptwf.plan_runner import get_cli_schema

    return _emit(get_cli_schema())


def _cmd_run(args: argparse.Namespace) -> int:
    from pptwf.plan_runner import run_plan

    return _emit(run_plan(args.plan_json, repo_root=_REPO_ROOT))


def _cmd_transplant(args: argparse.Namespace) -> int:
    from pptwf.effect_transplant import transplant_effect_slide
    from pptwf.errors import InvalidPptxError
    from pptwf.models import TransplantSpec
    from pptwf.paths import resolve_from_env_mapping
    from pptwf.plan_runner import resolve_effect_reference_pptx

    if args.source_pptx is None and not args.effect_id:
        raise InvalidPptxError("transplant requires --effect-id or --source-pptx")
    paths = resolve_from_env_mapping(_REPO_ROOT, os.environ)
    src = args.source_pptx if args.source_pptx is not None else resolve_effect_reference_pptx(paths.ppt_effects_dir, args.effect_id)
    spec = TransplantSpec(src, args.source_slide, args.target_slide, args.layout_mode)
    dest, inserted = transplant_effect_slide(args.target_pptx, spec)
    return _emit({"deck_pptx": str(dest), "source_pptx": str(src), "inserted_slide": inserted})


def _cmd_patch_text(args: argparse.Namespace) -> int:
    from pptwf.ooxml_graft import patch_slide_text_inplace

    dest = patch_slide_text_inplace(args.target_pptx, args.slide, args.shape, args.text)
    return _emit({"deck_pptx": str(dest), "slide": args.slide, "shape": args.shape})


def _cmd_transition(args: argparse.Namespace) -> int:
    from pptwf.transitions import set_slide_transition

    dest = set_slide_transition(args.target_pptx, args.slide, args.transition, spd=args.spd, adv_tm_ms=args.adv_tm)
    return _emit({"deck_pptx": str(dest), "slide": args.slide, "transition": args.transition})


def _cmd_ingest(files: Sequence[Path]) -> int:
    from pptwf.errors import EngineMissingError
    from pptwf.paths import resolve_effect_dir, resolve_from_env_mapping
    from pptwf.pipeline import ingest_assets

    plan = ingest_assets(files)
    paths = resolve_from_env_mapping(_REPO_ROOT, os.environ)
    resolved_effects: dict[str, str] = {}
    missing_effects: list[str] = []
    if paths.ppt_effects_dir is not None and paths.ppt_effects_dir.is_dir():
        for eid in plan.recommended_effects:
            try:
                resolved_effects[eid] = str(resolve_effect_dir(paths.ppt_effects_dir, eid))
            except EngineMissingError:
                missing_effects.append(eid)
    return _emit({
        "has_photos": plan.has_photos, "has_3d_models": plan.has_3d_models, "use_vector_opening": plan.use_vector_opening,
        "recommended_effects": list(plan.recommended_effects), "resolved_effect_dirs": resolved_effects,
        "missing_effects": missing_effects, "routing_steps": list(plan.routing_steps),
        "doc_sources": [str(p) for p in plan.doc_sources], "reference_pptx": [str(p) for p in plan.reference_pptx],
        "alpha_pngs": [str(p) for p in plan.alpha_pngs],
    })


def _cmd_preflight(pptx: Path, max_seconds: float | None, with_officecli: bool) -> int:
    from pptwf.preflight import run_preflight

    report = run_preflight(pptx, max_deck_seconds=max_seconds)
    ocli_ok: bool | None = None
    if with_officecli:
        from pptwf.engine_officecli import OfficeCliEngine
        from pptwf.paths import resolve_from_env_mapping

        OfficeCliEngine(resolve_from_env_mapping(_REPO_ROOT, os.environ)).validate(pptx)
        ocli_ok = True
    _emit({"passed": report.passed, "officecli_validated": ocli_ok, "estimated_seconds": report.estimated_seconds, "issues": [asdict(i) for i in report.issues]})
    return 0 if report.passed else 1


def _cmd_build(args: argparse.Namespace) -> int:
    from pptwf.com_bridge import PowerPointComBridge
    from pptwf.engine_officecli import OfficeCliEngine
    from pptwf.engine_pptmaster import PptMasterEngine
    from pptwf.paths import resolve_from_env_mapping
    from pptwf.workspace import init_stream_workspace

    pipeline_fn = run_four_stage_pipeline
    if pipeline_fn is None:
        from pptwf.pipeline import run_four_stage_pipeline as pipeline_fn
    cfg = init_stream_workspace(args.workspaces_root, args.stream, args.deck_id)
    paths = resolve_from_env_mapping(_REPO_ROOT, os.environ)
    pm = PptMasterEngine(paths) if args.svg_dir else None
    ocli = OfficeCliEngine(paths) if paths.officecli_bin and paths.officecli_bin.is_file() else None
    bridge = PowerPointComBridge() if (args.live_reload is not None or args.hero_slides) else None
    res = pipeline_fn(cfg, svg_dir=args.svg_dir, ppt_master=pm, officecli=ocli, com_bridge=bridge, hero_slides=args.hero_slides, hot_reload_slide=args.live_reload)
    _emit({"deck_pptx": str(res.deck_pptx), "slides": len(res.manifest.slides), "live_status": res.qa.live_status})
    if not res.qa.preflight.passed:
        return 1
    return 2 if (args.hero_slides or args.live_reload is not None) and res.qa.live_status != "VERIFIED" else 0


def _cmd_graft(args: argparse.Namespace) -> int:
    import zipfile
    from pptwf.errors import InvalidPptxError
    from pptwf.ooxml_graft import detect_manual_locks, graft_slides_raw_zip
    from pptwf.pipeline import sync_manifest_from_deck
    from pptwf.workspace import create_snapshot, init_stream_workspace, load_manifest

    cfg = init_stream_workspace(args.workspaces_root, args.stream, args.deck_id)
    src_part = f"ppt/slides/slide{args.source_slide}.xml"
    with zipfile.ZipFile(args.source_pptx, "r") as zf:
        if src_part not in zf.namelist():
            raise InvalidPptxError(f"Source slide not found: {src_part}")
        slide_xml = zf.read(src_part)
    raw_m = load_manifest(cfg.manifest_path) if cfg.manifest_path.is_file() else None
    pre_m = detect_manual_locks(cfg.deck_pptx, raw_m) if (raw_m and cfg.deck_pptx.is_file()) else raw_m
    snap = create_snapshot(cfg, reason=f"graft-s{args.target_slide}")
    graft_slides_raw_zip(cfg.deck_pptx, {args.target_slide: slide_xml}, manifest=pre_m)
    sync_manifest_from_deck(cfg, pre_write_manifest=pre_m)
    return _emit({"deck_pptx": str(cfg.deck_pptx), "snapshot": str(snap.snapshot_path)})


def _cmd_qa(args: argparse.Namespace) -> int:
    from pptwf.com_bridge import PowerPointComBridge
    from pptwf.engine_officecli import OfficeCliEngine
    from pptwf.paths import resolve_from_env_mapping

    qa_fn = run_visual_qa
    if qa_fn is None:
        from pptwf.visual_qa import run_visual_qa as qa_fn
    paths = resolve_from_env_mapping(_REPO_ROOT, os.environ)
    ocli = OfficeCliEngine(paths) if paths.officecli_bin and paths.officecli_bin.is_file() else None
    bridge = PowerPointComBridge() if args.live else None
    qa = qa_fn(args.pptx, args.qa_dir, officecli=ocli, com_bridge=bridge, hero_slides=args.hero_slides, beat_slides=args.beat_slides)
    _emit({"passed": qa.preflight.passed, "live_status": qa.live_status, "l2_images": [str(p) for p in qa.l2_images], "l3_videos": [str(p) for p in qa.l3_videos]})
    if not qa.preflight.passed:
        return 1
    return 2 if args.live and qa.live_status != "VERIFIED" else 0


def _cmd_misc(args: argparse.Namespace) -> int:
    cmd = args.command
    if cmd == "reload":
        from pptwf.com_bridge import PowerPointComBridge
        from pptwf.workspace import create_snapshot, init_stream_workspace

        cfg = init_stream_workspace(args.workspaces_root, args.stream, args.deck_id)
        snap = create_snapshot(cfg, reason="hot-reload") if cfg.deck_pptx.is_file() else None
        res = PowerPointComBridge().hot_reload(cfg.deck_pptx, args.staged, goto_slide=args.goto_slide)
        return _emit({"reloaded": str(cfg.deck_pptx), "snapshot": str(snap.snapshot_path) if snap else None, "did_quit": res.did_quit})
    if cmd == "rollback":
        from pptwf.workspace import init_stream_workspace, rollback_deck

        cfg = init_stream_workspace(args.workspaces_root, args.stream, args.deck_id)
        rec = rollback_deck(cfg, snapshot_path=args.snapshot)
        return _emit({"restored_from": str(rec.snapshot_path), "sha256": rec.sha256})
    if cmd == "unlock":
        from pptwf.workspace import init_stream_workspace, unlock_slides

        cfg = init_stream_workspace(args.workspaces_root, args.stream, args.deck_id)
        m = unlock_slides(cfg, args.slides, owner=args.owner)
        return _emit({"deck_pptx": str(cfg.deck_pptx), "unlocked_slides": sorted(set(args.slides)), "owner": args.owner, "total_slides": len(m.slides)})
    return _cmd_misc_engines(args)


def _cmd_misc_engines(args: argparse.Namespace) -> int:
    cmd = args.command
    if cmd == "distill":
        from pptwf.distiller import distill_effect_recipe

        res = distill_effect_recipe(args.source_pptx, args.slides, args.name, args.out_dir or (_REPO_ROOT / "recipes" / args.name), smoke_live=args.smoke_live)
        _emit({"name": res.name, "out_dir": str(res.out_dir), "reference_pptx": str(res.reference_pptx), "spec_json": str(res.spec_json), "recipe_md": str(res.recipe_md), "layout_mode": res.layout_mode, "verified": res.verified, "verify_status": res.verify_status})
        return 2 if args.smoke_live and not res.verified else 0
    if cmd == "style-clone":
        from pptwf.engine_pptmaster import blend_ref_styles, write_style_blend_json

        plan = blend_ref_styles(args.refs)
        out_path = write_style_blend_json(plan, args.out)
        return _emit({"out_json": str(out_path), "sources": len(plan.sources), "conflicts": list(plan.conflicts)})
    if cmd == "manim-slice":
        from pptwf.engine_manim import ManimEngine

        res = ManimEngine().render_or_fallback(args.bg_hex, args.steps, args.out_dir, script_path=args.script)
        return _emit({"mode": res.mode, "bg_hex": res.bg_hex, "video_path": str(res.video_path) if res.video_path else None, "morph_steps": len(res.morph_steps), "fallback_reason": res.fallback_reason})
    from pptwf.bootstrap import report_to_dict, run_bootstrap
    from pptwf.paths import default_local_app_data

    report = run_bootstrap(_REPO_ROOT, local_app_data=args.local_app_data or default_local_app_data(os.environ), check_only=args.check_only, with_effects=args.with_effects, refresh=args.refresh)
    return _emit(report_to_dict(report))


def main(argv: Sequence[str] | None = None) -> int:
    """Run pptwf CLI and return process exit code."""
    parser = _build_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)
    try:
        dispatch = {
            "schema": _cmd_schema,
            "run": lambda: _cmd_run(args),
            "transplant": lambda: _cmd_transplant(args),
            "patch-text": lambda: _cmd_patch_text(args),
            "transition": lambda: _cmd_transition(args),
            "ingest": lambda: _cmd_ingest(args.files),
            "preflight": lambda: _cmd_preflight(args.pptx, args.max_seconds, args.with_officecli),
            "build": lambda: _cmd_build(args),
            "graft": lambda: _cmd_graft(args),
            "qa": lambda: _cmd_qa(args),
        }
        handler = dispatch.get(args.command)
        return handler() if handler is not None else _cmd_misc(args)
    except PptwfError as exc:
        print(json.dumps({"error": exc.code, "message": str(exc)}, ensure_ascii=False))
        return 1
