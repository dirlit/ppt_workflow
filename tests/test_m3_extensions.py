"""Deterministic tests for M3: SmartArt CLI sidecar, multi-ref style clone, and Manim channel."""

from __future__ import annotations

import contextlib
import hashlib
import io
import json
import subprocess
import tempfile
import unittest
import zipfile
from pathlib import Path

from pptwf.cli import main as cli_main
from pptwf.engine_manim import ManimEngine
from pptwf.engine_pptmaster import blend_ref_styles, extract_ref_style, write_style_blend_json
from pptwf.engine_smartart import ALLOWED_SMARTART_ACTIONS, SmartArtEngine
from pptwf.errors import EngineMissingError, PolicyViolationError
from pptwf.models import EnginePaths
from pptwf.paths import resolve_engine_paths

REPO_ROOT = Path(__file__).resolve().parent.parent
_NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
_NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"


def _make_ref_pptx(
    path: Path,
    *,
    colors: dict[str, str],
    major_font: str,
    minor_font: str,
    cx: int = 12192000,
    cy: int = 6858000,
    layouts: tuple[str, ...] = ("Title Slide",),
) -> None:
    clr_nodes = "".join(
        f'<a:{slot}><a:srgbClr val="{hex_v.lstrip("#")}"/></a:{slot}>'
        for slot, hex_v in colors.items()
    )
    theme_xml = (
        f'<a:theme xmlns:a="{_NS_A}" name="T"><a:themeElements>'
        f'<a:clrScheme name="C">{clr_nodes}</a:clrScheme>'
        f'<a:fontScheme name="F">'
        f'<a:majorFont><a:latin typeface="{major_font}"/><a:ea typeface="{major_font}"/></a:majorFont>'
        f'<a:minorFont><a:latin typeface="{minor_font}"/><a:ea typeface="{minor_font}"/></a:minorFont>'
        f"</a:fontScheme></a:themeElements></a:theme>"
    )
    pres_xml = f'<p:presentation xmlns:p="{_NS_P}"><p:sldSz cx="{cx}" cy="{cy}"/></p:presentation>'
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("ppt/theme/theme1.xml", theme_xml)
        zf.writestr("ppt/presentation.xml", pres_xml)
        for idx, name in enumerate(layouts, start=1):
            zf.writestr(
                f"ppt/slideLayouts/slideLayout{idx}.xml",
                f'<p:sldLayout xmlns:p="{_NS_P}"><p:cSld name="{name}"/></p:sldLayout>',
            )


