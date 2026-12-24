from datetime import timedelta

from sqlalchemy import delete, func, select
from sqlmodel import Session, col

from app.outbox.models import OutboxEvent, ProcessedEvent

DONE_RETENTION = timedelta(days=7)


def delete_done_events(session: Session, retention: timedelta = DONE_RETENTION) -> int:
    """Delete done outbox rows older than `retention`, with their processed_event rows.

    Pending, processing, and dead-lettered rows stay. Does not commit.
    """
    old_done = select(col(OutboxEvent.id)).where(
        col(OutboxEvent.status) == "done",
        col(OutboxEvent.created_at) < func.now() - retention,
    )
    session.connection().execute(
        delete(ProcessedEvent).where(col(ProcessedEvent.event_id).in_(old_done))
    )
    result = session.connection().execute(
        delete(OutboxEvent).where(
            col(OutboxEvent.status) == "done",
            col(OutboxEvent.created_at) < func.now() - retention,
        )
    )
    return int(getattr(result, "rowcount", 0) or 0)
