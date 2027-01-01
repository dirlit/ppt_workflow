"""Regression tests for cross-platform sidecar locking, Manim CLI, paths, and QA exit codes."""

from __future__ import annotations

import contextlib
import hashlib
import io
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from pptx import Presentation

from pptwf.bootstrap import run_bootstrap
from pptwf.cli import main as cli_main
from pptwf.engine_manim import ManimEngine
from pptwf.engine_officecli import OfficeCliEngine
from pptwf.errors import EngineMissingError, PptwfError
from pptwf.models import QaArtifact, PreflightReport
from pptwf.paths import (
    default_local_app_data,
    load_sidecar_lock,
    resolve_engine_paths,
    resolve_from_env_mapping,
    resolve_officecli_spec,
)

REPO_ROOT = Path(__file__).resolve().parent.parent


class TestCrossPlatformAndAuditFixes(unittest.TestCase):
    def test_sidecar_lock_has_all_six_platform_sha256s_and_officecli_uses_platform_hash(self) -> None:
        lock = load_sidecar_lock(REPO_ROOT / "sidecar.lock.json")
        platforms = lock["platforms"]
        assert isinstance(platforms, dict)
        for key in ("win-x64", "win-arm64", "darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"):
            entry = platforms[key]
            self.assertEqual(len(entry["sha256"]), 64, f"Missing 64-hex SHA-256 for {key}")
            self.assertTrue(entry["downloadUrl"].endswith(entry["asset"]))

        linux_payload = b"fake-linux-officecli-elf"
        linux_sha = hashlib.sha256(linux_payload).hexdigest()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            local_app = Path(tmp) / "local_app"
            root.mkdir()
            fake_lock = {
                "version": "v1.0.169",
                "repo": "iOfficeAI/OfficeCLI",
                "platform": "win-x64",
                "sha256": "0" * 64,
                "localRelativePath": "ppt_workflow\\sidecar\\officecli\\v1.0.169\\officecli-win-x64.exe",
                "platforms": {
                    "linux-x64": {
                        "asset": "officecli-linux-x64",
                        "downloadUrl": "https://example.invalid/officecli-linux-x64",
                        "sha256": linux_sha,
                        "localRelativePath": "ppt_workflow/sidecar/officecli/v1.0.169/officecli-linux-x64",
                    }
                },
            }
            (root / "sidecar.lock.json").write_text(json.dumps(fake_lock), encoding="utf-8")
            paths = resolve_engine_paths(root, local_app_data=local_app, platform_name="linux", machine="x86_64")
            assert paths.officecli_bin is not None
            self.assertEqual(paths.officecli_bin.name, "officecli-linux-x64")
            paths.officecli_bin.parent.mkdir(parents=True, exist_ok=True)
            paths.officecli_bin.write_bytes(linux_payload)

            seen: list[tuple[str, ...]] = []

            def fake_runner(cmd: object, cwd: Path) -> subprocess.CompletedProcess[str]:
                seen.append(tuple(cmd))  # type: ignore[arg-type]
                return subprocess.CompletedProcess(list(cmd), 0, stdout="ok", stderr="")  # type: ignore[arg-type]

            eng = OfficeCliEngine(paths, runner=fake_runner, platform_name="linux", machine="x86_64")
            eng.validate(root / "deck.pptx")
            self.assertEqual(len(seen), 2)

            # v3.2: runtime only checks file existence (no SHA-256 hard-block), while setup still detects mismatch
            paths.officecli_bin.write_bytes(b"upgraded-binary")
            OfficeCliEngine(paths, runner=fake_runner, platform_name="linux", machine="x86_64").validate(root / "deck.pptx")
            chk = run_bootstrap(root, local_app_data=local_app, check_only=True, platform_name="linux", machine="x86_64")
            self.assertEqual(chk.officecli["status"], "SHA256_MISMATCH")

    def test_bootstrap_never_reports_false_positive_ok_when_platform_sha256_missing(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            local_app = Path(tmp) / "local_app"
            root.mkdir()
            legacy_win_only = {
                "version": "v1.0.169",
                "repo": "iOfficeAI/OfficeCLI",
                "platform": "win-x64",
                "sha256": "a" * 64,
                "localRelativePath": "ppt_workflow\\sidecar\\officecli\\v1.0.169\\officecli-win-x64.exe",
            }
            (root / "sidecar.lock.json").write_text(json.dumps(legacy_win_only), encoding="utf-8")
            spec = resolve_officecli_spec(legacy_win_only, platform_name="linux", machine="x86_64")
            self.assertEqual(spec["sha256"], "")
            linux_bin = local_app / Path(spec["localRelativePath"])
            linux_bin.parent.mkdir(parents=True, exist_ok=True)
            linux_bin.write_bytes(b"unverified-linux-elf")

            rep = run_bootstrap(
                root,
                local_app_data=local_app,
                check_only=True,
                which_fn=lambda _: None,
                platform_name="linux",
                machine="x86_64",
            )
            self.assertFalse(rep.officecli["sha256_ok"])
            self.assertEqual(rep.officecli["status"], "UNVERIFIED_SHA256")

    def test_default_local_app_data_consistent_across_runtime_and_setup(self) -> None:
        expected = Path.home() / ".local" / "share"
        self.assertEqual(default_local_app_data({}), expected)
        paths = resolve_from_env_mapping(REPO_ROOT, {}, platform_name="darwin", machine="arm64")
        self.assertIsNotNone(paths.officecli_bin)
        assert paths.officecli_bin is not None
        self.assertEqual(paths.officecli_bin.name, "officecli-mac-arm64")
        self.assertTrue(str(paths.officecli_bin).startswith(str(expected.resolve())))

    def test_manim_raises_when_exit_zero_but_no_mp4_produced(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            eng = ManimEngine(
                which_fn=lambda b: f"/usr/bin/{b}",
                runner=lambda cmd, cwd: subprocess.CompletedProcess(list(cmd), 0, stdout="", stderr=""),
            )
            with self.assertRaises(PptwfError) as ctx:
                eng.render_or_fallback("#0F172A", 2, Path(tmp) / "manim_empty")
            self.assertEqual(ctx.exception.code, "MANIM_NO_OUTPUT")

    def test_cli_qa_live_returns_exit_code_2_when_com_pending_and_0_offline(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            deck = Path(tmp) / "d.pptx"
            Presentation().save(str(deck))
            qa_dir = Path(tmp) / "qa"
            fake_qa = QaArtifact(
                preflight=PreflightReport(passed=True, issues=(), estimated_seconds=1.0),
                l2_images=(),
                l3_videos=(),
                live_status="WIN_COM_LIVE_PENDING",
            )
            with mock.patch("pptwf.cli.run_visual_qa", return_value=fake_qa):
                buf = io.StringIO()
                with contextlib.redirect_stdout(buf):
                    rc_offline = cli_main(["qa", str(deck), "--qa-dir", str(qa_dir)])
                    rc_live = cli_main(["qa", str(deck), "--qa-dir", str(qa_dir), "--live"])
            self.assertEqual(rc_offline, 0)
            self.assertEqual(rc_live, 2)


if __name__ == "__main__":
    unittest.main()
