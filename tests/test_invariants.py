"""Deterministic zero-mock invariant gates: doc/version SSOT, write-tx sync, 20MB zero-recompress speed."""

from __future__ import annotations

import argparse
import contextlib
import io
import json
import os
import re
import struct
import tempfile
import time
import tomllib
import unittest
import zipfile
import zlib
from pathlib import Path
from xml.etree import ElementTree as ET

import pptwf
from pptx import Presentation
from pptx.util import Inches

from pptwf.cli import _build_parser, main as cli_main
from pptwf.engine_officecli import OfficeCliEngine
from pptwf.errors import ManualLockError
from pptwf.models import TransplantSpec
from pptwf.paths import resolve_from_env_mapping
from pptwf.pipeline import sync_manifest_from_deck
from pptwf.workspace import init_stream_workspace, load_manifest

REPO_ROOT = Path(__file__).resolve().parent.parent
_NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
_NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"


def _make_png(width: int, height: int, rgb: tuple[int, int, int]) -> bytes:
    raw = b"".join(b"\x00" + bytes(rgb) * width for _ in range(height))

    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


def _make_20mb_incompressible_png() -> bytes:
    """Build a valid ~20 MB incompressible RGB PNG quickly using level-0 zlib blocks."""
    width, height = 2560, 2731  # 2560 * 2731 * 3 = 20,974,080 bytes (~20 MB)
    row_bytes = width * 3
    noise = os.urandom(row_bytes * height)
    # Prefix each scanline with PNG filter byte 0x00
    raw = bytearray((row_bytes + 1) * height)
    step = row_bytes + 1
    for y in range(height):
        src = y * row_bytes
        dst = y * step
        raw[dst + 1 : dst + step] = noise[src : src + row_bytes]

    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    idat = zlib.compress(bytes(raw), level=0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")


def _extract_argparse_subcommands(parser: argparse.ArgumentParser) -> set[str]:
    for action in parser._actions:
        if isinstance(action, argparse._SubParsersAction):
            return set(action.choices.keys())
    return set()


def _extract_readme_commands(readme_text: str) -> set[str]:
    cmds: set[str] = set()
    for line in readme_text.splitlines():
        m = re.match(r"^\|\s*`pptwf\s+([a-z0-9-]+)\b", line.strip())
        if m:
            cmds.add(m.group(1))
    return cmds


def _make_base_deck(path: Path, png_path: Path | None = None, *, slide_count: int = 2) -> Path:
    prs = Presentation()
    prs.slide_width, prs.slide_height = Inches(13.333), Inches(7.5)
    for i in range(slide_count):
        slide = prs.slides.add_slide(prs.slide_layouts[6])
        tb = slide.shapes.add_textbox(Inches(1), Inches(1), Inches(6), Inches(1))
        tb.name = f"Box{i + 1}"
        tb.text_frame.text = "OldTitle" if i == 0 else f"Slide {i + 1}"
        if i == 0 and png_path is not None:
            pic = slide.shapes.add_picture(str(png_path), Inches(1), Inches(2.5), Inches(2), Inches(2))
            pic.name = "HeroPic"
    prs.save(path)
    return path


def _run_cli(argv: list[str]) -> tuple[int, dict[str, object]]:
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rc = cli_main(argv)
    return rc, json.loads(buf.getvalue())


class TestInvariants(unittest.TestCase):
    def test_gate_a_version_and_command_table_zero_drift(self) -> None:
        pyproject = tomllib.loads((REPO_ROOT / "pyproject.toml").read_text(encoding="utf-8"))
        schema = pptwf.get_cli_schema()
        self.assertEqual(pyproject["project"]["version"], pptwf.__version__)
        self.assertEqual(schema["version"], pptwf.__version__)

        readme_cmds = _extract_readme_commands((REPO_ROOT / "README.md").read_text(encoding="utf-8"))
        schema_cmds = set(schema["commands"].keys())
        parser_cmds = _extract_argparse_subcommands(_build_parser())
        self.assertEqual(readme_cmds, schema_cmds, f"README vs schema mismatch: {readme_cmds ^ schema_cmds}")
        self.assertEqual(schema_cmds, parser_cmds, f"schema vs argparse mismatch: {schema_cmds ^ parser_cmds}")

    def test_gate_b_all_write_entrypoints_zero_manifest_desync(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            png1, png2 = root / "p1.png", root / "p2.png"
            png1.write_bytes(_make_png(8, 8, (10, 80, 200)))
            png2.write_bytes(_make_png(8, 8, (200, 40, 20)))
            cfg = init_stream_workspace(root / "ws", "research", "inv_b")
            _make_base_deck(cfg.deck_pptx, png1, slide_count=2)
            sync_manifest_from_deck(cfg)
            src_fx = _make_base_deck(root / "fx.pptx", slide_count=1)
            deck = cfg.deck_pptx

            def assert_no_self_lock(step_name: str, expected_text: str) -> None:
                pptwf.patch_slide_text_inplace(deck, 1, "Box1", expected_text)
                m = load_manifest(cfg.manifest_path)
                self.assertNotEqual(m.slides[0].motion_owner, "manual-locked", f"Self-locked after {step_name}")

            # 1) patch_slide_text_inplace
            pptwf.patch_slide_text_inplace(deck, 1, "Box1", "Step1")
            assert_no_self_lock("patch_slide_text_inplace", "Step1_ok")

            # 2) replace_text_across_slides
            pptwf.replace_text_across_slides(deck, "Step1_ok", "Step2")
            assert_no_self_lock("replace_text_across_slides", "Step2_ok")

            # 3) replace_media
            pptwf.replace_media(deck, png2, slide_index=1, target="HeroPic")
            assert_no_self_lock("replace_media", "Step3_ok")

            # 4) set_slide_transition
            pptwf.set_slide_transition(deck, 1, "fade", dur_ms=600)
            assert_no_self_lock("set_slide_transition", "Step4_ok")

            # 5) transplant_effect_slide
            _, ins = pptwf.transplant_effect_slide(deck, TransplantSpec(src_fx, 1, 1, "isolated_layout"))
            self.assertEqual(ins, 2)
            self.assertEqual(load_manifest(cfg.manifest_path).slides[1].motion_owner, "effect-transplant")
            assert_no_self_lock("transplant_effect_slide", "Step5_ok")

            # 6) CLI ocli-batch (when OfficeCLI installed)
            paths = resolve_from_env_mapping(REPO_ROOT, os.environ)
            if paths.officecli_bin and paths.officecli_bin.is_file():
                cmd_file = root / "cmds.json"
                cmd_file.write_text(json.dumps([
                    {"command": "set", "path": "/slide[1]", "props": {"transition": "wipe"}}
                ]), encoding="utf-8")
                rc, _ = _run_cli(["ocli-batch", str(deck), str(cmd_file)])
                self.assertEqual(rc, 0)
                assert_no_self_lock("ocli-batch", "Step6_ok")

            # 7) rollback_deck -> immediate second write succeeds
            pptwf.rollback_deck(cfg)
            assert_no_self_lock("rollback_deck", "Step7_ok")

            # 8) run_plan (reentrant outer tx: multiple write steps produce ONLY 1 new snapshot!)
            snaps_before = len(list(cfg.snapshots_dir.glob("snap_*.pptx")))
            plan = {
                "workspace": {"workspaces_root": str(root / "ws"), "stream": "research", "deck_id": "inv_b"},
                "steps": [
                    {"action": "patch_text", "slide": 1, "shape": "Box1", "text": "PlanA"},
                    {"action": "replace_text", "find": "PlanA", "replace": "PlanB"},
                    {"action": "transition", "slide": 1, "transition": "fade", "dur_ms": 500},
                    {"action": "transplant", "source_pptx": str(src_fx), "source_slide": 1, "target_slide": 1},
                ],
            }
            res = pptwf.run_plan(plan)
            self.assertTrue(res["ok"])
            self.assertEqual(len(list(cfg.snapshots_dir.glob("snap_*.pptx"))), snaps_before + 1)
            assert_no_self_lock("run_plan", "Step8_ok")

            # 9) Genuine manual XML edit outside pptwf MUST trigger ManualLockError
            with zipfile.ZipFile(deck, "r") as zin:
                entries = [(info, zin.read(info.filename)) for info in zin.infolist()]
            root_el = ET.fromstring(dict((i.filename, d) for i, d in entries)["ppt/slides/slide1.xml"])
            sp_tree = root_el.find(f".//{{{_NS_P}}}spTree")
            assert sp_tree is not None
            sp_tree.append(ET.fromstring(
                f'<p:sp xmlns:p="{_NS_P}" xmlns:a="{_NS_A}">'
                '<p:nvSpPr><p:cNvPr id="888" name="HumanBox"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>'
                '<p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Human</a:t></a:r></a:p></p:txBody></p:sp>'
            ))
            mutated = ET.tostring(root_el, encoding="utf-8", xml_declaration=True)
            with zipfile.ZipFile(deck, "w") as zout:
                for info, data in entries:
                    zout.writestr(info, mutated if info.filename == "ppt/slides/slide1.xml" else data)
            with self.assertRaises(ManualLockError):
                pptwf.patch_slide_text_inplace(deck, 1, "Box1", "ShouldFail")

    def test_gate_c_20mb_deck_zero_recompress_speed_and_fidelity(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            big_png = root / "big20m.png"
            big_png.write_bytes(_make_20mb_incompressible_png())
            self.assertGreaterEqual(big_png.stat().st_size, 20 * 1024 * 1024)

            cfg = init_stream_workspace(root / "ws", "template", "big20m")
            _make_base_deck(cfg.deck_pptx, big_png, slide_count=3)
            sync_manifest_from_deck(cfg)

            with zipfile.ZipFile(cfg.deck_pptx, "r") as zin:
                png_info_before = next(i for i in zin.infolist() if i.filename.startswith("ppt/media/") and i.file_size > 15 * 1024 * 1024)
            orig_ino = cfg.deck_pptx.stat().st_ino

            t0 = time.perf_counter()
            hits = pptwf.replace_text_across_slides(cfg.deck_pptx, "OldTitle", "FastNewTitle")
            elapsed_ms = (time.perf_counter() - t0) * 1000.0

            self.assertEqual(len(hits), 1)
            self.assertLess(elapsed_ms, 250.0, f"20MB replace-text took {elapsed_ms:.1f}ms (>=250ms)")

            # Hardlink snapshot preserves original inode whenever OS allows os.link; atomic replace always yields new inode
            snaps = list(cfg.snapshots_dir.glob("snap_*.pptx"))
            self.assertEqual(len(snaps), 1)
            probe_a, probe_b = root / ".hl_a", root / ".hl_b"
            probe_a.write_bytes(b"1")
            try:
                os.link(probe_a, probe_b)
                can_hardlink = probe_a.stat().st_ino == probe_b.stat().st_ino
            except OSError:
                can_hardlink = False
            if can_hardlink:
                self.assertEqual(snaps[0].stat().st_ino, orig_ino)
            self.assertNotEqual(cfg.deck_pptx.stat().st_ino, orig_ino)

            # Untouched 20 MB PNG CRC & compress_size bit-for-bit preserved + valid ZIP
            with zipfile.ZipFile(cfg.deck_pptx, "r") as zout:
                self.assertIsNone(zout.testzip())
                png_info_after = zout.getinfo(png_info_before.filename)
                self.assertEqual(png_info_after.CRC, png_info_before.CRC)
                self.assertEqual(png_info_after.compress_size, png_info_before.compress_size)

            # Real OfficeCLI validate when installed
            paths = resolve_from_env_mapping(REPO_ROOT, os.environ)
            if paths.officecli_bin and paths.officecli_bin.is_file():
                OfficeCliEngine(paths).validate(cfg.deck_pptx)


if __name__ == "__main__":
    unittest.main()
