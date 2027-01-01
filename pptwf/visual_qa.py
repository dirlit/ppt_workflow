"""Zero-ffmpeg 3-layer visual QA orchestration: L1/L2/L3 (Layer L4)."""

from __future__ import annotations

import tempfile
import zipfile
from pathlib import Path
from typing import Iterable, Sequence

try:
    from lxml import etree as ET
except ImportError:
    import xml.etree.ElementTree as ET  # type: ignore[no-redef]

from pptwf.com_bridge import PowerPointComBridge
from pptwf.engine_officecli import OfficeCliEngine
from pptwf.errors import ComBridgeError, InvalidPptxError
from pptwf.models import QaArtifact
from pptwf.ooxml_graft import graft_slides_raw_zip
from pptwf.preflight import run_preflight
from pptwf.zip_io import write_zip_atomic

_NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
_NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_NS_REL = "http://schemas.openxmlformats.org/package/2006/relationships"


def collect_click_groups(slide_xml: bytes) -> tuple[tuple[str, ...], ...]:
    """Extract ordered shape-ID groups triggered by click animations in <p:timing>."""
    root = ET.fromstring(slide_xml)
    groups: list[tuple[str, ...]] = []
    for ctn in root.iter(f"{{{_NS_P}}}cTn"):
        if ctn.attrib.get("nodeType") != "clickEffect":
            continue
        spids = tuple(
            dict.fromkeys(
                node.attrib["spid"]
                for node in ctn.iter(f"{{{_NS_P}}}spTgt")
                if "spid" in node.attrib
            )
        )
        if spids:
            groups.append(spids)
    return tuple(groups)


def _apply_hidden_to_spids(slide_xml: bytes, hidden_spids: frozenset[str]) -> bytes:
    """Set hidden='1' on <p:cNvPr> for shapes not yet revealed in a click beat."""
    root = ET.fromstring(slide_xml)
    for cnv in root.iter(f"{{{_NS_P}}}cNvPr"):
        if cnv.attrib.get("id") in hidden_spids:
            cnv.attrib["hidden"] = "1"
    return ET.tostring(root, encoding="utf-8", xml_declaration=True)


def expand_click_beats(deck_pptx: Path, slide_index: int, out_dir: Path) -> tuple[Path, ...]:
    """Generate beat_0..beat_K PPTX variants by toggling hidden='1' via lxml."""
    part_name = f"ppt/slides/slide{slide_index}.xml"
    with zipfile.ZipFile(deck_pptx, "r") as zf:
        if part_name not in zf.namelist():
            raise InvalidPptxError(f"Slide not found for beat expansion: {part_name}")
        base_xml = zf.read(part_name)

    groups = collect_click_groups(base_xml)
    out_dir.mkdir(parents=True, exist_ok=True)
    if not groups:
        beat0 = out_dir / f"slide{slide_index}_beat_0.pptx"
        graft_slides_raw_zip(deck_pptx, {slide_index: base_xml}, output_pptx=beat0)
        return (beat0,)

    outputs: list[Path] = []
    for beat in range(len(groups) + 1):
        hidden = frozenset(spid for grp in groups[beat:] for spid in grp)
        mutated = _apply_hidden_to_spids(base_xml, hidden)
        out_path = out_dir / f"slide{slide_index}_beat_{beat}.pptx"
        graft_slides_raw_zip(deck_pptx, {slide_index: mutated}, output_pptx=out_path)
        outputs.append(out_path)
    return tuple(outputs)


def slice_hero_slides_pptx(
    deck_pptx: Path,
    slide_indices: Sequence[int],
    output_pptx: Path,
) -> Path:
    """Create a 1-4 slide slice PPTX by filtering <p:sldIdLst> without mutating slide XML."""
    wanted = tuple(dict.fromkeys(int(i) for i in slide_indices if int(i) >= 1))[:4]
    if not wanted:
        raise InvalidPptxError("At least one 1-based slide index is required for slicing")
    with zipfile.ZipFile(deck_pptx, "r") as zin:
        parts = {name: zin.read(name) for name in zin.namelist()}
    pres_root = ET.fromstring(parts["ppt/presentation.xml"])
    sld_id_lst = pres_root.find(f"{{{_NS_P}}}sldIdLst")
    if sld_id_lst is None:
        raise InvalidPptxError("presentation.xml missing <p:sldIdLst>")
    all_nodes = list(sld_id_lst.findall(f"{{{_NS_P}}}sldId"))
    keep_positions = {pos for pos in wanted if 1 <= pos <= len(all_nodes)}
    if not keep_positions:
        raise InvalidPptxError(f"Requested hero slides {wanted} out of range (1..{len(all_nodes)})")
    for pos, node in enumerate(all_nodes, start=1):
        if pos not in keep_positions:
            sld_id_lst.remove(node)
    parts["ppt/presentation.xml"] = ET.tostring(pres_root, encoding="utf-8", xml_declaration=True)
    _write_zip_atomic(output_pptx, parts)
    return output_pptx


def _write_zip_atomic(dest: Path, parts: dict[str, bytes]) -> None:
    write_zip_atomic(dest, parts, prefix=".slice_")


