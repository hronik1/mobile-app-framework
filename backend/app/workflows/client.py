import asyncio
import concurrent.futures
import threading
from dataclasses import dataclass
from datetime import timedelta

from temporalio.client import Client
from temporalio.common import WorkflowIDReusePolicy
from temporalio.contrib.opentelemetry import TracingInterceptor
from temporalio.exceptions import WorkflowAlreadyStartedError

from app.core.config import settings

START_TIMEOUT = timedelta(seconds=10)


class TemporalDisabled(RuntimeError):
    pass


class TemporalClientClosed(RuntimeError):
    pass


@dataclass(frozen=True)
class WorkflowStart:
    workflow_id: str
    started: bool


async def connect_client() -> Client:
    return await Client.connect(
        settings.TEMPORAL_ADDRESS,
        namespace=settings.TEMPORAL_NAMESPACE,
        interceptors=[TracingInterceptor()],
    )


class _Bridge:
    def __init__(self) -> None:
        self.loop = asyncio.new_event_loop()
        self._client: Client | None = None
        self._connecting = asyncio.Lock()
        self._thread = threading.Thread(
            target=self.loop.run_forever, name="temporal-client", daemon=True
        )
        self._thread.start()

    async def client(self) -> Client:
        async with self._connecting:
            if self._client is None:
                self._client = await connect_client()
            return self._client

    async def start(
        self, workflow: str, arg: object, workflow_id: str, task_queue: str
    ) -> WorkflowStart:
        client = await self.client()
        try:
            await client.start_workflow(
                workflow,
                arg,
                id=workflow_id,
                task_queue=task_queue,
                id_reuse_policy=WorkflowIDReusePolicy.REJECT_DUPLICATE,
            )
        except WorkflowAlreadyStartedError:
            return WorkflowStart(workflow_id, started=False)
        return WorkflowStart(workflow_id, started=True)

    async def _cancel_pending(self) -> None:
        pending = asyncio.all_tasks() - {asyncio.current_task()}
        for task in pending:
            task.cancel()
        await asyncio.gather(
            *(task for task in pending if task), return_exceptions=True
        )

    def close(self) -> None:
        asyncio.run_coroutine_threadsafe(self._cancel_pending(), self.loop).result()
        self.loop.call_soon_threadsafe(self.loop.stop)
        self._thread.join()
        self.loop.close()


_bridge: _Bridge | None = None
_bridge_guard = threading.Lock()


def start_workflow(
    workflow: str, arg: object, *, workflow_id: str, task_queue: str | None = None
) -> WorkflowStart:
    global _bridge
    if not settings.TEMPORAL_ENABLED:
        raise TemporalDisabled("set TEMPORAL_ENABLED=true to start workflows")
    with _bridge_guard:
        if _bridge is None:
            _bridge = _Bridge()
        start = _bridge.start(
            workflow, arg, workflow_id, task_queue or settings.TEMPORAL_TASK_QUEUE
        )
        pending = asyncio.run_coroutine_threadsafe(
            asyncio.wait_for(start, START_TIMEOUT.total_seconds()), _bridge.loop
        )
    try:
        return pending.result()
    except concurrent.futures.CancelledError as error:
        raise TemporalClientClosed(
            f"client closed while starting {workflow_id}"
        ) from error


def close_temporal_client() -> None:
    global _bridge
    with _bridge_guard:
        bridge, _bridge = _bridge, None
    if bridge is not None:
        bridge.close()
