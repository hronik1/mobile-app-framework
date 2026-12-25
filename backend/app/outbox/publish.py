import uuid
from typing import Any, overload

from sqlalchemy.dialects.postgresql import insert
from sqlmodel import Session, col

from app.observability.propagation import current_traceparent
from app.outbox.models import OutboxEvent
from app.outbox.registry import Event, settings_for


@overload
def publish(
    session: Session, event: Event, *, dedupe_key: None = None
) -> uuid.UUID: ...


@overload
def publish(session: Session, event: Event, *, dedupe_key: str) -> uuid.UUID | None: ...


def publish(
    session: Session, event: Event, *, dedupe_key: str | None = None
) -> uuid.UUID | None:
    """Insert `event` into the outbox in the caller's transaction.

    The row exists only if the caller commits, so a domain write and its event
    commit or roll back together. A job needs no domain write. Does not commit.
    `event.available_at` in the future delays delivery.

    Without `event.traceparent`, the row gets the active trace context, so the
    handler span joins the publisher's trace.

    Returns the event id. With a `dedupe_key`, returns None if the key or the
    event id already exists, in which case nothing is inserted and the
    transaction stays usable. A key is free again once its row is deleted
    (retention or dead-lettering). Without a key, a reused id raises.
    """
    values: dict[str, Any] = {
        "id": event.id or uuid.uuid4(),
        "type": event.type,
        "queue": settings_for(event.type).queue,
        "payload": event.payload,
        "dedupe_key": dedupe_key,
        "traceparent": event.traceparent or current_traceparent(),
    }
    if event.available_at is not None:
        values["available_at"] = event.available_at
    statement = insert(OutboxEvent).values(values)
    if dedupe_key is not None:
        # No conflict target: concurrent publishes of one event can collide on
        # the primary key before they reach the dedupe_key index.
        statement = statement.on_conflict_do_nothing()
    session.flush()
    inserted: uuid.UUID | None = (
        session.connection()
        .execute(statement.returning(col(OutboxEvent.id)))
        .scalar_one_or_none()
    )
    return inserted
