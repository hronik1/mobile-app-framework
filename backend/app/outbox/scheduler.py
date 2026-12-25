"""Cron scheduler that runs inside the worker.

Every worker runs one. The one that holds a Postgres session advisory lock
publishes the scheduled jobs, so retries and dead-lettering match any event.
See docs/rfcs/0001/b-async-and-workflows.md#jobs-without-a-domain-write-and-scheduled-jobs.
"""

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
# A missed run older than this is skipped. Retention deletes a done row, and
# frees its dedupe key, after DONE_RETENTION, so looking further back could run
# a job twice.
CATCH_UP_WINDOW = DONE_RETENTION - timedelta(hours=1)


class Scheduler:
    """Publishes the latest due run of each schedule while it holds the lock.

    `now` returns a timezone-aware time. Tests pass a fake clock.
    """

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
        """Tick until `stop` is set, then release the lock."""
        try:
            while not stop.is_set():
                try:
                    # Ticks run all the time and belong to no request.
                    with suppress_instrumentation():
                        self.tick()
                except Exception:
                    logger.exception("scheduler tick failed")
                    self.close()
                stop.wait(self.interval)
        finally:
            self.close()

    def tick(self) -> bool:
        """Publish what is due. True if this instance holds the lock."""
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
        """Drop the lock connection, which releases the advisory lock."""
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
            # Out of the pool, so that close() ends the session and its lock.
            connection.detach()
            self._connection = connection
        if self._leading:
            # Raises if the session, and with it the lock, is gone.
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
            # Dead-lettering frees the key. The fixed id still finds that run,
            # so a new lock holder does not start it again. Closing rolls back.
            if session.get(OutboxDeadLetter, event.id) is None:
                session.commit()
