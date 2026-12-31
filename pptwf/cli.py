"""Single CLI entrypoint for pptwf: ingest/build/graft/qa/reload/rollback/preflight (Layer L5)."""

from __future__ import annotations

import argparse
import json
import os
import zipfile
from dataclasses import asdict
from pathlib import Path
from typing import Sequence

from pptwf.bootstrap import report_to_dict, run_bootstrap
from pptwf.com_bridge import PowerPointComBridge
from pptwf.distiller import distill_effect_recipe
from pptwf.engine_manim import ManimEngine
from pptwf.engine_officecli import OfficeCliEngine
from pptwf.engine_pptmaster import PptMasterEngine, blend_ref_styles, write_style_blend_json
from pptwf.errors import EngineMissingError, InvalidPptxError, PptwfError
from pptwf.ooxml_graft import graft_slides_raw_zip
from pptwf.paths import default_local_app_data, resolve_effect_dir, resolve_from_env_mapping
from pptwf.pipeline import ingest_assets, run_four_stage_pipeline, sync_manifest_from_deck
from pptwf.preflight import run_preflight
from pptwf.visual_qa import run_visual_qa
from pptwf.workspace import create_snapshot, init_stream_workspace, load_manifest, rollback_deck, unlock_slides

_REPO_ROOT = Path(__file__).resolve().parent.parent


def _add_ws_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--workspaces-root", type=Path, required=True)
    parser.add_argument("--stream", choices=("research", "competition", "template"), required=True)
    parser.add_argument("--deck-id", required=True)


def _register_extra_subparsers(sub: argparse._SubParsersAction[argparse.ArgumentParser]) -> None:
    p_qa = sub.add_parser("qa", help="Run zero-ffmpeg L1/L2/L3 visual QA on a PPTX")
    p_qa.add_argument("pptx", type=Path)
    p_qa.add_argument("--qa-dir", type=Path, required=True)
    p_qa.add_argument("--hero-slides", nargs="*", type=int, default=[])
    p_qa.add_argument("--beat-slides", nargs="*", type=int, default=[])
    p_qa.add_argument("--live", action="store_true")

    p_rld = sub.add_parser("reload", help="Safely hot-reload staged.pptx into open PowerPoint")
    _add_ws_args(p_rld)
    p_rld.add_argument("--staged", type=Path, required=True)
    p_rld.add_argument("--goto-slide", type=int, default=None)

    p_rb = sub.add_parser("rollback", help="Restore deck.pptx from latest or specified snapshot")
    _add_ws_args(p_rb)
    p_rb.add_argument("--snapshot", type=Path, default=None)

    p_dis = sub.add_parser("distill", help="Distill external .pptx slides into an effect recipe")
    p_dis.add_argument("source_pptx", type=Path)
    p_dis.add_argument("--slides", required=True, help="1-based slide range, e.g. 1-3 or 1,3")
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
    p_set.add_argument("--refresh", action="store_true", help="Force re-export of pinned ppt-effects recipes")
    p_set.add_argument("--local-app-data", type=Path, default=None)


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="pptwf", description="Pure-Python native PowerPoint workflow CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    p_ing = sub.add_parser("ingest", help="Inventory assets and compute vector/photo routing")
    p_ing.add_argument("files", nargs="+", type=Path)

    p_pre = sub.add_parser("preflight", help="Run L1 static OOXML/font/WCAG/speech preflight")
    p_pre.add_argument("pptx", type=Path)
    p_pre.add_argument("--max-seconds", type=float, default=None)
    p_pre.add_argument("--with-officecli", action="store_true")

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

    _register_extra_subparsers(sub)
    return parser


def _cmd_ingest(files: Sequence[Path]) -> int:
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
    payload = {
        "has_photos": plan.has_photos,
        "has_3d_models": plan.has_3d_models,
        "use_vector_opening": plan.use_vector_opening,
        "recommended_effects": list(plan.recommended_effects),
        "resolved_effect_dirs": resolved_effects,
        "missing_effects": missing_effects,
        "routing_steps": list(plan.routing_steps),
        "doc_sources": [str(p) for p in plan.doc_sources],
        "reference_pptx": [str(p) for p in plan.reference_pptx],
        "alpha_pngs": [str(p) for p in plan.alpha_pngs],
    }
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0


