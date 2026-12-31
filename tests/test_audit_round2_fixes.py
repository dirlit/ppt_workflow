"""Regression tests for round-2 audit: opencv win32/upper bound, pinned ppt-effects export, effect ID resolver."""

from __future__ import annotations

import contextlib
import hashlib
import io
import json
import subprocess
import tempfile
import tomllib
import unittest
from pathlib import Path
from typing import Sequence

from pptwf.bootstrap import run_bootstrap
from pptwf.cli import main as cli_main
from pptwf.errors import EngineMissingError
from pptwf.paths import load_sidecar_lock, resolve_effect_dir

REPO_ROOT = Path(__file__).resolve().parent.parent


class TestRound2AuditFixes(unittest.TestCase):
    def test_pyproject_scopes_opencv_to_win32_and_caps_below_4_12(self) -> None:
        parsed = tomllib.loads((REPO_ROOT / "pyproject.toml").read_text(encoding="utf-8"))
        deps: list[str] = parsed["project"]["dependencies"]
        cv_deps = [d for d in deps if "opencv-python" in d]
        self.assertEqual(len(cv_deps), 1)
        self.assertIn("<4.12", cv_deps[0])
        self.assertIn('sys_platform == "win32"', cv_deps[0])

    def test_sidecar_lock_pins_ppt_effects_commit_and_bootstrap_exports_clean_effects_only(self) -> None:
        lock = load_sidecar_lock(REPO_ROOT / "sidecar.lock.json")
        pe = lock["engines"]["pptEffects"]  # type: ignore[index]
        self.assertEqual(len(pe["commit"]), 40)
        self.assertFalse(pe["registerSkillAllowed"])

        bin_bytes = b"officecli-bin"
        bin_sha = hashlib.sha256(bin_bytes).hexdigest()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            local_app = Path(tmp) / "local_app"
            root.mkdir()
            fake_lock = {
                "version": "v1.0.169",
                "repo": "iOfficeAI/OfficeCLI",
                "platform": "win-x64",
                "sha256": bin_sha,
                "localRelativePath": "ppt_workflow\\sidecar\\officecli\\v1.0.169\\officecli-win-x64.exe",
                "engines": {
                    "pptMaster": {"version": "v8.2.0"},
                    "pptEffects": {"commit": pe["commit"]},
                },
            }
            (root / "sidecar.lock.json").write_text(json.dumps(fake_lock), encoding="utf-8")
            cli_path = local_app / "ppt_workflow" / "sidecar" / "officecli" / "v1.0.169" / "officecli-win-x64.exe"
            cli_path.parent.mkdir(parents=True, exist_ok=True)
            cli_path.write_bytes(bin_bytes)
            (local_app / "ppt_workflow" / "engines" / "ppt-master").mkdir(parents=True, exist_ok=True)

            git_cmds: list[tuple[str, ...]] = []

            def fake_git(cmd: Sequence[str], cwd: Path) -> subprocess.CompletedProcess[str]:
                git_cmds.append(tuple(cmd))
                if cmd[:2] == ("git", "checkout"):
                    (cwd / ".git").mkdir(exist_ok=True)
                    (cwd / "SKILL.md").write_text("# upstream skill\n", encoding="utf-8")
                    (cwd / "effects" / "016_扫光动画").mkdir(parents=True, exist_ok=True)
                    (cwd / "effects" / "016_扫光动画" / "recipe.md").write_text("# 016\n", encoding="utf-8")
                return subprocess.CompletedProcess(list(cmd), 0, stdout="ok", stderr="")

            rep = run_bootstrap(
                root,
                local_app_data=local_app,
                check_only=False,
                with_effects=True,
                git_runner=fake_git,
                com_probe=lambda: (True, "ok"),
                which_fn=lambda _: None,
                platform_name="win32",
            )
            effects_root = local_app / "ppt_workflow" / "assets" / "ppt-effects"
            self.assertTrue(any(pe["commit"] in c for c in git_cmds))
            self.assertFalse((effects_root / ".git").exists(), "Exported effects must not leave a dirty .git repo")
            self.assertFalse((effects_root / "SKILL.md").exists(), "Upstream SKILL.md must never be copied")
            self.assertEqual((effects_root / ".pinned_commit").read_text(encoding="utf-8").strip(), pe["commit"])
            self.assertEqual(rep.ppt_effects["recipe_count"], 1)

    def test_resolve_effect_dir_maps_ascii_aliases_to_real_cjk_dirs_and_raises_on_missing(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "ppt-effects"
            for name in ("007_环形开场", "008_纯矢量动画", "016_扫光动画", "021_词云开场"):
                (root / "effects" / name).mkdir(parents=True, exist_ok=True)
            self.assertEqual(resolve_effect_dir(root, "016_sweep_glow").name, "016_扫光动画")
            self.assertEqual(resolve_effect_dir(root, "008_vector_grid").name, "008_纯矢量动画")
            self.assertEqual(resolve_effect_dir(root, "021_wordcloud").name, "021_词云开场")
            self.assertEqual(resolve_effect_dir(root, "007_ring_blades").name, "007_环形开场")
            with self.assertRaises(EngineMissingError):
                resolve_effect_dir(root, "999_nonexistent")

    def test_cli_ingest_outputs_resolved_effect_dirs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            doc = Path(tmp) / "paper.md"
            doc.write_text("# research\n", encoding="utf-8")
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = cli_main(["ingest", str(doc)])
            self.assertEqual(rc, 0)
            payload = json.loads(buf.getvalue())
            self.assertIn("resolved_effect_dirs", payload)
            self.assertIn("missing_effects", payload)


if __name__ == "__main__":
    unittest.main()
