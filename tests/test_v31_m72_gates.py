"""v3.1 (M7.1 / M7.2) workspace transaction-gate, companion-snapshot, and E2E lifecycle tests (zero-mock)."""

from __future__ import annotations

import contextlib
import io
import json
import os
import shutil
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

from pptwf.cli import main as cli_main
from pptwf.engine_officecli import OfficeCliEngine
from pptwf.errors import ManualLockError, PolicyViolationError
from pptwf.ooxml_graft import graft_slides_raw_zip
from pptwf.paths import resolve_from_env_mapping
from pptwf.pipeline import sync_manifest_from_deck
from pptwf.plan_runner import resolve_effect_reference_pptx, run_plan
from pptwf.transitions import set_slide_transition
from pptwf.workspace import init_stream_workspace, load_manifest

REPO_ROOT = Path(__file__).resolve().parent.parent
_P_NS = "http://schemas.openxmlformats.org/presentationml/2006/main"
_A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"


def _discover_real_assets() -> tuple[object, Path]:
    paths = resolve_from_env_mapping(REPO_ROOT, os.environ)
    ef16 = resolve_effect_reference_pptx(paths.ppt_effects_dir, "016_sweep_glow")
    return paths, ef16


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


class TestV31M72Gates(unittest.TestCase):
    """M7.1/M7.2 unified write-transaction gate, rollback, and real svg_build lifecycle gates."""

    def test_v31_workspace_multistep_no_self_lock_and_human_lock_enforced(self) -> None:
        paths, ef16 = _discover_real_assets()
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
        paths, _ = _discover_real_assets()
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

    def test_v31_m72_full_lifecycle_e2e_zero_mock(self) -> None:
        paths, _ = _discover_real_assets()
        ocli = OfficeCliEngine(paths)

        def run_cli(argv: list[str]) -> tuple[int, dict[str, object]]:
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = cli_main(argv)
            return rc, json.loads(buf.getvalue())

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            ws_root = root / "workspaces"
            proj = root / "svg_proj"
            svg_out = proj / "svg_output"
            svg_out.mkdir(parents=True, exist_ok=True)
            (svg_out / "01_cover.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720" width="1280" height="720">'
                '<rect x="0" y="0" width="1280" height="720" fill="#0F172A"/>'
                '<text x="120" y="280" font-family="Arial" font-size="48" font-weight="bold" fill="#F8FAFC">Lifecycle Title</text>'
                '<text x="120" y="360" font-family="Arial" font-size="24" fill="#94A3B8">Subtitle Line</text>'
                "</svg>\n",
                encoding="utf-8",
            )
            cfg = init_stream_workspace(ws_root, "research", "m72_e2e")
            # 1. Pass svg_proj/svg_output directly to plan.json svg_build
            plan_path = root / "plan_build.json"
            plan_path.write_text(
                json.dumps(
                    {
                        "workspace": {"workspaces_root": str(ws_root), "stream": "research", "deck_id": "m72_e2e"},
                        "steps": [{"action": "svg_build", "svg_dir": str(svg_out)}],
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            rc_run, run_out = run_cli(["run", str(plan_path)])
            self.assertEqual(rc_run, 0, run_out)
            self.assertTrue(cfg.deck_pptx.is_file() and cfg.manifest_path.is_file())

            # 2. Atomic CLI transplant -> deck.manifest.json immediately registers effect-transplant
            rc_tx, tx_out = run_cli(["transplant", str(cfg.deck_pptx), "--effect-id", "016_sweep_glow"])
            self.assertEqual(rc_tx, 0, tx_out)
            effect_slide = int(tx_out["inserted_slide"])  # type: ignore[arg-type]
            owners = {s.slide_index: s.motion_owner for s in load_manifest(cfg.manifest_path).slides}
            self.assertEqual(owners.get(effect_slide), "effect-transplant", f"owners={owners}")

            # 3. Atomic CLI shapes + bad shape id 99999 candidate echo
            rc_sh, shapes_out = run_cli(["shapes", str(cfg.deck_pptx), "--slide", "1"])
            self.assertEqual(rc_sh, 0)
            self.assertIsInstance(shapes_out, list)
            text_shapes = [s for s in shapes_out if s.get("text")]  # type: ignore[union-attr]
            self.assertGreaterEqual(len(text_shapes), 1, shapes_out)
            target_shape = str(text_shapes[0]["name"] or text_shapes[0]["id"])
            rc_bad, bad_out = run_cli(["patch-text", str(cfg.deck_pptx), "--slide", "1", "--shape", "99999", "--text", "Nope"])
            self.assertNotEqual(rc_bad, 0)
            self.assertIn("candidates=", str(bad_out.get("message", "")))
            self.assertIn(target_shape, str(bad_out.get("message", "")))

            # 4. Atomic CLI patch-text with multi-paragraph \n -> preserves <a:pPr>/<a:rPr>
            rc_pt, pt_out = run_cli(["patch-text", str(cfg.deck_pptx), "--slide", "1", "--shape", target_shape, "--text", "Line Alpha\nLine Beta"])
            self.assertEqual(rc_pt, 0, pt_out)
            with zipfile.ZipFile(cfg.deck_pptx, "r") as zf:
                s1_root = ET.fromstring(zf.read("ppt/slides/slide1.xml"))
            patched_sp = next(
                sp for sp in s1_root.iter(f"{{{_P_NS}}}sp")
                if (c := sp.find(f"./{{{_P_NS}}}nvSpPr/{{{_P_NS}}}cNvPr")) is not None and c.attrib.get("name") == target_shape
            )
            paras = patched_sp.findall(f"./{{{_P_NS}}}txBody/{{{_A_NS}}}p")
            self.assertEqual(len(paras), 2)
            self.assertEqual("".join(t.text or "" for t in paras[0].iter(f"{{{_A_NS}}}t")), "Line Alpha")
            self.assertEqual("".join(t.text or "" for t in paras[1].iter(f"{{{_A_NS}}}t")), "Line Beta")
            self.assertIsNotNone(paras[0].find(f"./{{{_A_NS}}}r/{{{_A_NS}}}rPr"))
            self.assertIsNotNone(paras[1].find(f"./{{{_A_NS}}}r/{{{_A_NS}}}rPr"))

            # 5. Atomic CLI transition morph --dur-ms 2000 -> XML has p14:dur="2000" + real OfficeCLI validate OK
            rc_tr, tr_out = run_cli(["transition", str(cfg.deck_pptx), "--slide", "1", "--transition", "morph", "--dur-ms", "2000"])
            self.assertEqual(rc_tr, 0, tr_out)
            with zipfile.ZipFile(cfg.deck_pptx, "r") as zf:
                s1_text = zf.read("ppt/slides/slide1.xml").decode("utf-8")
            self.assertIn('p14:dur="2000"', s1_text)
            self.assertEqual(ocli.validate(cfg.deck_pptx).returncode, 0)

            # 6. Atomic CLI transition morph on effect-transplant slide -> POLICY_VIOLATION
            rc_pol, pol_out = run_cli(["transition", str(cfg.deck_pptx), "--slide", str(effect_slide), "--transition", "morph"])
            self.assertNotEqual(rc_pol, 0)
            self.assertEqual(pol_out.get("error"), "POLICY_VIOLATION")

            # 7. Real external human edit on slide 1 -> atomic CLI patch-text blocked by MANUAL_LOCKED
            with zipfile.ZipFile(cfg.deck_pptx, "r") as zf:
                raw_s1 = zf.read("ppt/slides/slide1.xml")
            human_s1 = raw_s1.replace(b"Line Alpha", b"Human Alpha", 1)
            self.assertNotEqual(human_s1, raw_s1)
            graft_slides_raw_zip(cfg.deck_pptx, {1: human_s1})
            rc_lk, lk_out = run_cli(["patch-text", str(cfg.deck_pptx), "--slide", "1", "--shape", target_shape, "--text", "AI Blocked"])
            self.assertNotEqual(rc_lk, 0)
            self.assertEqual(lk_out.get("error"), "MANUAL_LOCKED")

            # 8. Atomic CLI rollback -> restores deck + companion manifest; immediate patch-text & transition succeed
            rc_rb, rb_out = run_cli(["rollback", "--workspaces-root", str(ws_root), "--stream", "research", "--deck-id", "m72_e2e"])
            self.assertEqual(rc_rb, 0, rb_out)
            rc_pt2, pt2_out = run_cli(["patch-text", str(cfg.deck_pptx), "--slide", "1", "--shape", target_shape, "--text", "Post Rollback OK"])
            self.assertEqual(rc_pt2, 0, pt2_out)
            rc_tr2, tr2_out = run_cli(["transition", str(cfg.deck_pptx), "--slide", "1", "--transition", "morph", "--dur-ms", "1500"])
            self.assertEqual(rc_tr2, 0, tr2_out)

            # 9. Non-Windows qa --live -> no empty qa_dir, exit 2, live_visual_passed == False
            if sys.platform != "win32":
                qa_dir = root / "qa_must_not_exist"
                rc_qa, qa_out = run_cli(["qa", str(cfg.deck_pptx), "--qa-dir", str(qa_dir), "--live"])
                self.assertEqual(rc_qa, 2, qa_out)
                self.assertFalse(qa_dir.exists(), f"Empty qa_dir was created: {qa_dir}")
                self.assertIs(qa_out.get("l1_preflight_passed"), True)
                self.assertIs(qa_out.get("live_visual_passed"), False)
                self.assertIs(qa_out.get("passed"), False)


if __name__ == "__main__":
    unittest.main()
