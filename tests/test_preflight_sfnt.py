"""Unit tests for SFNT/CFF font checks and L1 preflight rules."""

from __future__ import annotations

import struct
import tempfile
import unittest
import zipfile
from pathlib import Path

from pptwf.preflight import check_wcag_pair, estimate_speech_seconds, run_preflight
from pptwf.sfnt_check import inspect_font_file, inspect_sfnt_bytes

_NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
_NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
_NS_C = "http://schemas.openxmlformats.org/drawingml/2006/chart"
_NS_M = "http://schemas.openxmlformats.org/officeDocument/2006/math"


def _write_one_slide_pptx(path: Path, slide_xml: str) -> None:
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", "<Types/>")
        zf.writestr("ppt/slides/slide1.xml", slide_xml.encode("utf-8"))


class TestPreflightAndSfnt(unittest.TestCase):
    def test_sfnt_ttf_cff_and_ttc_detection(self) -> None:
        self.assertEqual(inspect_sfnt_bytes(b"\x00\x01\x00\x00rest"), "truetype")
        self.assertEqual(inspect_sfnt_bytes(b"truerest"), "truetype")
        self.assertEqual(inspect_sfnt_bytes(b"OTTOrest"), "cff_otf")

        # TTC containing a CFF font at offset 16
        ttc_cff = struct.pack(">4sHHII", b"ttcf", 1, 0, 1, 16) + b"OTTO"
        self.assertEqual(inspect_sfnt_bytes(ttc_cff), "ttc_cff")
        ttc_ttf = struct.pack(">4sHHII", b"ttcf", 1, 0, 1, 16) + b"\x00\x01\x00\x00"
        self.assertEqual(inspect_sfnt_bytes(ttc_ttf), "ttc_truetype")

    def test_preflight_catches_cff_dangling_spid_dup_transition_and_chart_bang(self) -> None:
        bad_slide = (
            f'<p:sld xmlns:p="{_NS_P}" xmlns:a="{_NS_A}" xmlns:c="{_NS_C}" xmlns:m="{_NS_M}">'
            "<p:cSld><p:spTree>"
            '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>'
            '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="5" name="!!bad_chart"/>'
            "<p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><c:chart/></p:graphicFrame>"
            '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="6" name="!!bad_omml"/>'
            "<p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><m:oMath/></p:graphicFrame>"
            "</p:spTree></p:cSld>"
            "<p:transition/><p:transition/>"
            '<p:timing><p:tnLst><p:par><p:cTn id="1"><p:spTgt spid="9999"/></p:cTn></p:par></p:tnLst></p:timing>'
            "</p:sld>"
        )
        with tempfile.TemporaryDirectory() as tmp:
            pptx = Path(tmp) / "bad.pptx"
            otf = Path(tmp) / "bad.otf"
            ttf = Path(tmp) / "good.ttf"
            _write_one_slide_pptx(pptx, bad_slide)
            otf.write_bytes(b"OTTO" + b"\x00" * 64)
            ttf.write_bytes(b"\x00\x01\x00\x00" + b"\x00" * 64)

            self.assertTrue(inspect_font_file(otf).is_cff)
            self.assertTrue(inspect_font_file(ttf).embeddable_in_ppt)

            report = run_preflight(
                pptx,
                font_files=(otf, ttf),
                color_pairs=(("#777777", "#888888", False),),
            )
            codes = {i.code for i in report.issues}
            self.assertFalse(report.passed)
            self.assertIn("CFF_OTF_FONT", codes)
            self.assertIn("DANGLING_SPID", codes)
            self.assertIn("DUPLICATE_TRANSITION", codes)
            self.assertIn("FORBIDDEN_BANG_ON_CHART_OR_OMML", codes)
            self.assertIn("WCAG_CONTRAST_LOW", codes)

    def test_speech_rate_and_wcag_contrast(self) -> None:
        # 220 CJK chars = 60s; 140 English words = 60s
        sec_cn = estimate_speech_seconds("中" * 220)
        sec_en = estimate_speech_seconds(" ".join(["word"] * 140))
        self.assertAlmostEqual(sec_cn, 60.0, places=1)
        self.assertAlmostEqual(sec_en, 60.0, places=1)

        ok_hi, ratio_hi = check_wcag_pair("#000000", "#FFFFFF", is_large_text=False)
        self.assertTrue(ok_hi)
        self.assertEqual(ratio_hi, 21.0)

        ok_lo, _ = check_wcag_pair("#AAAAAA", "#FFFFFF", is_large_text=False)
        self.assertFalse(ok_lo)

    def test_mc_alternate_content_morph_is_single_transition(self) -> None:
        ns_mc = "http://schemas.openxmlformats.org/markup-compatibility/2006"
        morph_slide = (
            f'<p:sld xmlns:p="{_NS_P}" xmlns:a="{_NS_A}" xmlns:mc="{ns_mc}">'
            '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>'
            '<mc:AlternateContent><mc:Choice Requires="p159"><p:transition/></mc:Choice>'
            "<mc:Fallback><p:transition/></mc:Fallback></mc:AlternateContent></p:sld>"
        )
        with tempfile.TemporaryDirectory() as tmp:
            pptx = Path(tmp) / "morph.pptx"
            _write_one_slide_pptx(pptx, morph_slide)
            report = run_preflight(pptx)
            self.assertTrue(report.passed, f"Valid AlternateContent Morph flagged: {report.issues}")

    def test_officecli_morph_policy_and_zero_photo_routing(self) -> None:
        from pptwf.engine_officecli import OfficeCliEngine
        from pptwf.errors import PolicyViolationError
        from pptwf.models import DeckManifest, EnginePaths, SlideEntry
        from pptwf.pipeline import ingest_assets

        plan_vec = ingest_assets([Path("paper.pdf"), Path("model.glb")])
        self.assertTrue(plan_vec.use_vector_opening)
        self.assertTrue(plan_vec.has_3d_models)
        self.assertIn("016_sweep_glow", plan_vec.recommended_effects)

        plan_photo = ingest_assets([Path("paper.pdf"), Path("hero.png")])
        self.assertFalse(plan_photo.use_vector_opening)

        manifest = DeckManifest(
            schema_version="3.0",
            stream="research",
            deck_id="demo",
            slides=(
                SlideEntry(1, "ppt/slides/slide1.xml", "effect-transplant", "a", "b"),
                SlideEntry(2, "ppt/slides/slide2.xml", "manual-locked", "c", "d"),
            ),
        )
        with tempfile.TemporaryDirectory() as tmp:
            fake_bin = Path(tmp) / "officecli.exe"
            fake_bin.write_bytes(b"FAKE")
            engine = OfficeCliEngine(
                EnginePaths(repo_root=Path(tmp), workspaces_root=Path(tmp), officecli_bin=fake_bin),
                verify_sha256=False,
            )
            with self.assertRaises(PolicyViolationError):
                engine.set_transition(Path(tmp) / "d.pptx", 1, "morph", manifest=manifest)
            with self.assertRaises(PolicyViolationError):
                engine.set_transition(Path(tmp) / "d.pptx", 2, "morph", manifest=manifest)


if __name__ == "__main__":
    unittest.main()
