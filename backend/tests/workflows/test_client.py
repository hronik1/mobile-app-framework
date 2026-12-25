import asyncio
import socket
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest
from temporalio.service import RPCError

from app.core.config import settings
from app.workflows import (
    TemporalClientClosed,
    TemporalDisabled,
    WorkflowStart,
    close_temporal_client,
    start_workflow,
)
from tests.workflows.support import temporal_env

UNREACHABLE = "127.0.0.1:1"


def onboard(workflow_id: str) -> WorkflowStart:
    return start_workflow("OnboardUser", {"user_id": "u1"}, workflow_id=workflow_id)


def test_second_start_of_an_id_keeps_the_first_run(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def scenario() -> None:
        workflow_id = f"onboard-{uuid.uuid4()}"
        async with temporal_env(monkeypatch) as env:
            handle = env.client.get_workflow_handle(workflow_id)
            assert await asyncio.to_thread(onboard, workflow_id) == WorkflowStart(
                workflow_id, started=True
            )
            first = (await handle.describe()).run_id
            assert await asyncio.to_thread(onboard, workflow_id) == WorkflowStart(
                workflow_id, started=False
            )
            assert (await handle.describe()).run_id == first

    asyncio.run(scenario())


def test_concurrent_first_calls_start_one_workflow(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def scenario() -> None:
        workflow_id = f"onboard-{uuid.uuid4()}"
        async with temporal_env(monkeypatch):
            with ThreadPoolExecutor(max_workers=16) as pool:
                loop = asyncio.get_running_loop()
                results = await asyncio.gather(
                    *(
                        loop.run_in_executor(pool, onboard, workflow_id)
                        for _ in range(16)
                    )
                )
            assert [r.started for r in results].count(True) == 1
            names = [t.name for t in threading.enumerate()]
            assert names.count("temporal-client") == 1
        assert "temporal-client" not in [t.name for t in threading.enumerate()]

    asyncio.run(scenario())


def test_disabled_temporal_refuses_to_start(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "TEMPORAL_ENABLED", False)
    with pytest.raises(TemporalDisabled):
        onboard("onboard-disabled")


def test_connect_failure_raises_and_the_next_call_reconnects(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def scenario() -> None:
        async with temporal_env(monkeypatch):
            reachable = settings.TEMPORAL_ADDRESS
            monkeypatch.setattr(settings, "TEMPORAL_ADDRESS", UNREACHABLE)
            with pytest.raises((RuntimeError, TimeoutError)):
                await asyncio.to_thread(onboard, "onboard-unreachable")
            monkeypatch.setattr(settings, "TEMPORAL_ADDRESS", reachable)
            result = await asyncio.to_thread(onboard, f"onboard-{uuid.uuid4()}")
            assert result.started

    asyncio.run(scenario())


def test_close_fails_a_start_that_is_in_flight(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "TEMPORAL_ENABLED", True)
    with socket.create_server(("127.0.0.1", 0)) as silent:
        port = silent.getsockname()[1]
        monkeypatch.setattr(settings, "TEMPORAL_ADDRESS", f"127.0.0.1:{port}")
        with ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(onboard, "onboard-closing")
            silent.settimeout(5)
            connection, _ = silent.accept()
            with connection:
                close_temporal_client()
                with pytest.raises(TemporalClientClosed):
                    pending.result(timeout=5)


def test_start_errors_other_than_a_duplicate_reach_the_caller(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def scenario() -> None:
        async with temporal_env(monkeypatch):
            with pytest.raises(RPCError):
                await asyncio.to_thread(
                    start_workflow, "", None, workflow_id="no-workflow-type"
                )

    asyncio.run(scenario())
