"""Architecture hygiene & anti-spaghetti hard gate (G1-Code)."""

from __future__ import annotations

import ast
import re
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
PKG_DIR = REPO_ROOT / "pptwf"

LAYER_MAP: dict[str, int] = {
    "__init__": 0,
    "errors": 0,
    "models": 0,
    "paths": 1,
    "zip_io": 1,
    "sfnt_check": 1,
    "preflight": 1,
    "workspace": 2,
    "ooxml_inspect": 2,
    "ooxml_graft": 2,
    "ooxml_edit": 2,
    "ooxml_guard": 2,
    "transitions": 2,
    "master_clone": 2,
    "effect_transplant": 2,
    "engine_pptmaster": 3,
    "engine_officecli": 3,
    "engine_smartart": 3,
    "engine_manim": 3,
    "com_bridge": 3,
    "visual_qa": 4,
    "distiller": 4,
    "bootstrap": 4,
    "pipeline": 4,
    "plan_runner": 4,
    "cli_edit": 5,
    "cli": 5,
    "__main__": 6,
}

FORBIDDEN_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("banned_native_screenshot", re.compile(r"view\s+screenshot\s+--render\s+native")),
    ("banned_raw_set_timing", re.compile(r"raw-set[^\n]*timing")),
    ("env_taint_test_mock_ci", re.compile(r'os\.environ(?:\.get)?\s*[\[\(]\s*["\'](?:TEST|MOCK|CI)["\']')),
    ("hardcoded_user_path", re.compile(r"C:\\\\?Users\\\\|Desktop\\\\Deepseek")),
)

CONTROL_NODES = (ast.If, ast.For, ast.AsyncFor, ast.While, ast.Try, ast.With, ast.AsyncWith)


def _max_nesting(node: ast.AST, depth: int = 0) -> int:
    best = depth
    for child in ast.iter_child_nodes(node):
        if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            continue
        next_depth = depth + 1 if isinstance(child, CONTROL_NODES) else depth
        best = max(best, _max_nesting(child, next_depth))
    return best


class TestArchHygiene(unittest.TestCase):
    def test_no_legacy_node_or_garbage_files(self) -> None:
        for forbidden in ("node_modules", "package.json", "tsconfig.json", "vite.config.ts"):
            self.assertFalse((REPO_ROOT / forbidden).exists(), f"Legacy artifact found: {forbidden}")
        for py in PKG_DIR.rglob("*.py"):
            self.assertNotIn(py.name, {"utils.py", "helpers.py"}, f"Trash module forbidden: {py.name}")

    def test_skill_and_verify_size_limits(self) -> None:
        skill_lines = (REPO_ROOT / "SKILL.md").read_text(encoding="utf-8").splitlines()
        self.assertLessEqual(len(skill_lines), 120, f"SKILL.md too long: {len(skill_lines)} lines")
        verify_lines = (REPO_ROOT / "verify.mjs").read_text(encoding="utf-8").splitlines()
        self.assertLessEqual(len(verify_lines), 35, f"verify.mjs too long: {len(verify_lines)} lines")

    def test_module_size_functions_and_nesting(self) -> None:
        py_files = sorted(PKG_DIR.glob("*.py"))
        self.assertGreaterEqual(len(py_files), 14)
        for py in py_files:
            raw = py.read_bytes()
            text = raw.decode("utf-8")
            lines = text.splitlines()
            self.assertLessEqual(len(lines), 350, f"{py.name} exceeds 350 lines ({len(lines)})")
            self.assertLessEqual(len(raw), 18 * 1024, f"{py.name} exceeds 18KB ({len(raw)})")
            self.assertIn("from __future__ import annotations", text, f"{py.name} missing future annotations")

            tree = ast.parse(text, filename=str(py))
            for node in ast.walk(tree):
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    span = (node.end_lineno or node.lineno) - node.lineno + 1
                    self.assertLessEqual(span, 45, f"{py.name}:{node.name} is {span} lines (>45)")
                    nesting = _max_nesting(node)
                    self.assertLessEqual(nesting, 3, f"{py.name}:{node.name} nesting={nesting} (>3)")
                if isinstance(node, ast.ExceptHandler):
                    is_pass = len(node.body) == 1 and isinstance(node.body[0], ast.Pass)
                    self.assertFalse(is_pass, f"{py.name} contains bare except/pass")

    def test_forbidden_patterns_zero_hits(self) -> None:
        for py in PKG_DIR.rglob("*.py"):
            text = py.read_text(encoding="utf-8")
            for label, pattern in FORBIDDEN_PATTERNS:
                self.assertIsNone(pattern.search(text), f"{py.name} violated {label}")

    def test_strict_unidirectional_dag(self) -> None:
        graph: dict[str, set[str]] = {}
        for py in sorted(PKG_DIR.glob("*.py")):
            mod = py.stem
            self.assertIn(mod, LAYER_MAP, f"Unregistered module in DAG: {mod}")
            src_layer = LAYER_MAP[mod]
            targets: set[str] = set()
            tree = ast.parse(py.read_text(encoding="utf-8"), filename=str(py))
            for node in ast.walk(tree):
                if isinstance(node, ast.ImportFrom) and node.module and node.module.startswith("pptwf."):
                    targets.add(node.module.split(".")[1])
                elif isinstance(node, ast.Import):
                    targets.update(
                        alias.name.split(".")[1]
                        for alias in node.names
                        if alias.name.startswith("pptwf.")
                    )
            for target in targets:
                self.assertIn(target, LAYER_MAP, f"Unknown import pptwf.{target}")
                self.assertLessEqual(
                    LAYER_MAP[target],
                    src_layer,
                    f"DAG violation: {mod}(L{src_layer}) imports {target}(L{LAYER_MAP[target]})",
                )
            graph[mod] = targets
        _assert_acyclic(self, graph)


def _assert_acyclic(case: unittest.TestCase, graph: dict[str, set[str]]) -> None:
    visiting: set[str] = set()
    visited: set[str] = set()

    def dfs(node: str) -> None:
        case.assertNotIn(node, visiting, f"Cycle detected involving {node}")
        if node in visited:
            return
        visiting.add(node)
        for nxt in graph.get(node, ()):
            dfs(nxt)
        visiting.remove(node)
        visited.add(node)

    for mod in graph:
        dfs(mod)


if __name__ == "__main__":
    unittest.main()
