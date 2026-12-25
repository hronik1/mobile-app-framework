from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager

import pytest
from temporalio.testing import WorkflowEnvironment

from app.core.config import settings
from app.workflows import close_temporal_client


@asynccontextmanager
async def temporal_env(
    monkeypatch: pytest.MonkeyPatch,
) -> AsyncGenerator[WorkflowEnvironment]:
    close_temporal_client()
    async with await WorkflowEnvironment.start_time_skipping() as env:
        target = env.client.service_client.config.target_host
        monkeypatch.setattr(settings, "TEMPORAL_ENABLED", True)
        monkeypatch.setattr(settings, "TEMPORAL_ADDRESS", target)
        try:
            yield env
        finally:
            close_temporal_client()
