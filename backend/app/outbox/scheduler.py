import logging
import threading
import uuid
from collections.abc import Callable
from datetime import datetime, timedelta

from opentelemetry.instrumentation.utils import suppress_instrumentation
from sqlalchemy import Connection, Engine, text
from sqlmodel import Session

from app.outbox.models import OutboxDeadLetter, utcnow
from app.outbox.publish import publish
from app.outbox.registry import Event, Schedule, schedules
from app.outbox.retention import DONE_RETENTION

logger = logging.getLogger(__name__)

LOCK_NAME = "app.outbox.scheduler"
TICK_SECONDS = 1.0
CATCH_UP_WINDOW = DONE_RETENTION - timedelta(hours=1)


class Scheduler:
    def __init__(
        self,
        engine: Engine,
        *,
        now: Callable[[], datetime] = utcnow,
        interval: float = TICK_SECONDS,
    ) -> None:
        self.engine = engine
        self.now = now
        self.interval = interval
        self._connection: Connection | None = None
        self._leading = False
        self._published: dict[Schedule, datetime] = {}

    def run(self, stop: threading.Event) -> None:
        try:
            while not stop.is_set():
                try:
                    with suppress_instrumentation():
                        self.tick()
                except Exception:
                    logger.exception("scheduler tick failed")
                    self.close()
                stop.wait(self.interval)
        finally:
            self.close()

    def tick(self) -> bool:
        jobs = schedules()
        if not jobs or not self._lead():
            return False
        now = self.now()
        for job in jobs:
            due = job.cron.latest(now, CATCH_UP_WINDOW)
            if due is not None and self._published.get(job) != due:
                self._publish(job, due)
                self._published[job] = due
        return True

    def close(self) -> None:
        connection, self._connection = self._connection, None
        self._leading = False
        self._published.clear()
        if connection is not None:
            connection.close()

    def _lead(self) -> bool:
        if self._connection is None:
            connection = self.engine.connect().execution_options(
                isolation_level="AUTOCOMMIT"
            )
            # external: a pooled close() keeps the Postgres session, and its advisory lock, alive.
            connection.detach()
            self._connection = connection
        if self._leading:
            self._connection.execute(text("SELECT 1"))
        else:
            self._leading = bool(
                self._connection.execute(
                    text("SELECT pg_try_advisory_lock(hashtextextended(:name, 0))"),
                    {"name": LOCK_NAME},
                ).scalar_one()
            )
            if self._leading:
                logger.info("scheduler lock acquired")
        return self._leading

    def _publish(self, job: Schedule, due: datetime) -> None:
        key = f"{job.job}:{due:%Y-%m-%dT%H:%MZ}"
        event = Event(
            type=job.job,
            payload={"scheduled_for": due.isoformat()},
            id=uuid.uuid5(uuid.NAMESPACE_URL, key),
        )
        with Session(self.engine) as session:
            if publish(session, event, dedupe_key=key) is None:
                return
            if session.get(OutboxDeadLetter, event.id) is None:
                session.commit()
