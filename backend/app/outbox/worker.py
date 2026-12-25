import logging
import threading
import time
from collections import Counter
from collections.abc import Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import timedelta

from opentelemetry.instrumentation.utils import suppress_instrumentation
from sqlalchemy import Engine
from sqlmodel import Session

from app.outbox.delivery import deliver, with_lease
from app.outbox.registry import settings_for
from app.outbox.retention import delete_done_events
from app.outbox.store import ClaimedEvent, claim, reap_expired, renew_lease

logger = logging.getLogger(__name__)

DEFAULT_LEASE = timedelta(seconds=60)
MAINTENANCE_INTERVAL_SECONDS = 60.0
RETENTION_INTERVAL_SECONDS = 3600.0


@dataclass
class WorkerConfig:
    queues: Sequence[str] = ("default",)
    concurrency: int = 8
    poll_interval: float = 1.0
    lease: timedelta = DEFAULT_LEASE
    maintenance_interval: float = MAINTENANCE_INTERVAL_SECONDS
    retention_interval: float = RETENTION_INTERVAL_SECONDS


@dataclass
class _InFlight:
    event: ClaimedEvent
    lock: threading.Lock = field(default_factory=threading.Lock)


class Worker:
    """Polls the outbox and runs handlers on a thread pool.

    `concurrency` caps handler threads in this process. A type's
    `concurrency` setting caps in-flight events of that type here.
    """

    def __init__(self, engine: Engine, config: WorkerConfig | None = None) -> None:
        self.engine = engine
        self.config = config or WorkerConfig()
        self.stop_event = threading.Event()
        self._lock = threading.Lock()
        self._in_flight: dict[object, _InFlight] = {}
        self._by_type: Counter[str] = Counter()

    def stop(self) -> None:
        self.stop_event.set()

    def run(self) -> None:
        """Run until `stop()` or a stop signal. Finishes in-flight handlers before returning."""
        pool = ThreadPoolExecutor(
            max_workers=self.config.concurrency, thread_name_prefix="outbox"
        )
        renewer = threading.Thread(target=self._renew_loop, daemon=True)
        renewer.start()
        next_maintenance = 0.0
        next_retention = time.monotonic() + self.config.retention_interval
        try:
            while not self.stop_event.is_set():
                now = time.monotonic()
                if now >= next_maintenance:
                    self.maintain(retention=now >= next_retention)
                    next_maintenance = now + self.config.maintenance_interval
                    if now >= next_retention:
                        next_retention = now + self.config.retention_interval
                claimed = self.claim_ready()
                for event in claimed:
                    pool.submit(self._deliver, event)
                if not claimed:
                    self.stop_event.wait(self.config.poll_interval)
        finally:
            pool.shutdown(wait=True)
            self.stop_event.set()
            renewer.join(timeout=5)

    def maintain(self, retention: bool = False) -> None:
        with suppress_instrumentation(), Session(self.engine) as session:
            reap_expired(session)
            if retention:
                delete_done_events(session)
            session.commit()

    def claim_ready(self) -> list[ClaimedEvent]:
        with self._lock:
            free = self.config.concurrency - len(self._in_flight)
            excluded = self._types_at_cap()
        if free <= 0:
            return []
        with suppress_instrumentation(), Session(self.engine) as session:
            claimed = claim(
                session, self.config.queues, free, self.config.lease, excluded
            )
            session.commit()
        accepted: list[ClaimedEvent] = []
        overflow: list[ClaimedEvent] = []
        with self._lock:
            batch: Counter[str] = Counter()
            for event in claimed:
                cap = settings_for(event.type).concurrency
                if (
                    cap is not None
                    and self._by_type[event.type] + batch[event.type] >= cap
                ):
                    overflow.append(event)
                    continue
                batch[event.type] += 1
                self._in_flight[event.id] = _InFlight(event)
                self._by_type[event.type] += 1
                accepted.append(event)
        if overflow:
            self._release(overflow)
        return accepted

    def _types_at_cap(self) -> list[str]:
        return [
            name
            for name, count in self._by_type.items()
            if (cap := settings_for(name).concurrency) is not None and count >= cap
        ]

    def _release(self, events: list[ClaimedEvent]) -> None:
        from sqlalchemy import text

        with suppress_instrumentation(), Session(self.engine) as session:
            for event in events:
                session.connection().execute(
                    text(
                        """
                        UPDATE outbox SET status = 'pending', locked_until = NULL
                        WHERE id = :id AND status = 'processing'
                          AND locked_until = :locked_until
                        """
                    ),
                    {"id": event.id, "locked_until": event.locked_until},
                )
            session.commit()

    def _deliver(self, event: ClaimedEvent) -> None:
        try:
            deliver(self.engine, event, renew=self._renew_one)
        except Exception:
            logger.exception("outbox delivery of %s crashed", event.id)
        finally:
            with self._lock:
                self._in_flight.pop(event.id, None)
                self._by_type[event.type] -= 1

    def _renew_one(self, event: ClaimedEvent) -> ClaimedEvent | None:
        with self._lock:
            state = self._in_flight.get(event.id)
        if state is None:
            return None
        with state.lock:
            return self._renew_locked(state)

    def _renew_locked(self, state: _InFlight) -> ClaimedEvent | None:
        with suppress_instrumentation(), Session(self.engine) as session:
            locked_until = renew_lease(session, state.event, self.config.lease)
            session.commit()
        if locked_until is None:
            return None
        state.event = with_lease(state.event, locked_until)
        return state.event

    def _renew_loop(self) -> None:
        interval = self.config.lease.total_seconds() / 3
        while not self.stop_event.wait(interval):
            with self._lock:
                states = list(self._in_flight.values())
            for state in states:
                with state.lock:
                    try:
                        self._renew_locked(state)
                    except Exception:
                        logger.exception("lease renewal failed for %s", state.event.id)
