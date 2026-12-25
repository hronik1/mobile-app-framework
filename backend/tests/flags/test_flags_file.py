"""The flags file that flagd serves must match the registry in the code."""

import json
from collections.abc import Generator
from pathlib import Path
from typing import Any

import pytest
from openfeature import api
from openfeature.contrib.provider.flagd import FlagdProvider
from openfeature.contrib.provider.flagd.config import ResolverType
from openfeature.evaluation_context import EvaluationContext

from app.flags import FLAGS, WELCOME_BANNER, Flag, evaluate

FLAGS_FILE = Path(__file__).resolve().parents[3] / "ops/deploy/flags/flags.json"
DEFINITIONS: dict[str, Any] = json.loads(FLAGS_FILE.read_text())["flags"]


@pytest.fixture
def flags_file() -> Generator[None]:
    """flagd's own evaluator, reading the file without a server."""
    api.set_provider_and_wait(
        FlagdProvider(
            resolver_type=ResolverType.FILE,
            offline_flag_source_path=str(FLAGS_FILE),
        )
    )
    yield
    api.clear_providers()


def test_the_file_and_the_registry_declare_the_same_flags() -> None:
    assert set(DEFINITIONS) == {flag.key for flag in FLAGS}


@pytest.mark.parametrize("flag", FLAGS, ids=lambda flag: flag.key)
def test_every_variant_has_the_declared_type(flag: Flag[Any]) -> None:
    # JSON has one number type, so a float flag can hold 1.
    allowed = (int, float) if type(flag.default) is float else (type(flag.default),)
    for name, value in DEFINITIONS[flag.key]["variants"].items():
        assert type(value) in allowed, f"{flag.key} variant {name}"


@pytest.mark.usefixtures("flags_file")
def test_the_banner_differs_for_a_signed_in_user() -> None:
    signed_in = EvaluationContext("u1", {"user_id": "u1"})
    assert evaluate(WELCOME_BANNER) == "Welcome from flagd"
    assert evaluate(WELCOME_BANNER, signed_in) == "Welcome back"
