"""Unified exception hierarchy for pptwf (Layer L0)."""

from __future__ import annotations


class PptwfError(Exception):
    """Base exception for all pptwf domain and engine errors."""

    def __init__(self, message: str, *, code: str = "PPTWF_ERROR") -> None:
        super().__init__(message)
        self.code = code


class DirtyUserSessionError(PptwfError):
    """Raised when an open PowerPoint deck has unsaved user edits."""

    def __init__(self, message: str) -> None:
        super().__init__(message, code="DIRTY_USER_SESSION")


class ManualLockError(PptwfError):
    """Raised when an AI write targets a manual-locked slide."""

    def __init__(self, message: str) -> None:
        super().__init__(message, code="MANUAL_LOCKED")


class InvalidPptxError(PptwfError):
    """Raised when a PPTX package or OOXML part is malformed."""

    def __init__(self, message: str) -> None:
        super().__init__(message, code="INVALID_PPTX")


class EngineMissingError(PptwfError):
    """Raised when an external engine binary or script is missing or tampered."""

    def __init__(self, message: str) -> None:
        super().__init__(message, code="ENGINE_MISSING")


class PolicyViolationError(PptwfError):
    """Raised when an operation violates a hard motion/ownership rule."""

    def __init__(self, message: str) -> None:
        super().__init__(message, code="POLICY_VIOLATION")


class ComBridgeError(PptwfError):
    """Raised when PowerPoint COM automation fails or times out."""

    def __init__(self, message: str) -> None:
        super().__init__(message, code="COM_BRIDGE_ERROR")
