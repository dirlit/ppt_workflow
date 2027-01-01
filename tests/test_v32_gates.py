"""v3.2.0 zero-mock real regression gates: inspect, cross-slide Morph edit, media, ocli-batch, fonts."""

from __future__ import annotations

import contextlib
import hashlib
import io
import json
import os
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
from pptwf.engine_officecli import OfficeCliEngine
from pptwf.errors import ManualLockError, PolicyViolationError
from pptwf.ooxml_edit import replace_media, replace_text_across_slides
from pptwf.ooxml_graft import fingerprint_pptx, patch_slide_text_inplace
from pptwf.ooxml_inspect import list_media, list_slide_shapes
from pptwf.paths import default_local_app_data, resolve_from_env_mapping
from pptwf.pipeline import sync_manifest_from_deck
from pptwf.plan_runner import get_cli_schema, run_plan
from pptwf.preflight import run_preflight
from pptwf.transitions import set_slide_transition
from pptwf.workspace import init_stream_workspace, load_manifest

REPO_ROOT = Path(__file__).resolve().parent.parent
_NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
_NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
_NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_NS_REL = "http://schemas.openxmlformats.org/package/2006/relationships"
_IMG_REL_TYPE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image"


def _make_png(width: int, height: int, rgb: tuple[int, int, int]) -> bytes:
    """Create a valid minimal RGB PNG without external assets."""
    raw = b"".join(b"\x00" + bytes(rgb) * width for _ in range(height))

    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


def _make_jpeg_bytes() -> bytes:
    """Create a valid minimal JPEG via Pillow."""
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (8, 8), (220, 40, 40)).save(buf, format="JPEG")
    return buf.getvalue()


def _run_cli(argv: list[str]) -> tuple[int, dict[str, object] | list[object]]:
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rc = cli_main(argv)
    return rc, json.loads(buf.getvalue())


def _build_nested_group_morph_deck(path: Path) -> Path:
    """Build a real 3-slide PPTX with nested <p:grpSp>, off-slide copies, split runs, and locked shape."""
    prs = Presentation()
    prs.slide_width, prs.slide_height = Inches(13.333), Inches(7.5)
    for _ in range(3):
        prs.slides.add_slide(prs.slide_layouts[6])
    prs.save(path)

    grp_s1 = (
        f'<p:grpSp xmlns:p="{_NS_P}" xmlns:a="{_NS_A}">'
        '<p:nvGrpSpPr><p:cNvPr id="10" name="OuterGrp"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>'
        '<p:grpSpPr><a:xfrm><a:off x="0" y="-4000000"/><a:ext cx="3000000" cy="2000000"/>'
        '<a:chOff x="0" y="1000000"/><a:chExt cx="3000000" cy="2000000"/></a:xfrm></p:grpSpPr>'
        '<p:grpSp><p:nvGrpSpPr><p:cNvPr id="11" name="InnerGrp"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>'
        '<p:grpSpPr><a:xfrm><a:off x="0" y="1000000"/><a:ext cx="3000000" cy="2000000"/>'
        '<a:chOff x="0" y="1000000"/><a:chExt cx="3000000" cy="2000000"/></a:xfrm></p:grpSpPr>'
        '<p:sp><p:nvSpPr><p:cNvPr id="12" name="OffTitle"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>'
        '<p:spPr><a:xfrm><a:off x="100000" y="1100000"/><a:ext cx="2000000" cy="500000"/></a:xfrm></p:spPr>'
        '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN" sz="2400"/>'
        '<a:t>2025年工作总结</a:t></a:r></a:p></p:txBody></p:sp>'
        '</p:grpSp></p:grpSp>'
    )
    sp_s2_split = (
        f'<p:sp xmlns:p="{_NS_P}" xmlns:a="{_NS_A}">'
        '<p:nvSpPr><p:cNvPr id="20" name="SplitTitle"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>'
        '<p:spPr><a:xfrm><a:off x="500000" y="500000"/><a:ext cx="4000000" cy="800000"/></a:xfrm></p:spPr>'
        '<p:txBody><a:bodyPr/><a:lstStyle/>'
        '<a:p><a:r><a:rPr lang="zh-CN" sz="2800" b="1"/><a:t>2025年</a:t></a:r>'
        '<a:r><a:rPr lang="zh-CN" sz="2800" i="1"/><a:t>工作总结</a:t></a:r></a:p>'
        '<a:p><a:r><a:rPr lang="zh-CN" sz="1800" b="1"/><a:t>前缀：</a:t></a:r>'
        '<a:r><a:rPr lang="zh-CN" sz="1800"/><a:t>核心指标说明</a:t></a:r></a:p>'
        '</p:txBody></p:sp>'
    )
    sp_s3_locked = (
        f'<p:sp xmlns:p="{_NS_P}" xmlns:a="{_NS_A}">'
        '<p:nvSpPr><p:cNvPr id="30" name="LockedBox"/><p:cNvSpPr><a:spLocks noTextEdit="1"/></p:cNvSpPr><p:nvPr/></p:nvSpPr>'
        '<p:spPr><a:xfrm><a:off x="500000" y="500000"/><a:ext cx="3000000" cy="600000"/></a:xfrm></p:spPr>'
        '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="2000"/><a:t>LOCKED_TOKEN</a:t></a:r></a:p></p:txBody></p:sp>'
    )
    sp_s3_copy = (
        f'<p:sp xmlns:p="{_NS_P}" xmlns:a="{_NS_A}">'
        '<p:nvSpPr><p:cNvPr id="31" name="ExitTitle"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>'
        '<p:spPr><a:xfrm><a:off x="500000" y="8000000"/><a:ext cx="3000000" cy="600000"/></a:xfrm></p:spPr>'
        '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="2400"/><a:t>2025年工作总结</a:t></a:r></a:p></p:txBody></p:sp>'
    )
    _inject_slide_nodes(path, {1: [grp_s1], 2: [sp_s2_split], 3: [sp_s3_locked, sp_s3_copy]})
    return path


