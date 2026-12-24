import uuid

from sqlmodel import Session

from app.outbox.models import OutboxEvent
from app.outbox.registry import Event, settings_for


def publish(
    session: Session, event: Event, *, dedupe_key: str | None = None
) -> uuid.UUID:
    """Insert `event` into the outbox in the caller's transaction.

    The row exists only if the caller commits, so a domain write and its event
    commit or roll back together. Does not commit. Returns the event id.
    `event.available_at` in the future delays delivery.
    """
    event_id = event.id or uuid.uuid4()
    row = OutboxEvent(
        id=event_id,
        type=event.type,
        queue=settings_for(event.type).queue,
        payload=event.payload,
        dedupe_key=dedupe_key,
        traceparent=event.traceparent,
    )
    if event.available_at is not None:
        row.available_at = event.available_at
    session.add(row)
    session.flush()
    return event_id
