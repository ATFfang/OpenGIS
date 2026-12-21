"""Reusable project-level Operations.

Operations are validated, runnable GIS/analysis capsules stored under
``<workspace>/.opengis/operations``. They package reusable domain programs.
"""

from .store import OperationError, OperationStore

__all__ = ["OperationError", "OperationStore"]
