"""Adversarial regression suite for M5 P1-P5 first-principles hardening."""

from __future__ import annotations

import contextlib
import io
import json
import os
import posixpath
import subprocess
import tempfile
import unittest
import zipfile
from pathlib import Path
from typing import Sequence
from unittest import mock

try:
    from lxml import etree as ET
except ImportError:
    import xml.etree.ElementTree as ET  # type: ignore[no-redef]

from pptwf.cli import main as cli_main
from pptwf.effect_transplant import transplant_effect_slide
from pptwf.engine_manim import ManimEngine
from pptwf.engine_officecli import OfficeCliEngine
from pptwf.engine_pptmaster import PptMasterEngine
from pptwf.engine_smartart import SmartArtEngine
from pptwf.errors import ComBridgeError, ManualLockError, PolicyViolationError
from pptwf.models import (
    DeckManifest,
    EnginePaths,
    MultiRefStylePlan,
    PreflightReport,
    QaArtifact,
    SlideEntry,
    TransplantSpec,
)
from pptwf.ooxml_graft import (
    canonicalize_slide_xml,
    detect_manual_locks,
    fingerprint_pptx,
    graft_slides_raw_zip,
)
from pptwf.pipeline import PipelineResult
from pptwf.workspace import init_stream_workspace, load_manifest, save_manifest

_NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
_NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
_NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_NS_REL = "http://schemas.openxmlformats.org/package/2006/relationships"
_NS_CT = "http://schemas.openxmlformats.org/package/2006/content-types"


def _make_theme_xml(name: str, accent1: str, bg_hex: str) -> bytes:
    return (
        f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<a:theme xmlns:a="{_NS_A}" name="{name}"><a:themeElements>'
        f'<a:clrScheme name="{name}">'
        f'<a:dk1><a:srgbClr val="111111"/></a:dk1><a:lt1><a:srgbClr val="{bg_hex}"/></a:lt1>'
        f'<a:dk2><a:srgbClr val="222222"/></a:dk2><a:lt2><a:srgbClr val="EEEEEE"/></a:lt2>'
        f'<a:accent1><a:srgbClr val="{accent1}"/></a:accent1>'
        f'<a:accent2><a:srgbClr val="10B981"/></a:accent2><a:accent3><a:srgbClr val="F59E0B"/></a:accent3>'
        f'<a:accent4><a:srgbClr val="EF4444"/></a:accent4><a:accent5><a:srgbClr val="8B5CF6"/></a:accent5>'
        f'<a:accent6><a:srgbClr val="06B6D4"/></a:accent6><a:hlink><a:srgbClr val="2563EB"/></a:hlink>'
        f'<a:folHlink><a:srgbClr val="7C3AED"/></a:folHlink></a:clrScheme>'
        f'<a:fontScheme name="{name}"><a:majorFont><a:latin typeface="Calibri"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface=""/></a:majorFont>'
        f'<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface=""/></a:minorFont></a:fontScheme>'
        f'<a:fmtScheme name="{name}"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>'
        f'<a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>'
        f'<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>'
        f'<a:bgFillStyleLst><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></a:bgFillStyleLst>'
        f"</a:fmtScheme></a:themeElements></a:theme>"
    ).encode("utf-8")


