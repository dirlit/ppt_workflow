"""CLI subparsers and handlers for inspect/edit/transplant/ocli-batch commands (Layer L5)."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
from typing import Any

from pptwf.errors import InvalidPptxError

_EDIT_COMMANDS = frozenset({"shapes", "media", "replace-text", "replace-media", "ocli-batch", "transplant", "patch-text", "transition"})


def register_edit_subparsers(sub: argparse._SubParsersAction[argparse.ArgumentParser]) -> None:
    """Register inspect, specialized OOXML edit, transplant, transition, and ocli-batch subcommands."""
    p_sh = sub.add_parser("shapes", help="List slide shapes with group affine coords & off_slide")
    p_sh.add_argument("pptx", type=Path)
    p_sh.add_argument("--slide", type=int, default=None)
    sub.add_parser("media", help="Inventory ppt/media/* sizes and slide bg/pic refs").add_argument("pptx", type=Path)
    p_rt = sub.add_parser("replace-text", help="Sync text across slides (incl. groups & off-slide)")
    p_rt.add_argument("pptx", type=Path)
    p_rt.add_argument("--find", required=True)
    p_rt.add_argument("--replace", required=True)
    p_rt.add_argument("--slides", nargs="*", type=int, default=None)
    p_rt.add_argument("--match", choices=("exact", "substring"), default="exact")
    p_rt.add_argument("--dry-run", action="store_true")
    p_rm = sub.add_parser("replace-media", help="Replace shared media in-place or clone isolated slide image")
    p_rm.add_argument("pptx", type=Path)
    p_rm.add_argument("--image", type=Path, required=True)
    p_rm.add_argument("--media-part", default=None)
    p_rm.add_argument("--slide", type=int, default=None)
    p_rm.add_argument("--target", default=None)
    p_ob = sub.add_parser("ocli-batch", help="Run protected OfficeCLI batch commands JSON")
    p_ob.add_argument("pptx", type=Path)
    p_ob.add_argument("commands_json", help="Path to JSON file or inline JSON array")
    _register_atomic_subparsers(sub)


def _register_atomic_subparsers(sub: argparse._SubParsersAction[argparse.ArgumentParser]) -> None:
    p_tx = sub.add_parser("transplant", help="Transplant effect slide by --effect-id or --source-pptx")
    p_tx.add_argument("target_pptx", type=Path)
    p_tx.add_argument("--effect-id", default=None)
    p_tx.add_argument("--source-pptx", type=Path, default=None)
    p_tx.add_argument("--source-slide", type=int, default=1)
    p_tx.add_argument("--target-slide", type=int, default=None)
    p_tx.add_argument("--layout-mode", choices=("isolated_layout", "theme_bound"), default="isolated_layout")
    p_pt = sub.add_parser("patch-text", help="Paragraph-aware in-place text update")
    p_pt.add_argument("target_pptx", type=Path)
    p_pt.add_argument("--slide", type=int, required=True)
    p_pt.add_argument("--shape", required=True)
    p_pt.add_argument("--text", required=True)
    p_tr = sub.add_parser("transition", help="Set slide transition via pure lxml")
    p_tr.add_argument("target_pptx", type=Path)
    p_tr.add_argument("--slide", type=int, required=True)
    p_tr.add_argument("--transition", required=True)
    p_tr.add_argument("--spd", choices=("slow", "med", "fast"), default=None)
    p_tr.add_argument("--adv-tm", type=int, default=None)
    p_tr.add_argument("--dur-ms", type=int, default=None)


def _emit(payload: object) -> int:
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0


def _load_batch_commands(raw_arg: str) -> list[dict[str, Any]]:
    text = raw_arg.strip()
    if text.startswith("["):
        data = json.loads(text)
    else:
        p = Path(raw_arg)
        if not p.is_file():
            raise InvalidPptxError(f"Commands JSON file not found: {p}")
        data = json.loads(p.read_text(encoding="utf-8"))
    if not isinstance(data, list):
        raise InvalidPptxError("ocli-batch commands JSON must be a JSON array")
    return data


def _handle_replace_text(args: argparse.Namespace) -> int:
    from pptwf.ooxml_edit import replace_text_across_slides
    from pptwf.pipeline import deck_write_transaction, resolve_deck_workspace
    from pptwf.workspace import load_manifest

    if args.dry_run:
        cfg = resolve_deck_workspace(args.pptx)
        manifest = load_manifest(cfg.manifest_path) if cfg is not None else None
        hits = replace_text_across_slides(
            args.pptx, args.find, args.replace, slides=args.slides, match=args.match, dry_run=True, manifest=manifest
        )
        return _emit({"deck_pptx": str(args.pptx), "dry_run": True, "count": len(hits), "hits": hits})
    with deck_write_transaction(args.pptx, reason="cli-replace-text") as tx:
        hits = replace_text_across_slides(
            args.pptx, args.find, args.replace, slides=args.slides, match=args.match, dry_run=False, manifest=tx.manifest
        )
    return _emit({"deck_pptx": str(args.pptx), "dry_run": False, "count": len(hits), "hits": hits})


def _handle_ocli_batch(args: argparse.Namespace, repo_root: Path) -> int:
    from pptwf.engine_officecli import OfficeCliEngine, extract_raw_batch_slides
    from pptwf.paths import resolve_from_env_mapping
    from pptwf.pipeline import deck_write_transaction

    commands = _load_batch_commands(args.commands_json)
    mutated, has_mutating, _ = extract_raw_batch_slides(commands)
    engine = OfficeCliEngine(resolve_from_env_mapping(repo_root, os.environ))
    if not has_mutating:
        res = engine.apply_raw_batch(args.pptx, commands)
        return _emit({"deck_pptx": str(args.pptx), "mutated_slides": [], "stdout": res.stdout.strip()})
    with deck_write_transaction(args.pptx, reason="cli-ocli-batch") as tx:
        res = engine.apply_raw_batch(args.pptx, commands, manifest=tx.manifest)
        for idx in sorted(mutated):
            tx.record_officecli(idx)
    return _emit({"deck_pptx": str(args.pptx), "mutated_slides": sorted(mutated), "stdout": res.stdout.strip()})


def _handle_atomic_edit(args: argparse.Namespace, repo_root: Path) -> int:
    from pptwf.pipeline import deck_write_transaction

    if args.command == "transplant":
        from pptwf.effect_transplant import transplant_effect_slide
        from pptwf.models import TransplantSpec
        from pptwf.paths import resolve_from_env_mapping
        from pptwf.plan_runner import resolve_effect_reference_pptx

        if args.source_pptx is None and not args.effect_id:
            raise InvalidPptxError("transplant requires --effect-id or --source-pptx")
        paths = resolve_from_env_mapping(repo_root, os.environ)
        src = args.source_pptx if args.source_pptx is not None else resolve_effect_reference_pptx(paths.ppt_effects_dir, args.effect_id)
        with deck_write_transaction(args.target_pptx, reason="cli-transplant") as tx:
            dest, inserted = transplant_effect_slide(args.target_pptx, TransplantSpec(src, args.source_slide, args.target_slide, args.layout_mode))
            tx.record_transplant(inserted)
        return _emit({"deck_pptx": str(dest), "source_pptx": str(src), "inserted_slide": inserted})
    if args.command == "patch-text":
        from pptwf.ooxml_graft import patch_slide_text_inplace

        with deck_write_transaction(args.target_pptx, reason=f"cli-patch-s{args.slide}") as tx:
            dest = patch_slide_text_inplace(args.target_pptx, args.slide, args.shape, args.text, manifest=tx.manifest)
        return _emit({"deck_pptx": str(dest), "slide": args.slide, "shape": args.shape})
    from pptwf.transitions import set_slide_transition

    with deck_write_transaction(args.target_pptx, reason=f"cli-tr-s{args.slide}") as tx:
        dest = set_slide_transition(args.target_pptx, args.slide, args.transition, manifest=tx.manifest, spd=args.spd, adv_tm_ms=args.adv_tm, dur_ms=args.dur_ms)
    return _emit({"deck_pptx": str(dest), "slide": args.slide, "transition": args.transition, "dur_ms": args.dur_ms})


def dispatch_edit_command(args: argparse.Namespace, repo_root: Path) -> int | None:
    """Dispatch inspect/edit/transplant/transition/ocli-batch commands; return None if unhandled."""
    cmd = args.command
    if cmd not in _EDIT_COMMANDS:
        return None
    if cmd == "shapes":
        from pptwf.ooxml_inspect import list_slide_shapes

        return _emit(list_slide_shapes(args.pptx, slide_index=args.slide))
    if cmd == "media":
        from pptwf.ooxml_inspect import list_media

        return _emit(list_media(args.pptx))
    if cmd == "replace-text":
        return _handle_replace_text(args)
    if cmd == "replace-media":
        from pptwf.ooxml_edit import replace_media
        from pptwf.pipeline import deck_write_transaction

        with deck_write_transaction(args.pptx, reason="cli-replace-media") as tx:
            res = replace_media(
                args.pptx, args.image, media_part=args.media_part, slide_index=args.slide, target=args.target, manifest=tx.manifest
            )
        return _emit(res)
    if cmd == "ocli-batch":
        return _handle_ocli_batch(args, repo_root)
    return _handle_atomic_edit(args, repo_root)
