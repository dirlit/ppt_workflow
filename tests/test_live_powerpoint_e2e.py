"""Real Windows Office16 PowerPoint 4-item live E2E gate (zero fake stubs)."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import struct
import subprocess
import tempfile
import unittest
import zipfile
from pathlib import Path

from pptwf.com_bridge import PowerPointComBridge, is_frame_non_black
from pptwf.effect_transplant import transplant_effect_slide
from pptwf.engine_officecli import OfficeCliEngine
from pptwf.engine_pptmaster import PptMasterEngine
from pptwf.errors import ManualLockError
from pptwf.models import Stage3Action, TransplantSpec
from pptwf.ooxml_graft import detect_manual_locks, fingerprint_pptx, graft_slides_raw_zip
from pptwf.paths import resolve_from_env_mapping, sha256_file
from pptwf.pipeline import run_four_stage_pipeline, sync_manifest_from_deck
from pptwf.preflight import run_preflight
from pptwf.visual_qa import run_visual_qa
from pptwf.workspace import create_snapshot, init_stream_workspace, rollback_deck

_REPO_ROOT = Path(__file__).resolve().parent.parent
_POWERPNT = Path(r"C:\Program Files\Microsoft Office\root\Office16\POWERPNT.EXE")


def _check_live_prereqs() -> tuple[bool, str]:
    if os.name != "nt":
        return False, "WIN_COM_LIVE_PENDING: non-Windows host"
    if importlib.util.find_spec("win32com") is None:
        return False, "WIN_COM_LIVE_PENDING: pywin32 not installed"
    if not _POWERPNT.is_file():
        return False, "WIN_COM_LIVE_PENDING: Office16 POWERPNT.EXE missing"
    paths = resolve_from_env_mapping(_REPO_ROOT, os.environ)
    if not (paths.officecli_bin and paths.officecli_bin.is_file()):
        return False, "WIN_COM_LIVE_PENDING: OfficeCLI binary missing"
    if not (paths.ppt_master_dir and paths.ppt_master_dir.is_dir()):
        return False, "WIN_COM_LIVE_PENDING: external ppt-master missing"
    return True, "READY"


def _write_minimal_glb(path: Path) -> Path:
    pos = struct.pack("<9f", 0.0, 0.6, 0.0, -0.6, -0.5, 0.0, 0.6, -0.5, 0.0)
    idx = struct.pack("<3H", 0, 1, 2) + b"\x00\x00"
    blob = pos + idx
    gltf = {
        "asset": {"version": "2.0"},
        "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0}],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0}, "indices": 1, "material": 0}]}],
        "materials": [{"doubleSided": True, "pbrMetallicRoughness": {"baseColorFactor": [0.15, 0.39, 0.92, 1.0]}}],
        "buffers": [{"byteLength": len(blob)}],
        "bufferViews": [
            {"buffer": 0, "byteOffset": 0, "byteLength": len(pos), "target": 34962},
            {"buffer": 0, "byteOffset": len(pos), "byteLength": 6, "target": 34963},
        ],
        "accessors": [
            {"bufferView": 0, "componentType": 5126, "count": 3, "type": "VEC3", "min": [-0.6, -0.5, 0.0], "max": [0.6, 0.6, 0.0]},
            {"bufferView": 1, "componentType": 5123, "count": 3, "type": "SCALAR"},
        ],
    }
    jb = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    jb += b" " * ((4 - len(jb) % 4) % 4)
    data = (
        b"glTF" + struct.pack("<II", 2, 12 + 8 + len(jb) + 8 + len(blob))
        + struct.pack("<I4s", len(jb), b"JSON") + jb
        + struct.pack("<I4s", len(blob), b"BIN\x00") + blob
    )
    path.write_bytes(data)
    return path


def _create_svg_project(project_dir: Path) -> Path:
    svg_out = project_dir / "svg_output"
    svg_out.mkdir(parents=True, exist_ok=True)
    slides = (
        ("01_architecture", "cover", "科研闭环视觉架构"),
        ("02_ablation", "content", "多模态消融实验"),
        ("03_hardware", "content", "硬件原型与实测"),
        ("04_summary", "closing", "总结与展望"),
    )
    for idx, (slug, role, title) in enumerate(slides, start=1):
        svg = (
            f'<svg xmlns="http://www.w3.org/2000/svg" lang="zh-CN" data-pptx-page-role="{role}" '
            'font-family="Microsoft YaHei" viewBox="0 0 1280 720" width="1280" height="720">'
            '<rect width="1280" height="720" fill="#FFFFFF"/>'
            '<g id="title" data-pptx-bounds="48 40 1184 84">'
            '<rect x="48" y="40" width="1184" height="84" rx="10" fill="#1E3A8A"/>'
            f'<text x="80" y="94" font-size="34" font-weight="bold" fill="#FFFFFF">{idx}. {title}</text>'
            "</g>"
            '<g id="card-left" data-pptx-bounds="48 160 560 460">'
            '<rect x="48" y="160" width="560" height="460" rx="12" fill="#F8FAFC" stroke="#CBD5E1" stroke-width="2"/>'
            '<text x="80" y="220" font-size="22" fill="#0F172A">原生矢量架构节点与公式验证</text>'
            "</g>"
            '<g id="card-right" data-pptx-bounds="640 160 592 460">'
            '<rect x="640" y="160" width="592" height="460" rx="12" fill="#EFF6FF" stroke="#2563EB" stroke-width="2"/>'
            '<text x="676" y="220" font-size="22" fill="#1D4ED8">端到端误差 0.6mm · Top-1 93.6%</text>'
            "</g>"
            "</svg>"
        )
        (svg_out / f"{slug}.svg").write_text(svg, encoding="utf-8")
    return project_dir


def _add_native_chart_and_omml(ocli_bin: Path, deck: Path) -> None:
    cmds = [
        [str(ocli_bin), "add", str(deck), "/slide[2]", "--type", "chart", "--prop", "type=column",
         "--prop", "title=Ablation Accuracy", "--prop", "categories=Base,+Vis,+Loop",
         "--prop", "data=Top1:78.2,84.6,93.6", "--prop", "x=2cm", "--prop", "y=7.2cm", "--prop", "width=13.5cm", "--prop", "height=8.2cm"],
        [str(ocli_bin), "close", str(deck)],
    ]
    for cmd in cmds:
        proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if proc.returncode != 0:
            raise AssertionError(f"OfficeCLI setup failed: {proc.stdout} {proc.stderr}")


class TestLivePowerPointE2E(unittest.TestCase):
    def test_live_powerpoint_four_killer_gates(self) -> None:
        ready, reason = _check_live_prereqs()
        if not ready:
            print(f"\n[{reason}]")
            raise unittest.SkipTest(reason)

        paths = resolve_from_env_mapping(_REPO_ROOT, os.environ)
        pm = PptMasterEngine(paths)
        ocli = OfficeCliEngine(paths)
        bridge = PowerPointComBridge()
        fx016 = paths.ppt_effects_dir / "effects" / "016_扫光动画" / "reference" / "效果16.pptx"  # type: ignore[operator]
        self.assertTrue(fx016.is_file(), f"Missing 016 recipe: {fx016}")

        with tempfile.TemporaryDirectory(prefix="pptwf_live_e2e_", ignore_cleanup_errors=True) as tmp_s:
            tmp = Path(tmp_s)
            cfg = init_stream_workspace(tmp / "workspaces", "competition", "e2e_demo")
            svg_proj = _create_svg_project(tmp / "svg_proj")
            glb = _write_minimal_glb(tmp / "arm.glb")

            # Gate 1+2+3: Stage 1 (ppt-master SVG->DrawingML) -> Stage 2 (016 sweep transplant)
            # -> Stage 3 (OfficeCLI .glb 3D !!wf3d_ Morph + Slide Zoom + chart bySeries) -> Stage 4 (L1/L2/L3)
            pm.svg_to_pptx(svg_proj, cfg.deck_pptx, native_charts_and_tables=True, transition="fade")
            _add_native_chart_and_omml(paths.officecli_bin, cfg.deck_pptx)  # type: ignore[arg-type]

            spec_016 = TransplantSpec(
                source_pptx=fx016,
                source_slide_index=1,
                target_slide_index=0,
                layout_mode="theme_bound",
                font_bindings=(("思源黑体 CN Heavy", "Microsoft YaHei"), ("Alibaba PuHuiTi", "Microsoft YaHei")),
            )
            stage3 = (
                Stage3Action(kind="chart_by_series", slide_index=3, chart_index=1),
                Stage3Action(kind="slide_zoom", slide_index=2, target_slide=4, box_cm=(18.0, 7.5, 11.0, 6.2)),
                Stage3Action(kind="glb_3d", slide_index=4, glb_path=glb, model_id="robot", rot_xyz=(15.0, 25.0, 0.0), box_cm=(19.0, 7.5, 9.0, 7.5)),
                Stage3Action(kind="glb_3d", slide_index=5, glb_path=glb, model_id="robot", rot_xyz=(15.0, 155.0, 0.0), box_cm=(19.0, 7.5, 9.0, 7.5)),
                Stage3Action(kind="transition", slide_index=5, transition="morph"),
            )
            res = run_four_stage_pipeline(
                cfg,
                transplants=(spec_016,),
                stage3_actions=stage3,
                officecli=ocli,
                com_bridge=bridge,
                hero_slides=(1, 4, 5),
            )
            self.assertEqual(res.qa.live_status, "VERIFIED")
            self.assertTrue(res.qa.preflight.passed, f"L1 failed: {res.qa.preflight.issues}")
            self.assertEqual(len(res.qa.l2_images), 5, f"Expected 5 L2 PNGs, got {res.qa.l2_images}")
            for png in res.qa.l2_images:
                self.assertTrue(png.is_file() and png.stat().st_size > 4096)
            self.assertEqual(len(res.qa.l3_videos), 1)
            self.assertTrue(is_frame_non_black(res.qa.l3_videos[0]))

            # Verify !!wf3d_robot stamped on presentation slides 4 & 5 (actual XML parts slide3.xml & slide4.xml)
            with zipfile.ZipFile(cfg.deck_pptx, "r") as zf:
                found_3d = sum(1 for n in zf.namelist() if n.startswith("ppt/slides/slide") and n.endswith(".xml") and b"!!wf3d_robot" in zf.read(n))
                self.assertEqual(found_3d, 2, f"Expected !!wf3d_robot on 2 slides, found {found_3d}")

            # Gate 4: Hand-edit S2 -> auto manual-locked -> refuse overwrite on S2 -> graft S4 preserves S2 bit-for-bit
            manifest = sync_manifest_from_deck(cfg)
            s2_part = manifest.slides[1].slide_part
            s4_part = manifest.slides[3].slide_part
            with zipfile.ZipFile(cfg.deck_pptx, "r") as zf:
                s2_xml = zf.read(s2_part).replace(b"1. ", b"1-USER-EDIT. ")
                s4_xml = zf.read(s4_part)
            graft_slides_raw_zip(cfg.deck_pptx, {2: s2_xml})
            s2_fp_before = {fp.slide_index: fp for fp in fingerprint_pptx(cfg.deck_pptx)}[2]
            self.assertEqual(detect_manual_locks(cfg.deck_pptx, manifest).slides[1].motion_owner, "manual-locked")
            with self.assertRaises(ManualLockError):
                graft_slides_raw_zip(cfg.deck_pptx, {2: s4_xml}, manifest=manifest)

            snap = create_snapshot(cfg, reason="before-s4-graft")
            before_sha = sha256_file(cfg.deck_pptx)
            graft_slides_raw_zip(cfg.deck_pptx, {4: s4_xml.replace(b"3. ", b"3-AI-UPDATE. ")}, manifest=manifest)
            s2_fp_after = {fp.slide_index: fp for fp in fingerprint_pptx(cfg.deck_pptx)}[2]
            self.assertEqual(s2_fp_after.xml_sha256, s2_fp_before.xml_sha256)
            self.assertEqual(s2_fp_after.timing_sha256, s2_fp_before.timing_sha256)
            self.assertTrue(run_preflight(cfg.deck_pptx).passed)

            # Rollback must restore exact SHA-256
            rollback_deck(cfg, snapshot_path=snap.snapshot_path)
            self.assertEqual(sha256_file(cfg.deck_pptx), before_sha)
            self.assertEqual(hashlib.sha256(cfg.deck_pptx.read_bytes()).hexdigest(), before_sha)


if __name__ == "__main__":
    unittest.main()
