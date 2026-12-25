import asyncio
import logging
import signal
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta

from temporalio.client import Client
from temporalio.worker import Worker

from app.core.config import settings
from app.observability import configure_logging, flush, setup
from app.workflows.client import connect_client
from app.workflows.registry import ACTIVITIES, WORKFLOWS, workflow_runner

logger = logging.getLogger(__name__)

ACTIVITY_THREADS = 8
SHUTDOWN_GRACE = timedelta(seconds=30)


async def serve(client: Client, stop: asyncio.Event) -> None:
    with ThreadPoolExecutor(max_workers=ACTIVITY_THREADS) as executor:
        worker = Worker(
            client,
            task_queue=settings.TEMPORAL_TASK_QUEUE,
            workflows=WORKFLOWS,
            activities=ACTIVITIES,
            activity_executor=executor,
            max_concurrent_activities=ACTIVITY_THREADS,
            workflow_runner=workflow_runner(),
            graceful_shutdown_timeout=SHUTDOWN_GRACE,
        )
        running = asyncio.create_task(worker.run())
        stopping = asyncio.create_task(stop.wait())
        await asyncio.wait({running, stopping}, return_when=asyncio.FIRST_COMPLETED)
        if stopping.done():
            await worker.shutdown()
        else:
            stopping.cancel()
        await running


async def run() -> None:
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for signum in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(signum, stop.set)
    client = await connect_client()
    logger.info("workflow worker polling %s", settings.TEMPORAL_TASK_QUEUE)
    await serve(client, stop)


def main() -> None:
    configure_logging()
    setup("workflow-worker")
    try:
        asyncio.run(run())
    finally:
        flush()


if __name__ == "__main__":
    main()
