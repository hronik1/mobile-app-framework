import asyncio
import sys
from datetime import timedelta
from pathlib import Path

from temporalio.client import Client

from app.core.config import settings
from app.workflow_worker import serve
from app.workflows.onboarding import FOLLOW_UP_DELAY, OnboardUser
from tests.workflows.support import start_time_skipping

WORKFLOW_ID = "onboard-recorded"


async def record() -> str:
    async with await start_time_skipping() as env:
        client = await Client.connect(
            env.client.service_client.config.target_host, identity="history-recorder"
        )
        stop = asyncio.Event()
        worker = asyncio.create_task(serve(client, stop))
        handle = await client.start_workflow(
            "OnboardUser",
            OnboardUser("recorded-user"),
            id=WORKFLOW_ID,
            task_queue=settings.TEMPORAL_TASK_QUEUE,
        )
        await env.sleep(FOLLOW_UP_DELAY + timedelta(days=1))
        await env.client.get_workflow_handle(WORKFLOW_ID).result()
        history = await handle.fetch_history()
        stop.set()
        await worker
        return history.to_json()


if __name__ == "__main__":
    Path(sys.argv[1]).write_text(asyncio.run(record()) + "\n")
