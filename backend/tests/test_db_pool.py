import os
import subprocess
import sys

import pytest
from pydantic import ValidationError

from app.core.config import Settings

POOL_REPORT = """
from app.core.db import engine
pool = engine.pool
print(pool.size(), pool._max_overflow)
"""


def configured_pool(env: dict[str, str]) -> tuple[int, int]:
    child_env = {**os.environ, **env}
    for name in ("DB_POOL_SIZE", "DB_MAX_OVERFLOW"):
        if name not in env:
            child_env.pop(name, None)
    result = subprocess.run(
        [sys.executable, "-c", POOL_REPORT],
        env=child_env,
        capture_output=True,
        text=True,
        check=True,
    )
    size, overflow = result.stdout.split()
    return int(size), int(overflow)


def test_default_pool_matches_sqlalchemy_defaults() -> None:
    assert configured_pool({}) == (5, 10)


def test_pool_settings_come_from_the_environment() -> None:
    assert configured_pool({"DB_POOL_SIZE": "3", "DB_MAX_OVERFLOW": "0"}) == (3, 0)


@pytest.mark.parametrize(
    ("name", "value"),
    [("DB_POOL_SIZE", "0"), ("DB_POOL_SIZE", "-1"), ("DB_MAX_OVERFLOW", "-1")],
)
def test_invalid_pool_settings_fail_startup(name: str, value: str) -> None:
    with pytest.raises(ValidationError, match=name):
        Settings.model_validate({**Settings().model_dump(), name: value})
