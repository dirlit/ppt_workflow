"""Deterministic M4 packaging & bootstrapper verification suite."""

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

import pptwf
from pptwf.bootstrap import _resolve_officecli_url, report_to_dict, run_bootstrap
from pptwf.cli import main as cli_main
from pptwf.errors import EngineMissingError

REPO_ROOT = Path(__file__).resolve().parent.parent


def _write_fake_repo_lock(repo_root: Path, expected_sha256: str) -> None:
    lock = {
        "tool": "officecli",
        "repo": "iOfficeAI/OfficeCLI",
        "version": "v1.0.169",
        "platform": "win-x64",
        "asset": "officecli-win-x64.exe",
        "downloadUrl": "https://example.invalid/officecli-win-x64.exe",
        "sha256": expected_sha256,
        "localRelativePath": "ppt_workflow\\sidecar\\officecli\\v1.0.169\\officecli-win-x64.exe",
        "engines": {"pptMaster": {"version": "v8.2.0"}},
        "optionalSidecars": {
            "powerpointcli": {
                "repo": "sbroenne/mcp-server-powerpoint",
                "cliOnly": True,
                "registerMcpAllowed": False,
                "required": False,
                "localRelativePath": "ppt_workflow\\sidecar\\powerpointcli\\powerpointcli.exe",
                "sha256": "",
            }
        },
    }
    (repo_root / "sidecar.lock.json").write_text(json.dumps(lock, indent=2), encoding="utf-8")


