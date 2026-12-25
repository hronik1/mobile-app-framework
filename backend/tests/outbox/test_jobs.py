"""Jobs without a domain write: standalone, delayed, and deduplicated."""

import threading
from datetime import datetime, timedelta

import pytest
from sqlalchemy import Engine
from sqlmodel import Session

from app.outbox import Event, handler, publish
from app.outbox.models import OutboxEvent, utcnow
from tests.outbox.support import RunningWorker, count, status_of, wait_until

pytestmark = pytest.mark.commits


def test_job_without_a_domain_write_runs(worker_engine: Engine) -> None:
    seen: list[dict[str, object]] = []

    @handler("cache.warm")
    def warm(event: Event, _session: Session) -> None:
        seen.append(event.payload)

    with Session(worker_engine) as session:
        event_id = publish(session, Event(type="cache.warm", payload={"n": 1}))
        session.commit()

    with RunningWorker(worker_engine):
        assert wait_until(lambda: status_of(worker_engine, event_id) == "done")
    assert seen == [{"n": 1}]


def test_delayed_job_runs_only_once_due(worker_engine: Engine) -> None:
    ran_at: list[datetime] = []

    @handler("reminder.send")
    def send(_event: Event, _session: Session) -> None:
        ran_at.append(utcnow())

    due = utcnow() + timedelta(seconds=2)
    with Session(worker_engine) as session:
        event_id = publish(session, Event(type="reminder.send", available_at=due))
        session.commit()

    with RunningWorker(worker_engine):
        assert not wait_until(lambda: bool(ran_at), timeout=1)
        assert status_of(worker_engine, event_id) == "pending"
        assert wait_until(lambda: status_of(worker_engine, event_id) == "done")
    assert len(ran_at) == 1
    assert ran_at[0] >= due


def test_duplicate_dedupe_key_is_a_no_op(worker_engine: Engine) -> None:
    with Session(worker_engine) as session:
        first = publish(session, Event(type="job"), dedupe_key="job:1")
        assert publish(session, Event(type="job"), dedupe_key="job:1") is None
        other = publish(session, Event(type="job"), dedupe_key="job:2")
        session.commit()
    with Session(worker_engine) as session:
        assert publish(session, Event(type="job"), dedupe_key="job:1") is None
        session.commit()

    assert first is not None and other is not None
    assert count(worker_engine, OutboxEvent) == 2


def test_concurrent_publishes_of_one_key_insert_one_row(worker_engine: Engine) -> None:
    second: list[object] = []

    def publish_again() -> None:
        with Session(worker_engine) as session:
            second.append(publish(session, Event(type="job"), dedupe_key="job:1"))
            session.commit()

    thread = threading.Thread(target=publish_again)
    with Session(worker_engine) as session:
        first = publish(session, Event(type="job"), dedupe_key="job:1")
        thread.start()
        thread.join(0.5)
        assert thread.is_alive(), "second insert did not wait for the first"
        session.commit()
    thread.join(10)

    assert first is not None
    assert second == [None]
    assert count(worker_engine, OutboxEvent) == 1
