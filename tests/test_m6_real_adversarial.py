"""M6 zero-mock real-binary adversarial test suite (P1 + P6 + OPC + CLI E2E)."""

from __future__ import annotations

import contextlib
import io
import json
import os
import posixpath
import struct
import subprocess
import sys
import tempfile
import unittest
import zipfile
import zlib
from pathlib import Path

try:
    from lxml import etree as ET
except ImportError:
    import xml.etree.ElementTree as ET  # type: ignore[no-redef]

from pptwf.cli import main as cli_main
from pptwf.effect_transplant import transplant_effect_slide
from pptwf.engine_officecli import OfficeCliEngine
from pptwf.models import DeckManifest, EnginePaths, SlideEntry, TransplantSpec
from pptwf.ooxml_graft import (
    canonicalize_slide_xml,
    detect_manual_locks,
    fingerprint_pptx,
    graft_slides_raw_zip,
)
from pptwf.ooxml_guard import (
    restore_implicit_morph_renames,
    restore_non_target_slides,
    snapshot_non_target_slides,
    snapshot_slide_cnvpr_names,
    stamp_new_model3d_anchor,
)
from pptwf.paths import resolve_from_env_mapping
from pptwf.workspace import init_stream_workspace, save_manifest

REPO_ROOT = Path(__file__).resolve().parent.parent
_NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
_NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
_NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_NS_REL = "http://schemas.openxmlformats.org/package/2006/relationships"
_NS_CT = "http://schemas.openxmlformats.org/package/2006/content-types"


def _discover_real_assets() -> tuple[EnginePaths | None, Path | None, Path | None]:
    paths = resolve_from_env_mapping(REPO_ROOT, os.environ)
    if paths.officecli_bin is None or not paths.officecli_bin.is_file():
        return None, None, None
    effects_dir = paths.ppt_effects_dir
    if effects_dir is None or not effects_dir.is_dir():
        return paths, None, None
    base = effects_dir / "effects" if (effects_dir / "effects").is_dir() else effects_dir
    eff16 = base / "016_扫光动画" / "reference" / "效果16.pptx"
    eff7 = base / "007_环形开场" / "reference" / "效果7.pptx"
    return paths, (eff16 if eff16.is_file() else None), (eff7 if eff7.is_file() else None)


def _make_minimal_png() -> bytes:
    sig = b"\x89PNG\r\n\x1a\n"

    def _chunk(ctype: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + ctype + data + struct.pack(">I", zlib.crc32(ctype + data) & 0xFFFFFFFF)

    ihdr = _chunk(b"IHDR", struct.pack(">IIBBBBB", 2, 2, 8, 2, 0, 0, 0))
    raw = b"\x00\xff\x00\x00\x00\xff\x00" * 2
    idat = _chunk(b"IDAT", zlib.compress(raw))
    iend = _chunk(b"IEND", b"")
    return sig + ihdr + idat + iend


def _make_minimal_glb() -> bytes:
    # Minimal valid glTF 2.0 binary (.glb) with 1 triangle
    positions = struct.pack("<9f", 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0)
    while len(positions) % 4:
        positions += b"\x00"
    gltf = {
        "asset": {"version": "2.0"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0}],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0}}]}],
        "buffers": [{"byteLength": len(positions)}],
        "bufferViews": [{"buffer": 0, "byteOffset": 0, "byteLength": len(positions), "target": 34962}],
        "accessors": [
            {
                "bufferView": 0,
                "componentType": 5126,
                "count": 3,
                "type": "VEC3",
                "min": [0.0, 0.0, 0.0],
                "max": [1.0, 1.0, 0.0],
            }
        ],
    }
    json_bytes = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    while len(json_bytes) % 4:
        json_bytes += b" "
    total_len = 12 + 8 + len(json_bytes) + 8 + len(positions)
    header = struct.pack("<4sII", b"glTF", 2, total_len)
    c_json = struct.pack("<II", len(json_bytes), 0x4E4F534A) + json_bytes
    c_bin = struct.pack("<II", len(positions), 0x004E4942) + positions
    return header + c_json + c_bin


