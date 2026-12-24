"""Outbox worker entry point: `python -m app.worker`.

Imports the handler modules, then polls the outbox until SIGTERM or SIGINT.
See docs/rfcs/0001/b-async-and-workflows.md#worker-loop.
"""

import importlib
import logging
import signal
from types import FrameType

from app.core.config import settings
from app.core.db import engine
from app.outbox.worker import Worker, WorkerConfig

HANDLER_MODULES = ("app.resources",)


def load_handlers() -> None:
    for module in HANDLER_MODULES:
        importlib.import_module(module)


def install_signals(worker: Worker) -> None:
    def stop(_signum: int, _frame: FrameType | None) -> None:
        worker.stop()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)


def main() -> None:
    logging.basicConfig(level=logging.INFO)
    load_handlers()
    config = WorkerConfig(
        queues=tuple(q.strip() for q in settings.WORKER_QUEUES.split(",") if q.strip()),
        concurrency=settings.WORKER_CONCURRENCY,
        poll_interval=settings.WORKER_POLL_INTERVAL,
    )
    worker = Worker(engine, config)
    install_signals(worker)
    worker.run()


if __name__ == "__main__":
    main()
