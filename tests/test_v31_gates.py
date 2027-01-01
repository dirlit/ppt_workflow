"""v3.1 (M7) deterministic speed, Zero-Grep AX, and 8-historical-bug hard gates (zero-mock)."""

from __future__ import annotations

import contextlib
import io
import json
import os
import posixpath
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import unittest
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

import pptwf
from pptwf.cli import main as cli_main
from pptwf.effect_transplant import transplant_effect_slide
from pptwf.engine_officecli import OfficeCliEngine
from pptwf.errors import ManualLockError, PolicyViolationError
from pptwf.models import TransplantSpec
from pptwf.ooxml_graft import canonicalize_slide_xml, graft_slides_raw_zip
from pptwf.ooxml_guard import snapshot_slide_cnvpr_names
from pptwf.paths import load_sidecar_lock, resolve_effect_dir, resolve_from_env_mapping
from pptwf.pipeline import sync_manifest_from_deck
from pptwf.plan_runner import resolve_effect_reference_pptx, run_plan
from pptwf.transitions import set_slide_transition
from pptwf.workspace import init_stream_workspace, load_manifest

REPO_ROOT = Path(__file__).resolve().parent.parent
_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
_CT_NS = "http://schemas.openxmlformats.org/package/2006/content-types"
_P_NS = "http://schemas.openxmlformats.org/presentationml/2006/main"
_A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"


def _discover_real_assets() -> tuple[object, Path, Path]:
    paths = resolve_from_env_mapping(REPO_ROOT, os.environ)
    ef16 = resolve_effect_reference_pptx(paths.ppt_effects_dir, "016_sweep_glow")
    ef07 = resolve_effect_reference_pptx(paths.ppt_effects_dir, "007_ring_blades")
    return paths, ef16, ef07


def _build_4slide_real_deck(ef16: Path, ef07: Path, out: Path) -> Path:
    shutil.copy2(ef16, out)
    for src in (ef07, ef16, ef07):
        transplant_effect_slide(out, TransplantSpec(src, 1, None, "isolated_layout"))
    return out


def _text_shape_names(pptx_path: Path, slide_index: int) -> list[str]:
    with zipfile.ZipFile(pptx_path, "r") as zf:
        root = ET.fromstring(zf.read(f"ppt/slides/slide{slide_index}.xml"))
    names: list[str] = []
    for sp in root.findall(f".//{{{_P_NS}}}sp"):
        if sp.find(f".//{{{_A_NS}}}t") is None:
            continue
        cnv = sp.find(f".//{{{_P_NS}}}cNvPr")
        if cnv is not None and cnv.get("name"):
            name = str(cnv.get("name"))
            if name not in names:
                names.append(name)
    return names


def _first_text_shape_name(pptx_path: Path, slide_index: int) -> str:
    names = _text_shape_names(pptx_path, slide_index)
    if not names:
        raise AssertionError(f"No text shape found on slide {slide_index} of {pptx_path}")
    return names[0]


def _minimal_valid_glb(out_path: Path) -> Path:
    gltf = json.dumps(
        {"asset": {"version": "2.0"}, "scene": 0, "scenes": [{"nodes": []}], "nodes": []},
        separators=(",", ":"),
    ).encode("utf-8")
    pad = (-len(gltf)) % 4
    gltf_padded = gltf + (b" " * pad)
    total_len = 12 + 8 + len(gltf_padded)
    header = struct.pack("<III", 0x46546C67, 2, total_len)
    chunk = struct.pack("<II", len(gltf_padded), 0x4E4F534A) + gltf_padded
    out_path.write_bytes(header + chunk)
    return out_path


def _assert_zero_dangling_rels_and_valid_ct(pptx_path: Path) -> None:
    with zipfile.ZipFile(pptx_path, "r") as zf:
        names = set(zf.namelist())
        ct_root = ET.fromstring(zf.read("[Content_Types].xml"))
        for ov in ct_root.findall(f"{{{_CT_NS}}}Override"):
            part = ov.attrib.get("PartName", "").lstrip("/")
            if part not in names:
                raise AssertionError(f"Dangling [Content_Types].xml Override: {part}")
        for rel_name in [n for n in names if n.endswith(".rels")]:
            rel_dir = posixpath.dirname(posixpath.dirname(rel_name)) if "/_rels/" in rel_name else ""
            rel_root = ET.fromstring(zf.read(rel_name))
            for rel in rel_root.findall(f"{{{_REL_NS}}}Relationship"):
                if rel.attrib.get("TargetMode") == "External":
                    continue
                target = rel.attrib.get("Target", "")
                if not target or target.startswith("#"):
                    continue
                resolved = posixpath.normpath(posixpath.join(rel_dir, target)).lstrip("/")
                if resolved not in names:
                    raise AssertionError(f"Dangling relationship {rel_name} -> {target} ({resolved})")


