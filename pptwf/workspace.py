"""Multi-stream workspace layout, manifest I/O, snapshots, and rollback (Layer L2)."""

from __future__ import annotations

import json
import os
import shutil
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Sequence

from pptwf.errors import InvalidPptxError
from pptwf.models import DeckManifest, MotionOwner, SlideEntry, SnapshotRecord, StreamConfig, StreamKind
from pptwf.ooxml_graft import fingerprint_pptx
from pptwf.paths import sha256_file

VALID_STREAMS: frozenset[str] = frozenset({"research", "competition", "template"})


def init_stream_workspace(
    workspaces_root: Path,
    stream: StreamKind,
    deck_id: str,
) -> StreamConfig:
    """Create and return directory layout for a stream deck."""
    if stream not in VALID_STREAMS:
        raise ValueError(f"Unsupported stream kind: {stream!r}")
    if not deck_id or "/" in deck_id or "\\" in deck_id or ".." in deck_id:
        raise ValueError(f"Invalid deck_id: {deck_id!r}")

    deck_dir = workspaces_root.resolve() / stream / "decks" / deck_id
    snapshots_dir = deck_dir / "snapshots"
    qa_dir = deck_dir / ".qa"
    snapshots_dir.mkdir(parents=True, exist_ok=True)
    qa_dir.mkdir(parents=True, exist_ok=True)
    return StreamConfig(
        stream=stream,
        deck_id=deck_id,
        deck_dir=deck_dir,
        deck_pptx=deck_dir / "deck.pptx",
        manifest_path=deck_dir / "deck.manifest.json",
        snapshots_dir=snapshots_dir,
        qa_dir=qa_dir,
    )


def save_manifest(manifest_path: Path, manifest: DeckManifest) -> None:
    """Atomically write deck.manifest.json."""
    payload = {
        "schema_version": manifest.schema_version,
        "stream": manifest.stream,
        "deck_id": manifest.deck_id,
        "slides": [
            {
                "slide_index": s.slide_index,
                "slide_part": s.slide_part,
                "motion_owner": s.motion_owner,
                "xml_sha256": s.xml_sha256,
                "timing_sha256": s.timing_sha256,
                "layout_mode": s.layout_mode,
                "notes": s.notes,
            }
            for s in manifest.slides
        ],
    }
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    raw = json.dumps(payload, indent=2, ensure_ascii=False) + "\n"
    _atomic_write_bytes(manifest_path, raw.encode("utf-8"))


def load_manifest(manifest_path: Path) -> DeckManifest:
    """Read and parse deck.manifest.json into a frozen DeckManifest."""
    if not manifest_path.is_file():
        raise InvalidPptxError(f"Manifest not found: {manifest_path}")
    data = json.loads(manifest_path.read_text(encoding="utf-8"))
    slides = tuple(
        SlideEntry(
            slide_index=int(item["slide_index"]),
            slide_part=str(item["slide_part"]),
            motion_owner=item["motion_owner"],
            xml_sha256=str(item["xml_sha256"]),
            timing_sha256=str(item["timing_sha256"]),
            layout_mode=item.get("layout_mode"),
            notes=str(item.get("notes", "")),
        )
        for item in data.get("slides", [])
    )
    return DeckManifest(
        schema_version=str(data.get("schema_version", "3.0")),
        stream=data["stream"],
        deck_id=str(data["deck_id"]),
        slides=slides,
    )


def _manifest_snapshot_path(snapshot_pptx: Path) -> Path:
    return snapshot_pptx.with_suffix(".manifest.json")


def _link_or_copy(src: Path, dst: Path, *, copy_for_inplace_tool: bool) -> None:
    if copy_for_inplace_tool:
        shutil.copy2(src, dst)
        return
    try:
        os.link(src, dst)
    except OSError:
        shutil.copy2(src, dst)


def create_snapshot(
    config: StreamConfig,
    *,
    reason: str = "pre-write",
    copy_for_inplace_tool: bool = False,
) -> SnapshotRecord:
    """Create immutable snapshot via hardlink (0.3ms) or physical copy for in-place tools."""
    if not config.deck_pptx.is_file():
        raise InvalidPptxError(f"Cannot snapshot missing deck: {config.deck_pptx}")
    now = datetime.now(timezone.utc)
    stamp = now.strftime("%Y%m%dT%H%M%S_%fZ")
    target = config.snapshots_dir / f"snap_{stamp}.pptx"
    config.snapshots_dir.mkdir(parents=True, exist_ok=True)
    _link_or_copy(config.deck_pptx, target, copy_for_inplace_tool=copy_for_inplace_tool)
    if config.manifest_path.is_file():
        _atomic_write_bytes(_manifest_snapshot_path(target), config.manifest_path.read_bytes())
    digest = sha256_file(target)
    return SnapshotRecord(
        snapshot_path=target,
        sha256=digest,
        created_at=now.isoformat(),
        reason=reason,
    )