class TestM3Extensions(unittest.TestCase):
    def test_sidecar_lock_preserves_officecli_v10169_and_declares_optional_powerpointcli(self) -> None:
        lock = json.loads((REPO_ROOT / "sidecar.lock.json").read_text(encoding="utf-8"))
        self.assertEqual(lock["version"], "v1.0.169")
        self.assertEqual(lock["sha256"], "a6c0bf845b0e3328b3d60290624d30084cd76f1edaad2a19db722acddf820936")
        ppcli = lock["optionalSidecars"]["powerpointcli"]
        self.assertTrue(ppcli["cliOnly"])
        self.assertFalse(ppcli["registerMcpAllowed"])
        self.assertFalse(ppcli["required"])
        with tempfile.TemporaryDirectory() as tmp:
            paths = resolve_engine_paths(REPO_ROOT, local_app_data=Path(tmp))
            self.assertIsNotNone(paths.powerpointcli_bin)
            assert paths.powerpointcli_bin is not None
            self.assertTrue(str(paths.powerpointcli_bin).endswith("powerpointcli.exe"))

    def test_smartart_7_actions_allowlist_banned_mcp_and_sha256(self) -> None:
        self.assertEqual(len(ALLOWED_SMARTART_ACTIONS), 7)
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            missing_engine = SmartArtEngine(
                EnginePaths(repo_root=tmp_dir, workspaces_root=tmp_dir, powerpointcli_bin=tmp_dir / "missing.exe")
            )
            self.assertFalse(missing_engine.is_available())
            with self.assertRaises(EngineMissingError):
                missing_engine.list_layouts(tmp_dir / "d.pptx")

            fake_bin = tmp_dir / "powerpointcli.exe"
            fake_bin.write_bytes(b"FAKE_POWERPOINTCLI_BINARY")
            good_sha = hashlib.sha256(fake_bin.read_bytes()).hexdigest()
            lock_path = tmp_dir / "sidecar.lock.json"
            lock_path.write_text(
                json.dumps({"optionalSidecars": {"powerpointcli": {"sha256": good_sha}}}),
                encoding="utf-8",
            )
            recorded: list[tuple[str, ...]] = []

            def fake_runner(cmd: object, cwd: Path) -> subprocess.CompletedProcess[str]:
                recorded.append(tuple(cmd))  # type: ignore[arg-type]
                return subprocess.CompletedProcess(list(cmd), 0, stdout="ok", stderr="")  # type: ignore[arg-type]

            engine = SmartArtEngine(
                EnginePaths(repo_root=tmp_dir, workspaces_root=tmp_dir, powerpointcli_bin=fake_bin, sidecar_lock=lock_path),
                runner=fake_runner,
            )
            self.assertTrue(engine.is_available())
            deck = tmp_dir / "d.pptx"
            engine.list_layouts(deck)
            engine.add_smartart(deck, 1, "BasicProcess")
            engine.add_node(deck, 1, "SA1", "Step A")
            engine.remove_node(deck, 1, "SA1", 0)
            engine.set_text(deck, 1, "SA1", 0, "Step B")
            engine.change_layout(deck, 1, "SA1", "ChevronList")
            engine.list_nodes(deck, 1, "SA1")
            engine.add_node(deck, 1, "SA1", "Server")  # legitimate diagram label allowed under --text
            self.assertEqual(len(recorded), 8)

            for banned in ("mcp", "serve", "install"):
                with self.assertRaises(PolicyViolationError):
                    engine.run_action(banned, [])
            with self.assertRaises(PolicyViolationError):
                engine.run_action("add", [str(deck), "--mcp"])

            # Tampered binary fails SHA-256 verification
            fake_bin.write_bytes(b"TAMPERED")
            with self.assertRaises(EngineMissingError):
                engine.list_layouts(deck)

    def test_multi_ref_style_clone_primary_wins_gap_fill_and_conflicts(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ref1 = Path(tmp) / "ref_primary.pptx"
            ref2 = Path(tmp) / "ref_secondary.pptx"
            _make_ref_pptx(
                ref1,
                colors={"dk1": "#111111", "accent1": "#0055FF"},
                major_font="Microsoft YaHei",
                minor_font="",
                layouts=("Cover", "TwoCol"),
            )
            _make_ref_pptx(
                ref2,
                colors={"accent1": "#FF0000", "accent2": "#00AA88"},
                major_font="SimHei",
                minor_font="DengXian",
                cx=9144000,
                cy=6858000,
                layouts=("TwoCol", "SectionHeader"),
            )

            p1 = extract_ref_style(ref1)
            self.assertEqual(dict(p1.palette)["accent1"], "#0055FF")

            plan = blend_ref_styles([ref1, ref2])
            pal = dict(plan.palette)
            self.assertEqual(pal["accent1"], "#0055FF")
            self.assertEqual(pal["accent2"], "#00AA88")
            self.assertEqual(plan.major_font, "Microsoft YaHei")
            self.assertEqual(plan.minor_font, "DengXian")
            self.assertEqual(plan.layout_names, ("Cover", "TwoCol", "SectionHeader"))
            self.assertTrue(any("palette.accent1" in c for c in plan.conflicts))
            self.assertTrue(any("major_font" in c for c in plan.conflicts))
            self.assertTrue(any("slide_size_emu" in c for c in plan.conflicts))

            ref3 = Path(tmp) / "ref_tertiary.pptx"
            _make_ref_pptx(ref3, colors={"accent2": "#9900FF"}, major_font="Microsoft YaHei", minor_font="DengXian")
            plan3 = blend_ref_styles([ref1, ref2, ref3])
            self.assertTrue(any("palette.accent2: kept #00AA88 from ref_secondary.pptx" in c for c in plan3.conflicts))

            out_json = Path(tmp) / "style_blend.json"
            write_style_blend_json(plan, out_json)
            loaded = json.loads(out_json.read_text(encoding="utf-8"))
            self.assertEqual(loaded["palette"]["accent2"], "#00AA88")

    def test_manim_dual_path_live_di_and_silent_morph_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out_fb = Path(tmp) / "fallback"
            eng_fb = ManimEngine(which_fn=lambda _: None)
            res_fb = eng_fb.render_or_fallback("#0F172A", 3, out_fb)
            self.assertEqual(res_fb.mode, "native_morph_fallback")
            self.assertIsNone(res_fb.video_path)
            self.assertIn("OPTIONAL_BINARY_NOT_INSTALLED", res_fb.fallback_reason)
            anchors = [step["anchor"] for step in res_fb.morph_steps]
            self.assertEqual(anchors, ["!!wfm_01", "!!wfm_02", "!!wfm_03"])
            self.assertTrue((out_fb / "morph_fallback_plan.json").is_file())

            with self.assertRaises(PolicyViolationError):
                eng_fb.render_or_fallback("#0F172A", 2, out_fb, target_kind="chart")
            with self.assertRaises(PolicyViolationError):
                eng_fb.render_or_fallback("#0F172A", 2, out_fb, target_kind="omml")

            out_live = Path(tmp) / "live"
            seen_cmds: list[tuple[str, ...]] = []

            def fake_manim(cmd: object, cwd: Path) -> subprocess.CompletedProcess[str]:
                seen_cmds.append(tuple(cmd))  # type: ignore[arg-type]
                vid = out_live / "videos" / "theme_slice_scene" / "480p15" / "ThemeScene.mp4"
                vid.parent.mkdir(parents=True, exist_ok=True)
                vid.write_bytes(b"FAKE_MP4")
                return subprocess.CompletedProcess(list(cmd), 0, stdout="rendered", stderr="")  # type: ignore[arg-type]

            eng_live = ManimEngine(which_fn=lambda b: f"/usr/bin/{b}", runner=fake_manim)
            res_live = eng_live.render_or_fallback("#102030", 2, out_live)
            self.assertEqual(res_live.mode, "manim_video")
            self.assertIsNotNone(res_live.video_path)
            assert res_live.video_path is not None
            self.assertTrue(res_live.video_path.is_file())
            self.assertIn("-c", seen_cmds[0])
            self.assertNotIn("--background_color", seen_cmds[0])
            self.assertIn("background_color = #102030", (out_live / "manim.cfg").read_text(encoding="utf-8"))

    def test_cli_style_clone_and_manim_slice(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ref = Path(tmp) / "r1.pptx"
            out_json = Path(tmp) / "blend.json"
            _make_ref_pptx(ref, colors={"accent1": "#123456"}, major_font="Arial", minor_font="Arial")
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                self.assertEqual(cli_main(["style-clone", str(ref), "--out", str(out_json)]), 0)
                self.assertTrue(out_json.is_file())
                out_manim = Path(tmp) / "manim_cli"
                self.assertEqual(cli_main(["manim-slice", "--bg-hex", "#112233", "--steps", "2", "--out-dir", str(out_manim)]), 0)


if __name__ == "__main__":
    unittest.main()
