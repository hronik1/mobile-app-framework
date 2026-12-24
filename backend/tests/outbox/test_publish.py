from collections.abc import Generator
from datetime import timedelta

import pytest
from sqlalchemy import Engine
from sqlmodel import Session, select

from app.outbox import Event, event_type, publish
from app.outbox.models import OutboxEvent, utcnow
from app.resources.item.models import Item
from app.resources.user.models import User


@pytest.fixture
def committed_db(worker_engine: Engine) -> Generator[Session]:
    with Session(worker_engine) as session:
        yield session


def outbox_rows(engine: Engine) -> list[OutboxEvent]:
    with Session(engine) as session:
        return list(session.exec(select(OutboxEvent)).all())


def an_owner(session: Session) -> User:
    owner = session.exec(select(User)).first()
    assert owner is not None
    return owner


@pytest.mark.commits
def test_event_commits_with_the_domain_write(
    committed_db: Session, worker_engine: Engine
) -> None:
    item = Item(title="with event", owner_id=an_owner(committed_db).id)
    committed_db.add(item)
    event_id = publish(
        committed_db, Event(type="item.created", payload={"item_id": str(item.id)})
    )
    committed_db.commit()

    rows = outbox_rows(worker_engine)
    assert [row.id for row in rows] == [event_id]
    assert rows[0].payload == {"item_id": str(item.id)}
    with Session(worker_engine) as session:
        assert session.get(Item, item.id) is not None


@pytest.mark.commits
def test_rollback_leaves_no_event_and_no_domain_write(
    committed_db: Session, worker_engine: Engine
) -> None:
    item = Item(title="rolled back", owner_id=an_owner(committed_db).id)
    committed_db.add(item)
    publish(committed_db, Event(type="item.created", payload={}))
    committed_db.flush()
    committed_db.rollback()

    assert outbox_rows(worker_engine) == []
    with Session(worker_engine) as session:
        assert session.get(Item, item.id) is None


def test_publish_uses_the_queue_of_the_event_type(db: Session) -> None:
    event_type("report.build", queue="slow")
    slow = publish(db, Event(type="report.build"))
    plain = publish(db, Event(type="item.created"))

    slow_row = db.get(OutboxEvent, slow)
    plain_row = db.get(OutboxEvent, plain)
    assert slow_row is not None and slow_row.queue == "slow"
    assert plain_row is not None and plain_row.queue == "default"


def test_publish_stores_traceparent_dedupe_key_and_delay(db: Session) -> None:
    later = utcnow() + timedelta(hours=1)
    traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0bc902b8-01"
    event_id = publish(
        db,
        Event(type="job", traceparent=traceparent, available_at=later),
        dedupe_key="job:1",
    )

    row = db.get(OutboxEvent, event_id)
    assert row is not None
    assert row.traceparent == traceparent
    assert row.dedupe_key == "job:1"
    assert row.available_at == later
