from collections.abc import Generator

import pytest
from framework_core.outbox.registry import reset_registry
from sqlalchemy import Engine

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
    yield
    if request.node.get_closest_marker("commits"):
        _truncate(str(worker_engine.url.database))
