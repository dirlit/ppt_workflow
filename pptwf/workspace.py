"""Multi-stream workspace layout, manifest I/O, snapshots, and rollback (Layer L2)."""

from __future__ import annotations

import json
import os
import shutil
import tempfile
from datetime import datetime, timezone
from pathlib import Path

from pptwf.errors import InvalidPptxError
from pptwf.models import DeckManifest, SlideEntry, SnapshotRecord, StreamConfig, StreamKind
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


def create_snapshot(config: StreamConfig, *, reason: str = "pre-write") -> SnapshotRecord:
    """Copy current deck.pptx into an immutable timestamped snapshot before mutation."""
    if not config.deck_pptx.is_file():
        raise InvalidPptxError(f"Cannot snapshot missing deck: {config.deck_pptx}")
    now = datetime.now(timezone.utc)
    stamp = now.strftime("%Y%m%dT%H%M%S_%fZ")
    target = config.snapshots_dir / f"snap_{stamp}.pptx"
    config.snapshots_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(config.deck_pptx, target)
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


def rollback_deck(config: StreamConfig, snapshot_path: Path | None = None) -> SnapshotRecord:
    """Atomically restore deck.pptx from a chosen or latest snapshot."""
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
    return SnapshotRecord(
        snapshot_path=chosen,
        sha256=sha256_file(config.deck_pptx),
        created_at=datetime.now(timezone.utc).isoformat(),
        reason="rollback",
    )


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