def _cmd_preflight(pptx: Path, max_seconds: float | None, with_officecli: bool) -> int:
    report = run_preflight(pptx, max_deck_seconds=max_seconds)
    ocli_ok: bool | None = None
    if with_officecli:
        paths = resolve_from_env_mapping(_REPO_ROOT, os.environ)
        OfficeCliEngine(paths).validate(pptx)
        ocli_ok = True
    payload = {
        "passed": report.passed,
        "officecli_validated": ocli_ok,
        "estimated_seconds": report.estimated_seconds,
        "issues": [asdict(item) for item in report.issues],
    }
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0 if report.passed else 1


def _cmd_build(args: argparse.Namespace) -> int:
    cfg = init_stream_workspace(args.workspaces_root, args.stream, args.deck_id)
    paths = resolve_from_env_mapping(_REPO_ROOT, os.environ)
    pm = PptMasterEngine(paths) if args.svg_dir else None
    ocli = OfficeCliEngine(paths) if paths.officecli_bin and paths.officecli_bin.is_file() else None
    bridge = PowerPointComBridge() if (args.live_reload is not None or args.hero_slides) else None
    res = run_four_stage_pipeline(
        cfg,
        svg_dir=args.svg_dir,
        ppt_master=pm,
        officecli=ocli,
        com_bridge=bridge,
        hero_slides=args.hero_slides,
        hot_reload_slide=args.live_reload,
    )
    out = {"deck_pptx": str(res.deck_pptx), "slides": len(res.manifest.slides), "live_status": res.qa.live_status}
    print(json.dumps(out, ensure_ascii=False, indent=2))
    if not res.qa.preflight.passed:
        return 1
    if (args.hero_slides or args.live_reload is not None) and res.qa.live_status != "VERIFIED":
        return 2
    return 0


def _cmd_graft(args: argparse.Namespace) -> int:
    cfg = init_stream_workspace(args.workspaces_root, args.stream, args.deck_id)
    src_part = f"ppt/slides/slide{args.source_slide}.xml"
    with zipfile.ZipFile(args.source_pptx, "r") as zf:
        if src_part not in zf.namelist():
            raise InvalidPptxError(f"Source slide not found: {src_part}")
        slide_xml = zf.read(src_part)
    manifest = load_manifest(cfg.manifest_path) if cfg.manifest_path.is_file() else None
    snap = create_snapshot(cfg, reason=f"graft-s{args.target_slide}")
    graft_slides_raw_zip(cfg.deck_pptx, {args.target_slide: slide_xml}, manifest=manifest)
    sync_manifest_from_deck(cfg)
    print(json.dumps({"deck_pptx": str(cfg.deck_pptx), "snapshot": str(snap.snapshot_path)}, indent=2))
    return 0


def _cmd_qa(args: argparse.Namespace) -> int:
    paths = resolve_from_env_mapping(_REPO_ROOT, os.environ)
    ocli = OfficeCliEngine(paths) if paths.officecli_bin and paths.officecli_bin.is_file() else None
    bridge = PowerPointComBridge() if args.live else None
    qa = run_visual_qa(args.pptx, args.qa_dir, officecli=ocli, com_bridge=bridge, hero_slides=args.hero_slides, beat_slides=args.beat_slides)
    out = {
        "passed": qa.preflight.passed,
        "live_status": qa.live_status,
        "l2_images": [str(p) for p in qa.l2_images],
        "l3_videos": [str(p) for p in qa.l3_videos],
    }
    print(json.dumps(out, ensure_ascii=False, indent=2))
    if not qa.preflight.passed:
        return 1
    if args.live and qa.live_status != "VERIFIED":
        return 2
    return 0


