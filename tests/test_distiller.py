"""Deterministic tests for M2: Effect Distiller, <a:spLocks>, sci-diagram card, and ingest."""

from __future__ import annotations

import json
import struct
import tempfile
import unittest
import zipfile
import zlib
from pathlib import Path

try:
    from lxml import etree as ET
except ImportError:
    import xml.etree.ElementTree as ET  # type: ignore[no-redef]

from pptwf.distiller import distill_effect_recipe, parse_slide_range
from pptwf.errors import ManualLockError
from pptwf.ooxml_graft import fingerprint_pptx, patch_slide_text_inplace
from pptwf.paths import sha256_file
from pptwf.pipeline import ingest_assets

REPO_ROOT = Path(__file__).resolve().parent.parent
_NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
_NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
_NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_NS_REL = "http://schemas.openxmlformats.org/package/2006/relationships"
_NS_CT = "http://schemas.openxmlformats.org/package/2006/content-types"


def _make_png(width: int, height: int, *, rgba: bool) -> bytes:
    """Create a minimal valid PNG binary with exact dimensions and optional alpha."""
    color_type = 6 if rgba else 2
    ihdr = struct.pack(">IIBBBBB", width, height, 8, color_type, 0, 0, 0)
    bpp = 4 if rgba else 3
    raw_rows = b"".join(b"\x00" + (b"\xff" * bpp * width) for _ in range(height))
    idat = zlib.compress(raw_rows)

    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")


