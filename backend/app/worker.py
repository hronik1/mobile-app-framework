import importlib
import signal
import threading
from types import FrameType

from framework_core.outbox.metrics import register_outbox_gauges
from framework_core.outbox.scheduler import Scheduler
from framework_core.outbox.worker import Worker, WorkerConfig

from app.core.config import settings
from app.core.db import engine
from app.observability import configure_logging, instrument_engine, setup
from app.workflows import close_temporal_client

HANDLER_MODULES = ("app.resources", "app.resources.item.events")


def load_handlers() -> None:
    for module in HANDLER_MODULES:
        importlib.import_module(module)


def install_signals(worker: Worker) -> None:
    def stop(_signum: int, _frame: FrameType | None) -> None:
        worker.stop()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)


def main() -> None:
    configure_logging()
    setup("worker")
    load_handlers()
    config = WorkerConfig(
        queues=tuple(q.strip() for q in settings.WORKER_QUEUES.split(",") if q.strip()),
        concurrency=settings.WORKER_CONCURRENCY,
        poll_interval=settings.WORKER_POLL_INTERVAL,
    )
    worker = Worker(engine, config)
    instrument_engine(engine)
    register_outbox_gauges(engine, config.queues)
    install_signals(worker)
    scheduler = threading.Thread(
        target=Scheduler(engine).run,
        args=(worker.stop_event,),
        name="outbox-scheduler",
        daemon=True,
    )
    scheduler.start()
    try:
        worker.run()
    finally:
        worker.stop()
        scheduler.join(timeout=5)
        close_temporal_client()


if __name__ == "__main__":
    main()