def _build_full_themed_pptx(
    path: Path,
    *,
    theme_name: str,
    accent1: str,
    bg_hex: str,
    slides_xml: list[bytes],
    include_bgref: bool = False,
) -> None:
    ct_overrides = [
        '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>',
        '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>',
        '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>',
        '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>',
    ]
    pres_rels = [
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>',
    ]
    sld_ids = []
    for idx in range(1, len(slides_xml) + 1):
        rid = f"rId{idx + 1}"
        ct_overrides.append(
            f'<Override PartName="/ppt/slides/slide{idx}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>'
        )
        pres_rels.append(
            f'<Relationship Id="{rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide{idx}.xml"/>'
        )
        sld_ids.append(f'<p:sldId id="{255 + idx}" r:id="{rid}"/>')

    bg_xml = '<p:bg><p:bgRef idx="1001"><a:schemeClr val="accent1"/></p:bgRef></p:bg>' if include_bgref else ""
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(
            "[Content_Types].xml",
            f'<Types xmlns="{_NS_CT}">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            f'{"".join(ct_overrides)}</Types>',
        )
        zf.writestr(
            "ppt/presentation.xml",
            f'<p:presentation xmlns:p="{_NS_P}" xmlns:r="{_NS_R}">'
            '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>'
            f'<p:sldIdLst>{"".join(sld_ids)}</p:sldIdLst></p:presentation>',
        )
        zf.writestr("ppt/_rels/presentation.xml.rels", f'<Relationships xmlns="{_NS_REL}">{"".join(pres_rels)}</Relationships>')
        zf.writestr(
            "ppt/slideMasters/slideMaster1.xml",
            f'<p:sldMaster xmlns:p="{_NS_P}" xmlns:a="{_NS_A}" xmlns:r="{_NS_R}">'
            f'<p:cSld>{bg_xml}<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>'
            '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" '
            'accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>'
            '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId2"/></p:sldLayoutIdLst></p:sldMaster>',
        )
        zf.writestr(
            "ppt/slideMasters/_rels/slideMaster1.xml.rels",
            f'<Relationships xmlns="{_NS_REL}">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>'
            '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>'
            "</Relationships>",
        )
        zf.writestr(
            "ppt/slideLayouts/slideLayout1.xml",
            f'<p:sldLayout xmlns:p="{_NS_P}" xmlns:a="{_NS_A}" xmlns:r="{_NS_R}" type="blank">'
            f'<p:cSld>{bg_xml}<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sldLayout>',
        )
        zf.writestr(
            "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
            f'<Relationships xmlns="{_NS_REL}">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>'
            "</Relationships>",
        )
        zf.writestr("ppt/theme/theme1.xml", _make_theme_xml(theme_name, accent1, bg_hex))
        for idx, xml in enumerate(slides_xml, start=1):
            zf.writestr(f"ppt/slides/slide{idx}.xml", xml)
            zf.writestr(
                f"ppt/slides/_rels/slide{idx}.xml.rels",
                f'<Relationships xmlns="{_NS_REL}">'
                '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>'
                "</Relationships>",
            )