def _build_rich_source_pptx(path: Path, *, isolated: bool = True) -> None:
    png_shared = _make_png(320, 180, rgba=True)
    bg_xml = '<p:bg><p:bgPr><a:blipFill><a:blip r:embed="rId2"/></a:blipFill></p:bgPr></p:bg>' if isolated else ""
    use_bg = ' useBgFill="1"' if isolated else ""
    s1 = (
        f'<p:sld xmlns:p="{_NS_P}" xmlns:a="{_NS_A}" xmlns:r="{_NS_R}"><p:cSld>{bg_xml}<p:spTree>'
        '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'
        f'<p:sp{use_bg}><p:nvSpPr><p:cNvPr id="10" name="!!hero_title"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>'
        '<p:spPr><a:xfrm><a:off x="-50000" y="100000"/><a:ext cx="4000000" cy="900000"/></a:xfrm></p:spPr>'
        '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="2400">'
        '<a:solidFill><a:schemeClr val="accent1"/></a:solidFill><a:latin typeface="ExoticDisplay"/>'
        "</a:rPr><a:t>Quantum Leap</a:t></a:r></a:p></p:txBody></p:sp>"
        '<p:sp><p:nvSpPr><p:cNvPr id="11" name="HeroShadow"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>'
        '<p:spPr><a:xfrm><a:off x="200000" y="200000"/><a:ext cx="4000000" cy="900000"/></a:xfrm></p:spPr>'
        '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="2400"><a:latin typeface="ExoticDisplay"/>'
        "</a:rPr><a:t>Quantum Leap</a:t></a:r></a:p></p:txBody></p:sp>"
        "</p:spTree></p:cSld>"
        '<p:timing><p:tnLst><p:par><p:cTn id="1"><p:spTgt spid="10"/></p:cTn></p:par></p:tnLst>'
        '<p:bldLst><p:bldP spid="11" grpId="0"/></p:bldLst></p:timing></p:sld>'
    )
    s2 = (
        f'<p:sld xmlns:p="{_NS_P}" xmlns:a="{_NS_A}" xmlns:r="{_NS_R}"><p:cSld><p:spTree>'
        '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'
        '<p:pic><p:nvPicPr><p:cNvPr id="20" name="Logo"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>'
        '<p:blipFill><a:blip r:embed="rId2"/></p:blipFill></p:pic>'
        "</p:spTree></p:cSld></p:sld>"
    )
    s3 = (
        f'<p:sld xmlns:p="{_NS_P}" xmlns:a="{_NS_A}"><p:cSld><p:spTree>'
        '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'
        "</p:spTree></p:cSld></p:sld>"
    )
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(
            "[Content_Types].xml",
            f'<Types xmlns="{_NS_CT}">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            '<Default Extension="png" ContentType="image/png"/>'
            '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>'
            '<Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>'
            '<Override PartName="/ppt/slides/slide3.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>'
            '<Override PartName="/ppt/presProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presProps+xml"/>'
            '<Override PartName="/ppt/viewProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml"/>'
            '<Override PartName="/ppt/tableStyles.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml"/>'
            '<Override PartName="/ppt/tags/tag1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.tags+xml"/>'
            '<Override PartName="/ppt/fonts/font1.fntdata" ContentType="application/x-fontdata"/>'
            "</Types>",
        )
        zf.writestr(
            "_rels/.rels",
            f'<Relationships xmlns="{_NS_REL}">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>'
            '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail" Target="docProps/thumbnail.jpeg"/>'
            '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>'
            "</Relationships>",
        )
        zf.writestr(
            "ppt/presentation.xml",
            f'<p:presentation xmlns:p="{_NS_P}" xmlns:r="{_NS_R}"><p:sldIdLst>'
            '<p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/><p:sldId id="258" r:id="rId3"/>'
            '</p:sldIdLst><p:embeddedFontLst><p:embeddedFont><p:font typeface="ExoticDisplay"/><p:regular r:id="rId9"/></p:embeddedFont></p:embeddedFontLst></p:presentation>',
        )
        zf.writestr(
            "ppt/_rels/presentation.xml.rels",
            f'<Relationships xmlns="{_NS_REL}">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>'
            '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>'
            '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide3.xml"/>'
            '<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/presProps" Target="presProps.xml"/>'
            '<Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/viewProps" Target="viewProps.xml"/>'
            '<Relationship Id="rId6" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/tableStyles" Target="tableStyles.xml"/>'
            '<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/font" Target="fonts/font1.fntdata"/>'
            "</Relationships>",
        )
        zf.writestr("ppt/presProps.xml", f'<p:presentationPr xmlns:p="{_NS_P}"/>')
        zf.writestr("ppt/viewProps.xml", f'<p:viewPr xmlns:p="{_NS_P}"/>')
        zf.writestr("ppt/tableStyles.xml", f'<a:tblStyleLst xmlns:a="{_NS_A}" def="{{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}}"/>')
        zf.writestr("ppt/tags/tag1.xml", f'<p:tagLst xmlns:p="{_NS_P}"/>')
        zf.writestr("docProps/thumbnail.jpeg", b"\xff\xd8\xff\xd9")
        zf.writestr("ppt/slides/slide1.xml", s1)
        zf.writestr("ppt/slides/slide2.xml", s2)
        zf.writestr("ppt/slides/slide3.xml", s3)
        zf.writestr(
            "ppt/slides/_rels/slide1.xml.rels",
            f'<Relationships xmlns="{_NS_REL}">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>'
            '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/img_a.png"/>'
            "</Relationships>",
        )
        zf.writestr(
            "ppt/slides/_rels/slide2.xml.rels",
            f'<Relationships xmlns="{_NS_REL}">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>'
            '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/img_b_dup.png"/>'
            "</Relationships>",
        )
        zf.writestr("ppt/slideLayouts/slideLayout1.xml", f'<p:sldLayout xmlns:p="{_NS_P}"><p:cSld/></p:sldLayout>')
        zf.writestr("ppt/media/img_a.png", png_shared)
        zf.writestr("ppt/media/img_b_dup.png", png_shared)
        zf.writestr("ppt/fonts/font1.fntdata", b"BIG_EMBEDDED_FONT" * 64)
        zf.writestr("docProps/core.xml", "<core><dc:creator>PersonalAuthorName</dc:creator></core>")
        zf.writestr("docProps/app.xml", "<Properties><Company>SecretCorp</Company></Properties>")


