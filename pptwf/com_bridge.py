"""Single-channel Windows PowerPoint COM bridge with DI contracts (Layer L3)."""

from __future__ import annotations

import contextlib
import ctypes
import os
import shutil
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Iterator, Protocol

from pptwf.errors import ComBridgeError, DirtyUserSessionError

PP_ALERTS_NONE = 1
MSO_AUTOMATION_SECURITY_FORCE_DISABLE = 3
VIDEO_STATUS_DONE = 3
VIDEO_STATUS_FAILED = 4
_MUTEX_NAME = "Local\\PptWorkflowComBridgeMutex"
_SWP_NOACTIVATE_FLAGS = 0x0013  # SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE
_HWND_BOTTOM = 1


class PresentationProto(Protocol):
    FullName: str
    Saved: int

    def Close(self) -> None: ...
    def Export(self, path: str, filter_name: str, scale_width: int = 0, scale_height: int = 0) -> None: ...
    def CreateVideo(self, filename: str, *args: object) -> None: ...
    @property
    def CreateVideoStatus(self) -> int: ...


class PowerPointAppProto(Protocol):
    DisplayAlerts: int
    AutomationSecurity: int
    Visible: int
    Presentations: Any
    ActiveWindow: Any

    def Quit(self) -> None: ...


@dataclass(frozen=True)
class ComSessionResult:
    """Outcome metadata returned by bridge operations."""

    self_started: bool
    did_quit: bool
    retried_visible_window: bool = False


def is_frame_non_black(
    image_or_video: Path,
    *,
    frame_reader: Callable[[Path], float] | None = None,
    min_mean_luma: float = 2.0,
) -> bool:
    """Verify exported image or multi-point sampled video frames are not all-black."""
    if frame_reader is not None:
        return frame_reader(image_or_video) >= min_mean_luma
    try:
        import cv2  # type: ignore[import-not-found]
    except ImportError as exc:
        raise ComBridgeError("cv2 is required for live non-black-frame verification") from exc
    if image_or_video.suffix.lower() in {".mp4", ".wmv", ".avi"}:
        return _sample_video_max_luma(cv2, image_or_video) >= min_mean_luma
    img = cv2.imread(str(image_or_video))
    return bool(img is not None and float(img.mean()) >= min_mean_luma)