class TestM5Hardening(unittest.TestCase):
    def test_p1_c14n_resists_non_semantic_xml_rewrite_but_catches_single_char_or_space(self) -> None:
        compact_slide = (
            f'<?xml version="1.0" encoding="utf-8" standalone="yes"?>'
            f'<p:sld xmlns:p="{_NS_P}" xmlns:a="{_NS_A}">'
            f'<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>'
            f'<p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>'
            f'<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t xml:space="preserve">  Hello World  </a:t></a:r></a:p></p:txBody></p:sp>'
            f'</p:spTree></p:cSld><p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite"/></p:par></p:tnLst></p:timing></p:sld>'
        ).encode("utf-8")

        reformatted_slide = (
            f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
            f'<p:sld xmlns:a="{_NS_A}" xmlns:p="{_NS_P}">\n'
            f'  <p:cSld>\n'
            f'    <p:spTree>\n'
            f'      <p:nvGrpSpPr>\n'
            f'        <p:cNvPr name="" id="1"></p:cNvPr>\n'
            f'        <p:cNvGrpSpPr></p:cNvGrpSpPr>\n'
            f'        <p:nvPr></p:nvPr>\n'
            f'      </p:nvGrpSpPr>\n'
            f'      <p:grpSpPr></p:grpSpPr>\n'
            f'      <p:sp>\n'
            f'        <p:nvSpPr><p:cNvPr name="Title" id="2"></p:cNvPr><p:cNvSpPr></p:cNvSpPr><p:nvPr></p:nvPr></p:nvSpPr>\n'
            f'        <p:txBody><a:bodyPr></a:bodyPr><a:lstStyle></a:lstStyle><a:p><a:r><a:t xml:space="preserve">  Hello World  </a:t></a:r></a:p></p:txBody>\n'
            f'      </p:sp>\n'
            f'    </p:spTree>\n'
            f'  </p:cSld>\n'
            f'  <p:timing>\n    <p:tnLst>\n      <p:par><p:cTn dur="indefinite" id="1"></p:cTn></p:par>\n    </p:tnLst>\n  </p:timing>\n'
            f'</p:sld>\n'
        ).encode("utf-8")

        self.assertEqual(canonicalize_slide_xml(compact_slide), canonicalize_slide_xml(reformatted_slide))

        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            pptx = Path(tmp) / "deck.pptx"
            _build_full_themed_pptx(pptx, theme_name="T", accent1="00AAFF", bg_hex="FFFFFF", slides_xml=[compact_slide])
            fp1 = fingerprint_pptx(pptx)[0]
            manifest = DeckManifest(
                "3.0",
                "research",
                "d1",
                (SlideEntry(1, fp1.slide_part, "ppt-master", fp1.xml_sha256, fp1.timing_sha256),),
            )
            graft_slides_raw_zip(pptx, {1: reformatted_slide})
            fp2 = fingerprint_pptx(pptx)[0]
            self.assertEqual(fp1.xml_sha256, fp2.xml_sha256)
            self.assertEqual(fp1.timing_sha256, fp2.timing_sha256)
            checked_same = detect_manual_locks(pptx, manifest)
            self.assertEqual(checked_same.slides[0].motion_owner, "ppt-master")

            trimmed_space = reformatted_slide.replace(b"  Hello World  ", b" Hello World  ")
            graft_slides_raw_zip(pptx, {1: trimmed_space})
            checked_diff = detect_manual_locks(pptx, manifest)
            self.assertEqual(checked_diff.slides[0].motion_owner, "manual-locked")

    def test_p2_unlock_lifecycle_restores_morph_and_graft(self) -> None:
        s1 = f'<p:sld xmlns:p="{_NS_P}" xmlns:a="{_NS_A}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sld>'.encode("utf-8")
        s2_orig = f'<p:sld xmlns:p="{_NS_P}" xmlns:a="{_NS_A}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="T"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Old</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>'.encode("utf-8")
        s2_edited = s2_orig.replace(b"Old", b"HumanEdit")
        s2_ai_next = s2_orig.replace(b"Old", b"AiNext")

        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            ws_root = Path(tmp) / "workspaces"
            cfg = init_stream_workspace(ws_root, "research", "unlock-demo")
            _build_full_themed_pptx(cfg.deck_pptx, theme_name="T", accent1="00AAFF", bg_hex="FFFFFF", slides_xml=[s1, s2_orig])
            fps = fingerprint_pptx(cfg.deck_pptx)
            manifest = DeckManifest(
                "3.0",
                "research",
                "unlock-demo",
                tuple(SlideEntry(fp.slide_index, fp.slide_part, "ppt-master", fp.xml_sha256, fp.timing_sha256) for fp in fps),
            )
            save_manifest(cfg.manifest_path, manifest)

            graft_slides_raw_zip(cfg.deck_pptx, {2: s2_edited})
            locked_manifest = detect_manual_locks(cfg.deck_pptx, manifest)
            save_manifest(cfg.manifest_path, locked_manifest)
            self.assertEqual(locked_manifest.slides[1].motion_owner, "manual-locked")

            fake_bin = Path(tmp) / "officecli.exe"
            fake_bin.write_bytes(b"fake")
            ocli = OfficeCliEngine(
                EnginePaths(Path(tmp), ws_root, officecli_bin=fake_bin),
                runner=lambda cmd, cwd: subprocess.CompletedProcess(list(cmd), 0, stdout="ok", stderr=""),
                verify_sha256=False,
            )
            with self.assertRaises(PolicyViolationError):
                ocli.set_transition(cfg.deck_pptx, 2, "morph", manifest=locked_manifest)
            with self.assertRaises(ManualLockError):
                graft_slides_raw_zip(cfg.deck_pptx, {2: s2_ai_next}, manifest=locked_manifest)

            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = cli_main([
                    "unlock", "--workspaces-root", str(ws_root), "--stream", "research",
                    "--deck-id", "unlock-demo", "--slides", "2",
                ])
            self.assertEqual(rc, 0)
            payload = json.loads(buf.getvalue())
            self.assertEqual(payload["unlocked_slides"], [2])
            self.assertEqual(payload["owner"], "ppt-master")

            unlocked_manifest = load_manifest(cfg.manifest_path)
            self.assertEqual(unlocked_manifest.slides[1].motion_owner, "ppt-master")
            res = ocli.set_transition(cfg.deck_pptx, 2, "morph", manifest=unlocked_manifest)
            self.assertEqual(res.returncode, 0)
            graft_slides_raw_zip(cfg.deck_pptx, {2: s2_ai_next}, manifest=unlocked_manifest)

    def test_p3_true_ecma376_isolated_master_theme_layout_clone(self) -> None:
        tgt_s1 = f'<p:sld xmlns:p="{_NS_P}" xmlns:a="{_NS_A}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sld>'.encode("utf-8")
        src_s1 = (
            f'<p:sld xmlns:p="{_NS_P}" xmlns:a="{_NS_A}">'
            f'<p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="accent1"/></p:bgRef></p:bg>'
            f'<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sld>'
        ).encode("utf-8")

        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            tgt = Path(tmp) / "target_light.pptx"
            src = Path(tmp) / "source_dark.pptx"
            _build_full_themed_pptx(tgt, theme_name="LightTheme", accent1="00AAFF", bg_hex="FFFFFF", slides_xml=[tgt_s1])
            _build_full_themed_pptx(src, theme_name="DarkTheme", accent1="FF00AA", bg_hex="0A0A0A", slides_xml=[src_s1], include_bgref=True)
            with zipfile.ZipFile(tgt, "r") as z0:
                orig_theme1 = z0.read("ppt/theme/theme1.xml")

            _, new_pos = transplant_effect_slide(tgt, TransplantSpec(src, 1, None, layout_mode="isolated_layout"))
            self.assertEqual(new_pos, 2)

            with zipfile.ZipFile(tgt, "r") as zf:
                names = set(zf.namelist())
                self.assertIn("ppt/theme/theme2.xml", names)
                self.assertIn("ppt/slideMasters/slideMaster2.xml", names)
                self.assertIn("ppt/slideLayouts/slideLayout2.xml", names)
                self.assertEqual(zf.read("ppt/theme/theme1.xml"), orig_theme1)
                self.assertIn(b"FF00AA", zf.read("ppt/theme/theme2.xml"))
                self.assertNotIn(b"FF00AA", zf.read("ppt/theme/theme1.xml"))

                lyt2_rels = ET.fromstring(zf.read("ppt/slideLayouts/_rels/slideLayout2.xml.rels"))
                master_targets = [r.attrib["Target"] for r in lyt2_rels.findall(f"{{{_NS_REL}}}Relationship")]
                self.assertIn("../slideMasters/slideMaster2.xml", master_targets)
                self.assertNotIn("../slideMasters/slideMaster1.xml", master_targets)

                pres = ET.fromstring(zf.read("ppt/presentation.xml"))
                m_ids = [el.attrib["id"] for el in pres.findall(f".//{{{_NS_P}}}sldMasterId")]
                l_ids: list[str] = []
                for name in names:
                    if name.startswith("ppt/slideMasters/slideMaster") and name.endswith(".xml"):
                        m_root = ET.fromstring(zf.read(name))
                        l_ids.extend(el.attrib["id"] for el in m_root.findall(f".//{{{_NS_P}}}sldLayoutId"))
                all_ids = m_ids + l_ids
                self.assertEqual(len(all_ids), len(set(all_ids)), f"Duplicate master/layout IDs: {all_ids}")
                self.assertTrue(all(int(i) >= 2147483648 for i in all_ids))

                # Verify zero dangling .rels and zero dangling [Content_Types].xml overrides across full ZIP
                for name in names:
                    if name.endswith(".rels"):
                        parent = posixpath.dirname(posixpath.dirname(name))
                        for rel in ET.fromstring(zf.read(name)).findall(f"{{{_NS_REL}}}Relationship"):
                            if rel.attrib.get("TargetMode") == "External":
                                continue
                            resolved = posixpath.normpath(posixpath.join(parent, rel.attrib["Target"]))
                            self.assertIn(resolved, names, f"Dangling rel in {name}: {resolved}")
                ct_root = ET.fromstring(zf.read("[Content_Types].xml"))
                for ov in ct_root.findall(f"{{{_NS_CT}}}Override"):
                    part = ov.attrib["PartName"].lstrip("/")
                    self.assertIn(part, names, f"Dangling Content_Types override: {part}")

    def test_p4_l3_engines_resolve_relative_paths_without_double_join(self) -> None:
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            root = Path(tmp).resolve()
            sub = root / "sub"
            sub.mkdir()
            deck = sub / "deck.pptx"
            glb = sub / "model.glb"
            svg_proj = sub / "svg_proj"
            svg_proj.mkdir()
            (svg_proj / "spec_lock.md").write_text("# lock\n", encoding="utf-8")
            s1 = f'<p:sld xmlns:p="{_NS_P}" xmlns:a="{_NS_A}"><p:cSld><p:spTree/></p:cSld></p:sld>'.encode("utf-8")
            _build_full_themed_pptx(deck, theme_name="T", accent1="00AAFF", bg_hex="FFFFFF", slides_xml=[s1])
            glb.write_bytes(b"glb")

            fake_ocli = root / "officecli.exe"
            fake_ppcli = root / "powerpointcli.exe"
            fake_pm = root / "ppt-master"
            scripts = fake_pm / "skills" / "ppt-master" / "scripts"
            scripts.mkdir(parents=True)
            for s in ("svg_quality_checker.py", "svg_to_pptx.py", "pptx_to_svg.py", "pptx_opc_validation.py"):
                (scripts / s).write_text("pass\n", encoding="utf-8")
            fake_ocli.write_bytes(b"ocli")
            fake_ppcli.write_bytes(b"ppcli")

            recorded: list[tuple[tuple[str, ...], Path]] = []

            def fake_runner(cmd: Sequence[str], cwd: Path) -> subprocess.CompletedProcess[str]:
                recorded.append((tuple(cmd), cwd))
                if cmd and "manim" in cmd[0]:
                    (cwd / "ThemeScene.mp4").write_bytes(b"mp4")
                return subprocess.CompletedProcess(list(cmd), 0, stdout="ok", stderr="")

            paths = EnginePaths(root, root / "ws", officecli_bin=fake_ocli, ppt_master_dir=fake_pm, powerpointcli_bin=fake_ppcli)
            ocli = OfficeCliEngine(paths, runner=fake_runner, verify_sha256=False)
            pm = PptMasterEngine(paths, runner=fake_runner)
            sa = SmartArtEngine(paths, runner=fake_runner, verify_sha256=False)
            mn = ManimEngine(which_fn=lambda n: f"/bin/{n}", runner=fake_runner)

            old_cwd = Path.cwd()
            try:
                os.chdir(root)
                ocli.add_glb_3d(Path("sub/deck.pptx"), 1, Path("sub/model.glb"), "m1")
                pm.apply_style_blend(MultiRefStylePlan((deck,), (), "", "", (12192000, 6858000), (), ()), Path("sub/svg_proj"), Path("sub/out.pptx"))
                sa.add_smartart(Path("sub/deck.pptx"), 1, "BasicBlockList")
                mn.render_or_fallback("#112233", 2, Path("sub/manim_out"))
            finally:
                os.chdir(old_cwd)

            self.assertGreaterEqual(len(recorded), 4)
            all_args = [arg for cmd, _ in recorded for arg in cmd]
            for arg in all_args:
                self.assertNotIn("sub/sub", arg.replace("\\", "/"))
            self.assertIn(str(deck), all_args)
            self.assertIn(f"src={glb}", all_args)
            self.assertIn(str(svg_proj), all_args)
            self.assertIn(str((sub / "manim_out").resolve()), all_args)

    def test_p5_unified_exit_code_2_for_live_pending_build_and_distill(self) -> None:
        s1 = f'<p:sld xmlns:p="{_NS_P}" xmlns:a="{_NS_A}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sld>'.encode("utf-8")
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            ws = Path(tmp) / "ws"
            cfg = init_stream_workspace(ws, "research", "exit-demo")
            _build_full_themed_pptx(cfg.deck_pptx, theme_name="T", accent1="00AAFF", bg_hex="FFFFFF", slides_xml=[s1])

            pending_res = PipelineResult(
                deck_pptx=cfg.deck_pptx,
                manifest=DeckManifest("3.0", "research", "exit-demo", ()),
                qa=QaArtifact(preflight=PreflightReport(passed=True, issues=(), estimated_seconds=5.0), l2_images=(), l3_videos=(), live_status="WIN_COM_LIVE_PENDING"),
                snapshot_path=None,
            )
            with mock.patch("pptwf.cli.run_four_stage_pipeline", return_value=pending_res):
                with contextlib.redirect_stdout(io.StringIO()):
                    rc_live_build = cli_main([
                        "build", "--workspaces-root", str(ws), "--stream", "research",
                        "--deck-id", "exit-demo", "--hero-slides", "1",
                    ])
                    rc_offline_build = cli_main([
                        "build", "--workspaces-root", str(ws), "--stream", "research",
                        "--deck-id", "exit-demo",
                    ])
            self.assertEqual(rc_live_build, 2)
            self.assertEqual(rc_offline_build, 0)

            out_offline = Path(tmp) / "recipe_offline"
            out_live = Path(tmp) / "recipe_live"
            pending_bridge = mock.Mock()
            pending_bridge.export_shadow_copy_pngs.side_effect = ComBridgeError("WIN_COM_LIVE_PENDING: no com")
            with mock.patch("pptwf.distiller.PowerPointComBridge", return_value=pending_bridge):
                with contextlib.redirect_stdout(io.StringIO()):
                    rc_distill_off = cli_main(["distill", str(cfg.deck_pptx), "--slides", "1", "--name", "r1", "--out-dir", str(out_offline)])
                    rc_distill_live = cli_main(["distill", str(cfg.deck_pptx), "--slides", "1", "--name", "r2", "--out-dir", str(out_live), "--smoke-live"])
            self.assertEqual(rc_distill_off, 0)
            self.assertEqual(rc_distill_live, 2)


if __name__ == "__main__":
    unittest.main()