def run_visual_qa(
    deck_pptx: Path,
    qa_dir: Path,
    *,
    officecli: OfficeCliEngine | None = None,
    com_bridge: PowerPointComBridge | None = None,
    hero_slides: Sequence[int] = (),
    beat_slides: Sequence[int] = (),
    font_files: Iterable[Path] = (),
    max_deck_seconds: float | None = None,
) -> QaArtifact:
    """Run L1 static preflight, L2 Shadow-Copy PNG (+ beat PNGs), and L3 sliced CreateVideo."""
    preflight = run_preflight(deck_pptx, font_files=font_files, max_deck_seconds=max_deck_seconds)
    if officecli is not None:
        officecli.validate(deck_pptx)
    if not preflight.passed:
        return QaArtifact(preflight=preflight, l2_images=(), l3_videos=(), live_status="FAILED")
    if com_bridge is None:
        return QaArtifact(preflight=preflight, l2_images=(), l3_videos=(), live_status="WIN_COM_LIVE_PENDING")
    return _run_live_layers(deck_pptx, qa_dir, preflight, com_bridge, hero_slides, beat_slides)


def _export_single_slide_beats(
    deck_pptx: Path,
    slide_index: int,
    tmp_dir: Path,
    qa_dir: Path,
    com_bridge: PowerPointComBridge,
) -> list[Path]:
    out: list[Path] = []
    variants = expand_click_beats(deck_pptx, slide_index, tmp_dir / f"s{slide_index}")
    for b_idx, variant_pptx in enumerate(variants):
        imgs, _ = com_bridge.export_shadow_copy_pngs(variant_pptx, qa_dir / "l2_beats" / f"s{slide_index}_b{b_idx}")
        if imgs and slide_index <= len(imgs):
            out.append(imgs[slide_index - 1])
    return out


def _export_beat_pngs(
    deck_pptx: Path,
    beat_slides: Sequence[int],
    qa_dir: Path,
    com_bridge: PowerPointComBridge,
) -> list[Path]:
    beat_images: list[Path] = []
    with tempfile.TemporaryDirectory(prefix="pptwf_beats_") as tmp:
        for s_idx in beat_slides:
            beat_images.extend(_export_single_slide_beats(deck_pptx, s_idx, Path(tmp), qa_dir, com_bridge))
    return beat_images


def _sample_frame_indices(total: int, count: int) -> list[int]:
    if total <= 1 or count <= 1:
        return [0]
    return sorted({round(i * (total - 1) / (count - 1)) for i in range(count)})


def _write_keyframes(cap: object, cv2: object, total: int, out_dir: Path, count: int) -> tuple[Path, ...]:
    out_dir.mkdir(parents=True, exist_ok=True)
    saved: list[Path] = []
    for seq, frame_idx in enumerate(_sample_frame_indices(max(total, 1), count), start=1):
        cap.set(cv2.CAP_PROP_POS_FRAMES, frame_idx)  # type: ignore[attr-defined]
        ok, frame = cap.read()  # type: ignore[attr-defined]
        if not ok or frame is None:
            continue
        ok_enc, buf = cv2.imencode(".png", frame)  # type: ignore[attr-defined]
        if not ok_enc:
            continue
        dest = out_dir / f"frame_{seq:02d}_f{frame_idx:04d}.png"
        dest.write_bytes(buf.tobytes())
        saved.append(dest)
    return tuple(saved)


def extract_video_keyframes(video_path: Path, out_dir: Path, count: int = 6) -> tuple[Path, ...]:
    """Evenly extract keyframe PNGs from a video using cv2; return () when cv2/video unavailable."""
    if count <= 0 or not video_path.is_file():
        return ()
    try:
        import cv2  # type: ignore[import-not-found]
    except ImportError:
        return ()
    cap = cv2.VideoCapture(str(video_path))
    if not cap.isOpened():
        cap.release()
        return ()
    try:
        total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        return _write_keyframes(cap, cv2, total, out_dir, count)
    finally:
        cap.release()


def _run_live_layers(
    deck_pptx: Path,
    qa_dir: Path,
    preflight: object,
    com_bridge: PowerPointComBridge,
    hero_slides: Sequence[int],
    beat_slides: Sequence[int],
) -> QaArtifact:
    try:
        base_images, _ = com_bridge.export_shadow_copy_pngs(deck_pptx, qa_dir / "l2_png")
        beat_images = _export_beat_pngs(deck_pptx, beat_slides, qa_dir, com_bridge) if beat_slides else []
        videos: list[Path] = []
        frames: list[Path] = []
        if hero_slides:
            with tempfile.TemporaryDirectory(prefix="pptwf_hero_") as tmp:
                slice_pptx = slice_hero_slides_pptx(deck_pptx, hero_slides, Path(tmp) / "hero_slice.pptx")
                mp4 = qa_dir / "l3_video" / "hero_slice.mp4"
                com_bridge.export_video_slice(slice_pptx, mp4)
                videos.append(mp4)
                frames.extend(extract_video_keyframes(mp4, qa_dir / "l3_frames"))
        return QaArtifact(
            preflight=preflight,  # type: ignore[arg-type]
            l2_images=tuple([*base_images, *beat_images]),
            l3_videos=tuple(videos),
            live_status="VERIFIED",
            l3_frames=tuple(frames),
        )
    except ComBridgeError as exc:
        if "WIN_COM_LIVE_PENDING" in str(exc):
            return QaArtifact(preflight=preflight, l2_images=(), l3_videos=(), live_status="WIN_COM_LIVE_PENDING")  # type: ignore[arg-type]
        raise