def _sample_video_max_luma(cv2: Any, video_path: Path) -> float:
    cap = cv2.VideoCapture(str(video_path))
    try:
        total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        indices = sorted({0, total // 4, total // 2, (3 * total) // 4, max(total - 1, 0)}) if total > 1 else [0]
        peak = 0.0
        for idx in indices:
            cap.set(cv2.CAP_PROP_POS_FRAMES, idx)
            ok, frame = cap.read()
            if ok and frame is not None:
                peak = max(peak, float(frame.mean()))
        return peak
    finally:
        cap.release()


def _replace_file_atomic(src: Path, dst: Path) -> None:
    if src.resolve() == dst.resolve():
        raise ComBridgeError("staged_pptx and deck_pptx must be distinct paths")
    if os.name == "nt" and dst.exists():
        backup = dst.with_suffix(dst.suffix + ".bak")
        fn = ctypes.windll.kernel32.ReplaceFileW
        fn.argtypes = [ctypes.c_wchar_p, ctypes.c_wchar_p, ctypes.c_wchar_p, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_void_p]
        fn.restype = ctypes.c_int
        if fn(str(dst), str(src), str(backup), 0, None, None):
            if backup.exists():
                backup.unlink()
            return
    os.replace(src, dst)


def _com_retry_exceptions() -> tuple[type[BaseException], ...]:
    try:
        import pywintypes  # type: ignore[import-not-found]
        return (OSError, pywintypes.com_error)
    except ImportError:
        return (OSError,)


def _retry_com_call(fn: Callable[[], Any], *, max_retries: int = 5, base_delay: float = 0.05) -> Any:
    retryable = _com_retry_exceptions()
    for attempt in range(max_retries):
        try:
            return fn()
        except retryable as exc:
            if attempt + 1 >= max_retries:
                raise ComBridgeError(f"COM call failed after {max_retries} retries: {exc}") from exc
            time.sleep(base_delay * (2**attempt))
    raise ComBridgeError("COM retry loop exhausted")


@contextlib.contextmanager
def _win32_named_mutex(timeout_ms: int = 30000) -> Iterator[None]:
    if os.name != "nt":
        yield
        return
    k32 = ctypes.windll.kernel32
    handle = k32.CreateMutexW(None, False, _MUTEX_NAME)
    if not handle:
        raise ComBridgeError("Failed to create Windows COM named mutex")
    wait = k32.WaitForSingleObject(handle, timeout_ms)
    if wait not in (0, 0x00000080):
        k32.CloseHandle(handle)
        raise ComBridgeError(f"Timed out waiting for COM mutex (code={wait})")
    try:
        yield
    finally:
        k32.ReleaseMutex(handle)
        k32.CloseHandle(handle)


def _pump_messages() -> None:
    if os.name != "nt":
        return
    try:
        import pythoncom  # type: ignore[import-not-found]
        pythoncom.PumpWaitingMessages()
    except ImportError:
        return


def _lower_window(app: PowerPointAppProto) -> None:
    if os.name != "nt":
        return
    raw = getattr(app, "HWND", 0)
    hwnd = raw if type(raw) is int and raw > 0 else ctypes.windll.user32.FindWindowW("PPTFrameClass", None)
    if hwnd:
        ctypes.windll.user32.SetWindowPos(int(hwnd), _HWND_BOTTOM, 0, 0, 0, 0, _SWP_NOACTIVATE_FLAGS)


class PowerPointComBridge:
    """Exclusive STA bridge protecting user sessions and avoiding app.Quit() hazards."""

    def __init__(
        self,
        *,
        app_factory: Callable[[], tuple[PowerPointAppProto, bool]] | None = None,
        sleep_fn: Callable[[float], None] = time.sleep,
        frame_reader: Callable[[Path], float] | None = None,
        lock_factory: Callable[[], contextlib.AbstractContextManager[None]] | None = None,
    ) -> None:
        self._app_factory = app_factory or _default_win32_app_factory
        self._sleep = sleep_fn
        self._frame_reader = frame_reader
        self._lock_factory = lock_factory or _win32_named_mutex

    @contextlib.contextmanager
    def _session(self) -> Iterator[tuple[PowerPointAppProto, bool, list[bool]]]:
        did_quit = [False]
        with self._lock_factory():
            app, self_started = self._app_factory()
            app.DisplayAlerts = PP_ALERTS_NONE
            app.AutomationSecurity = MSO_AUTOMATION_SECURITY_FORCE_DISABLE
            try:
                yield app, self_started, did_quit
            finally:
                if self_started and int(app.Presentations.Count) == 0:
                    app.Quit()
                    did_quit[0] = True

    def hot_reload(self, deck_pptx: Path, staged_pptx: Path, *, goto_slide: int | None = None) -> ComSessionResult:
        """Safely swap deck_pptx if user has no unsaved edits, then reopen at previous slide."""
        deck_pptx, staged_pptx = deck_pptx.resolve(), staged_pptx.resolve()
        with self._session() as (app, self_started, did_quit):
            existing = _find_open_presentation(app, deck_pptx)
            target_slide = goto_slide
            if existing is not None:
                if not bool(existing.Saved):
                    raise DirtyUserSessionError(f"Unsaved edits detected in open presentation: {deck_pptx.name}")
                target_slide = target_slide or _current_slide_index(app) or 1
                _retry_com_call(existing.Close)
            _replace_file_atomic(staged_pptx, deck_pptx)
            opened = _retry_com_call(lambda: app.Presentations.Open(str(deck_pptx), False, False, True))
            _goto_slide(app, opened, target_slide or 1)
            _lower_window(app)
        return ComSessionResult(self_started=self_started, did_quit=did_quit[0])

    def export_shadow_copy_pngs(
        self, deck_pptx: Path, out_dir: Path, *, width: int = 1920, height: int = 1080,
    ) -> tuple[tuple[Path, ...], ComSessionResult]:
        """Export slides via Shadow-Copy headless open; retry non-activating window on black frame."""
        deck_pptx, out_dir = deck_pptx.resolve(), out_dir.resolve()
        with tempfile.TemporaryDirectory(prefix="pptwf_shadow_") as tmp:
            shadow = Path(tmp) / deck_pptx.name
            shutil.copy2(deck_pptx, shadow)
            retried = False
            with self._session() as (app, self_started, did_quit):
                out_dir.mkdir(parents=True, exist_ok=True)
                images = self._export_once(app, shadow, out_dir, width, height, with_window=False)
                if images and not any(is_frame_non_black(p, frame_reader=self._frame_reader) for p in images):
                    retried = True
                    images = self._export_once(app, shadow, out_dir, width, height, with_window=True)
        return images, ComSessionResult(self_started=self_started, did_quit=did_quit[0], retried_visible_window=retried)

    def _export_once(
        self,
        app: PowerPointAppProto,
        shadow: Path,
        out_dir: Path,
        width: int,
        height: int,
        *,
        with_window: bool,
    ) -> tuple[Path, ...]:
        pres = _retry_com_call(lambda: app.Presentations.Open(str(shadow), True, False, with_window))
        try:
            if with_window:
                _lower_window(app)
            slides_col = getattr(pres, "Slides", None)
            if slides_col is not None and hasattr(slides_col, "Count"):
                return _export_slides_individually(slides_col, out_dir, width, height)
            _retry_com_call(lambda: pres.Export(str(out_dir), "PNG", width, height))
        finally:
            _retry_com_call(pres.Close)
        return _collect_unique_pngs(out_dir)

    def export_video_slice(
        self, slice_pptx: Path, output_mp4: Path, *, timeout_sec: float = 60.0, poll_interval: float = 0.25,
    ) -> ComSessionResult:
        """Export 1-4 slide slice to MP4 via CreateVideo; retry non-activating window on black video."""
        slice_pptx, output_mp4 = slice_pptx.resolve(), output_mp4.resolve()
        output_mp4.parent.mkdir(parents=True, exist_ok=True)
        retried = False
        with self._session() as (app, self_started, did_quit):
            self._render_video_once(app, slice_pptx, output_mp4, False, timeout_sec, poll_interval)
            if not is_frame_non_black(output_mp4, frame_reader=self._frame_reader):
                retried = True
                self._render_video_once(app, slice_pptx, output_mp4, True, timeout_sec, poll_interval)
        if not is_frame_non_black(output_mp4, frame_reader=self._frame_reader):
            raise ComBridgeError(f"Exported video appears black even after visible retry: {output_mp4}")
        return ComSessionResult(self_started=self_started, did_quit=did_quit[0], retried_visible_window=retried)

    def _render_video_once(
        self, app: PowerPointAppProto, slice_pptx: Path, output_mp4: Path,
        with_window: bool, timeout_sec: float, poll_interval: float,
    ) -> None:
        pres = _retry_com_call(lambda: app.Presentations.Open(str(slice_pptx), True, False, with_window))
        try:
            if with_window:
                _lower_window(app)
            _retry_com_call(lambda: pres.CreateVideo(str(output_mp4), True, 2, 720, 15, 85))
            self._poll_video_done(pres, timeout_sec=timeout_sec, poll_interval=poll_interval)
        finally:
            _retry_com_call(pres.Close)

    def _poll_video_done(self, pres: PresentationProto, *, timeout_sec: float, poll_interval: float) -> None:
        elapsed = 0.0
        while elapsed <= timeout_sec:
            _pump_messages()
            status = int(pres.CreateVideoStatus)
            if status == VIDEO_STATUS_DONE:
                return
            if status == VIDEO_STATUS_FAILED:
                raise ComBridgeError("PowerPoint CreateVideo reported FAILED status")
            self._sleep(poll_interval)
            elapsed += poll_interval
        raise ComBridgeError(f"CreateVideo timed out after {timeout_sec}s")


def _export_slides_individually(slides_col: Any, out_dir: Path, width: int, height: int) -> tuple[Path, ...]:
    exported: list[Path] = []
    for idx in range(1, int(slides_col.Count) + 1):
        out_png = out_dir / f"slide_{idx:02d}.png"
        slide = slides_col.Item(idx)
        _retry_com_call(lambda s=slide, p=out_png: s.Export(str(p), "PNG", width, height))
        exported.append(out_png)
    return tuple(exported)


def _collect_unique_pngs(out_dir: Path) -> tuple[Path, ...]:
    seen = {str(e.resolve()).lower(): e for e in sorted(out_dir.iterdir()) if e.is_file() and e.suffix.lower() == ".png"}
    return tuple(seen.values())


def _find_open_presentation(app: PowerPointAppProto, target: Path) -> PresentationProto | None:
    norm = str(target.resolve()).lower()
    for idx in range(1, int(app.Presentations.Count) + 1):
        pres = app.Presentations.Item(idx)
        if str(Path(pres.FullName).resolve()).lower() == norm:
            return pres
    return None


def _current_slide_index(app: PowerPointAppProto) -> int | None:
    window = getattr(app, "ActiveWindow", None)
    view = getattr(window, "View", None) if window is not None else None
    slide = getattr(view, "Slide", None) if view is not None else None
    idx = getattr(slide, "SlideIndex", None) if slide is not None else None
    return int(idx) if idx is not None else None


def _goto_slide(app: PowerPointAppProto, pres: PresentationProto, slide_index: int) -> None:
    window = getattr(app, "ActiveWindow", None)
    view = getattr(window, "View", None) if window is not None else None
    if view is not None and hasattr(view, "GotoSlide"):
        view.GotoSlide(slide_index)


def _default_win32_app_factory() -> tuple[PowerPointAppProto, bool]:
    if os.name != "nt":
        raise ComBridgeError("WIN_COM_LIVE_PENDING: Windows COM unavailable on non-Windows host")
    try:
        import pythoncom  # type: ignore[import-not-found]
        import win32com.client  # type: ignore[import-not-found]
    except ImportError as exc:
        raise ComBridgeError("WIN_COM_LIVE_PENDING: pywin32 not installed") from exc
    pythoncom.CoInitialize()
    try:
        return win32com.client.GetActiveObject("PowerPoint.Application"), False
    except Exception:
        return win32com.client.DispatchEx("PowerPoint.Application"), True
