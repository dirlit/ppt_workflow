"""v3.2.2 zero-mock real regression gates: API auto-tx, reload tx, slide styles, rot_deg, version."""

from __future__ import annotations

import contextlib
import io
import json
import os
import struct
import sys
import tempfile
import tomllib
import unittest
import zipfile
import zlib
from pathlib import Path
from xml.etree import ElementTree as ET

import pptwf
from pptx import Presentation
from pptx.util import Inches

from pptwf.cli import main as cli_main
from pptwf.engine_officecli import OfficeCliEngine
from pptwf.engine_pptmaster import blend_ref_styles, extract_ref_style, write_style_blend_json
from pptwf.errors import ManualLockError, PolicyViolationError
from pptwf.models import TransplantSpec
from pptwf.ooxml_graft import detect_manual_locks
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


def _inject_slide_xml_fragment(pptx_path: Path, slide_part: str, xml_fragment: str) -> None:
    with zipfile.ZipFile(pptx_path, "r") as zin:
        entries = [(info, zin.read(info.filename)) for info in zin.infolist()]
    root = ET.fromstring(dict((i.filename, d) for i, d in entries)[slide_part])
    sp_tree = root.find(f".//{{{_NS_P}}}spTree")
    assert sp_tree is not None
    sp_tree.append(ET.fromstring(xml_fragment))
    updated = ET.tostring(root, encoding="utf-8", xml_declaration=True)
    with zipfile.ZipFile(pptx_path, "w") as zout:
        for info, data in entries:
            zout.writestr(info, updated if info.filename == slide_part else data)


def _make_workspace_deck(ws_root: Path, deck_id: str, png_path: Path) -> tuple[Path, Path]:
    cfg = init_stream_workspace(ws_root, "research", deck_id)
    prs = Presentation()
    prs.slide_width, prs.slide_height = Inches(13.333), Inches(7.5)
    s1 = prs.slides.add_slide(prs.slide_layouts[6])
    tb = s1.shapes.add_textbox(Inches(1), Inches(1), Inches(5), Inches(1))
    tb.name = "BoxA"
    tb.text_frame.text = "Initial A"
    pic = s1.shapes.add_picture(str(png_path), Inches(1), Inches(2.5), Inches(2), Inches(2))
    pic.name = "HeroPic"
    s2 = prs.slides.add_slide(prs.slide_layouts[6])
    tb2 = s2.shapes.add_textbox(Inches(1), Inches(1), Inches(5), Inches(1))
    tb2.name = "BoxB"
    tb2.text_frame.text = "Slide Two"
    prs.save(cfg.deck_pptx)
    sync_manifest_from_deck(cfg)
    return cfg.deck_pptx, cfg.manifest_path


def _make_effect_source(path: Path) -> Path:
    prs = Presentation()
    prs.slide_width, prs.slide_height = Inches(13.333), Inches(7.5)
    s1 = prs.slides.add_slide(prs.slide_layouts[6])
    tb = s1.shapes.add_textbox(Inches(1), Inches(1), Inches(4), Inches(1))
    tb.name = "FxTitle"
    tb.text_frame.text = "FX Slide"
    prs.save(path)
    return path