def _inject_slide_nodes(pptx_path: Path, nodes_by_slide: dict[int, list[str]]) -> None:
    with zipfile.ZipFile(pptx_path, "r") as zin:
        items = {n: zin.read(n) for n in zin.namelist()}
    for idx, xml_snippets in nodes_by_slide.items():
        part = f"ppt/slides/slide{idx}.xml"
        root = ET.fromstring(items[part])
        sp_tree = root.find(f".//{{{_NS_P}}}spTree")
        assert sp_tree is not None
        for snip in xml_snippets:
            sp_tree.append(ET.fromstring(snip))
        items[part] = ET.tostring(root, encoding="utf-8", xml_declaration=True)
    with zipfile.ZipFile(pptx_path, "w", compression=zipfile.ZIP_DEFLATED) as zout:
        for name, data in items.items():
            zout.writestr(name, data)


def _build_shared_bg_deck(path: Path, png_bytes: bytes) -> Path:
    """Build a real 3-slide PPTX where all 3 slides share ppt/media/image1.png as <p:bg>."""
    prs = Presentation()
    for _ in range(3):
        prs.slides.add_slide(prs.slide_layouts[6])
    prs.save(path)

    with zipfile.ZipFile(path, "r") as zin:
        items = {n: zin.read(n) for n in zin.namelist()}
    items["ppt/media/image1.png"] = png_bytes
    ct_root = ET.fromstring(items["[Content_Types].xml"])
    ns_ct = "http://schemas.openxmlformats.org/package/2006/content-types"
    if not any(d.attrib.get("Extension", "").lower() == "png" for d in ct_root.findall(f"{{{ns_ct}}}Default")):
        ET.SubElement(ct_root, f"{{{ns_ct}}}Default", {"Extension": "png", "ContentType": "image/png"})
    items["[Content_Types].xml"] = ET.tostring(ct_root, encoding="utf-8", xml_declaration=True)
    for idx in (1, 2, 3):
        rels_part = f"ppt/slides/_rels/slide{idx}.xml.rels"
        r_root = ET.fromstring(items[rels_part])
        ET.SubElement(r_root, f"{{{_NS_REL}}}Relationship", {"Id": "rId99", "Type": _IMG_REL_TYPE, "Target": "../media/image1.png"})
        items[rels_part] = ET.tostring(r_root, encoding="utf-8", xml_declaration=True)
        s_part = f"ppt/slides/slide{idx}.xml"
        s_root = ET.fromstring(items[s_part])
        csld = s_root.find(f"{{{_NS_P}}}cSld")
        assert csld is not None
        bg = ET.fromstring(
            f'<p:bg xmlns:p="{_NS_P}" xmlns:a="{_NS_A}" xmlns:r="{_NS_R}">'
            '<p:bgPr><a:blipFill><a:blip r:embed="rId99"/><a:stretch><a:fillRect/></a:stretch></a:blipFill>'
            '<a:effectLst/></p:bgPr></p:bg>'
        )
        csld.insert(0, bg)
        items[s_part] = ET.tostring(s_root, encoding="utf-8", xml_declaration=True)
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as zout:
        for name, data in items.items():
            zout.writestr(name, data)
    return path