class TestV31Gates(unittest.TestCase):
    """Hard speed, Zero-Grep AX, and 8-historical-bug gates on real assets."""

    def test_speed_cli_help_under_500ms(self) -> None:
        t0 = time.perf_counter()
        proc = subprocess.run(
            [sys.executable, "-m", "pptwf", "--help"],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            check=False,
        )
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("schema", proc.stdout)
        self.assertIn("run", proc.stdout)
        self.assertLess(elapsed_ms, 500.0, f"pptwf --help took {elapsed_ms:.1f}ms (budget <500ms)")

    def test_ax_schema_compact_and_complete(self) -> None:
        t0 = time.perf_counter()
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = cli_main(["schema"])
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        self.assertEqual(rc, 0)
        raw = buf.getvalue()
        self.assertLess(len(raw), 4500, f"schema output too large: {len(raw)} chars")
        self.assertLess(elapsed_ms, 150.0, f"in-process schema took {elapsed_ms:.1f}ms")
        data = json.loads(raw)
        self.assertEqual(data["version"], "3.1.0")
        commands = data["commands"]
        self.assertGreaterEqual(len(commands), 15)
        for req in ("schema", "run", "transplant", "patch-text", "transition", "preflight", "build", "setup"):
            self.assertIn(req, commands)
        actions = {s["action"] for s in data["plan_schema"]["steps"]}
        for req_act in ("svg_build", "transplant", "patch_text", "transition", "stage3_batch", "preflight", "qa", "reload"):
            self.assertIn(req_act, actions)

    def test_ax_package_facade_and_version(self) -> None:
        self.assertEqual(pptwf.__version__, "3.1.0")
        self.assertGreaterEqual(len(pptwf.__all__), 10)
        for name in pptwf.__all__:
            obj = getattr(pptwf, name)
            self.assertIsNotNone(obj, f"Export {name} resolved to None")
            if name != "__version__":
                self.assertTrue(callable(obj), f"Export {name} is not callable")

    def test_speed_real_set_transition_morph_under_150ms(self) -> None:
        paths, ef16, ef07 = _discover_real_assets()
        ocli = OfficeCliEngine(paths)
        with tempfile.TemporaryDirectory() as td:
            deck = _build_4slide_real_deck(ef16, ef07, Path(td) / "ef16_4s.pptx")
            with zipfile.ZipFile(deck, "r") as zf:
                before_s1 = zf.read("ppt/slides/slide1.xml")
            t0 = time.perf_counter()
            res = ocli.set_transition(deck, 3, "morph")
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            self.assertEqual(res.returncode, 0)
            self.assertLess(elapsed_ms, 150.0, f"set_transition(morph) took {elapsed_ms:.1f}ms (budget <150ms)")
            with zipfile.ZipFile(deck, "r") as zf:
                self.assertEqual(zf.read("ppt/slides/slide1.xml"), before_s1)
                self.assertIn(b"morph", zf.read("ppt/slides/slide3.xml"))
            val = ocli.validate(deck)
            self.assertEqual(val.returncode, 0, val.stdout + val.stderr)

    def test_speed_plan_runner_multistep_under_600ms(self) -> None:
        paths, ef16, _ = _discover_real_assets()
        ocli = OfficeCliEngine(paths)
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            deck = root / "deck.pptx"
            shutil.copy2(ef16, deck)
            shape_name = _first_text_shape_name(deck, 1)
            plan_path = root / "plan.json"
            plan_path.write_text(
                json.dumps(
                    {
                        "deck_pptx": str(deck),
                        "steps": [
                            {"action": "transplant", "effect_id": "016_sweep_glow", "source_slide": 1, "layout_mode": "isolated_layout"},
                            {"action": "patch_text", "slide": 1, "shape": shape_name, "text": "v3.1 Zero-Grep Plan"},
                            {"action": "transition", "slide": 2, "transition": "morph"},
                            {"action": "preflight", "with_officecli": False},
                        ],
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            t0 = time.perf_counter()
            receipt = run_plan(plan_path, repo_root=REPO_ROOT)
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            self.assertTrue(receipt["ok"])
            self.assertEqual(len(receipt["steps"]), 4)
            self.assertTrue(Path(receipt["snapshot_path"]).is_file())
            self.assertLess(elapsed_ms, 600.0, f"4-step plan took {elapsed_ms:.1f}ms (budget <600ms)")
            self.assertEqual(ocli.validate(deck).returncode, 0)

    def test_hist1_sidecar_lock_6_platforms_and_linux_no_icu(self) -> None:
        lock = load_sidecar_lock(REPO_ROOT / "sidecar.lock.json")
        platforms = lock.get("platforms")
        self.assertIsInstance(platforms, dict)
        for key in ("win-x64", "win-arm64", "linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"):
            self.assertIn(key, platforms)
            sha = str(platforms[key].get("sha256", ""))
            self.assertEqual(len(sha), 64, f"Invalid SHA-256 for {key}")
        paths, ef16, _ = _discover_real_assets()
        val = OfficeCliEngine(paths).validate(ef16)
        self.assertEqual(val.returncode, 0)

    def test_hist2_and_hist4_cross_theme_zero_dangling_rels_isolated_master(self) -> None:
        paths, ef16, ef07 = _discover_real_assets()
        with tempfile.TemporaryDirectory() as td:
            deck = Path(td) / "merged.pptx"
            shutil.copy2(ef16, deck)
            with zipfile.ZipFile(deck, "r") as zf:
                masters_before = {n for n in zf.namelist() if n.startswith("ppt/slideMasters/slideMaster") and n.endswith(".xml")}
                s1_rels_before = zf.read("ppt/slides/_rels/slide1.xml.rels")
            _, inserted = transplant_effect_slide(deck, TransplantSpec(ef07, 1, None, "isolated_layout"))
            self.assertGreaterEqual(inserted, 2)
            _assert_zero_dangling_rels_and_valid_ct(deck)
            with zipfile.ZipFile(deck, "r") as zf:
                masters_after = {n for n in zf.namelist() if n.startswith("ppt/slideMasters/slideMaster") and n.endswith(".xml")}
                self.assertEqual(zf.read("ppt/slides/_rels/slide1.xml.rels"), s1_rels_before)
            self.assertGreater(len(masters_after), len(masters_before), "isolated_layout must clone a new slideMaster")
            self.assertEqual(OfficeCliEngine(paths).validate(deck).returncode, 0)

    def test_hist3_relative_path_sub_deck_pptx(self) -> None:
        paths, ef16, ef07 = _discover_real_assets()
        ocli = OfficeCliEngine(paths)
        orig_cwd = Path.cwd()
        with tempfile.TemporaryDirectory() as td:
            sub = Path(td) / "sub"
            sub.mkdir(parents=True, exist_ok=True)
            shutil.copy2(ef16, sub / "deck.pptx")
            try:
                os.chdir(td)
                rel_deck = Path("sub/deck.pptx")
                transplant_effect_slide(rel_deck, TransplantSpec(ef07, 1, None, "isolated_layout"))
                set_slide_transition(rel_deck, 2, "fade")
                self.assertEqual(ocli.validate(rel_deck).returncode, 0)
            finally:
                os.chdir(orig_cwd)

    def test_hist5_clark_semantic_hash_anti_xmlns_hoist(self) -> None:
        _, ef16, _ = _discover_real_assets()
        with zipfile.ZipFile(ef16, "r") as zf:
            raw_xml = zf.read("ppt/slides/slide1.xml")
        h_orig = canonicalize_slide_xml(raw_xml)
        hoisted = raw_xml.replace(
            b"<p:sld ",
            b'<p:sld xmlns:a16="http://schemas.microsoft.com/office/drawing/2014/main" ',
            1,
        )
        self.assertEqual(canonicalize_slide_xml(hoisted), h_orig, "Hoisted unused xmlns must not trigger manual-lock")
        mutated = raw_xml.replace(b"</a:t>", b"X</a:t>", 1)
        self.assertNotEqual(canonicalize_slide_xml(mutated), h_orig, "1-char text edit must change semantic hash")

    def test_hist6_resolve_effect_dir_all_6_aliases(self) -> None:
        paths, _, _ = _discover_real_assets()
        aliases = (
            "016_sweep_glow",
            "008_vector_grid",
            "021_wordcloud",
            "007_ring_blades",
            "018_camera_whip",
            "020_photo_relay",
        )
        for alias in aliases:
            found = resolve_effect_dir(paths.ppt_effects_dir, alias)
            self.assertTrue(found.is_dir(), f"Alias {alias} did not resolve to an existing directory")

    def test_hist7_glb_3d_zero_extra_close_and_preserves_png(self) -> None:
        paths, _, ef07 = _discover_real_assets()
        calls: list[tuple[str, ...]] = []

        def spy_runner(cmd: object, cwd: Path) -> subprocess.CompletedProcess[str]:
            calls.append(tuple(cmd))  # type: ignore[arg-type]
            env = {
                **os.environ,
                "OFFICECLI_SKIP_UPDATE": "1",
                "OFFICECLI_NO_AUTO_RESIDENT": "1",
                "DOTNET_SYSTEM_GLOBALIZATION_INVARIANT": "1",
            }
            return subprocess.run(list(cmd), cwd=str(cwd), capture_output=True, text=True, env=env, check=False)  # type: ignore[arg-type]

        ocli = OfficeCliEngine(paths, runner=spy_runner)
        with tempfile.TemporaryDirectory() as td:
            deck = Path(td) / "ef07.pptx"
            shutil.copy2(ef07, deck)
            glb = _minimal_valid_glb(Path(td) / "cube.glb")
            before_names = snapshot_slide_cnvpr_names(deck, 1)
            res = ocli.add_glb_3d(deck, 1, glb, "hero_cube")
            self.assertEqual(res.returncode, 0)
            self.assertEqual(len(calls), 1, f"add_glb_3d must invoke officecli once (0 extra close), got {calls}")
            self.assertEqual(calls[0][1], "add")
            after_names = snapshot_slide_cnvpr_names(deck, 1)
            for sid, orig_name in before_names.items():
                self.assertEqual(after_names.get(sid), orig_name, f"Existing shape {sid} ({orig_name}) was polluted!")
            new_names = [name for sid, name in after_names.items() if sid not in before_names]
            self.assertTrue(any(n == "!!wf3d_hero_cube" for n in new_names), f"Missing !!wf3d_hero_cube in {new_names}")

    def test_hist8_setup_check_only_and_non_win_live_exit_2(self) -> None:
        _, ef16, _ = _discover_real_assets()
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = cli_main(["setup", "--check-only"])
        self.assertEqual(rc, 0)
        payload = json.loads(buf.getvalue())
        self.assertIn("officecli", payload)
        if sys.platform != "win32":
            with tempfile.TemporaryDirectory() as td:
                root = Path(td)
                qa_buf = io.StringIO()
                with contextlib.redirect_stdout(qa_buf):
                    rc_qa = cli_main(["qa", str(ef16), "--qa-dir", str(root / "qa"), "--live"])
                self.assertEqual(rc_qa, 2, f"Non-Windows qa --live must exit 2, got {rc_qa}")
                dis_buf = io.StringIO()
                with contextlib.redirect_stdout(dis_buf):
                    rc_dis = cli_main(["distill", str(ef16), "--slides", "1", "--name", "smoke", "--out-dir", str(root / "rec"), "--smoke-live"])
                self.assertEqual(rc_dis, 2, f"Non-Windows distill --smoke-live must exit 2, got {rc_dis}")

    def test_v31_workspace_multistep_no_self_lock_and_human_lock_enforced(self) -> None:
        paths, ef16, _ = _discover_real_assets()
        ocli = OfficeCliEngine(paths)
        with tempfile.TemporaryDirectory() as td:
            ws_root = Path(td) / "workspaces"
            cfg = init_stream_workspace(ws_root, "research", "m7_no_self_lock")
            shutil.copy2(ef16, cfg.deck_pptx)
            sync_manifest_from_deck(cfg)
            boxes = _text_shape_names(cfg.deck_pptx, 1)
            self.assertGreaterEqual(len(boxes), 2, f"Need >=2 text boxes on slide 1, got {boxes}")
            box_a, box_b = boxes[0], boxes[1]

            plan_path = Path(td) / "plan_ws.json"
            plan_path.write_text(
                json.dumps(
                    {
                        "workspace": {"workspaces_root": str(ws_root), "stream": "research", "deck_id": "m7_no_self_lock"},
                        "steps": [
                            {"action": "patch_text", "slide": 1, "shape": box_a, "text": "AI Edit A"},
                            {"action": "patch_text", "slide": 1, "shape": box_b, "text": "AI Edit B"},
                            {"action": "transition", "slide": 1, "transition": "morph"},
                            {"action": "transplant", "effect_id": "016_sweep_glow", "source_slide": 1, "target_slide": 2, "layout_mode": "isolated_layout"},
                        ],
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            receipt = run_plan(plan_path, repo_root=REPO_ROOT)
            self.assertTrue(receipt["ok"])
            self.assertEqual(len(receipt["steps"]), 4)
            loaded = load_manifest(cfg.manifest_path)
            owners = {s.slide_index: s.motion_owner for s in loaded.slides}
            self.assertEqual(owners.get(1), "ppt-master", f"Slide 1 self-locked! owners={owners}")
            self.assertEqual(owners.get(2), "effect-transplant", f"Slide 2 must be effect-transplant! owners={owners}")
            with self.assertRaises(PolicyViolationError):
                set_slide_transition(cfg.deck_pptx, 2, "morph", manifest=loaded)
            self.assertEqual(ocli.validate(cfg.deck_pptx).returncode, 0)

            # Simulate real human manual edit on slide 1 -> must trigger manual-locked protection
            with zipfile.ZipFile(cfg.deck_pptx, "r") as zf:
                s1_xml = zf.read("ppt/slides/slide1.xml")
            human_xml = s1_xml.replace(b"AI Edit A", b"Human Edit A", 1)
            self.assertNotEqual(human_xml, s1_xml)
            graft_slides_raw_zip(cfg.deck_pptx, {1: human_xml})

            with self.assertRaises(ManualLockError):
                run_plan(
                    {
                        "workspace": {"workspaces_root": str(ws_root), "stream": "research", "deck_id": "m7_no_self_lock"},
                        "steps": [{"action": "patch_text", "slide": 1, "shape": box_a, "text": "AI Overwrite"}],
                    },
                    repo_root=REPO_ROOT,
                )
            with self.assertRaises(PolicyViolationError):
                run_plan(
                    {
                        "workspace": {"workspaces_root": str(ws_root), "stream": "research", "deck_id": "m7_no_self_lock"},
                        "steps": [{"action": "transition", "slide": 1, "transition": "morph"}],
                    },
                    repo_root=REPO_ROOT,
                )

    def test_v31_plan_runner_svg_build_real_pptmaster_and_validate(self) -> None:
        paths, _, _ = _discover_real_assets()
        ocli = OfficeCliEngine(paths)
        with tempfile.TemporaryDirectory() as td:
            proj = Path(td) / "svg_proj"
            svg_out = proj / "svg_output"
            svg_out.mkdir(parents=True, exist_ok=True)
            (svg_out / "01_cover.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720" width="1280" height="720">'
                '<rect x="0" y="0" width="1280" height="720" fill="#0F172A"/>'
                '<rect x="80" y="120" width="1120" height="480" rx="16" fill="#1E293B"/>'
                '<text x="140" y="320" font-family="Arial" font-size="52" font-weight="bold" fill="#F8FAFC">v3.1 Real SVG Build</text>'
                '<text x="140" y="400" font-family="Arial" font-size="28" fill="#94A3B8">Zero-Mock ppt-master Pipeline Gate</text>'
                "</svg>\n",
                encoding="utf-8",
            )
            out_pptx = Path(td) / "built_from_svg.pptx"
            plan_path = Path(td) / "plan_svg.json"
            plan_path.write_text(
                json.dumps(
                    {"deck_pptx": str(out_pptx), "steps": [{"action": "svg_build", "svg_dir": str(proj)}]},
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            receipt = run_plan(plan_path, repo_root=REPO_ROOT)
            self.assertTrue(receipt["ok"])
            self.assertTrue(out_pptx.is_file() and zipfile.is_zipfile(out_pptx))
            self.assertEqual(ocli.validate(out_pptx).returncode, 0)


if __name__ == "__main__":
    unittest.main()
