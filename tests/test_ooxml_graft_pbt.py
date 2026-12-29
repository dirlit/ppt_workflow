"""Property-based tests (>=100 seeds) for RAW ZIP graft, manual-lock, and rollback."""

from __future__ import annotations

import hashlib
import random
import tempfile
import unittest
import zipfile
from pathlib import Path

from pptwf.errors import ManualLockError
from pptwf.models import DeckManifest, SlideEntry
from pptwf.ooxml_graft import detect_manual_locks, fingerprint_pptx, graft_slides_raw_zip
from pptwf.paths import sha256_file
from pptwf.workspace import create_snapshot, init_stream_workspace, rollback_deck

_NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
_NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"


def _make_slide_xml(title: str, spid: int, delay_ms: int) -> bytes:
    return (
        f'<?xml version="1.0" encoding="UTF-8"?>'
        f'<p:sld xmlns:p="{_NS_P}" xmlns:a="{_NS_A}">'
        f"<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/>"
        f"<p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>"
        f"<p:sp><p:nvSpPr><p:cNvPr id=\"{spid}\" name=\"Box{spid}\"/>"
        f"<p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:txBody><a:bodyPr/><a:lstStyle/>"
        f"<a:p><a:r><a:t>{title}</a:t></a:r></a:p></p:txBody></p:sp>"
        f"</p:spTree></p:cSld>"
        f"<p:timing><p:tnLst><p:par><p:cTn id=\"1\" dur=\"indefinite\">"
        f"<p:stCondLst><p:cond delay=\"{delay_ms}\"/></p:stCondLst>"
        f"</p:cTn></p:par></p:tnLst></p:timing></p:sld>"
    ).encode("utf-8")


def _write_synthetic_deck(path: Path, slides: list[bytes]) -> None:
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
        zf.writestr("ppt/presentation.xml", f'<p:presentation xmlns:p="{_NS_P}"/>')
        for idx, xml in enumerate(slides, start=1):
            zf.writestr(f"ppt/slides/slide{idx}.xml", xml)


def _raw_slide_hashes(path: Path) -> dict[int, str]:
    out: dict[int, str] = {}
    with zipfile.ZipFile(path, "r") as zf:
        for name in zf.namelist():
            if name.startswith("ppt/slides/slide") and name.endswith(".xml"):
                idx = int(name.removeprefix("ppt/slides/slide").removesuffix(".xml"))
                out[idx] = hashlib.sha256(zf.read(name)).hexdigest()
    return out


class TestOoxmlGraftPbt(unittest.TestCase):
    def test_100_random_raw_zip_untouched_invariants_and_rollback(self) -> None:
        rng = random.Random(20261226)
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            ws_root = Path(tmp) / "workspaces"
            for trial in range(100):
                n_slides = rng.randint(3, 8)
                cfg = init_stream_workspace(ws_root, "research", f"deck_{trial}")
                initial = [
                    _make_slide_xml(f"T{trial}_{i}_{rng.randint(1, 999)}", 10 + i, rng.randint(0, 500))
                    for i in range(1, n_slides + 1)
                ]
                _write_synthetic_deck(cfg.deck_pptx, initial)
                before_pack_sha = sha256_file(cfg.deck_pptx)
                before_hashes = _raw_slide_hashes(cfg.deck_pptx)
                fps = fingerprint_pptx(cfg.deck_pptx)
                manifest = DeckManifest(
                    schema_version="3.0",
                    stream="research",
                    deck_id=cfg.deck_id,
                    slides=tuple(
                        SlideEntry(
                            slide_index=fp.slide_index,
                            slide_part=fp.slide_part,
                            motion_owner="ppt-master",
                            xml_sha256=fp.xml_sha256,
                            timing_sha256=fp.timing_sha256,
                        )
                        for fp in fps
                    ),
                )

                snap = create_snapshot(cfg, reason=f"trial-{trial}")
                target_k = rng.randint(1, n_slides)
                new_xml = _make_slide_xml(f"REPLACED_{trial}_{target_k}", 900 + target_k, 777)
                graft_slides_raw_zip(cfg.deck_pptx, {target_k: new_xml}, manifest=manifest)

                after_hashes = _raw_slide_hashes(cfg.deck_pptx)
                for idx in range(1, n_slides + 1):
                    if idx == target_k:
                        self.assertNotEqual(before_hashes[idx], after_hashes[idx])
                    else:
                        self.assertEqual(before_hashes[idx], after_hashes[idx])

                # Rollback must restore exact bit-level SHA-256
                restored = rollback_deck(cfg, snapshot_path=snap.snapshot_path)
                self.assertEqual(restored.sha256, before_pack_sha)
                self.assertEqual(sha256_file(cfg.deck_pptx), before_pack_sha)

    def test_100_random_manual_lock_refuses_and_zero_mutation(self) -> None:
        rng = random.Random(20261227)
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            for trial in range(100):
                n_slides = rng.randint(2, 6)
                deck = Path(tmp) / f"lock_{trial}.pptx"
                slides = [_make_slide_xml(f"S{i}", 20 + i, i * 10) for i in range(1, n_slides + 1)]
                _write_synthetic_deck(deck, slides)
                fps = fingerprint_pptx(deck)
                manifest = DeckManifest(
                    schema_version="3.0",
                    stream="competition",
                    deck_id=f"lock_{trial}",
                    slides=tuple(
                        SlideEntry(
                            slide_index=fp.slide_index,
                            slide_part=fp.slide_part,
                            motion_owner="ppt-master",
                            xml_sha256=fp.xml_sha256,
                            timing_sha256=fp.timing_sha256,
                        )
                        for fp in fps
                    ),
                )

                # Simulate user editing slide `edited` in real PowerPoint
                edited = rng.randint(1, n_slides)
                user_xml = _make_slide_xml(f"USER_EDIT_{trial}", 20 + edited, rng.randint(1000, 9999))
                graft_slides_raw_zip(deck, {edited: user_xml})
                after_user_sha = sha256_file(deck)

                detected = detect_manual_locks(deck, manifest)
                locked_map = {s.slide_index: s.motion_owner for s in detected.slides}
                self.assertEqual(locked_map[edited], "manual-locked")

                # AI overwrite on locked slide must fail with 0 byte mutation
                with self.assertRaises(ManualLockError):
                    graft_slides_raw_zip(
                        deck,
                        {edited: _make_slide_xml("AI_OVERWRITE", 99, 0)},
                        manifest=manifest,
                    )
                self.assertEqual(sha256_file(deck), after_user_sha)


if __name__ == "__main__":
    unittest.main()
