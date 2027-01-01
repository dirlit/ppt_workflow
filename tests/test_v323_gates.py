"""v3.2.3 zero-mock regression gates: <p:pic> inspect, L3 keyframe extraction, 0-hit hint & schema."""

from __future__ import annotations

import contextlib
import io
import json
import struct
import tempfile
import unittest
import zipfile
import zlib
from pathlib import Path
from xml.etree import ElementTree as ET

import pptwf
from pptx import Presentation
from pptx.util import Inches

from pptwf.cli import main as cli_main
from pptwf.models import PreflightReport, QaArtifact
from pptwf.visual_qa import extract_video_keyframes

_NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
_NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
_NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_NS_REL = "http://schemas.openxmlformats.org/package/2006/relationships"


def _make_png(width: int, height: int, rgb: tuple[int, int, int]) -> bytes:
    raw = b"".join(b"\x00" + bytes(rgb) * width for _ in range(height))

    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


def _build_deck_with_nested_pic(root: Path) -> Path:
    png = root / "sample.png"
    png.write_bytes(_make_png(16, 16, (30, 120, 220)))
    deck = root / "pic_inspect.pptx"
    prs = Presentation()
    prs.slide_width, prs.slide_height = Inches(13.333), Inches(7.5)
    s1 = prs.slides.add_slide(prs.slide_layouts[6])
    tb = s1.shapes.add_textbox(Inches(1), Inches(1), Inches(4), Inches(1))
    tb.name = "Box1"
    tb.text_frame.text = "Hello"
    pic = s1.shapes.add_picture(str(png), Inches(1), Inches(2.5), Inches(2), Inches(2))
    pic.name = "TopPic"
    prs.save(deck)

    with zipfile.ZipFile(deck, "r") as zin:
        entries = [(info, zin.read(info.filename)) for info in zin.infolist()]
    by_name = {i.filename: d for i, d in entries}
    rels = ET.fromstring(by_name["ppt/slides/_rels/slide1.xml.rels"])
    img_rid = next(
        r.attrib["Id"]
        for r in rels.findall(f"{{{_NS_REL}}}Relationship")
        if r.attrib.get("Target", "").endswith("image1.png")
    )
    slide_root = ET.fromstring(by_name["ppt/slides/slide1.xml"])
    sp_tree = slide_root.find(f".//{{{_NS_P}}}spTree")
    assert sp_tree is not None
    # Group rotated 30 deg (1800000), positioned at x=12000000 (near right edge), scale 2x
    # Child pic at local x=500000 -> abs x = 12000000 + 500000*2 = 13000000 (> slide_width 12191695 -> off_slide=True), rot=15 deg -> total 45.0 deg
    grp_xml = (
        f'<p:grpSp xmlns:p="{_NS_P}" xmlns:a="{_NS_A}" xmlns:r="{_NS_R}">'
        '<p:nvGrpSpPr><p:cNvPr id="80" name="OuterGrp"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>'
        '<p:grpSpPr><a:xfrm rot="1800000"><a:off x="12000000" y="1000000"/><a:ext cx="2000000" cy="2000000"/>'
        '<a:chOff x="0" y="0"/><a:chExt cx="1000000" cy="1000000"/></a:xfrm></p:grpSpPr>'
        '<p:pic><p:nvPicPr><p:cNvPr id="81" name="NestedPic"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>'
        f'<p:blipFill><a:blip r:embed="{img_rid}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>'
        '<p:spPr><a:xfrm rot="900000"><a:off x="500000" y="100000"/><a:ext cx="400000" cy="300000"/></a:xfrm></p:spPr></p:pic>'
        '<p:sp><p:nvSpPr><p:cNvPr id="82" name="NestedText"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>'
        '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="300000" cy="200000"/></a:xfrm></p:spPr>'
        '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>InnerText</a:t></a:r></a:p></p:txBody></p:sp>'
        '</p:grpSp>'
    )
    sp_tree.append(ET.fromstring(grp_xml))
    updated = ET.tostring(slide_root, encoding="utf-8", xml_declaration=True)
    with zipfile.ZipFile(deck, "w") as zout:
        for info, data in entries:
            zout.writestr(info, updated if info.filename == "ppt/slides/slide1.xml" else data)
    return deck


def _run_cli(argv: list[str]) -> tuple[int, dict[str, object]]:
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rc = cli_main(argv)
    return rc, json.loads(buf.getvalue())