class TestV322Gates(unittest.TestCase):
    def test_top_level_api_auto_transaction_and_locks(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            png1, png2 = root / "p1.png", root / "p2.png"
            png1.write_bytes(_make_png(8, 8, (10, 20, 200)))
            png2.write_bytes(_make_png(8, 8, (200, 30, 40)))
            deck, manifest_path = _make_workspace_deck(root / "ws", "api_tx", png1)
            src_fx = _make_effect_source(root / "fx.pptx")

            # 1) All 5 top-level write APIs without explicit manifest auto-sync & never self-lock
            pptwf.patch_slide_text_inplace(deck, 1, "BoxA", "Updated A")
            self.assertEqual(load_manifest(manifest_path).slides[0].motion_owner, "ppt-master")
            self.assertTrue(all(s.motion_owner != "manual-locked" for s in detect_manual_locks(deck, load_manifest(manifest_path)).slides))

            hits = pptwf.replace_text_across_slides(deck, "Updated A", "Synced A")
            self.assertEqual(len(hits), 1)
            self.assertTrue(all(s.motion_owner != "manual-locked" for s in detect_manual_locks(deck, load_manifest(manifest_path)).slides))

            rep = pptwf.replace_media(deck, png2, slide_index=1, target="HeroPic")
            self.assertEqual(rep["mode"], "isolated_clone")
            self.assertTrue(all(s.motion_owner != "manual-locked" for s in detect_manual_locks(deck, load_manifest(manifest_path)).slides))

            pptwf.set_slide_transition(deck, 1, "fade", dur_ms=800)
            self.assertTrue(all(s.motion_owner != "manual-locked" for s in detect_manual_locks(deck, load_manifest(manifest_path)).slides))

            _, inserted = pptwf.transplant_effect_slide(deck, TransplantSpec(src_fx, 1, 1, "isolated_layout"))
            self.assertEqual(inserted, 2)
            m_after_fx = load_manifest(manifest_path)
            self.assertEqual(len(m_after_fx.slides), 3)
            self.assertEqual(m_after_fx.slides[1].motion_owner, "effect-transplant")
            self.assertEqual(m_after_fx.slides[2].motion_owner, "ppt-master")

            # 2) Morph on effect-transplant slide is blocked even without passing manifest
            with self.assertRaises(PolicyViolationError):
                pptwf.set_slide_transition(deck, 2, "morph")

            # 3) Real human edit outside pptwf triggers manual-locked protection
            _inject_slide_xml_fragment(
                deck,
                "ppt/slides/slide1.xml",
                f'<p:sp xmlns:p="{_NS_P}" xmlns:a="{_NS_A}">'
                '<p:nvSpPr><p:cNvPr id="999" name="HumanNote"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>'
                '<p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Human edit</a:t></a:r></a:p></p:txBody></p:sp>',
            )
            snaps_before = list((deck.parent / "snapshots").glob("snap_*.pptx"))
            with self.assertRaises(ManualLockError):
                pptwf.replace_text_across_slides(deck, "Synced A", "Blocked", dry_run=True)
            self.assertEqual(len(list((deck.parent / "snapshots").glob("snap_*.pptx"))), len(snaps_before))
            with self.assertRaises(ManualLockError):
                pptwf.patch_slide_text_inplace(deck, 1, "BoxA", "Blocked")

            # 4) Bare PPTX without sibling deck.manifest.json stays zero-overhead
            bare = _make_effect_source(root / "bare.pptx")
            pptwf.patch_slide_text_inplace(bare, 1, "FxTitle", "Bare OK")
            self.assertFalse((root / "deck.manifest.json").exists())

            # 5) Real OfficeCLI validate when installed
            paths = resolve_from_env_mapping(REPO_ROOT, os.environ)
            if paths.officecli_bin and paths.officecli_bin.is_file():
                OfficeCliEngine(paths).validate(deck)

    def test_reload_in_mutating_actions_and_cli_tx(self) -> None:
        if sys.platform == "win32":
            return
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            png = root / "p.png"
            png.write_bytes(_make_png(4, 4, (50, 100, 150)))
            deck, _ = _make_workspace_deck(root / "ws", "rld_tx", png)
            staged = _make_effect_source(root / "staged.pptx")
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = cli_main([
                    "reload", "--workspaces-root", str(root / "ws"),
                    "--stream", "research", "--deck-id", "rld_tx", "--staged", str(staged),
                ])
            self.assertEqual(rc, 1)
            self.assertEqual(json.loads(buf.getvalue())["error"], "COM_BRIDGE_ERROR")
            # deck_write_transaction cleans up unused snapshot when deck is unchanged
            self.assertEqual(list((deck.parent / "snapshots").glob("snap_*.pptx")), [])

    def test_extract_ref_style_slide_colors_and_fonts(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ref = _make_effect_source(root / "styled.pptx")
            frag = (
                f'<p:sp xmlns:p="{_NS_P}" xmlns:a="{_NS_A}">'
                '<p:nvSpPr><p:cNvPr id="50" name="StyledBox"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>'
                '<p:spPr><a:solidFill><a:srgbClr val="ff3366"/></a:solidFill></p:spPr>'
                '<p:txBody><a:bodyPr/><a:lstStyle/>'
                '<a:p><a:r><a:rPr><a:solidFill><a:srgbClr val="FF3366"/></a:solidFill><a:latin typeface="MiSans"/><a:ea typeface="Source Han Sans CN"/></a:rPr><a:t>A</a:t></a:r>'
                '<a:r><a:rPr><a:solidFill><a:srgbClr val="FF3366"/></a:solidFill><a:latin typeface="MiSans"/></a:rPr><a:t>B</a:t></a:r>'
                '<a:r><a:rPr><a:solidFill><a:srgbClr val="00AAFF"/></a:solidFill><a:latin typeface="+mj-lt"/></a:rPr><a:t>C</a:t></a:r></a:p>'
                '</p:txBody></p:sp>'
            )
            _inject_slide_xml_fragment(ref, "ppt/slides/slide1.xml", frag)

            prof = extract_ref_style(ref)
            self.assertEqual(dict(prof.slide_colors), {"#FF3366": 3, "#00AAFF": 1})
            self.assertEqual(prof.slide_colors[0], ("#FF3366", 3))
            self.assertEqual(dict(prof.slide_fonts), {"MiSans": 2, "Source Han Sans CN": 1})
            self.assertNotIn("+mj-lt", dict(prof.slide_fonts))

            plan = blend_ref_styles([ref])
            out_json = write_style_blend_json(plan, root / "style_blend.json")
            payload = json.loads(out_json.read_text(encoding="utf-8"))
            for legacy_key in ("sources", "palette", "major_font", "minor_font", "slide_size_emu", "layout_names", "conflicts"):
                self.assertIn(legacy_key, payload)
            self.assertEqual(payload["slide_colors"], {"#FF3366": 3, "#00AAFF": 1})
            self.assertEqual(payload["slide_fonts"], {"MiSans": 2, "Source Han Sans CN": 1})

    def test_list_slide_shapes_rot_deg_with_group_accumulation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            deck = _make_effect_source(Path(tmp) / "rot.pptx")
            rot_sp = (
                f'<p:sp xmlns:p="{_NS_P}" xmlns:a="{_NS_A}">'
                '<p:nvSpPr><p:cNvPr id="60" name="TopRot45"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>'
                '<p:spPr><a:xfrm rot="2700000"><a:off x="0" y="0"/><a:ext cx="1000000" cy="500000"/></a:xfrm></p:spPr>'
                '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>R45</a:t></a:r></a:p></p:txBody></p:sp>'
            )
            nested_grp = (
                f'<p:grpSp xmlns:p="{_NS_P}" xmlns:a="{_NS_A}">'
                '<p:nvGrpSpPr><p:cNvPr id="70" name="Grp90"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>'
                '<p:grpSpPr><a:xfrm rot="5400000"><a:off x="0" y="0"/><a:ext cx="2000000" cy="2000000"/>'
                '<a:chOff x="0" y="0"/><a:chExt cx="2000000" cy="2000000"/></a:xfrm></p:grpSpPr>'
                '<p:sp><p:nvSpPr><p:cNvPr id="71" name="Child30"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>'
                '<p:spPr><a:xfrm rot="1800000"><a:off x="0" y="0"/><a:ext cx="500000" cy="500000"/></a:xfrm></p:spPr>'
                '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>C30</a:t></a:r></a:p></p:txBody></p:sp>'
                '<p:grpSp><p:nvGrpSpPr><p:cNvPr id="72" name="SubGrp15"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>'
                '<p:grpSpPr><a:xfrm rot="900000"><a:off x="0" y="0"/><a:ext cx="1000000" cy="1000000"/>'
                '<a:chOff x="0" y="0"/><a:chExt cx="1000000" cy="1000000"/></a:xfrm></p:grpSpPr>'
                '<p:sp><p:nvSpPr><p:cNvPr id="73" name="Deep5"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>'
                '<p:spPr><a:xfrm rot="300000"><a:off x="0" y="0"/><a:ext cx="200000" cy="200000"/></a:xfrm></p:spPr>'
                '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>D5</a:t></a:r></a:p></p:txBody></p:sp>'
                '</p:grpSp></p:grpSp>'
            )
            _inject_slide_xml_fragment(deck, "ppt/slides/slide1.xml", rot_sp)
            _inject_slide_xml_fragment(deck, "ppt/slides/slide1.xml", nested_grp)

            by_name = {s["name"]: s for s in pptwf.list_slide_shapes(deck)}
            self.assertEqual(by_name["FxTitle"]["rot_deg"], 0.0)
            self.assertEqual(by_name["TopRot45"]["rot_deg"], 45.0)
            self.assertEqual(by_name["Child30"]["rot_deg"], 120.0)
            self.assertEqual(by_name["Deep5"]["rot_deg"], 110.0)

    def test_unified_version_metadata(self) -> None:
        pyproject = tomllib.loads((REPO_ROOT / "pyproject.toml").read_text(encoding="utf-8"))
        self.assertEqual(pptwf.__version__, pyproject["project"]["version"])
        schema = pptwf.get_cli_schema()
        self.assertEqual(schema["version"], pptwf.__version__)
        self.assertLess(len(json.dumps(schema, ensure_ascii=False)), 4500)


if __name__ == "__main__":
    unittest.main()
