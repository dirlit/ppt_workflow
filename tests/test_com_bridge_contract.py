"""Contract tests for PowerPointComBridge using pure DI fake COM drivers."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from pptwf.com_bridge import (
    MSO_AUTOMATION_SECURITY_FORCE_DISABLE,
    PP_ALERTS_NONE,
    PowerPointComBridge,
    _lower_window,
)
from pptwf.errors import ComBridgeError, DirtyUserSessionError


class _FakePresentation:
    def __init__(
        self,
        full_name: str,
        *,
        saved: int = 1,
        video_statuses: list[int] | None = None,
    ) -> None:
        self.FullName = full_name
        self.Saved = saved
        self.closed = False
        self.exported_windows: list[bool] = []
        self._statuses = list(video_statuses or [3])
        self._idx = 0

    def Close(self) -> None:
        self.closed = True

    def Export(self, path: str, filter_name: str, scale_width: int = 0, scale_height: int = 0) -> None:
        out = Path(path) / "Slide1.PNG"
        out.write_bytes(b"PNG_FAKE")

    def CreateVideo(self, filename: str, *args: object) -> None:
        Path(filename).write_bytes(b"MP4_FAKE")

    @property
    def CreateVideoStatus(self) -> int:
        val = self._statuses[min(self._idx, len(self._statuses) - 1)]
        self._idx += 1
        return val


class _FakePresentations:
    def __init__(self, initial: list[_FakePresentation] | None = None, video_statuses: list[int] | None = None) -> None:
        self._items: list[_FakePresentation] = list(initial or [])
        self._video_statuses = video_statuses or [3]
        self.open_window_flags: list[bool] = []

    @property
    def Count(self) -> int:
        return sum(1 for p in self._items if not p.closed)

    def Item(self, idx: int) -> _FakePresentation:
        active = [p for p in self._items if not p.closed]
        return active[idx - 1]

    def Open(self, path: str, read_only: bool, untitled: bool, with_window: bool) -> _FakePresentation:
        self.open_window_flags.append(with_window)
        pres = _FakePresentation(path, saved=1, video_statuses=self._video_statuses)
        self._items.append(pres)
        return pres


class _FakeView:
    def __init__(self) -> None:
        self.last_slide: int | None = None

    def GotoSlide(self, idx: int) -> None:
        self.last_slide = idx


class _FakeWindow:
    def __init__(self) -> None:
        self.View = _FakeView()


class _FakeApp:
    def __init__(self, presentations: _FakePresentations) -> None:
        self.DisplayAlerts = 0
        self.AutomationSecurity = 0
        self.Visible = 0
        self.Presentations = presentations
        self.ActiveWindow = _FakeWindow()
        self.quit_called = False

    def Quit(self) -> None:
        self.quit_called = True


class TestComBridgeContract(unittest.TestCase):
    def test_dirty_user_session_blocks_overwrite(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            deck = Path(tmp) / "deck.pptx"
            staged = Path(tmp) / "staged.pptx"
            deck.write_bytes(b"USER_ORIGINAL")
            staged.write_bytes(b"AI_NEW")

            dirty = _FakePresentation(str(deck), saved=0)
            app = _FakeApp(_FakePresentations([dirty]))
            bridge = PowerPointComBridge(app_factory=lambda: (app, False))

            with self.assertRaises(DirtyUserSessionError):
                bridge.hot_reload(deck, staged, goto_slide=3)
            self.assertEqual(deck.read_bytes(), b"USER_ORIGINAL")
            self.assertFalse(app.quit_called)

    def test_never_quits_when_other_presentations_open(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            deck = Path(tmp) / "deck.pptx"
            deck.write_bytes(b"DECK")
            other = _FakePresentation(str(Path(tmp) / "other.pptx"), saved=1)
            app = _FakeApp(_FakePresentations([other]))
            bridge = PowerPointComBridge(
                app_factory=lambda: (app, True),
                frame_reader=lambda _: 50.0,
            )
            _, res = bridge.export_shadow_copy_pngs(deck, Path(tmp) / "out")
            self.assertFalse(app.quit_called)
            self.assertFalse(res.did_quit)
            self.assertEqual(app.DisplayAlerts, PP_ALERTS_NONE)
            self.assertEqual(app.AutomationSecurity, MSO_AUTOMATION_SECURITY_FORCE_DISABLE)

    def test_quits_only_when_self_started_and_count_zero(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            deck = Path(tmp) / "deck.pptx"
            deck.write_bytes(b"DECK")
            app = _FakeApp(_FakePresentations([]))
            bridge = PowerPointComBridge(
                app_factory=lambda: (app, True),
                frame_reader=lambda _: 50.0,
            )
            _, res = bridge.export_shadow_copy_pngs(deck, Path(tmp) / "out")
            self.assertTrue(app.quit_called)
            self.assertTrue(res.did_quit)

    def test_hot_reload_replaces_and_goto_slide(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            deck = Path(tmp) / "deck.pptx"
            staged = Path(tmp) / "staged.pptx"
            deck.write_bytes(b"OLD")
            staged.write_bytes(b"NEW")
            clean = _FakePresentation(str(deck), saved=1)
            app = _FakeApp(_FakePresentations([clean]))
            bridge = PowerPointComBridge(app_factory=lambda: (app, False))

            bridge.hot_reload(deck, staged, goto_slide=7)
            self.assertTrue(clean.closed)
            self.assertEqual(deck.read_bytes(), b"NEW")
            self.assertEqual(app.ActiveWindow.View.last_slide, 7)

    def test_create_video_polling_and_timeout(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            deck = Path(tmp) / "slice.pptx"
            deck.write_bytes(b"SLICE")
            app_ok = _FakeApp(_FakePresentations([], video_statuses=[1, 1, 2, 3]))
            bridge_ok = PowerPointComBridge(
                app_factory=lambda: (app_ok, True),
                sleep_fn=lambda _: None,
                frame_reader=lambda _: 42.0,
            )
            res = bridge_ok.export_video_slice(deck, Path(tmp) / "ok.mp4", timeout_sec=5.0, poll_interval=0.5)
            self.assertTrue(res.did_quit)

            app_hang = _FakeApp(_FakePresentations([], video_statuses=[1]))
            bridge_hang = PowerPointComBridge(
                app_factory=lambda: (app_hang, True),
                sleep_fn=lambda _: None,
                frame_reader=lambda _: 42.0,
            )
            with self.assertRaises(ComBridgeError):
                bridge_hang.export_video_slice(deck, Path(tmp) / "hang.mp4", timeout_sec=1.0, poll_interval=0.5)

    def test_headless_black_frame_retries_with_background_window(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            deck = Path(tmp) / "deck.pptx"
            deck.write_bytes(b"DECK")
            pres_list = _FakePresentations([])
            app = _FakeApp(pres_list)
            calls = [0.0, 88.0]
            bridge = PowerPointComBridge(
                app_factory=lambda: (app, True),
                frame_reader=lambda _: calls.pop(0),
            )
            _, res = bridge.export_shadow_copy_pngs(deck, Path(tmp) / "out")
            self.assertTrue(res.retried_visible_window)
            self.assertEqual(pres_list.open_window_flags, [False, True])

    def test_video_black_frame_retries_with_background_window(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            deck = Path(tmp) / "slice.pptx"
            deck.write_bytes(b"SLICE")
            pres_list = _FakePresentations([], video_statuses=[3])
            app = _FakeApp(pres_list)
            luma_seq = [0.0, 64.0, 64.0]
            bridge = PowerPointComBridge(
                app_factory=lambda: (app, True),
                sleep_fn=lambda _: None,
                frame_reader=lambda _: luma_seq.pop(0),
            )
            res = bridge.export_video_slice(deck, Path(tmp) / "retry.mp4", timeout_sec=5.0, poll_interval=0.1)
            self.assertTrue(res.retried_visible_window)
            self.assertEqual(pres_list.open_window_flags, [False, True])

    def test_hot_reload_rejects_same_source_and_target_path(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            deck = Path(tmp) / "deck.pptx"
            deck.write_bytes(b"SAME")
            app = _FakeApp(_FakePresentations([]))
            bridge = PowerPointComBridge(app_factory=lambda: (app, False))
            with self.assertRaises(ComBridgeError):
                bridge.hot_reload(deck, deck)

    def test_lower_window_falls_back_to_pptframeclass_on_late_bound_com(self) -> None:
        from unittest import mock

        class _LateBoundComApp:
            def HWND(self) -> int:
                raise AssertionError("PowerPoint.Application has no COM HWND member")

        class _IntHwndApp:
            HWND = 0x5678

        seen: list[int] = []
        fake_user32 = mock.Mock()
        fake_user32.FindWindowW.return_value = 0x9999
        fake_user32.SetWindowPos.side_effect = lambda h, *_: seen.append(h)
        with mock.patch("pptwf.com_bridge.os.name", "nt"), mock.patch("pptwf.com_bridge.ctypes") as fake_ct:
            fake_ct.windll.user32 = fake_user32
            _lower_window(_LateBoundComApp())  # type: ignore[arg-type]
            _lower_window(_IntHwndApp())  # type: ignore[arg-type]
        fake_user32.FindWindowW.assert_called_once_with("PPTFrameClass", None)
        self.assertEqual(seen, [0x9999, 0x5678])


if __name__ == "__main__":
    unittest.main()
