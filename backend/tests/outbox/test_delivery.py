import threading
import time
import uuid

import pytest
from framework_core.outbox import Event, event_type, handler
from framework_core.outbox.delivery import deliver
from framework_core.outbox.store import claim, reap_expired
from sqlalchemy import Engine, text
from sqlmodel import Session

from app.resources.item.models import Item
from tests.outbox.support import (
    LEASE,
    dead_letters,
    get_row,
    item_titles,
    owner_id,
    processed_handlers,
    publish_row,
    status_of,
)

pytestmark = pytest.mark.commits


def add_item(session: Session, owner: uuid.UUID, title: str) -> None:
    session.add(Item(title=title, owner_id=owner))


def test_claim_skips_rows_locked_by_another_transaction(worker_engine: Engine) -> None:
    first = publish_row(worker_engine, "t")
    second = publish_row(worker_engine, "t")

    with Session(worker_engine) as holder:
        locked = (
            holder.connection()
            .execute(
                text(
                    "SELECT id FROM outbox WHERE status = 'pending' "
                    "ORDER BY available_at, id LIMIT 1 FOR UPDATE"
                )
            )
            .scalar_one()
        )
        with Session(worker_engine) as other:
            claimed = claim(other, ["default"], 10, LEASE)
            other.commit()
        holder.rollback()

    assert len(claimed) == 1
    assert claimed[0].id != locked
    assert {first, second} == {claimed[0].id, locked}
    assert status_of(worker_engine, claimed[0].id) == "processing"
    assert status_of(worker_engine, locked) == "pending"


def test_claim_respects_available_at_and_queue(worker_engine: Engine) -> None:
    delayed = publish_row(worker_engine, "later")
    slow = publish_row(worker_engine, "slow", queue="slow")
    with Session(worker_engine) as session:
        session.connection().execute(
            text(
                "UPDATE outbox SET available_at = now() + interval '1 hour'"
            ).bindparams()
        )
        session.commit()
    with Session(worker_engine) as session:
        assert claim(session, ["default", "slow"], 10, LEASE) == []
        session.commit()
    with Session(worker_engine) as session:
        session.connection().execute(
            text("UPDATE outbox SET available_at = now() WHERE id = :id"), {"id": slow}
        )
        claimed = claim(session, ["default"], 10, LEASE)
        session.commit()
    assert claimed == []
    assert status_of(worker_engine, delayed) == "pending"


def test_handler_writes_happen_once_across_redelivery(worker_engine: Engine) -> None:
    owner = owner_id(worker_engine)
    calls: list[uuid.UUID] = []

    @handler("item.created")
    def record(event: Event, session: Session) -> None:
        assert event.id is not None
        calls.append(event.id)
        add_item(session, owner, "handled")

    event_id = publish_row(worker_engine, "item.created")
    with Session(worker_engine) as session:
        [claimed] = claim(session, ["default"], 1, LEASE)
        session.commit()
    assert deliver(worker_engine, claimed).status == "done"

    with Session(worker_engine) as session:
        session.connection().execute(
            text("UPDATE outbox SET status = 'processing' WHERE id = :id"),
            {"id": event_id},
        )
        session.commit()
    redelivered = claimed.__class__(
        id=claimed.id,
        type=claimed.type,
        payload=claimed.payload,
        attempts=claimed.attempts,
        locked_until=None,
        traceparent=None,
    )
    deliver(worker_engine, redelivered)

    assert calls == [event_id]
    assert item_titles(worker_engine).count("handled") == 1
    assert processed_handlers(worker_engine, event_id) == {
        record.__module__ + "." + record.__qualname__
    }


def test_failed_handler_retries_with_backoff(worker_engine: Engine) -> None:
    @handler("flaky")
    def fail(_event: Event, _session: Session) -> None:
        raise RuntimeError("nope")

    event_id = publish_row(worker_engine, "flaky")
    with Session(worker_engine) as session:
        [claimed] = claim(session, ["default"], 1, LEASE)
        session.commit()
    assert deliver(worker_engine, claimed).status == "retry"

    row = get_row(worker_engine, event_id)
    assert row is not None
    assert row.status == "pending"
    assert row.attempts == 1
    assert row.last_error is not None and "nope" in row.last_error
    with Session(worker_engine) as session:
        delay = (
            session.connection()
            .execute(
                text(
                    "SELECT extract(epoch FROM available_at - now()) FROM outbox WHERE id = :id"
                ),
                {"id": event_id},
            )
            .scalar_one()
        )
    assert 1.0 < float(delay) <= 2.0