class TestV32Gates(unittest.TestCase):
    def test_v32_schema_version_and_facade_exports(self) -> None:
        self.assertTrue(pptwf.__version__.startswith("3.2."))
        for sym in ("list_slide_shapes", "list_media", "replace_text_across_slides", "replace_media"):
            self.assertTrue(callable(getattr(pptwf, sym)))
        schema = get_cli_schema()
        self.assertEqual(schema["version"], pptwf.__version__)
        raw = json.dumps(schema, ensure_ascii=False)
        self.assertLess(len(raw), 4500, f"Schema too large: {len(raw)}")
        for cmd in ("shapes", "media", "replace-text", "replace-media", "ocli-batch"):
            self.assertIn(cmd, schema["commands"])

    def test_nested_group_affine_off_slide_and_path_str_norm(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            deck = _build_nested_group_morph_deck(Path(td) / "nested.pptx")
            shapes = list_slide_shapes(str(deck))
            by_name = {s["name"]: s for s in shapes}
            off_sh = by_name["OffTitle"]
            self.assertEqual(off_sh["group_path"], ["OuterGrp", "InnerGrp"])
            self.assertTrue(off_sh["off_slide"], f"Expected off_slide=True, got {off_sh}")
            self.assertEqual(off_sh["abs_box_emu"], [100000, -3900000, 2000000, 500000])
            self.assertFalse(by_name["SplitTitle"]["off_slide"])
            self.assertTrue(by_name["ExitTitle"]["off_slide"])
            self.assertTrue(by_name["LockedBox"]["locked"])
            self.assertEqual(len(fingerprint_pptx(str(deck))), 3)
            set_slide_transition(str(deck), 2, "morph", dur_ms=1200)

    def test_replace_text_exact_substring_dry_run_and_lock_fail_fast(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            deck = _build_nested_group_morph_deck(Path(td) / "morph_sync.pptx")
            before_sha = hashlib.sha256(deck.read_bytes()).hexdigest()

            dry_hits = replace_text_across_slides(str(deck), "2025年工作总结", "2026年战略规划", dry_run=True)
            self.assertEqual(len(dry_hits), 3)
            self.assertEqual({h["slide"] for h in dry_hits}, {1, 2, 3})
            self.assertEqual(hashlib.sha256(deck.read_bytes()).hexdigest(), before_sha)

            hits = replace_text_across_slides(str(deck), "2025年工作总结", "2026年战略规划", match="exact")
            self.assertEqual(len(hits), 3)
            after_shapes = {s["name"]: s for s in list_slide_shapes(deck)}
            self.assertEqual(after_shapes["OffTitle"]["text"], "2026年战略规划")
            self.assertEqual(after_shapes["ExitTitle"]["text"], "2026年战略规划")
            self.assertTrue(after_shapes["SplitTitle"]["text"].startswith("2026年战略规划"))
            with zipfile.ZipFile(deck, "r") as zf:
                s2_xml = zf.read("ppt/slides/slide2.xml").decode("utf-8")
            self.assertIn('b="1"', s2_xml)

            sub_hits = replace_text_across_slides(deck, "核心指标", "关键里程碑", slides=[2], match="substring")
            self.assertEqual(len(sub_hits), 1)
            s2_txt = {s["name"]: s["text"] for s in list_slide_shapes(deck, 2)}["SplitTitle"]
            self.assertIn("前缀：关键里程碑说明", s2_txt)

            sha_before_lock = hashlib.sha256(deck.read_bytes()).hexdigest()
            with self.assertRaises(ManualLockError):
                replace_text_across_slides(deck, "LOCKED_TOKEN", "HACKED")
            self.assertEqual(hashlib.sha256(deck.read_bytes()).hexdigest(), sha_before_lock)

    def test_replace_media_shared_inplace_and_isolated_clone(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            orig_png = _make_png(4, 4, (10, 20, 30))
            new_png = _make_png(4, 4, (50, 180, 90))
            new_jpg = _make_jpeg_bytes()
            new_png_path = root / "skin.png"
            new_jpg_path = root / "slide2_only.jpg"
            new_png_path.write_bytes(new_png)
            new_jpg_path.write_bytes(new_jpg)

            deck = _build_shared_bg_deck(root / "shared_bg.pptx", orig_png)
            inv = list_media(str(deck))
            self.assertEqual(len(inv), 1)
            self.assertEqual(inv[0]["bg_slides"], [1, 2, 3])

            res_in = replace_media(str(deck), str(new_png_path), media_part="ppt/media/image1.png")
            self.assertEqual(res_in["mode"], "in_place")
            self.assertEqual(res_in["affected_slides"], [1, 2, 3])
            with zipfile.ZipFile(deck, "r") as zf:
                self.assertEqual(zf.read("ppt/media/image1.png"), new_png)
                self.assertEqual(len([n for n in zf.namelist() if n.startswith("ppt/media/")]), 1)

            res_iso = replace_media(deck, new_jpg_path, slide_index=2, target="bg")
            self.assertEqual(res_iso["mode"], "isolated_clone")
            inv2 = {m["media_part"]: m for m in list_media(deck)}
            self.assertEqual(inv2["ppt/media/image1.png"]["bg_slides"], [1, 3])
            self.assertEqual(inv2[res_iso["media_part"]]["bg_slides"], [2])

    def test_missing_font_audit_and_paths_sandbox_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            deck = root / "fonts.pptx"
            prs = Presentation()
            s = prs.slides.add_slide(prs.slide_layouts[6])
            tb = s.shapes.add_textbox(Inches(1), Inches(1), Inches(4), Inches(1))
            r = tb.text_frame.paragraphs[0].add_run()
            r.text = "Font Audit"
            r.font.name = "NonExistentUltraDisplayFont999"
            prs.save(deck)

            rep = run_preflight(str(deck))
            self.assertTrue(rep.passed)
            missing_msgs = [i.message for i in rep.issues if i.code == "MISSING_FONT"]
            self.assertTrue(any("NonExistentUltraDisplayFont999" in m for m in missing_msgs), f"Got issues: {rep.issues}")

            override_dir = root / "explicit_override"
            self.assertEqual(default_local_app_data({"PPTWF_LOCAL_APP_DATA": str(override_dir)}), override_dir)
            fake_sandbox = root / "sandbox_local"
            fake_userprofile = root / "real_user"
            (fake_userprofile / "AppData" / "Local" / "ppt_workflow").mkdir(parents=True)
            resolved = default_local_app_data({"LOCALAPPDATA": str(fake_sandbox), "USERPROFILE": str(fake_userprofile)})
            self.assertEqual(resolved, fake_userprofile / "AppData" / "Local")

    def test_real_ocli_batch_rotation_isolation_and_guards(self) -> None:
        paths = resolve_from_env_mapping(REPO_ROOT, os.environ)
        if paths.officecli_bin is None or not paths.officecli_bin.is_file():
            self.fail(f"Real OfficeCLI binary missing for zero-mock gate: {paths.officecli_bin}")

        with tempfile.TemporaryDirectory() as td:
            ws_root = Path(td) / "workspaces"
            cfg = init_stream_workspace(ws_root, "template", "v32_ocli")
            prs = Presentation()
            for idx in (1, 2):
                sl = prs.slides.add_slide(prs.slide_layouts[6])
                sh = sl.shapes.add_textbox(Inches(1), Inches(1), Inches(3), Inches(1))
                sh.text_frame.text = f"Slide {idx} Box"
            prs.save(cfg.deck_pptx)
            sync_manifest_from_deck(cfg)

            with zipfile.ZipFile(cfg.deck_pptx, "r") as zf:
                before_s2 = zf.read("ppt/slides/slide2.xml")

            cmds_file = Path(td) / "rot.json"
            cmds_file.write_text(json.dumps([{"command": "set", "path": "/slide[1]/shape[1]", "props": {"rotation": "45"}}]), encoding="utf-8")
            rc, out = _run_cli(["ocli-batch", str(cfg.deck_pptx), str(cmds_file)])
            self.assertEqual(rc, 0, f"ocli-batch failed: {out}")
            with zipfile.ZipFile(cfg.deck_pptx, "r") as zf:
                self.assertEqual(zf.read("ppt/slides/slide2.xml"), before_s2, "Non-target slide 2 bytes mutated!")
                self.assertIn(b'rot="2700000"', zf.read("ppt/slides/slide1.xml"))
            m = load_manifest(cfg.manifest_path)
            self.assertEqual(m.slides[0].motion_owner, "officecli")
            self.assertEqual(m.slides[1].motion_owner, "ppt-master")

            engine = OfficeCliEngine(paths)
            with self.assertRaises(PolicyViolationError):
                engine.apply_raw_batch(cfg.deck_pptx, [{"command": "raw-set", "path": "/slide[1]"}])

            fake_lock = Path(td) / "sidecar.lock.json"
            fake_lock.write_text(json.dumps({"version": "v0.0.0", "platforms": {}}), encoding="utf-8")
            relaxed = OfficeCliEngine(paths.__class__(paths.repo_root, paths.workspaces_root, paths.officecli_bin, paths.ppt_master_dir, paths.ppt_effects_dir, fake_lock, paths.powerpointcli_bin))
            self.assertEqual(relaxed.apply_raw_batch(cfg.deck_pptx, [{"command": "query", "selector": "/slide[1]"}]).returncode, 0)

            plan_res = run_plan({
                "workspace": {"workspaces_root": str(ws_root), "stream": "template", "deck_id": "v32_ocli"},
                "steps": [
                    {"action": "replace_text", "find": "Slide 2 Box", "replace": "Slide 2 Updated"},
                    {"action": "stage3_batch", "commands": [{"command": "set", "path": "/slide[1]/shape[1]", "props": {"rotation": "90"}}]},
                ],
            }, repo_root=REPO_ROOT)
            self.assertTrue(plan_res["ok"])
            self.assertEqual(list_slide_shapes(cfg.deck_pptx, 2)[0]["text"], "Slide 2 Updated")

    def test_v321_graft_blocks_effect_transplant_while_text_edit_allowed(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            ws_root = Path(td) / "workspaces"
            cfg = init_stream_workspace(ws_root, "template", "v321_graft")
            src = Path(td) / "src.pptx"
            for p, txt in ((cfg.deck_pptx, "Effect Original"), (src, "Replacement Slide")):
                prs = Presentation()
                tb = prs.slides.add_slide(prs.slide_layouts[6]).shapes.add_textbox(Inches(1), Inches(1), Inches(4), Inches(1))
                tb.name, tb.text_frame.text = "HeroBox", txt
                prs.save(p)
            sync_manifest_from_deck(cfg, transplanted_indices=(1,))
            rc_blk, blk_out = _run_cli(["graft", "--workspaces-root", str(ws_root), "--stream", "template", "--deck-id", "v321_graft", "--source-pptx", str(src), "--source-slide", "1", "--target-slide", "1"])
            self.assertNotEqual(rc_blk, 0)
            self.assertEqual(blk_out.get("error"), "POLICY_VIOLATION")  # type: ignore[union-attr]
            # patch-text & replace-text still work on effect-transplant slide
            patch_slide_text_inplace(cfg.deck_pptx, 1, "HeroBox", "Effect Patched", manifest=load_manifest(cfg.manifest_path))
            sync_manifest_from_deck(cfg, pre_write_manifest=load_manifest(cfg.manifest_path))
            hits = replace_text_across_slides(cfg.deck_pptx, "Effect Patched", "Effect Replaced", manifest=load_manifest(cfg.manifest_path))
            self.assertEqual(len(hits), 1)
            # After unlock, whole-slide graft succeeds
            rc_u, _ = _run_cli(["unlock", "--workspaces-root", str(ws_root), "--stream", "template", "--deck-id", "v321_graft", "--slides", "1", "--owner", "ppt-master"])
            self.assertEqual(rc_u, 0)
            rc_ok, _ = _run_cli(["graft", "--workspaces-root", str(ws_root), "--stream", "template", "--deck-id", "v321_graft", "--source-pptx", str(src), "--source-slide", "1", "--target-slide", "1"])
            self.assertEqual(rc_ok, 0)

    def test_v321_preflight_audits_theme_font_scheme_latin_ea_cs(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            deck = Path(td) / "theme_fonts.pptx"
            prs = Presentation()
            prs.slides.add_slide(prs.slide_layouts[6]).shapes.add_textbox(Inches(1), Inches(1), Inches(3), Inches(1)).text_frame.text = "Theme"
            prs.save(deck)
            with zipfile.ZipFile(deck, "r") as zin:
                items = {n: zin.read(n) for n in zin.namelist()}
            items["ppt/theme/theme1.xml"] = (
                f'<a:theme xmlns:a="{_NS_A}" name="T"><a:themeElements><a:fontScheme name="S">'
                '<a:majorFont><a:latin typeface="MissingThemeLatin999"/><a:ea typeface="MissingThemeEA999"/><a:cs typeface="MissingThemeCS999"/></a:majorFont>'
                '<a:minorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont>'
                '</a:fontScheme></a:themeElements></a:theme>'
            ).encode("utf-8")
            with zipfile.ZipFile(deck, "w", compression=zipfile.ZIP_DEFLATED) as zout:
                for k, v in items.items():
                    zout.writestr(k, v)
            rep = run_preflight(deck)
            self.assertTrue(rep.passed)
            msgs = " ".join(i.message for i in rep.issues if i.code == "MISSING_FONT")
            for fn in ("MissingThemeLatin999", "MissingThemeEA999", "MissingThemeCS999"):
                self.assertIn(fn, msgs)


if __name__ == "__main__":
    unittest.main()
