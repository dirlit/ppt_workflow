"""Strict unidirectional 4-Stage pipeline & zero-photo vector routing (Layer L4)."""

from __future__ import annotations

import os
import shutil
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable, Sequence

from pptwf.com_bridge import PowerPointComBridge
from pptwf.effect_transplant import transplant_effect_slide
from pptwf.engine_officecli import OfficeCliEngine
from pptwf.engine_pptmaster import PptMasterEngine
from pptwf.errors import InvalidPptxError, PolicyViolationError
from pptwf.models import (
    DeckManifest,
    IngestPlan,
    QaArtifact,
    SlideEntry,
    Stage3Action,
    StreamConfig,
    TransplantSpec,
)
from pptwf.ooxml_graft import detect_manual_locks, fingerprint_pptx
from pptwf.visual_qa import run_visual_qa
from pptwf.workspace import create_snapshot, load_manifest, save_manifest

_PHOTO_EXTS = frozenset({".jpg", ".jpeg", ".png", ".webp", ".bmp"})
_MODEL3D_EXTS = frozenset({".glb", ".gltf"})
_DOC_EXTS = frozenset({".pdf", ".md", ".docx"})
_PURE_VECTOR_EFFECTS = ("016_sweep_glow", "008_vector_grid", "021_wordcloud")
_PHOTO_EFFECTS = ("007_ring_blades", "018_camera_whip", "020_photo_relay")
_VECTOR_ROUTING = ("016_sweep_glow", "svg_to_drawingml", "chart_by_series", "slide_zoom")
_PHOTO_ROUTING = ("007_ring_blades", "svg_to_drawingml", "chart_by_series", "slide_zoom")


@dataclass(frozen=True)
class PipelineResult:
    """Summary returned after a 4-Stage build/update pass."""

    deck_pptx: Path
    manifest: DeckManifest
    qa: QaArtifact
    snapshot_path: Path | None


def _png_has_alpha(path: Path) -> bool:
    """Detect whether an existing PNG file has an alpha/transparency channel."""
    if path.suffix.lower() != ".png" or not path.is_file():
        return False
    try:
        from PIL import Image  # type: ignore[import-not-found]

        with Image.open(path) as img:
            return "A" in img.getbands() or "transparency" in img.info
    except ImportError:
        head = path.read_bytes()[:256]
        return len(head) >= 26 and head[:8] == b"\x89PNG\r\n\x1a\n" and (head[25] in (4, 6) or b"tRNS" in head)


def ingest_assets(source_paths: Iterable[Path]) -> IngestPlan:
    """Inventory user inputs and auto-route zero-photo decks to pure vector effects."""
    resolved = tuple(p.resolve() for p in source_paths)
    has_photos = any(p.suffix.lower() in _PHOTO_EXTS for p in resolved)
    has_3d = any(p.suffix.lower() in _MODEL3D_EXTS for p in resolved)
    docs = tuple(p for p in resolved if p.suffix.lower() in _DOC_EXTS)
    refs = tuple(p for p in resolved if p.suffix.lower() == ".pptx")
    alphas = tuple(p for p in resolved if _png_has_alpha(p))
    effects = _PHOTO_EFFECTS if has_photos else _PURE_VECTOR_EFFECTS
    routing = _PHOTO_ROUTING if has_photos else _VECTOR_ROUTING
    return IngestPlan(
        has_photos=has_photos,
        has_3d_models=has_3d,
        recommended_effects=effects,
        use_vector_opening=not has_photos,
        source_files=resolved,
        doc_sources=docs,
        reference_pptx=refs,
        alpha_pngs=alphas,
        routing_steps=routing,
    )


def _capture_pre_write_manifest(config: StreamConfig) -> DeckManifest | None:
    existing = load_manifest(config.manifest_path) if config.manifest_path.is_file() else None
    if existing is not None and config.deck_pptx.is_file():
        return detect_manual_locks(config.deck_pptx, existing)
    return existing


def sync_manifest_from_deck(
    config: StreamConfig,
    *,
    deck_path: Path | None = None,
    pre_write_manifest: DeckManifest | None = None,
    transplanted_indices: frozenset[int] = frozenset(),
    officecli_indices: frozenset[int] = frozenset(),
    save: bool = True,
) -> DeckManifest:
    """Reconcile deck.manifest.json with slide SHA-256 fingerprints."""
    target = deck_path or config.deck_pptx
    existing = pre_write_manifest if pre_write_manifest is not None else _capture_pre_write_manifest(config)
    prev_map = {s.slide_index: s for s in existing.slides} if existing else {}

    entries: list[SlideEntry] = []
    for fp in fingerprint_pptx(target):
        prev = prev_map.get(fp.slide_index)
        owner = _resolve_owner(fp.slide_index, prev, transplanted_indices, officecli_indices)
        entries.append(
            SlideEntry(
                slide_index=fp.slide_index,
                slide_part=fp.slide_part,
                motion_owner=owner,  # type: ignore[arg-type]
                xml_sha256=fp.xml_sha256,
                timing_sha256=fp.timing_sha256,
                layout_mode=prev.layout_mode if prev else None,
            )
        )
    manifest = DeckManifest("3.0", config.stream, config.deck_id, tuple(entries))
    if save:
        save_manifest(config.manifest_path, manifest)
    return manifest