def list_snapshots(config: StreamConfig) -> tuple[Path, ...]:
    """Return all snapshots sorted oldest to newest."""
    if not config.snapshots_dir.is_dir():
        return ()
    return tuple(sorted(config.snapshots_dir.glob("snap_*.pptx")))


def _restore_or_rebuild_manifest(config: StreamConfig, chosen: Path) -> None:
    companion = _manifest_snapshot_path(chosen)
    if companion.is_file():
        _atomic_write_bytes(config.manifest_path, companion.read_bytes())
        return
    existing = load_manifest(config.manifest_path) if config.manifest_path.is_file() else None
    prev_map = {s.slide_index: s for s in existing.slides} if existing else {}
    entries: list[SlideEntry] = []
    for fp in fingerprint_pptx(config.deck_pptx):
        prev = prev_map.get(fp.slide_index)
        owner: MotionOwner = (
            prev.motion_owner
            if (prev is not None and prev.motion_owner != "manual-locked")
            else "ppt-master"
        )
        entries.append(
            SlideEntry(
                slide_index=fp.slide_index,
                slide_part=fp.slide_part,
                motion_owner=owner,
                xml_sha256=fp.xml_sha256,
                timing_sha256=fp.timing_sha256,
                layout_mode=prev.layout_mode if prev else None,
                notes=prev.notes if prev else "",
            )
        )
    save_manifest(
        config.manifest_path,
        DeckManifest("3.0", config.stream, config.deck_id, tuple(entries)),
    )


def rollback_deck(config: StreamConfig, snapshot_path: Path | None = None) -> SnapshotRecord:
    """Atomically restore deck.pptx and companion manifest from a chosen or latest snapshot."""
    chosen = snapshot_path
    if chosen is None:
        snaps = list_snapshots(config)
        if not snaps:
            raise InvalidPptxError(f"No snapshots available in {config.snapshots_dir}")
        chosen = snaps[-1]
    if not chosen.is_file():
        raise InvalidPptxError(f"Snapshot not found: {chosen}")
    data = chosen.read_bytes()
    _atomic_write_bytes(config.deck_pptx, data)
    _restore_or_rebuild_manifest(config, chosen)
    return SnapshotRecord(
        snapshot_path=chosen,
        sha256=sha256_file(config.deck_pptx),
        created_at=datetime.now(timezone.utc).isoformat(),
        reason="rollback",
    )


_UNLOCK_OWNERS: frozenset[str] = frozenset({"ppt-master", "effect-transplant", "officecli"})


def unlock_slides(
    config: StreamConfig,
    slide_indices: Sequence[int],
    *,
    owner: MotionOwner = "ppt-master",
) -> DeckManifest:
    """Explicitly unlock manual-locked slides, restore owner, and refresh canonical hashes."""
    if owner not in _UNLOCK_OWNERS:
        raise ValueError(f"Invalid unlock owner (cannot be manual-locked): {owner!r}")
    if not config.deck_pptx.is_file() or not config.manifest_path.is_file():
        raise InvalidPptxError("Both deck.pptx and deck.manifest.json must exist to unlock slides")
    targets = set(slide_indices)
    if not targets:
        raise ValueError("At least one slide index is required to unlock")
    manifest = load_manifest(config.manifest_path)
    live = {fp.slide_index: fp for fp in fingerprint_pptx(config.deck_pptx)}
    known = {entry.slide_index for entry in manifest.slides}
    missing = sorted(targets - (known & set(live)))
    if missing:
        raise InvalidPptxError(f"Slide indices not found in deck/manifest: {missing}")
    updated = tuple(
        SlideEntry(
            slide_index=entry.slide_index,
            slide_part=live[entry.slide_index].slide_part,
            motion_owner=owner,
            xml_sha256=live[entry.slide_index].xml_sha256,
            timing_sha256=live[entry.slide_index].timing_sha256,
            layout_mode=entry.layout_mode,
            notes=entry.notes,
        )
        if entry.slide_index in targets
        else entry
        for entry in manifest.slides
    )
    new_manifest = DeckManifest(manifest.schema_version, manifest.stream, manifest.deck_id, updated)
    save_manifest(config.manifest_path, new_manifest)
    return new_manifest


def _atomic_write_bytes(target: Path, data: bytes) -> None:
    """Write bytes to a sibling temp file and atomically replace target."""
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(target.parent), prefix=".tmp_", suffix=target.suffix)
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
        os.replace(tmp_path, target)
    except BaseException:
        if tmp_path.exists():
            tmp_path.unlink()
        raise
