import asyncio
import os
import signal
import uuid
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from datetime import timedelta

import pytest
from opentelemetry import trace
from temporalio import activity, workflow
from temporalio.client import WorkflowHistory
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import (
    Replayer,
    UnsandboxedWorkflowRunner,
    Worker,
    WorkflowRunner,
)

from app.workflow_worker import run, serve
from app.workflows import start_workflow
from app.workflows.client import connect_client
from app.workflows.onboarding import (
    FOLLOW_UP_DELAY,
    OnboardingStep,
    OnboardUser,
    OnboardUserWorkflow,
)
from app.workflows.registry import WORKFLOWS, workflow_runner
from tests.utils.otel import span_exporter
from tests.workflows.support import HISTORIES, start_time_skipping, temporal_env


@asynccontextmanager
async def running_worker() -> AsyncGenerator[None]:
    stop = asyncio.Event()
    worker = asyncio.create_task(serve(await connect_client(), stop))
    try:
        yield
    finally:
        stop.set()
        await worker


async def onboard(workflow_id: str) -> bool:
    start = await asyncio.to_thread(
        start_workflow, "OnboardUser", {"user_id": "u1"}, workflow_id=workflow_id
    )
    return start.started


async def result_of(env: WorkflowEnvironment, workflow_id: str) -> list[str]:
    async with asyncio.timeout(20):
        await env.sleep(FOLLOW_UP_DELAY + timedelta(days=1))
        result: list[str] = await env.client.get_workflow_handle(workflow_id).result()
        return result


def expected_steps(workflow_id: str) -> list[str]:
    return [f"{workflow_id}:welcome", f"{workflow_id}:follow_up"]


def test_redelivery_after_completion_starts_no_second_run(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def scenario() -> None:
        workflow_id = f"onboard-{uuid.uuid4()}"
        async with temporal_env(monkeypatch) as env, running_worker():
            handle = env.client.get_workflow_handle(workflow_id)
            assert await onboard(workflow_id)
            assert await result_of(env, workflow_id) == expected_steps(workflow_id)
            first = (await handle.describe()).run_id
            assert not await onboard(workflow_id)
            assert (await handle.describe()).run_id == first

    asyncio.run(scenario())


def test_multi_day_timer_is_skipped(monkeypatch: pytest.MonkeyPatch) -> None:
    async def scenario() -> None:
        workflow_id = f"onboard-{uuid.uuid4()}"
        async with temporal_env(monkeypatch) as env, running_worker():
            await onboard(workflow_id)
            await result_of(env, workflow_id)
            desc = await env.client.get_workflow_handle(workflow_id).describe()
            assert desc.close_time is not None
            assert desc.close_time - desc.start_time >= FOLLOW_UP_DELAY

    assert FOLLOW_UP_DELAY >= timedelta(days=1)
    asyncio.run(scenario())


def test_failed_activity_is_retried() -> None:
    attempts: list[tuple[str, int]] = []

    @activity.defn(name="send_onboarding_step")
    async def flaky(step: OnboardingStep) -> str:
        attempts.append((step.name, activity.info().attempt))
        if activity.info().attempt == 1:
            raise RuntimeError("transient")
        return step.name

    async def scenario() -> None:
        async with await start_time_skipping() as env:
            async with Worker(
                env.client,
                task_queue="retries",
                workflows=WORKFLOWS,
                activities=[flaky],
                workflow_runner=workflow_runner(),
            ):
                result = await env.client.execute_workflow(
                    OnboardUserWorkflow.run,
                    OnboardUser("u1"),
                    id=f"onboard-{uuid.uuid4()}",
                    task_queue="retries",
                )
        assert result == ["welcome", "follow_up"]
        assert attempts == [
            ("welcome", 1),
            ("welcome", 2),
            ("follow_up", 1),
            ("follow_up", 2),
        ]

    asyncio.run(scenario())


def test_caller_trace_reaches_the_activity(monkeypatch: pytest.MonkeyPatch) -> None:
    exporter = span_exporter()

    async def scenario() -> int:
        workflow_id = f"onboard-{uuid.uuid4()}"
        async with temporal_env(monkeypatch) as env, running_worker():
            with trace.get_tracer(__name__).start_as_current_span("caller") as span:
                await onboard(workflow_id)
            await result_of(env, workflow_id)
            return span.get_span_context().trace_id

    trace_id = asyncio.run(scenario())
    names = {
        s.name
        for s in exporter.get_finished_spans()
        if s.context and s.context.trace_id == trace_id
    }
    assert {
        "StartWorkflow:OnboardUser",
        "RunActivity:send_onboarding_step",
    } <= names


def test_worker_process_runs_a_workflow_and_stops_on_sigterm(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def scenario() -> None:
        workflow_id = f"onboard-{uuid.uuid4()}"
        async with temporal_env(monkeypatch) as env:
            worker = asyncio.create_task(run())
            await onboard(workflow_id)
            assert await result_of(env, workflow_id) == expected_steps(workflow_id)
            os.kill(os.getpid(), signal.SIGTERM)
            async with asyncio.timeout(20):
                await worker

    asyncio.run(scenario())


def replay(
    history: WorkflowHistory, workflows: list[type], runner: WorkflowRunner
) -> None:
    replayer = Replayer(workflows=workflows, workflow_runner=runner)
    asyncio.run(replayer.replay_workflow(history))


def recorded_histories() -> list[WorkflowHistory]:
    return [
        WorkflowHistory.from_json("onboard-recorded", path.read_text())
        for path in sorted(HISTORIES.glob("onboard-user-*.json"))
    ]


def test_current_workflow_replays_recorded_histories() -> None:
    histories = recorded_histories()
    assert histories
    for history in histories:
        replay(history, WORKFLOWS, workflow_runner())


@workflow.defn(name="OnboardUser")
class WithoutTimer:
    @workflow.run
    async def run(self, user: OnboardUser) -> None:
        await workflow.execute_activity(
            "send_onboarding_step",
            OnboardingStep(user.user_id, "welcome"),
            start_to_close_timeout=timedelta(seconds=30),
        )


def test_replay_rejects_an_incompatible_change() -> None:
    histories = recorded_histories()
    assert histories
    for history in histories:
        with pytest.raises(workflow.NondeterminismError):
            replay(history, [WithoutTimer], UnsandboxedWorkflowRunner())
