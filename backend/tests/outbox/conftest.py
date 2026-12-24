from collections.abc import Generator

import pytest

from app.outbox.registry import reset_registry


@pytest.fixture(autouse=True)
def clean_registry() -> Generator[None]:
    reset_registry()
    yield
    reset_registry()