def test_handler_that_keeps_failing_goes_to_dead_letter(
    worker_engine: Engine,
) -> None:
    event_type("always.fails", max_attempts=3)

    @handler("always.fails")
    def fail(_event: Event, _session: Session) -> None:
        raise RuntimeError("still nope")

    event_id = publish_row(worker_engine, "always.fails", {"k": "v"}, attempts=2)
    outcomes = []
    for _ in range(3):
        with Session(worker_engine) as session:
            claimed = claim(session, ["default"], 1, LEASE)
            session.commit()
        if claimed:
            outcomes.append(deliver(worker_engine, claimed[0]).status)
        with Session(worker_engine) as session:
            session.connection().execute(text("UPDATE outbox SET available_at = now()"))
            session.commit()
    assert outcomes[-1] == "dead"
    assert set(outcomes) <= {"retry", "dead"}

    [dead] = dead_letters(worker_engine)
    assert dead.id == event_id
    assert dead.attempts == 3
    assert dead.payload == {"k": "v"}
    assert "still nope" in dead.last_error
    assert get_row(worker_engine, event_id) is None


def test_successful_handlers_do_not_rerun_after_a_later_handler_fails(
    worker_engine: Engine,
) -> None:
    owner = owner_id(worker_engine)
    attempts: list[int] = []

    @handler("two.steps")
    def first(_event: Event, session: Session) -> None:
        add_item(session, owner, "first")

    @handler("two.steps")
    def second(event: Event, _session: Session) -> None:
        attempts.append(event.attempts)
        if len(attempts) == 1:
            raise RuntimeError("once")

    event_id = publish_row(worker_engine, "two.steps")
    statuses = []
    for _ in range(2):
        with Session(worker_engine) as session:
            session.connection().execute(text("UPDATE outbox SET available_at = now()"))
            [claimed] = claim(session, ["default"], 1, LEASE)
            session.commit()
        statuses.append(deliver(worker_engine, claimed).status)
    assert statuses == ["retry", "done"]
    assert status_of(worker_engine, event_id) == "done"

    assert len(attempts) == 2
    assert item_titles(worker_engine).count("first") == 1


def test_handler_timeout_counts_as_a_failure(worker_engine: Engine) -> None:
    event_type("slow.handler", timeout=0.3)
    release = threading.Event()

    @handler("slow.handler")
    def slow(_event: Event, _session: Session) -> None:
        release.wait(10)

    event_id = publish_row(worker_engine, "slow.handler")
    try:
        with Session(worker_engine) as session:
            [claimed] = claim(session, ["default"], 1, LEASE)
            session.commit()
        started = time.monotonic()
        outcome = deliver(worker_engine, claimed)
        elapsed = time.monotonic() - started
    finally:
        release.set()

    assert outcome.status == "retry"
    assert outcome.error is not None and "HandlerTimeout" in outcome.error
    assert elapsed < 5
    row = get_row(worker_engine, event_id)
    assert row is not None and row.status == "pending" and row.attempts == 1
    time.sleep(0.2)


def test_expired_lease_is_reaped_without_doubling_writes(
    worker_engine: Engine,
) -> None:
    owner = owner_id(worker_engine)

    @handler("crashed")
    def record(_event: Event, session: Session) -> None:
        add_item(session, owner, "once")

    event_id = publish_row(worker_engine, "crashed")
    with Session(worker_engine) as session:
        [claimed] = claim(session, ["default"], 1, LEASE)
        session.commit()
    assert deliver(worker_engine, claimed).status == "done"

    with Session(worker_engine) as session:
        session.connection().execute(
            text(
                "UPDATE outbox SET status = 'processing', "
                "locked_until = now() - interval '1 second' WHERE id = :id"
            ),
            {"id": event_id},
        )
        assert reap_expired(session) == 1
        session.commit()
    assert status_of(worker_engine, event_id) == "pending"

    with Session(worker_engine) as session:
        [again] = claim(session, ["default"], 1, LEASE)
        session.commit()
    assert deliver(worker_engine, again).status == "done"
    assert item_titles(worker_engine).count("once") == 1
