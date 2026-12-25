"""Feature flags, evaluated on the server through OpenFeature."""

from app.flags.evaluate import evaluate, evaluate_public
from app.flags.provider import init_flags, shutdown_flags
from app.flags.registry import FLAGS, INTERNAL_EXAMPLE, WELCOME_BANNER, Flag, FlagValue

__all__ = [
    "FLAGS",
    "INTERNAL_EXAMPLE",
    "WELCOME_BANNER",
    "Flag",
    "FlagValue",
    "evaluate",
    "evaluate_public",
    "init_flags",
    "shutdown_flags",
]