def _resolve_owner(
    idx: int,
    prev: SlideEntry | None,
    transplanted: frozenset[int],
    officecli: frozenset[int],
) -> str:
    if prev is not None and prev.motion_owner == "manual-locked":
        return "manual-locked"
    if idx in transplanted:
        return "effect-transplant"
    if idx in officecli:
        return "officecli"
    return prev.motion_owner if prev is not None else "ppt-master"


def _dispatch_stage3_action(
    staged_pptx: Path,
    act: Stage3Action,
    officecli: OfficeCliEngine,
    manifest: DeckManifest,
) -> None:
    if act.kind == "glb_3d":
        if act.glb_path is None or not act.model_id:
            raise PolicyViolationError("glb_3d action requires glb_path and model_id")
        officecli.add_glb_3d(staged_pptx, act.slide_index, act.glb_path, act.model_id, rot_xyz=act.rot_xyz, box_cm=act.box_cm)
        return
    if act.kind == "slide_zoom":
        if act.target_slide is None:
            raise PolicyViolationError("slide_zoom action requires target_slide")
        officecli.add_slide_zoom(staged_pptx, act.slide_index, act.target_slide, box_cm=act.box_cm)
        return
    if act.kind == "chart_by_series":
        officecli.set_chart_by_series(staged_pptx, act.slide_index, act.chart_index)
        return
    if act.kind == "transition":
        officecli.set_transition(staged_pptx, act.slide_index, act.transition, manifest=manifest)


def _apply_stage3_actions(
    staged_pptx: Path,
    actions: Sequence[Stage3Action],
    officecli: OfficeCliEngine,
    manifest: DeckManifest,
) -> frozenset[int]:
    touched: set[int] = set()
    for act in actions:
        _dispatch_stage3_action(staged_pptx, act, officecli, manifest)
        touched.add(act.slide_index)
    return frozenset(touched)


def _prepare_staged_pptx(
    config: StreamConfig,
    svg_dir: Path | None,
    ppt_master: PptMasterEngine | None,
) -> Path:
    staging_dir = config.deck_dir / "staging"
    staging_dir.mkdir(parents=True, exist_ok=True)
    staged = staging_dir / "deck.next.pptx"
    if svg_dir is not None and ppt_master is not None:
        ppt_master.svg_to_pptx(svg_dir, staged)
    elif config.deck_pptx.is_file():
        shutil.copy2(config.deck_pptx, staged)
    else:
        raise InvalidPptxError("Neither existing deck.pptx nor Stage 1 svg_dir+ppt_master provided")
    return staged


def run_four_stage_pipeline(
    config: StreamConfig,
    *,
    svg_dir: Path | None = None,
    transplants: Sequence[TransplantSpec] = (),
    stage3_actions: Sequence[Stage3Action] = (),
    ppt_master: PptMasterEngine | None = None,
    officecli: OfficeCliEngine | None = None,
    com_bridge: PowerPointComBridge | None = None,
    hero_slides: Sequence[int] = (),
    beat_slides: Sequence[int] = (),
    hot_reload_slide: int | None = None,
) -> PipelineResult:
    """Execute strict unidirectional Stage 1 -> Stage 2 -> Stage 3 -> Stage 4 on staging file."""
    pre_write_manifest = _capture_pre_write_manifest(config)
    snap_path = create_snapshot(config, reason="pipeline-pre-write").snapshot_path if config.deck_pptx.is_file() else None
    staged = _prepare_staged_pptx(config, svg_dir, ppt_master)
    transplanted: set[int] = set()
    for spec in transplants:
        _, new_idx = transplant_effect_slide(staged, spec)
        transplanted.add(new_idx)

    pre_s3_manifest = sync_manifest_from_deck(config, deck_path=staged, pre_write_manifest=pre_write_manifest, transplanted_indices=frozenset(transplanted), save=False)
    s3_touched = _apply_stage3_actions(staged, stage3_actions, officecli, pre_s3_manifest) if (stage3_actions and officecli is not None) else frozenset()
    qa = run_visual_qa(staged, config.qa_dir, officecli=officecli, com_bridge=com_bridge, hero_slides=hero_slides, beat_slides=beat_slides)
    if hot_reload_slide is not None and com_bridge is not None:
        com_bridge.hot_reload(config.deck_pptx, staged, goto_slide=hot_reload_slide)
    else:
        os.replace(staged, config.deck_pptx)

    manifest = sync_manifest_from_deck(config, pre_write_manifest=pre_write_manifest, transplanted_indices=frozenset(transplanted), officecli_indices=s3_touched)
    return PipelineResult(deck_pptx=config.deck_pptx, manifest=manifest, qa=qa, snapshot_path=snap_path)
