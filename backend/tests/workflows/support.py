from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from pathlib import Path

import pytest
from temporalio.testing import WorkflowEnvironment

from app.core.config import settings
from app.workflows import close_temporal_client

REPO_ROOT = Path(__file__).resolve().parents[3]
SERVER_CACHE = REPO_ROOT / "verify-out" / "tools" / "temporal"
HISTORIES = REPO_ROOT / "ops" / "verify" / "workflow-histories"


async def start_time_skipping() -> WorkflowEnvironment:
    cache = str(SERVER_CACHE) if SERVER_CACHE.is_dir() else None
    return await WorkflowEnvironment.start_time_skipping(download_dest_dir=cache)


@asynccontextmanager
async def temporal_env(
    monkeypatch: pytest.MonkeyPatch,
) -> AsyncGenerator[WorkflowEnvironment]:
    close_temporal_client()
    async with await start_time_skipping() as env:
        target = env.client.service_client.config.target_host
        monkeypatch.setattr(settings, "TEMPORAL_ENABLED", True)
        monkeypatch.setattr(settings, "TEMPORAL_ADDRESS", target)
        try:
            yield env
        finally:
            close_temporal_client()
