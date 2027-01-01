"""Immutable data models for pptwf (Layer L0)."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Literal

StreamKind = Literal["research", "competition", "template"]
MotionOwner = Literal["ppt-master", "effect-transplant", "officecli", "manual-locked"]
LayoutMode = Literal["isolated_layout", "theme_bound"]
Severity = Literal["error", "warning", "info"]
Stage3Kind = Literal["glb_3d", "slide_zoom", "chart_by_series", "transition"]


@dataclass(frozen=True)
class Stage3Action:
    """Typed Stage 3 OfficeCLI enhancement instruction."""

    kind: Stage3Kind
    slide_index: int
    target_slide: int | None = None
    glb_path: Path | None = None
    model_id: str = ""
    rot_xyz: tuple[float, float, float] = (0.0, 0.0, 0.0)
    chart_index: int = 1
    transition: str = ""
    box_cm: tuple[float, float, float, float] = (18.0, 5.0, 8.0, 4.5)


@dataclass(frozen=True)
class EnginePaths:
    """Resolved external engine and asset locations (injected via DI)."""

    repo_root: Path
    workspaces_root: Path
    officecli_bin: Path | None = None
    ppt_master_dir: Path | None = None
    ppt_effects_dir: Path | None = None
    sidecar_lock: Path | None = None
    powerpointcli_bin: Path | None = None


@dataclass(frozen=True)
class StreamConfig:
    """Configuration for one isolated presentation stream."""

    stream: StreamKind
    deck_id: str
    deck_dir: Path
    deck_pptx: Path
    manifest_path: Path
    snapshots_dir: Path
    qa_dir: Path


@dataclass(frozen=True)
class SlideEntry:
    """Per-slide ownership and integrity record stored in deck.manifest.json."""

    slide_index: int
    slide_part: str
    motion_owner: MotionOwner
    xml_sha256: str
    timing_sha256: str
    layout_mode: LayoutMode | None = None
    notes: str = ""


@dataclass(frozen=True)
class DeckManifest:
    """Manifest describing slide ownership and fingerprints for a deck."""

    schema_version: str
    stream: StreamKind
    deck_id: str
    slides: tuple[SlideEntry, ...]
    verified_stat: tuple[str, int, int, int] | None = None


@dataclass(frozen=True)
class SnapshotRecord:
    """Metadata for an immutable pre-write PPTX snapshot."""

    snapshot_path: Path
    sha256: str
    created_at: str
    reason: str


@dataclass(frozen=True)
class PreflightIssue:
    """Single static preflight diagnostic item."""

    code: str
    severity: Severity
    message: str
    slide_index: int | None = None


@dataclass(frozen=True)
class PreflightReport:
    """Aggregated L1 preflight result."""

    passed: bool
    issues: tuple[PreflightIssue, ...]
    estimated_seconds: float


@dataclass(frozen=True)
class TransplantSpec:
    """Parameters governing lxml full-slide OPC transplant."""

    source_pptx: Path
    source_slide_index: int
    target_slide_index: int | None
    layout_mode: LayoutMode
    font_bindings: tuple[tuple[str, str], ...] = ()
    installed_fonts: frozenset[str] | None = None


@dataclass(frozen=True)
class QaArtifact:
    """Visual QA summary across L1, L2, and L3 layers."""

    preflight: PreflightReport
    l2_images: tuple[Path, ...]
    l3_videos: tuple[Path, ...]
    live_status: Literal["VERIFIED", "WIN_COM_LIVE_PENDING", "FAILED"]
    l3_frames: tuple[Path, ...] = ()


@dataclass(frozen=True)
class IngestPlan:
    """Asset inventory and automatic motion routing result."""

    has_photos: bool
    has_3d_models: bool
    recommended_effects: tuple[str, ...]
    use_vector_opening: bool
    source_files: tuple[Path, ...]
    doc_sources: tuple[Path, ...] = ()
    reference_pptx: tuple[Path, ...] = ()
    alpha_pngs: tuple[Path, ...] = ()
    routing_steps: tuple[str, ...] = ()


@dataclass(frozen=True)
class DistillResult:
    """Output summary of pptwf.distiller.distill_effect_recipe."""

    name: str
    out_dir: Path
    reference_pptx: Path
    spec_json: Path
    recipe_md: Path
    layout_mode: LayoutMode
    verified: bool
    verify_status: str


@dataclass(frozen=True)
class RefStyleProfile:
    """Theme colors, fonts, dimensions, and layout names extracted from one .pptx."""

    source_pptx: Path
    palette: tuple[tuple[str, str], ...]
    major_font: str
    minor_font: str
    slide_size_emu: tuple[int, int]
    layout_names: tuple[str, ...]
    slide_colors: tuple[tuple[str, int], ...] = ()
    slide_fonts: tuple[tuple[str, int], ...] = ()


@dataclass(frozen=True)
class MultiRefStylePlan:
    """Blended style plan across 1..N reference .pptx files with conflict attribution."""

    sources: tuple[Path, ...]
    palette: tuple[tuple[str, str], ...]
    major_font: str
    minor_font: str
    slide_size_emu: tuple[int, int]
    layout_names: tuple[str, ...]
    conflicts: tuple[str, ...]
    slide_colors: tuple[tuple[str, int], ...] = ()
    slide_fonts: tuple[tuple[str, int], ...] = ()


@dataclass(frozen=True)
class ManimSliceResult:
    """Result of Manim theme-blended render or silent native Morph fallback."""

    mode: Literal["manim_video", "native_morph_fallback"]
    bg_hex: str
    video_path: Path | None
    morph_steps: tuple[dict[str, object], ...]
    fallback_reason: str
