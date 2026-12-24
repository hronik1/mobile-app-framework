import threading
import time
import uuid
from collections.abc import Callable, Sequence
from datetime import timedelta
from typing import TypedDict, Unpack

from sqlalchemy import Engine
from sqlmodel import Session, SQLModel, select

from app.outbox.models import OutboxDeadLetter, OutboxEvent, ProcessedEvent
from app.outbox.worker import Worker, WorkerConfig
from app.resources.item.models import Item
from app.resources.user.models import User

LEASE = timedelta(seconds=60)


def publish_row(
    engine: Engine,
    type_: str,
    payload: dict[str, object] | None = None,
    *,
    queue: str = "default",
    attempts: int = 0,
) -> uuid.UUID:
    with Session(engine) as session:
        row = OutboxEvent(
            type=type_, payload=payload or {}, queue=queue, attempts=attempts
        )
        session.add(row)
        session.commit()
        return row.id


def status_of(engine: Engine, event_id: uuid.UUID) -> str | None:
    with Session(engine) as session:
        row = session.get(OutboxEvent, event_id)
        return None if row is None else row.status


def get_row(engine: Engine, event_id: uuid.UUID) -> OutboxEvent | None:
    with Session(engine) as session:
        row = session.get(OutboxEvent, event_id)
        if row is not None:
            session.expunge(row)
        return row


def count(engine: Engine, model: type[SQLModel]) -> int:
    with Session(engine) as session:
        return len(session.exec(select(model)).all())


def processed_handlers(engine: Engine, event_id: uuid.UUID) -> set[str]:
    with Session(engine) as session:
        rows = session.exec(
            select(ProcessedEvent.handler).where(ProcessedEvent.event_id == event_id)
        ).all()
        return set(rows)


def dead_letters(engine: Engine) -> list[OutboxDeadLetter]:
    with Session(engine) as session:
        rows = list(session.exec(select(OutboxDeadLetter)).all())
        for row in rows:
            session.expunge(row)
        return rows


def owner_id(engine: Engine) -> uuid.UUID:
    with Session(engine) as session:
        owner = session.exec(select(User)).first()
        assert owner is not None
        return owner.id


def item_titles(engine: Engine) -> list[str]:
    with Session(engine) as session:
        return list(session.exec(select(Item.title)).all())


def wait_until(predicate: Callable[[], bool], timeout: float = 15.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.05)
    return predicate()


class _Overrides(TypedDict, total=False):
    queues: Sequence[str]
    concurrency: int
    poll_interval: float
    lease: timedelta
    maintenance_interval: float
    retention_interval: float


class RunningWorker:
    """A Worker running in a thread, stopped on exit."""

    def __init__(self, engine: Engine, **config: Unpack[_Overrides]) -> None:
        settings: _Overrides = {
            "poll_interval": 0.05,
            "maintenance_interval": 0.2,
            **config,
        }
        self.worker = Worker(engine, WorkerConfig(**settings))
        self.thread = threading.Thread(target=self.worker.run, daemon=True)

    def __enter__(self) -> Worker:
        self.thread.start()
        return self.worker

    def __exit__(self, *exc: object) -> None:
        self.worker.stop()
        self.thread.join(timeout=30)
        assert not self.thread.is_alive(), "worker did not stop"