def _create_native_deck(dest: Path, slide_count: int = 4, *, orange_light: bool = False) -> None:
    from pptx import Presentation
    from pptx.dml.color import RGBColor
    from pptx.enum.shapes import MSO_SHAPE
    from pptx.util import Inches

    prs = Presentation()
    blank = prs.slide_layouts[6]
    for idx in range(1, slide_count + 1):
        sl = prs.slides.add_slide(blank)
        rect = sl.shapes.add_shape(MSO_SHAPE.RECTANGLE, Inches(1), Inches(1), Inches(2.5), Inches(1.2))
        rect.name = f"Rectangle {idx}"
        rect.text = f"Slide {idx} Box"
        oval = sl.shapes.add_shape(MSO_SHAPE.OVAL, Inches(4), Inches(1), Inches(1.5), Inches(1.5))
        oval.name = f"Oval {idx}"
        if orange_light:
            rect.fill.solid()
            rect.fill.fore_color.rgb = RGBColor(0xFF, 0x8C, 0x00)
    prs.save(str(dest))
    if orange_light:
        _patch_orange_light_theme(dest)


def _patch_orange_light_theme(pptx_path: Path) -> None:
    with zipfile.ZipFile(pptx_path, "r") as zin:
        theme = zin.read("ppt/theme/theme1.xml")
        theme = theme.replace(b'val="4472C4"', b'val="FF6B00"').replace(b'val="5B9BD5"', b'val="FF6B00"')
        entries = [(i, theme if i.filename == "ppt/theme/theme1.xml" else zin.read(i.filename)) for i in zin.infolist()]
    with zipfile.ZipFile(pptx_path, "w", compression=zipfile.ZIP_DEFLATED) as zout:
        for info, payload in entries:
            zout.writestr(info, payload)


def _count_bang_shapes(pptx_path: Path) -> dict[int, int]:
    counts: dict[int, int] = {}
    with zipfile.ZipFile(pptx_path, "r") as zf:
        for idx, fp in enumerate(fingerprint_pptx(pptx_path), start=1):
            root = ET.fromstring(zf.read(fp.slide_part))
            counts[idx] = sum(
                1 for c in root.iter(f"{{{_NS_P}}}cNvPr") if c.attrib.get("name", "").startswith("!!")
            )
    return counts


def _verify_opc_zero_dangling(pptx_path: Path) -> list[str]:
    issues: list[str] = []
    with zipfile.ZipFile(pptx_path, "r") as zf:
        names = set(zf.namelist())
        for rel_part in [n for n in names if n.endswith(".rels")]:
            base = rel_part.replace("_rels/", "").rsplit(".rels", 1)[0]
            base_dir = posixpath.dirname(base)
            root = ET.fromstring(zf.read(rel_part))
            for rel in root.findall(f"{{{_NS_REL}}}Relationship"):
                if rel.attrib.get("TargetMode") == "External":
                    continue
                target = rel.attrib.get("Target", "")
                resolved = target.lstrip("/") if target.startswith("/") else posixpath.normpath(posixpath.join(base_dir, target))
                if resolved not in names:
                    issues.append(f"Dangling rel {rel_part} -> {resolved}")
        ct_root = ET.fromstring(zf.read("[Content_Types].xml"))
        for ov in ct_root.findall(f"{{{_NS_CT}}}Override"):
            part = ov.attrib.get("PartName", "").lstrip("/")
            if part not in names:
                issues.append(f"Dangling Content_Types Override -> {part}")
    return issues


class TestM6ClarkAndGuardOffline(unittest.TestCase):
    """Deterministic tests for Defense Layer 1 (Clark semantic tree) & Layer 2 (guard)."""

    def test_clark_semantic_hash_ignores_xmlns_hoisting_prefix_rename_and_mc_ignorable(self) -> None:
        xml_a = (
            f'<?xml version="1.0" encoding="utf-8" standalone="yes"?>'
            f'<p:sld xmlns:p="{_NS_P}" xmlns:a="{_NS_A}">'
            f'<p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="T">'
            f'<a:extLst><a:ext uri="{{FF2B5EF4-FFF2-40B4-BE49-F238E27FC236}}">'
            f'<a16:creationId xmlns:a16="http://schemas.microsoft.com/office/drawing/2014/main" id="{{1111}}"/>'
            f'</a:ext></a:extLst></p:cNvPr><p:cNvSpPr/><p:nvPr/></p:nvSpPr>'
            f'<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t xml:space="preserve">  Hello </a:t></a:r></a:p></p:txBody>'
            f'</p:sp></p:spTree></p:cSld></p:sld>'
        ).encode("utf-8")
        xml_b = (
            f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
            f'<ns0:sld xmlns:ns0="{_NS_P}" xmlns:ns1="{_NS_A}" '
            f'xmlns:a16="http://schemas.microsoft.com/office/drawing/2014/main" '
            f'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="a16">\n'
            f'  <ns0:cSld><ns0:spTree><ns0:sp><ns0:nvSpPr><ns0:cNvPr name="T" id="2">\n'
            f'    <ns1:extLst><ns1:ext uri="{{FF2B5EF4-FFF2-40B4-BE49-F238E27FC236}}">'
            f'<a16:creationId id="{{1111}}"></a16:creationId></ns1:ext></ns1:extLst></ns0:cNvPr>'
            f'<ns0:cNvSpPr></ns0:cNvSpPr><ns0:nvPr></ns0:nvPr></ns0:nvSpPr>\n'
            f'    <ns0:txBody><ns1:bodyPr/><ns1:lstStyle/><ns1:p><ns1:r><ns1:t xml:space="preserve">  Hello </ns1:t></ns1:r></ns1:p></ns0:txBody>\n'
            f'  </ns0:sp></ns0:spTree></ns0:cSld>\n</ns0:sld>\n'
        ).encode("utf-8")
        self.assertEqual(canonicalize_slide_xml(xml_a), canonicalize_slide_xml(xml_b))
        self.assertNotEqual(canonicalize_slide_xml(xml_a), canonicalize_slide_xml(xml_b.replace(b"  Hello ", b" Hello ")))


