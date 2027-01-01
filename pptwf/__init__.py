"""pptwf: Pure-Python native PowerPoint workflow engine (v3.2)."""

from __future__ import annotations

import importlib

__version__ = "3.2.0"

_EXPORTS: dict[str, tuple[str, str]] = {
    "run_plan": ("pptwf.plan_runner", "run_plan"),
    "get_cli_schema": ("pptwf.plan_runner", "get_cli_schema"),
    "ingest_assets": ("pptwf.pipeline", "ingest_assets"),
    "transplant_effect_slide": ("pptwf.effect_transplant", "transplant_effect_slide"),
    "list_slide_shapes": ("pptwf.ooxml_inspect", "list_slide_shapes"),
    "list_media": ("pptwf.ooxml_inspect", "list_media"),
    "patch_slide_text_inplace": ("pptwf.ooxml_graft", "patch_slide_text_inplace"),
    "replace_text_across_slides": ("pptwf.ooxml_edit", "replace_text_across_slides"),
    "replace_media": ("pptwf.ooxml_edit", "replace_media"),
    "set_slide_transition": ("pptwf.transitions", "set_slide_transition"),
    "run_preflight": ("pptwf.preflight", "run_preflight"),
    "run_visual_qa": ("pptwf.visual_qa", "run_visual_qa"),
    "distill_effect_recipe": ("pptwf.distiller", "distill_effect_recipe"),
    "blend_ref_styles": ("pptwf.engine_pptmaster", "blend_ref_styles"),
    "unlock_slides": ("pptwf.workspace", "unlock_slides"),
    "rollback_deck": ("pptwf.workspace", "rollback_deck"),
}

__all__ = ["__version__", *_EXPORTS.keys()]


def __getattr__(name: str) -> object:
    spec = _EXPORTS.get(name)
    if spec is None:
        raise AttributeError(f"module 'pptwf' has no attribute {name!r}")
    return getattr(importlib.import_module(spec[0]), spec[1])