class TestDistillerAndM2(unittest.TestCase):
    def test_distill_strips_fonts_scrubs_pii_dedups_media_and_extracts_spec(self) -> None:
        self.assertEqual(parse_slide_range("1-2, 2", 3), (1, 2))
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "source.pptx"
            out_dir = Path(tmp) / "recipes" / "hero_fx"
            _build_rich_source_pptx(src, isolated=True)

            res = distill_effect_recipe(src, "1-2", "hero_fx", out_dir)
            self.assertEqual(res.layout_mode, "isolated_layout")
            self.assertFalse(res.verified)
            self.assertEqual(res.verify_status, "WIN_COM_LIVE_PENDING")

            recipe_lines = res.recipe_md.read_text(encoding="utf-8").splitlines()
            self.assertLessEqual(len(recipe_lines), 15)

            spec = json.loads(res.spec_json.read_text(encoding="utf-8"))
            self.assertEqual(spec["locked_spids"], ["10", "11"])
            self.assertTrue(spec["offscreen_staging"])
            self.assertEqual(len(spec["linked_text_slots"]), 1)
            self.assertEqual(spec["linked_text_slots"][0]["spids"], ["10", "11"])
            self.assertEqual(spec["font_bindings"].get("ExoticDisplay"), "Microsoft YaHei")
            self.assertEqual(spec["text_slots"][0]["color_source"], "theme")

            roles = {img["role"] for img in spec["image_slots"]}
            self.assertEqual(roles, {"bg", "pic"})
            self.assertTrue(all(img["has_alpha"] and img["width"] == 320 for img in spec["image_slots"]))
            self.assertTrue(all(img["shared_across_slides"] == [1, 2] for img in spec["image_slots"]))

            with zipfile.ZipFile(res.reference_pptx, "r") as zf:
                names = set(zf.namelist())
                self.assertFalse(any(n.startswith("ppt/fonts/") for n in names))
                self.assertNotIn("ppt/slides/slide3.xml", names)
                media_parts = [n for n in names if n.startswith("ppt/media/")]
                self.assertEqual(len(media_parts), 1, f"Expected SHA-256 media dedup, got {media_parts}")
                self.assertNotIn(b"PersonalAuthorName", zf.read("docProps/core.xml"))
                self.assertNotIn(b"SecretCorp", zf.read("docProps/app.xml"))
                self.assertIn("ppt/presProps.xml", names)
                self.assertIn("ppt/viewProps.xml", names)
                self.assertIn("ppt/tableStyles.xml", names)
                self.assertNotIn(b"embeddedFontLst", zf.read("ppt/presentation.xml"))
                # Strict OPC invariant: zero dangling internal rels & zero dangling Content_Types overrides
                import posixpath
                for rel_file in [n for n in names if n.endswith(".rels")]:
                    owner_dir = "" if rel_file == "_rels/.rels" else rel_file.rsplit("/_rels/", 1)[0]
                    for rel in ET.fromstring(zf.read(rel_file)):
                        if rel.attrib.get("TargetMode") == "External":
                            continue
                        t = rel.attrib["Target"]
                        resolved = t.lstrip("/") if t.startswith("/") else posixpath.normpath(posixpath.join(owner_dir, t))
                        self.assertIn(resolved, names, f"Dangling rel in {rel_file} -> {resolved}")
                ct_root = ET.fromstring(zf.read("[Content_Types].xml"))
                for ov in ct_root.findall(f"{{{_NS_CT}}}Override"):
                    self.assertIn(ov.attrib["PartName"].lstrip("/"), names, f"Dangling Override: {ov.attrib['PartName']}")

    def test_distill_theme_bound_when_no_bg_override(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "plain.pptx"
            out_dir = Path(tmp) / "recipes" / "plain_fx"
            _build_rich_source_pptx(src, isolated=False)
            res = distill_effect_recipe(src, "1", "plain_fx", out_dir)
            self.assertEqual(res.layout_mode, "theme_bound")

    def test_splocks_and_at_lock_block_inplace_edit_while_unlocked_preserves_id_and_timing(self) -> None:
        slide_xml = (
            f'<p:sld xmlns:p="{_NS_P}" xmlns:a="{_NS_A}"><p:cSld><p:spTree>'
            '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'
            '<p:sp><p:nvSpPr><p:cNvPr id="10" name="LockedNative"/><p:cNvSpPr><a:spLocks noMove="1"/></p:cNvSpPr><p:nvPr/></p:nvSpPr>'
            '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Keep1</a:t></a:r></a:p></p:txBody></p:sp>'
            '<p:sp><p:nvSpPr><p:cNvPr id="11" name="Badge @lock"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>'
            '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Keep2</a:t></a:r></a:p></p:txBody></p:sp>'
            '<p:sp><p:nvSpPr><p:cNvPr id="12" name="EditableTitle"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>'
            '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="2800" b="1"/><a:t>OldTitle</a:t></a:r></a:p></p:txBody></p:sp>'
            "</p:spTree></p:cSld>"
            '<p:timing><p:tnLst><p:par><p:cTn id="1"><p:spTgt spid="12"/></p:cTn></p:par></p:tnLst></p:timing></p:sld>'
        )
        with tempfile.TemporaryDirectory() as tmp:
            deck = Path(tmp) / "deck.pptx"
            with zipfile.ZipFile(deck, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                zf.writestr("[Content_Types].xml", "<Types/>")
                zf.writestr("ppt/slides/slide1.xml", slide_xml.encode("utf-8"))

            before_sha = sha256_file(deck)
            before_timing = fingerprint_pptx(deck)[0].timing_sha256

            with self.assertRaises(ManualLockError):
                patch_slide_text_inplace(deck, 1, "10", "Hacked")
            self.assertEqual(sha256_file(deck), before_sha)

            with self.assertRaises(ManualLockError):
                patch_slide_text_inplace(deck, 1, "Badge @lock", "Hacked")
            self.assertEqual(sha256_file(deck), before_sha)

            patch_slide_text_inplace(deck, 1, "EditableTitle", "NewTitle")
            self.assertEqual(fingerprint_pptx(deck)[0].timing_sha256, before_timing)
            with zipfile.ZipFile(deck, "r") as zf:
                root = ET.fromstring(zf.read("ppt/slides/slide1.xml"))
                sp12 = [s for s in root.iter(f"{{{_NS_P}}}sp") if s.find(f".//{{{_NS_P}}}cNvPr").attrib["id"] == "12"][0]  # type: ignore[union-attr]
                self.assertEqual(sp12.find(f".//{{{_NS_A}}}t").text, "NewTitle")  # type: ignore[union-attr]
                self.assertEqual(sp12.find(f".//{{{_NS_A}}}rPr").attrib["sz"], "2800")  # type: ignore[union-attr]

    def test_sci_diagram_card_limits_and_five_atomic_raster_fields(self) -> None:
        card = REPO_ROOT / "docs" / "rules" / "sci-diagram-card.md"
        self.assertTrue(card.is_file())
        text = card.read_text(encoding="utf-8")
        self.assertLessEqual(len(text.splitlines()), 35)
        self.assertLessEqual(len(text), 1400)
        for token in (
            "Designer",
            "Drawer",
            "Reviewer",
            "Corrector",
            "raster_reason",
            "tight_crop",
            "atomic_raster_unit=true",
            "contains_reconstructable_content=false",
            "decomposition_note",
        ):
            self.assertIn(token, text)

    def test_ingest_detects_docs_reference_pptx_alpha_png_and_vector_route(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            paper = Path(tmp) / "paper.pdf"
            notes = Path(tmp) / "outline.md"
            ref = Path(tmp) / "ref.pptx"
            alpha_png = Path(tmp) / "diagram_alpha.png"
            opaque_png = Path(tmp) / "photo.png"
            paper.write_bytes(b"%PDF-1.7")
            notes.write_text("# outline", encoding="utf-8")
            ref.write_bytes(b"PK")
            alpha_png.write_bytes(_make_png(64, 64, rgba=True))
            opaque_png.write_bytes(_make_png(64, 64, rgba=False))

            vec_plan = ingest_assets([paper, notes, ref])
            self.assertTrue(vec_plan.use_vector_opening)
            self.assertEqual(len(vec_plan.doc_sources), 2)
            self.assertEqual(len(vec_plan.reference_pptx), 1)
            self.assertEqual(vec_plan.routing_steps, ("016_sweep_glow", "svg_to_drawingml", "chart_by_series", "slide_zoom"))

            photo_plan = ingest_assets([paper, alpha_png, opaque_png])
            self.assertFalse(photo_plan.use_vector_opening)
            self.assertEqual([p.name for p in photo_plan.alpha_pngs], ["diagram_alpha.png"])


if __name__ == "__main__":
    unittest.main()
