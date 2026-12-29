"""Property-based tests (>=100 seeds) for dual-layout OPC effect transplant."""

from __future__ import annotations

import posixpath
import random
import tempfile
import unittest
import zipfile
from pathlib import Path

try:
    from lxml import etree as ET
except ImportError:
    import xml.etree.ElementTree as ET  # type: ignore[no-redef]

from pptwf.effect_transplant import transplant_effect_slide
from pptwf.models import TransplantSpec
from pptwf.preflight import run_preflight

_NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
_NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
_NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_NS_REL = "http://schemas.openxmlformats.org/package/2006/relationships"
_NS_CT = "http://schemas.openxmlformats.org/package/2006/content-types"


def _build_minimal_target(path: Path) -> None:
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(
            "[Content_Types].xml",
            f'<Types xmlns="{_NS_CT}">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>'
            "</Types>",
        )
        zf.writestr(
            "ppt/presentation.xml",
            f'<p:presentation xmlns:p="{_NS_P}" xmlns:r="{_NS_R}">'
            '<p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>',
        )
        zf.writestr(
            "ppt/_rels/presentation.xml.rels",
            f'<Relationships xmlns="{_NS_REL}">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>'
            "</Relationships>",
        )
        zf.writestr(
            "ppt/slides/slide1.xml",
            f'<p:sld xmlns:p="{_NS_P}" xmlns:a="{_NS_A}"><p:cSld><p:spTree>'
            '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>'
            "<p:grpSpPr/></p:spTree></p:cSld></p:sld>",
        )
        zf.writestr(
            "ppt/slideLayouts/slideLayout1.xml",
            f'<p:sldLayout xmlns:p="{_NS_P}" xmlns:a="{_NS_A}"><p:cSld><p:spTree/></p:cSld></p:sldLayout>',
        )


def _build_effect_source(path: Path, spids: list[int], font_name: str, dup_transition: bool) -> None:
    shapes = "".join(
        f'<p:sp><p:nvSpPr><p:cNvPr id="{sid}" name="Fx{sid}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>'
        f'<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr>'
        f'<a:latin typeface="{font_name}"/><a:ea typeface="{font_name}"/>'
        f"</a:rPr><a:t>FX</a:t></a:r></a:p></p:txBody></p:sp>"
        for sid in spids
    )
    tgts = "".join(f'<p:spTgt spid="{sid}"/>' for sid in spids)
    blds = "".join(f'<p:bldP spid="{sid}" grpId="0"/>' for sid in spids)
    trans = "<p:transition spd=\"fast\"/><p:transition spd=\"slow\"/>" if dup_transition else "<p:transition spd=\"fast\"/>"
    slide_xml = (
        f'<p:sld xmlns:p="{_NS_P}" xmlns:a="{_NS_A}" xmlns:r="{_NS_R}">'
        f"<p:cSld><p:bg/><p:spTree>"
        f'<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>'
        f"<p:grpSpPr/>{shapes}"
        f'<p:pic><p:nvPicPr><p:cNvPr id="999" name="Pic"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>'
        f'<p:blipFill><a:blip r:embed="rId2"/></p:blipFill></p:pic>'
        f"</p:spTree></p:cSld>{trans}"
        f'<p:timing><p:tnLst><p:par><p:cTn id="1">{tgts}<p:sndTgt r:embed="rId3"/></p:cTn></p:par></p:tnLst>'
        f"<p:bldLst>{blds}</p:bldLst></p:timing></p:sld>"
    )
    rels_xml = (
        f'<Relationships xmlns="{_NS_REL}">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout9.xml"/>'
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/img1.png"/>'
        '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/audio" Target="../media/sfx.wav"/>'
        "</Relationships>"
    )
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("ppt/slides/slide1.xml", slide_xml)
        zf.writestr("ppt/slides/_rels/slide1.xml.rels", rels_xml)
        zf.writestr("ppt/slideLayouts/slideLayout9.xml", f'<p:sldLayout xmlns:p="{_NS_P}" xmlns:a="{_NS_A}"><p:cSld><p:bg/></p:cSld></p:sldLayout>')
        zf.writestr("ppt/media/img1.png", b"\x89PNG\r\n\x1a\nFAKE")
        zf.writestr("ppt/media/sfx.wav", b"RIFF0000WAVE")


class TestEffectTransplantPbt(unittest.TestCase):
    def test_100_random_transplants_zero_dangling_spid_rid_and_font_binding(self) -> None:
        rng = random.Random(20261228)
        with tempfile.TemporaryDirectory() as tmp:
            for trial in range(100):
                tgt = Path(tmp) / f"tgt_{trial}.pptx"
                src = Path(tmp) / f"src_{trial}.pptx"
                _build_minimal_target(tgt)
                spids = rng.sample(range(5, 500), k=rng.randint(2, 6))
                mode = "isolated_layout" if trial % 2 == 0 else "theme_bound"
                missing_font = f"RareFont_{trial}"
                _build_effect_source(src, spids, missing_font, dup_transition=(trial % 3 == 0))

                spec = TransplantSpec(
                    source_pptx=src,
                    source_slide_index=1,
                    target_slide_index=None,
                    layout_mode=mode,  # type: ignore[arg-type]
                    font_bindings=((missing_font, "Microsoft YaHei"),),
                    installed_fonts=frozenset({"microsoft yahei"}),
                )
                _, new_idx = transplant_effect_slide(tgt, spec)

                report = run_preflight(tgt)
                self.assertTrue(report.passed, f"Trial {trial} preflight failed: {report.issues}")

                with zipfile.ZipFile(tgt, "r") as zf:
                    names = set(zf.namelist())
                    slide_root = ET.fromstring(zf.read(f"ppt/slides/slide{new_idx}.xml"))
                    rels_root = ET.fromstring(zf.read(f"ppt/slides/_rels/slide{new_idx}.xml.rels"))
                    rel_targets = {
                        r.attrib["Id"]: r.attrib["Target"]
                        for r in rels_root.findall(f"{{{_NS_REL}}}Relationship")
                    }
                    # Zero dangling r:embed / r:id and every target part exists in ZIP
                    for node in slide_root.iter():
                        for attr in (f"{{{_NS_R}}}id", f"{{{_NS_R}}}embed", f"{{{_NS_R}}}link"):
                            if attr in node.attrib:
                                rid = node.attrib[attr]
                                self.assertIn(rid, rel_targets)
                                resolved = posixpath.normpath(posixpath.join("ppt/slides", rel_targets[rid]))
                                self.assertIn(resolved, names)

                    # Font binding replaced missing font with Microsoft YaHei
                    faces = {
                        n.attrib.get("typeface")
                        for tag in (f"{{{_NS_A}}}latin", f"{{{_NS_A}}}ea")
                        for n in slide_root.iter(tag)
                    }
                    self.assertNotIn(missing_font, faces)
                    self.assertIn("Microsoft YaHei", faces)

                    # Verify layout mode isolation vs theme binding
                    layout_targets = [t for t in rel_targets.values() if "slideLayouts/" in t]
                    self.assertEqual(len(layout_targets), 1)
                    if mode == "theme_bound":
                        self.assertEqual(layout_targets[0], "../slideLayouts/slideLayout1.xml")
                    else:
                        self.assertNotEqual(layout_targets[0], "../slideLayouts/slideLayout1.xml")
                        self.assertIsNotNone(slide_root.find(f"{{{_NS_P}}}clrMapOvr"))


if __name__ == "__main__":
    unittest.main()