class TestM4BootstrapAndPackaging(unittest.TestCase):
    def test_check_only_diagnoses_missing_full_and_non_windows(self) -> None:
        payload = b"officecli-valid-binary"
        digest = hashlib.sha256(payload).hexdigest()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            local_app = Path(tmp) / "local_app"
            root.mkdir()
            _write_fake_repo_lock(root, digest)

            missing_rep = run_bootstrap(
                root,
                local_app_data=local_app,
                check_only=True,
                com_probe=lambda: (False, "no com"),
                which_fn=lambda _: None,
                platform_name="win32",
            )
            self.assertEqual(missing_rep.officecli["status"], "MISSING")
            self.assertFalse(missing_rep.ppt_master["exists"])
            self.assertEqual(missing_rep.ppt_effects["recipe_count"], 0)
            self.assertEqual(missing_rep.optional_tools["manim"]["status"], "OPTIONAL_BINARY_NOT_INSTALLED")
            self.assertEqual(missing_rep.powerpoint_com["status"], "UNAVAILABLE")

            cli_path = local_app / "ppt_workflow" / "sidecar" / "officecli" / "v1.0.169" / "officecli-win-x64.exe"
            cli_path.parent.mkdir(parents=True, exist_ok=True)
            cli_path.write_bytes(payload)
            (local_app / "ppt_workflow" / "engines" / "ppt-master").mkdir(parents=True, exist_ok=True)
            (local_app / "ppt_workflow" / "assets" / "ppt-effects" / "effects" / "001_fade").mkdir(
                parents=True, exist_ok=True
            )
            (local_app / "ppt_workflow" / "assets" / "ppt-effects" / "effects" / "008_sweep").mkdir(
                parents=True, exist_ok=True
            )

            full_rep = run_bootstrap(
                root,
                local_app_data=local_app,
                check_only=True,
                com_probe=lambda: (True, "PowerPoint ready"),
                which_fn=lambda name: f"/usr/bin/{name}" if name == "ffmpeg" else None,
                platform_name="win32",
            )
            self.assertEqual(full_rep.officecli["status"], "OK")
            self.assertTrue(full_rep.officecli["sha256_ok"])
            self.assertTrue(full_rep.ppt_master["exists"])
            self.assertEqual(full_rep.ppt_effects["recipe_count"], 2)
            self.assertEqual(full_rep.optional_tools["ffmpeg"]["status"], "OK")
            self.assertEqual(full_rep.powerpoint_com["status"], "READY")

            linux_rep = run_bootstrap(
                root,
                local_app_data=local_app,
                check_only=True,
                which_fn=lambda _: None,
                platform_name="linux",
            )
            self.assertEqual(linux_rep.powerpoint_com["status"], "NON_WINDOWS_OFFLINE_ONLY")
            self.assertFalse(linux_rep.powerpoint_com["ready"])

    def test_download_officecli_atomic_and_rejects_tampered_sha256(self) -> None:
        good_bytes = b"authentic-officecli-exe-v1.0.169"
        good_sha = hashlib.sha256(good_bytes).hexdigest()

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            local_app = Path(tmp) / "local_app"
            root.mkdir()
            _write_fake_repo_lock(root, good_sha)
            (local_app / "ppt_workflow" / "engines" / "ppt-master").mkdir(parents=True, exist_ok=True)

            def tampered_downloader(url: str, dest: Path) -> None:
                dest.write_bytes(b"corrupted-binary-payload")

            with self.assertRaises(EngineMissingError):
                run_bootstrap(
                    root,
                    local_app_data=local_app,
                    check_only=False,
                    downloader=tampered_downloader,
                    com_probe=lambda: (True, "ok"),
                    which_fn=lambda _: None,
                    platform_name="win32",
                )

            cli_dir = local_app / "ppt_workflow" / "sidecar" / "officecli" / "v1.0.169"
            self.assertEqual(list(cli_dir.glob("*")), [], "Tampered download must leave zero dirty files")

            def valid_downloader(url: str, dest: Path) -> None:
                dest.write_bytes(good_bytes)

            rep = run_bootstrap(
                root,
                local_app_data=local_app,
                check_only=False,
                downloader=valid_downloader,
                com_probe=lambda: (True, "ok"),
                which_fn=lambda _: None,
                platform_name="win32",
            )
            self.assertEqual(rep.officecli["status"], "OK")
            self.assertTrue((cli_dir / "officecli-win-x64.exe").is_file())
            self.assertEqual(list(cli_dir.glob("*.part")), [])
            self.assertIn("installed_officecli:officecli-win-x64.exe", rep.actions_taken)

    def test_clone_ppt_effects_strips_top_level_skill_md_and_keeps_effects(self) -> None:
        good_bytes = b"officecli-bin"
        good_sha = hashlib.sha256(good_bytes).hexdigest()

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            local_app = Path(tmp) / "local_app"
            root.mkdir()
            _write_fake_repo_lock(root, good_sha)
            cli_path = local_app / "ppt_workflow" / "sidecar" / "officecli" / "v1.0.169" / "officecli-win-x64.exe"
            cli_path.parent.mkdir(parents=True, exist_ok=True)
            cli_path.write_bytes(good_bytes)

            cloned_cmds: list[tuple[str, ...]] = []

            def fake_git(cmd: Sequence[str], cwd: Path) -> subprocess.CompletedProcess[str]:
                cloned_cmds.append(tuple(cmd))
                url = cmd[-2]
                dest = Path(cmd[-1])
                dest.mkdir(parents=True, exist_ok=True)
                if "ppt-effects" in url:
                    (dest / "SKILL.md").write_text("# Upstream skill that must be removed\n", encoding="utf-8")
                    (dest / "effects" / "016_scan").mkdir(parents=True, exist_ok=True)
                    (dest / "effects" / "016_scan" / "recipe.md").write_text("# 016\n", encoding="utf-8")
                else:
                    (dest / "README.md").write_text("# ppt-master\n", encoding="utf-8")
                return subprocess.CompletedProcess(list(cmd), 0, stdout="cloned", stderr="")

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
            effects_dir = local_app / "ppt_workflow" / "assets" / "ppt-effects"
            self.assertFalse((effects_dir / "SKILL.md").exists(), "Upstream ppt-effects SKILL.md must be stripped")
            self.assertTrue((effects_dir / "effects" / "016_scan" / "recipe.md").is_file())
            self.assertFalse(rep.ppt_effects["skill_md_present"])
            self.assertEqual(rep.ppt_effects["recipe_count"], 1)
            self.assertEqual(len(cloned_cmds), 2)
            self.assertIn("v8.2.0", cloned_cmds[0])
            mac_url, _ = _resolve_officecli_url({"version": "v1.0.169", "repo": "iOfficeAI/OfficeCLI"}, "darwin")
            self.assertIn("officecli-mac-", mac_url)
            self.assertNotIn("osx", mac_url)
            self.assertIsInstance(report_to_dict(rep), dict)

    def test_pyproject_toml_valid_and_has_pptwf_script_and_win32_marker(self) -> None:
        raw = (REPO_ROOT / "pyproject.toml").read_text(encoding="utf-8")
        self.assertLessEqual(len(raw.splitlines()), 50)
        parsed = tomllib.loads(raw)
        project = parsed["project"]
        self.assertEqual(project["name"], "ppt-workflow")
        self.assertEqual(project["version"], pptwf.__version__)
        self.assertEqual(project["scripts"]["pptwf"], "pptwf.cli:main")
        deps = project["dependencies"]
        win_deps = [d for d in deps if "pywin32" in d]
        self.assertEqual(len(win_deps), 1)
        self.assertIn('sys_platform == "win32"', win_deps[0])
        self.assertEqual(parsed["tool"]["setuptools"]["packages"]["find"]["include"], ["pptwf*"])

    def test_gitignore_excludes_workspaces_recipes_and_build_artifacts(self) -> None:
        lines = {
            line.strip()
            for line in (REPO_ROOT / ".gitignore").read_text(encoding="utf-8").splitlines()
            if line.strip() and not line.strip().startswith("#")
        }
        for required in ("workspaces/", "recipes/", "*.egg-info/", "build/", ".venv/", "venv/"):
            self.assertIn(required, lines)

    def test_cli_setup_check_only_end_to_end(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = cli_main(["setup", "--check-only", "--local-app-data", tmp])
            self.assertEqual(rc, 0)
            payload = json.loads(buf.getvalue())
            self.assertTrue(payload["check_only"])
            self.assertIn("officecli", payload)
            self.assertIn("ppt_master", payload)
            self.assertIn("ppt_effects", payload)
            self.assertIn("optional_tools", payload)
            self.assertIn("powerpoint_com", payload)


if __name__ == "__main__":
    unittest.main()
