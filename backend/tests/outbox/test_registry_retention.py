from datetime import timedelta

import pytest
from framework_core.outbox import Event, event_type, handler
from framework_core.outbox.models import OutboxEvent, ProcessedEvent, utcnow
from framework_core.outbox.registry import handlers_for, settings_for
from framework_core.outbox.retention import delete_done_events
from sqlmodel import Session, select


def test_undeclared_event_type_gets_defaults() -> None:
    settings = settings_for("unknown")
    assert (settings.max_attempts, settings.timeout, settings.queue) == (
        8,
        30.0,
        "default",
    )
    assert settings.concurrency is None


def test_event_type_settings_and_validation() -> None:
    event_type("report.build", max_attempts=3, timeout=600, queue="slow", concurrency=2)
    settings = settings_for("report.build")
    assert (settings.max_attempts, settings.timeout, settings.queue) == (3, 600, "slow")
    assert settings.concurrency == 2
    with pytest.raises(ValueError):
        event_type("bad", max_attempts=0)
    with pytest.raises(ValueError):
        event_type("bad", concurrency=0)
    with pytest.raises(ValueError):
        event_type("bad", timeout=0)


def test_handlers_register_once_per_function() -> None:
    @handler("item.created")
    def index_item(event: Event, session: Session) -> None:
        pass

    @handler("item.created")
    def email_owner(event: Event, session: Session) -> None:
        pass

    assert [h.fn for h in handlers_for("item.created")] == [index_item, email_owner]
    with pytest.raises(ValueError):
        handler("item.created")(index_item)
    assert handlers_for("other") == []


def add(
    db: Session, status: str, age: timedelta, handler_name: str = "h"
) -> OutboxEvent:
    row = OutboxEvent(type="t", payload={}, status=status, created_at=utcnow() - age)
    db.add(row)
    db.flush()
    db.add(ProcessedEvent(event_id=row.id, handler=handler_name))
    db.flush()
    return row


def test_retention_deletes_only_old_done_rows_and_their_processed_events(
    db: Session,
) -> None:
    old_done = add(db, "done", timedelta(days=8))
    recent_done = add(db, "done", timedelta(days=6))
    old_pending = add(db, "pending", timedelta(days=30))
    old_processing = add(db, "processing", timedelta(days=30))

    assert delete_done_events(db) == 1

    remaining = set(db.exec(select(OutboxEvent.id)).all())
    assert remaining == {recent_done.id, old_pending.id, old_processing.id}
    processed = set(db.exec(select(ProcessedEvent.event_id)).all())
    assert old_done.id not in processed
    assert processed == remaining