def _cmd_reload(args: argparse.Namespace) -> int:
    cfg = init_stream_workspace(args.workspaces_root, args.stream, args.deck_id)
    snap = create_snapshot(cfg, reason="hot-reload") if cfg.deck_pptx.is_file() else None
    res = PowerPointComBridge().hot_reload(cfg.deck_pptx, args.staged, goto_slide=args.goto_slide)
    print(json.dumps({"reloaded": str(cfg.deck_pptx), "snapshot": str(snap.snapshot_path) if snap else None, "did_quit": res.did_quit}, indent=2))
    return 0


def _cmd_rollback(root: Path, stream: str, deck_id: str, snapshot: Path | None) -> int:
    cfg = init_stream_workspace(root, stream, deck_id)  # type: ignore[arg-type]
    rec = rollback_deck(cfg, snapshot_path=snapshot)
    print(json.dumps({"restored_from": str(rec.snapshot_path), "sha256": rec.sha256}, indent=2))
    return 0


def _cmd_distill(args: argparse.Namespace) -> int:
    out_dir = args.out_dir or (_REPO_ROOT / "recipes" / args.name)
    res = distill_effect_recipe(args.source_pptx, args.slides, args.name, out_dir, smoke_live=args.smoke_live)
    out = {
        "name": res.name,
        "out_dir": str(res.out_dir),
        "reference_pptx": str(res.reference_pptx),
        "spec_json": str(res.spec_json),
        "recipe_md": str(res.recipe_md),
        "layout_mode": res.layout_mode,
        "verified": res.verified,
        "verify_status": res.verify_status,
    }
    print(json.dumps(out, ensure_ascii=False, indent=2))
    if args.smoke_live and not res.verified:
        return 2
    return 0


def _cmd_style_clone(args: argparse.Namespace) -> int:
    plan = blend_ref_styles(args.refs)
    out_path = write_style_blend_json(plan, args.out)
    out = {"out_json": str(out_path), "sources": len(plan.sources), "conflicts": list(plan.conflicts)}
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


def _cmd_manim_slice(args: argparse.Namespace) -> int:
    res = ManimEngine().render_or_fallback(args.bg_hex, args.steps, args.out_dir, script_path=args.script)
    out = {
        "mode": res.mode,
        "bg_hex": res.bg_hex,
        "video_path": str(res.video_path) if res.video_path else None,
        "morph_steps": len(res.morph_steps),
        "fallback_reason": res.fallback_reason,
    }
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


def _cmd_setup(args: argparse.Namespace) -> int:
    local_app = args.local_app_data or default_local_app_data(os.environ)
    report = run_bootstrap(
        _REPO_ROOT,
        local_app_data=local_app,
        check_only=args.check_only,
        with_effects=args.with_effects,
        refresh=args.refresh,
    )
    print(json.dumps(report_to_dict(report), ensure_ascii=False, indent=2))
    return 0


def _cmd_unlock(args: argparse.Namespace) -> int:
    cfg = init_stream_workspace(args.workspaces_root, args.stream, args.deck_id)
    manifest = unlock_slides(cfg, args.slides, owner=args.owner)
    out = {"deck_pptx": str(cfg.deck_pptx), "unlocked_slides": sorted(set(args.slides)), "owner": args.owner, "total_slides": len(manifest.slides)}
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    """Run pptwf CLI and return process exit code."""
    parser = _build_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)
    try:
        dispatch = {
            "setup": lambda: _cmd_setup(args),
            "ingest": lambda: _cmd_ingest(args.files),
            "preflight": lambda: _cmd_preflight(args.pptx, args.max_seconds, args.with_officecli),
            "build": lambda: _cmd_build(args),
            "graft": lambda: _cmd_graft(args),
            "unlock": lambda: _cmd_unlock(args),
            "qa": lambda: _cmd_qa(args),
            "reload": lambda: _cmd_reload(args),
            "rollback": lambda: _cmd_rollback(args.workspaces_root, args.stream, args.deck_id, args.snapshot),
            "distill": lambda: _cmd_distill(args),
            "style-clone": lambda: _cmd_style_clone(args),
            "manim-slice": lambda: _cmd_manim_slice(args),
        }
        return dispatch[args.command]()
    except PptwfError as exc:
        print(json.dumps({"error": exc.code, "message": str(exc)}, ensure_ascii=False))
        return 1
