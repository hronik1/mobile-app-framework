import uuid

import pytest
from framework_core.outbox.models import OutboxDeadLetter, OutboxEvent, ProcessedEvent
from sqlalchemy.exc import IntegrityError
from sqlmodel import Session, select


def test_outbox_row_gets_rfc_defaults(db: Session) -> None:
    row = OutboxEvent(type="item.created", payload={"item_id": "1"})
    db.add(row)
    db.flush()
    db.refresh(row)

    assert row.queue == "default"
    assert row.status == "pending"
    assert row.attempts == 0
    assert row.available_at is not None
    assert row.created_at is not None
    assert row.locked_until is None
    assert row.traceparent is None


def test_dedupe_key_is_unique_but_optional(db: Session) -> None:
    db.add(OutboxEvent(type="a", payload={}))
    db.add(OutboxEvent(type="b", payload={}))
    db.flush()

    db.add(OutboxEvent(type="job", payload={}, dedupe_key="job:1"))
    db.flush()
    db.add(OutboxEvent(type="job", payload={}, dedupe_key="job:1"))
    with pytest.raises(IntegrityError):
        db.flush()


def test_processed_event_is_unique_per_event_and_handler(db: Session) -> None:
    event_id = uuid.uuid4()
    db.add(ProcessedEvent(event_id=event_id, handler="index_item"))
    db.add(ProcessedEvent(event_id=event_id, handler="email_owner"))
    db.flush()

    db.add(ProcessedEvent(event_id=event_id, handler="index_item"))
    with pytest.raises(IntegrityError):
        db.flush()


def test_dead_letter_keeps_the_event_id(db: Session) -> None:
    event_id = uuid.uuid4()
    db.add(
        OutboxDeadLetter(
            id=event_id, type="a", payload={"n": 1}, attempts=8, last_error="boom"
        )
    )
    db.flush()

    stored = db.exec(
        select(OutboxDeadLetter).where(OutboxDeadLetter.id == event_id)
    ).one()
    assert stored.attempts == 8
    assert stored.failed_at is not None