class TestM6RealBinaryAdversarial(unittest.TestCase):
    """Zero-mock real-binary adversarial suite (auto-runs whenever OfficeCLI + ppt-effects exist)."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.paths, cls.eff16, cls.eff7 = _discover_real_assets()
        cls.ocli = OfficeCliEngine(cls.paths, verify_sha256=True) if (cls.paths and cls.paths.officecli_bin) else None

    def _require_real_officecli(self) -> tuple[EnginePaths, OfficeCliEngine]:
        if self.paths is None or self.paths.officecli_bin is None or self.ocli is None:
            self.skipTest("Real OfficeCLI binary not installed; run `pptwf setup --with-effects` first")
        return self.paths, self.ocli

    def _require_real_effects(self) -> tuple[Path, Path]:
        if self.eff16 is None or self.eff7 is None:
            self.skipTest("Real ppt-effects not installed; run `pptwf setup --with-effects` first")
        return self.eff16, self.eff7

    def test_case1_4slide_mixed_real_deck_p1_and_p6_zero_pollution(self) -> None:
        _, ocli = self._require_real_officecli()
        eff16, eff7 = self._require_real_effects()
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            deck = Path(tmp) / "mixed4.pptx"
            _create_native_deck(deck, 2)
            transplant_effect_slide(deck, TransplantSpec(eff16, 1, 2, "isolated_layout"))
            transplant_effect_slide(deck, TransplantSpec(eff7, 1, 4, "isolated_layout"))

            fps_before = fingerprint_pptx(deck)
            manifest = DeckManifest(
                "3.0",
                "m6",
                "mixed4",
                tuple(
                    SlideEntry(fp.slide_index, fp.slide_part, "effect-transplant" if fp.slide_index in (2, 4) else "ppt-master", fp.xml_sha256, fp.timing_sha256)
                    for fp in fps_before
                ),
            )
            bang_before = _count_bang_shapes(deck)
            ocli.set_transition(deck, 1, "fade", manifest=manifest)
            with zipfile.ZipFile(deck, "r") as zf:
                s2_pre = zf.read(fps_before[1].slide_part)
                s4_pre = zf.read(fps_before[3].slide_part)
            ocli.set_transition(deck, 3, "morph", manifest=manifest)
            with zipfile.ZipFile(deck, "r") as zf:
                self.assertEqual(zf.read(fps_before[1].slide_part), s2_pre)
                self.assertEqual(zf.read(fps_before[3].slide_part), s4_pre)
            ocli.add_slide_zoom(deck, 1, 4)

            bang_after = _count_bang_shapes(deck)
            self.assertEqual({k: bang_after[k] - bang_before[k] for k in bang_before}, {1: 0, 2: 0, 3: 0, 4: 0})
            checked = detect_manual_locks(deck, manifest)
            self.assertEqual(checked.slides[1].motion_owner, "effect-transplant")
            self.assertEqual(checked.slides[3].motion_owner, "effect-transplant")
            self.assertEqual(ocli.validate(deck).returncode, 0)

    def test_case2_raw_external_officecli_xmlns_hoist_zero_false_lock(self) -> None:
        paths, ocli = self._require_real_officecli()
        eff16, _ = self._require_real_effects()
        assert paths.officecli_bin is not None
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            deck = Path(tmp) / "raw_hoist.pptx"
            _create_native_deck(deck, 1)
            transplant_effect_slide(deck, TransplantSpec(eff16, 1, 2, "isolated_layout"))
            fps = fingerprint_pptx(deck)
            manifest = DeckManifest(
                "3.0",
                "m6",
                "hoist",
                tuple(SlideEntry(fp.slide_index, fp.slide_part, "effect-transplant" if fp.slide_index == 2 else "ppt-master", fp.xml_sha256, fp.timing_sha256) for fp in fps),
            )
            with zipfile.ZipFile(deck, "r") as zf:
                s2_before = zf.read(fps[1].slide_part)

            env = {**os.environ, "OFFICECLI_SKIP_UPDATE": "1", "OFFICECLI_NO_AUTO_RESIDENT": "1", "DOTNET_SYSTEM_GLOBALIZATION_INVARIANT": "1"}
            proc = subprocess.run([str(paths.officecli_bin), "set", str(deck), "/slide[1]", "--prop", "transition=fade"], capture_output=True, text=True, env=env, check=False)
            self.assertEqual(proc.returncode, 0, proc.stderr or proc.stdout)
            subprocess.run([str(paths.officecli_bin), "close", str(deck)], capture_output=True, text=True, env=env, check=False)

            with zipfile.ZipFile(deck, "r") as zf:
                s2_after = zf.read(fps[1].slide_part)
            self.assertNotEqual(s2_before, s2_after)
            checked = detect_manual_locks(deck, manifest)
            self.assertEqual(checked.slides[1].motion_owner, "effect-transplant")

            root = ET.fromstring(s2_after)
            first_t = next(root.iter(f"{{{_NS_A}}}t"))
            first_t.text = (first_t.text or "") + "X"
            graft_slides_raw_zip(deck, {2: ET.tostring(root, encoding="utf-8", xml_declaration=True)})
            self.assertEqual(detect_manual_locks(deck, manifest).slides[1].motion_owner, "manual-locked")
            self.assertEqual(ocli.validate(deck).returncode, 0)

    def test_case3_real_glb_3d_preserves_existing_png_and_no_double_prefix(self) -> None:
        _, ocli = self._require_real_officecli()
        from pptx import Presentation
        from pptx.util import Inches
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            deck = Path(tmp) / "glb3d.pptx"
            png = Path(tmp) / "sample.png"
            glb = Path(tmp) / "tri.glb"
            png.write_bytes(_make_minimal_png())
            glb.write_bytes(_make_minimal_glb())

            prs = Presentation()
            sl = prs.slides.add_slide(prs.slide_layouts[6])
            pic = sl.shapes.add_picture(str(png), Inches(1), Inches(1), width=Inches(2))
            pic.name = "OrdinaryPhoto"
            prs.save(str(deck))

            before = snapshot_slide_cnvpr_names(deck, 1)
            ocli.add_glb_3d(deck, 1, glb, "hero_car")
            after1 = snapshot_slide_cnvpr_names(deck, 1)
            for cid, name in before.items():
                self.assertEqual(after1[cid], name)
            new_ids1 = set(after1) - set(before)
            self.assertTrue(new_ids1)
            for cid in new_ids1:
                self.assertEqual(after1[cid], "!!wf3d_hero_car")

            ocli.add_glb_3d(deck, 1, glb, "!!wf3d_double")
            after2 = snapshot_slide_cnvpr_names(deck, 1)
            new_ids2 = set(after2) - set(after1)
            self.assertTrue(new_ids2)
            for cid in new_ids2:
                self.assertEqual(after2[cid], "!!wf3d_double")
            self.assertEqual(ocli.validate(deck).returncode, 0)

    def test_case4_cross_theme_dark_into_light_opc_validation(self) -> None:
        _, ocli = self._require_real_officecli()
        eff16, eff7 = self._require_real_effects()
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            deck = Path(tmp) / "light_theme.pptx"
            _create_native_deck(deck, 2, orange_light=True)
            with zipfile.ZipFile(deck, "r") as zf:
                theme1_orig = zf.read("ppt/theme/theme1.xml")
            transplant_effect_slide(deck, TransplantSpec(eff16, 1, 2, "isolated_layout"))
            transplant_effect_slide(deck, TransplantSpec(eff7, 1, 4, "isolated_layout"))
            with zipfile.ZipFile(deck, "r") as zf:
                names = set(zf.namelist())
                self.assertEqual(zf.read("ppt/theme/theme1.xml"), theme1_orig)
                self.assertTrue({"ppt/theme/theme1.xml", "ppt/theme/theme2.xml", "ppt/theme/theme3.xml"}.issubset(names))
                self.assertTrue({"ppt/slideMasters/slideMaster1.xml", "ppt/slideMasters/slideMaster2.xml", "ppt/slideMasters/slideMaster3.xml"}.issubset(names))
            self.assertEqual(_verify_opc_zero_dangling(deck), [])
            self.assertEqual(ocli.validate(deck).returncode, 0)

    def test_case5_relative_paths_and_full_cli_e2e(self) -> None:
        paths, _ = self._require_real_officecli()
        assert paths.officecli_bin is not None
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            work = Path(tmp) / "nested" / "cwd"
            sub = work / "sub"
            sub.mkdir(parents=True)
            deck = sub / "deck.pptx"
            _create_native_deck(deck, 2)
            ws_root = work / "workspaces"
            cfg = init_stream_workspace(ws_root, "research", "rel")
            cfg.deck_pptx.write_bytes(deck.read_bytes())
            fps = fingerprint_pptx(cfg.deck_pptx)
            save_manifest(
                cfg.manifest_path,
                DeckManifest("3.0", "research", "rel", tuple(SlideEntry(fp.slide_index, fp.slide_part, "manual-locked", fp.xml_sha256, fp.timing_sha256) for fp in fps)),
            )
            orig_cwd = Path.cwd()
            os.chdir(work)
            try:
                for argv, expected_rc in (
                    (["setup", "--check-only"], 0),
                    (["ingest", "sub/deck.pptx"], 0),
                    (["preflight", "sub/deck.pptx", "--with-officecli"], 0),
                    (["distill", "sub/deck.pptx", "--slides", "1", "--name", "m6-recipe", "--out-dir", "out/distill"], 0),
                    (["unlock", "--workspaces-root", "workspaces", "--stream", "research", "--deck-id", "rel", "--slides", "1"], 0),
                    (["qa", "sub/deck.pptx", "--qa-dir", "out/qa", "--live"], 2),
                    (["build", "--workspaces-root", "workspaces", "--stream", "research", "--deck-id", "rel", "--hero-slides", "1"], 2),
                ):
                    if argv[0] in ("qa", "build") and sys.platform == "win32":
                        continue
                    buf = io.StringIO()
                    with contextlib.redirect_stdout(buf):
                        rc = cli_main(argv)
                    self.assertEqual(rc, expected_rc, f"{argv} returned {rc}: {buf.getvalue()}")
            finally:
                os.chdir(orig_cwd)

    def test_case6_freeform_adversarial_edge_cases(self) -> None:
        _, ocli = self._require_real_officecli()
        eff16, _ = self._require_real_effects()
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            # 6a: Explicit !!hero + ordinary Rectangle under morph preserves !!hero and does not pollute Rectangle or Slide 1
            deck = Path(tmp) / "edge.pptx"
            _create_native_deck(deck, 4)
            with zipfile.ZipFile(deck, "r") as zf:
                s1_pre = zf.read("ppt/slides/slide1.xml")
                root2 = ET.fromstring(zf.read("ppt/slides/slide2.xml"))
            for cnv in root2.iter(f"{{{_NS_P}}}cNvPr"):
                if cnv.attrib.get("name") == "Rectangle 2":
                    cnv.attrib["name"] = "!!hero"
            graft_slides_raw_zip(deck, {2: ET.tostring(root2, encoding="utf-8", xml_declaration=True)})
            ocli.set_transition(deck, 2, "morph")
            names2 = set(snapshot_slide_cnvpr_names(deck, 2).values())
            self.assertIn("!!hero", names2)
            self.assertIn("Oval 2", names2)
            self.assertNotIn("!!Oval 2", names2)
            with zipfile.ZipFile(deck, "r") as zf:
                self.assertEqual(zf.read("ppt/slides/slide1.xml"), s1_pre)

            # 6b: Double transplant of same real effect (效果16) into Slides 2 & 4
            transplant_effect_slide(deck, TransplantSpec(eff16, 1, 2, "isolated_layout"))
            transplant_effect_slide(deck, TransplantSpec(eff16, 1, 4, "isolated_layout"))
            self.assertEqual(_verify_opc_zero_dangling(deck), [])
            self.assertEqual(ocli.validate(deck).returncode, 0)


if __name__ == "__main__":
    unittest.main()
