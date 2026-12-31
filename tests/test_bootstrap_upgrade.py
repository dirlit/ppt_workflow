"""Regression tests for ppt-effects commit-upgrade idempotency and --refresh."""

from __future__ import annotations

import hashlib
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from typing import Sequence

from pptwf.bootstrap import run_bootstrap


class TestBootstrapEffectsUpgrade(unittest.TestCase):
    def test_existing_legacy_effects_upgrades_to_pinned_commit_and_refresh_reexports(self) -> None:
        bin_bytes = b"officecli-bin"
        bin_sha = hashlib.sha256(bin_bytes).hexdigest()
        pinned = "91746f61ab6876e38f63bcb64bbe29fac54ac896"
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            local_app = Path(tmp) / "local_app"
            root.mkdir()
            lock = {
                "version": "v1.0.169",
                "repo": "iOfficeAI/OfficeCLI",
                "platform": "win-x64",
                "sha256": bin_sha,
                "localRelativePath": "ppt_workflow\\sidecar\\officecli\\v1.0.169\\officecli-win-x64.exe",
                "engines": {
                    "pptMaster": {"version": "v8.2.0"},
                    "pptEffects": {"commit": pinned},
                },
            }
            (root / "sidecar.lock.json").write_text(json.dumps(lock), encoding="utf-8")
            cli_path = local_app / "ppt_workflow" / "sidecar" / "officecli" / "v1.0.169" / "officecli-win-x64.exe"
            cli_path.parent.mkdir(parents=True, exist_ok=True)
            cli_path.write_bytes(bin_bytes)
            (local_app / "ppt_workflow" / "engines" / "ppt-master").mkdir(parents=True, exist_ok=True)

            # Pre-existing legacy effects directory with stale .git and SKILL.md, no .pinned_commit
            ef_dir = local_app / "ppt_workflow" / "assets" / "ppt-effects"
            (ef_dir / ".git").mkdir(parents=True, exist_ok=True)
            (ef_dir / "SKILL.md").write_text("# stale\n", encoding="utf-8")
            (ef_dir / "effects" / "000_stale").mkdir(parents=True, exist_ok=True)

            git_calls: list[tuple[str, ...]] = []

            def fake_git(cmd: Sequence[str], cwd: Path) -> subprocess.CompletedProcess[str]:
                git_calls.append(tuple(cmd))
                if cmd[:2] == ("git", "checkout"):
                    (cwd / "effects" / "016_扫光动画").mkdir(parents=True, exist_ok=True)
                    (cwd / "effects" / "016_扫光动画" / "recipe.md").write_text("# 016\n", encoding="utf-8")
                return subprocess.CompletedProcess(list(cmd), 0, stdout="ok", stderr="")

            # 1) Legacy dir without .pinned_commit auto-upgrades to pinned commit and cleans legacy files
            rep1 = run_bootstrap(
                root, local_app_data=local_app, check_only=False, with_effects=True,
                git_runner=fake_git, com_probe=lambda: (True, "ok"), which_fn=lambda _: None, platform_name="win32",
            )
            self.assertIn("exported_ppt_effects", rep1.actions_taken)
            self.assertFalse((ef_dir / ".git").exists())
            self.assertFalse((ef_dir / "SKILL.md").exists())
            self.assertFalse((ef_dir / "effects" / "000_stale").exists())
            self.assertTrue((ef_dir / "effects" / "016_扫光动画" / "recipe.md").is_file())
            self.assertEqual((ef_dir / ".pinned_commit").read_text(encoding="utf-8").strip(), pinned)

            # 2) Re-running without --refresh when already at pinned commit is a no-op
            prev_calls = len(git_calls)
            rep2 = run_bootstrap(
                root, local_app_data=local_app, check_only=False, with_effects=True,
                git_runner=fake_git, com_probe=lambda: (True, "ok"), which_fn=lambda _: None, platform_name="win32",
            )
            self.assertEqual(len(git_calls), prev_calls)
            self.assertEqual(rep2.actions_taken, ())

            # 3) Explicit --refresh forces clean re-export
            rep3 = run_bootstrap(
                root, local_app_data=local_app, check_only=False, with_effects=True, refresh=True,
                git_runner=fake_git, com_probe=lambda: (True, "ok"), which_fn=lambda _: None, platform_name="win32",
            )
            self.assertGreater(len(git_calls), prev_calls)
            self.assertIn("exported_ppt_effects", rep3.actions_taken)


if __name__ == "__main__":
    unittest.main()
