"""Optional CLI-only SmartArt sidecar adapter for powerpointcli.exe (Layer L3)."""

from __future__ import annotations

import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Sequence

from pptwf.errors import EngineMissingError, PolicyViolationError, PptwfError
from pptwf.models import EnginePaths
from pptwf.paths import load_sidecar_lock, verify_locked_binary

RunnerFn = Callable[[Sequence[str], Path], subprocess.CompletedProcess[str]]

ALLOWED_SMARTART_ACTIONS: frozenset[str] = frozenset(
    {"list-layouts", "add", "add-node", "remove-node", "set-text", "change-layout", "list-nodes"}
)
_BANNED_TOKENS: frozenset[str] = frozenset({"mcp", "serve", "install", "daemon", "server"})


@dataclass(frozen=True)
class SmartArtResult:
    """Captured result from an allowlisted powerpointcli.exe SmartArt call."""

    action: str
    command: tuple[str, ...]
    returncode: int
    stdout: str
    stderr: str


def _default_runner(cmd: Sequence[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(list(cmd), cwd=str(cwd), capture_output=True, text=True, check=False)


def _read_optional_sha256(lock_path: Path | None) -> str:
    if lock_path is None or not lock_path.is_file():
        return ""
    data = load_sidecar_lock(lock_path)
    sidecars = data.get("optionalSidecars")
    if not isinstance(sidecars, dict):
        return ""
    entry = sidecars.get("powerpointcli")
    if not isinstance(entry, dict):
        return ""
    raw = entry.get("sha256")
    return raw.strip() if isinstance(raw, str) else ""


class SmartArtEngine:
    """Strict 7-action SmartArt CLI-only wrapper (never registers or starts MCP)."""

    def __init__(
        self,
        paths: EnginePaths,
        *,
        runner: RunnerFn | None = None,
        verify_sha256: bool = True,
    ) -> None:
        self._paths = paths
        self._runner = runner or _default_runner
        self._verify_sha256 = verify_sha256

    def is_available(self) -> bool:
        """Return True iff optional powerpointcli.exe is configured and present on disk."""
        binary = self._paths.powerpointcli_bin
        return binary is not None and binary.is_file()

    def _resolve_binary(self) -> Path:
        binary = self._paths.powerpointcli_bin
        if binary is None or not binary.is_file():
            raise EngineMissingError(
                "OPTIONAL_BINARY_NOT_INSTALLED: powerpointcli.exe not found (SmartArt sidecar is optional)"
            )
        if self._verify_sha256:
            expected = _read_optional_sha256(self._paths.sidecar_lock)
            if expected:
                verify_locked_binary(binary, expected)
        return binary

    def run_action(self, action: str, args: Sequence[str], *, cwd: Path | None = None) -> SmartArtResult:
        """Execute one allowlisted SmartArt CLI subcommand; hard-block MCP/serve/install."""
        norm = action.strip().lower()
        if norm in _BANNED_TOKENS or norm not in ALLOWED_SMARTART_ACTIONS:
            raise PolicyViolationError(f"SmartArt sidecar action forbidden: {action!r}")
        skip_next = False
        for token in args:
            if skip_next:
                skip_next = False
                continue
            cleaned = token.strip().lower()
            if cleaned == "--text":
                skip_next = True
                continue
            if cleaned.lstrip("-") in _BANNED_TOKENS:
                raise PolicyViolationError(f"Forbidden token {token!r} in SmartArt CLI args")
        binary = self._resolve_binary()
        cmd = (str(binary), "smartart", norm, *args)
        work_dir = cwd or self._paths.repo_root
        proc = self._runner(cmd, work_dir)
        if proc.returncode != 0:
            detail = proc.stderr.strip() or proc.stdout.strip()
            raise PptwfError(f"powerpointcli smartart {norm} failed ({proc.returncode}): {detail}", code="SMARTART_FAILED")
        return SmartArtResult(action=norm, command=cmd, returncode=proc.returncode, stdout=proc.stdout, stderr=proc.stderr)

    def list_layouts(self, pptx_path: Path) -> SmartArtResult:
        """List available native PowerPoint SmartArt layouts."""
        p = pptx_path.resolve()
        return self.run_action("list-layouts", [str(p)], cwd=p.parent)

    def add_smartart(self, pptx_path: Path, slide_index: int, layout: str) -> SmartArtResult:
        """Add a native SmartArt graphic to a slide."""
        p = pptx_path.resolve()
        return self.run_action("add", [str(p), "--slide", str(slide_index), "--layout", layout], cwd=p.parent)

    def add_node(self, pptx_path: Path, slide_index: int, shape_name: str, text: str) -> SmartArtResult:
        """Add a node to an existing SmartArt graphic."""
        p = pptx_path.resolve()
        return self.run_action("add-node", [str(p), "--slide", str(slide_index), "--shape", shape_name, "--text", text], cwd=p.parent)

    def remove_node(self, pptx_path: Path, slide_index: int, shape_name: str, node_index: int) -> SmartArtResult:
        """Remove a node from an existing SmartArt graphic."""
        p = pptx_path.resolve()
        return self.run_action("remove-node", [str(p), "--slide", str(slide_index), "--shape", shape_name, "--index", str(node_index)], cwd=p.parent)

    def set_text(self, pptx_path: Path, slide_index: int, shape_name: str, node_index: int, text: str) -> SmartArtResult:
        """Update text of a SmartArt node."""
        p = pptx_path.resolve()
        return self.run_action("set-text", [str(p), "--slide", str(slide_index), "--shape", shape_name, "--index", str(node_index), "--text", text], cwd=p.parent)

    def change_layout(self, pptx_path: Path, slide_index: int, shape_name: str, layout: str) -> SmartArtResult:
        """Switch layout of an existing SmartArt graphic."""
        p = pptx_path.resolve()
        return self.run_action("change-layout", [str(p), "--slide", str(slide_index), "--shape", shape_name, "--layout", layout], cwd=p.parent)

    def list_nodes(self, pptx_path: Path, slide_index: int, shape_name: str) -> SmartArtResult:
        """List all nodes inside an existing SmartArt graphic."""
        p = pptx_path.resolve()
        return self.run_action("list-nodes", [str(p), "--slide", str(slide_index), "--shape", shape_name], cwd=p.parent)