class TestV323Gates(unittest.TestCase):
    def test_nested_group_pic_inspection_and_text_replace_ignores_pic(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            deck = _build_deck_with_nested_pic(Path(tmp))
            shapes = pptwf.list_slide_shapes(deck)
            by_name = {str(s["name"]): s for s in shapes}

            self.assertEqual(by_name["Box1"]["kind"], "sp")
            self.assertIsNone(by_name["Box1"]["media_part"])
            self.assertEqual(by_name["Box1"]["text"], "Hello")

            self.assertEqual(by_name["TopPic"]["kind"], "pic")
            self.assertEqual(by_name["TopPic"]["media_part"], "ppt/media/image1.png")
            self.assertEqual(by_name["TopPic"]["text"], "")

            nested_pic = by_name["NestedPic"]
            self.assertEqual(nested_pic["kind"], "pic")
            self.assertEqual(nested_pic["group_path"], ["OuterGrp"])
            self.assertTrue(nested_pic["off_slide"])
            self.assertEqual(nested_pic["rot_deg"], 45.0)
            self.assertEqual(nested_pic["media_part"], "ppt/media/image1.png")
            self.assertEqual(nested_pic["abs_box_emu"], [13000000, 1200000, 800000, 600000])
            self.assertEqual(nested_pic["text"], "")

            hits = pptwf.replace_text_across_slides(deck, "InnerText", "UpdatedInner")
            self.assertEqual(len(hits), 1)
            self.assertEqual(hits[0]["name"], "NestedText")
            after = {str(s["name"]): s for s in pptwf.list_slide_shapes(deck)}
            self.assertEqual(after["NestedText"]["text"], "UpdatedInner")
            self.assertEqual(after["NestedPic"]["media_part"], "ppt/media/image1.png")

    def test_extract_video_keyframes_real_mp4_and_graceful_fallback(self) -> None:
        # Backwards-compatible default on QaArtifact
        art = QaArtifact(PreflightReport(True, (), 1.0), (), (), "WIN_COM_LIVE_PENDING")
        self.assertEqual(art.l3_frames, ())

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.assertEqual(extract_video_keyframes(root / "missing.mp4", root / "out"), ())
            try:
                import cv2  # type: ignore[import-not-found]
                import numpy as np  # type: ignore[import-not-found]
            except ImportError:
                fake_mp4 = root / "stub.mp4"
                fake_mp4.write_bytes(b"not-a-real-video")
                self.assertEqual(extract_video_keyframes(fake_mp4, root / "frames"), ())
                return

            mp4_path = root / "tiny_morph.mp4"
            writer = cv2.VideoWriter(str(mp4_path), cv2.VideoWriter_fourcc(*"mp4v"), 10.0, (64, 48))
            self.assertTrue(writer.isOpened())
            for i in range(12):
                frame = np.full((48, 64, 3), i * 20, dtype=np.uint8)
                writer.write(frame)
            writer.release()

            frames = extract_video_keyframes(mp4_path, root / "l3_frames", count=6)
            self.assertEqual(len(frames), 6)
            for p in frames:
                raw = p.read_bytes()
                self.assertTrue(raw.startswith(b"\x89PNG\r\n\x1a\n"))
                decoded = cv2.imdecode(np.frombuffer(raw, dtype=np.uint8), cv2.IMREAD_COLOR)
                self.assertIsNotNone(decoded)
                self.assertEqual(decoded.shape, (48, 64, 3))

    def test_replace_text_zero_hit_hint_and_schema_v323(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            deck = _build_deck_with_nested_pic(Path(tmp))
            rc0, out0 = _run_cli(["replace-text", str(deck), "--find", "NonExistentLine", "--replace", "X"])
            self.assertEqual(rc0, 0)
            self.assertEqual(out0["count"], 0)
            self.assertIn("hint", out0)
            self.assertIn("shapes", str(out0["hint"]))
            self.assertIn("substring", str(out0["hint"]))

            rc1, out1 = _run_cli(["replace-text", str(deck), "--find", "Hello", "--replace", "Hi"])
            self.assertEqual(rc1, 0)
            self.assertEqual(out1["count"], 1)
            self.assertNotIn("hint", out1)

        schema = pptwf.get_cli_schema()
        self.assertEqual(pptwf.__version__, "3.2.3")
        self.assertEqual(schema["version"], "3.2.3")
        self.assertLess(len(json.dumps(schema, ensure_ascii=False)), 4500)
        self.assertIn("media_part", schema["commands"]["shapes"])
        self.assertIn("rot_deg", schema["commands"]["shapes"])
        self.assertIn("l3_frames", schema["commands"]["qa"])


if __name__ == "__main__":
    unittest.main()
