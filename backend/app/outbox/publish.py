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
        statement = statement.on_conflict_do_nothing()
    session.flush()
    inserted: uuid.UUID | None = (
        session.connection()
        .execute(statement.returning(col(OutboxEvent.id)))
        .scalar_one_or_none()
    )
    return inserted
