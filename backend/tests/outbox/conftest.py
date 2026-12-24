from collections.abc import Generator

import pytest
from sqlalchemy import Engine

from app.outbox.registry import reset_registry
from tests.conftest import _truncate


@pytest.fixture(autouse=True)
def clean_registry() -> Generator[None]:
    reset_registry()
    yield
    reset_registry()


@pytest.fixture(autouse=True)
def clean_committed_rows(
    request: pytest.FixtureRequest, worker_engine: Engine
) -> Generator[None]:
    """Tests that commit through worker_engine skip the db fixture's cleanup."""
    yield
    if request.node.get_closest_marker("commits"):
        _truncate(str(worker_engine.url.database))
