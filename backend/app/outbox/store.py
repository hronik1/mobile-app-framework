import random
import uuid
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import timedelta
from typing import Any

from sqlalchemy import Row, text
from sqlmodel import Session

BACKOFF_BASE_SECONDS = 2.0
BACKOFF_CAP_SECONDS = 3600.0


@dataclass(frozen=True)
class ClaimedEvent:
    id: uuid.UUID
    type: str
    payload: dict[str, Any]
    attempts: int
    locked_until: Any
    traceparent: str | None


def backoff_seconds(attempts: int, jitter: float | None = None) -> float:
    """Exponential backoff from 2 s, capped at 1 h, with jitter of +/- 25%."""
    ceiling = min(BACKOFF_CAP_SECONDS, BACKOFF_BASE_SECONDS**attempts)
    spread = random.uniform(0.75, 1.0) if jitter is None else jitter
    return float(ceiling * spread)


def claim(
    session: Session,
    queues: Sequence[str],
    limit: int,
    lease: timedelta,
    excluded_types: Sequence[str] = (),
) -> list[ClaimedEvent]:
    """Claim up to `limit` ready rows from `queues`, skipping rows locked by others."""
    if limit <= 0:
        return []
    rows = session.connection().execute(
        text(
            """
            WITH ready AS (
                SELECT id FROM outbox
                WHERE status = 'pending'
                  AND queue = ANY(CAST(:queues AS text[]))
                  AND available_at <= now()
                  AND type <> ALL(CAST(:excluded AS text[]))
                ORDER BY available_at
                LIMIT :limit
                FOR UPDATE SKIP LOCKED
            )
            UPDATE outbox o
            SET status = 'processing',
                locked_until = now() + CAST(:lease AS interval)
            FROM ready
            WHERE o.id = ready.id
            RETURNING o.id, o.type, o.payload, o.attempts, o.locked_until, o.traceparent
            """
        ),
        {
            "queues": list(queues),
            "excluded": list(excluded_types),
            "limit": limit,
            "lease": lease,
        },
    )
    return [_claimed(row) for row in rows]


def _claimed(row: Row[Any]) -> ClaimedEvent:
    return ClaimedEvent(
        id=row.id,
        type=row.type,
        payload=row.payload,
        attempts=row.attempts,
        locked_until=row.locked_until,
        traceparent=row.traceparent,
    )


def renew_lease(session: Session, event: ClaimedEvent, lease: timedelta) -> Any | None:
    """Extend the lease if this claim still holds the row. Returns the new locked_until."""
    row = (
        session.connection()
        .execute(
            text(
                """
            UPDATE outbox
            SET locked_until = now() + CAST(:lease AS interval)
            WHERE id = :id AND status = 'processing' AND locked_until = :locked_until
            RETURNING locked_until
            """
            ),
            {"id": event.id, "lease": lease, "locked_until": event.locked_until},
        )
        .first()
    )
    return None if row is None else row.locked_until


def mark_done(session: Session, event: ClaimedEvent) -> bool:
    result = session.connection().execute(
        text(
            """
            UPDATE outbox SET status = 'done', locked_until = NULL
            WHERE id = :id AND status = 'processing' AND locked_until = :locked_until
            """
        ),
        {"id": event.id, "locked_until": event.locked_until},
    )
    return bool(getattr(result, "rowcount", 0))


def mark_failed(
    session: Session,
    event: ClaimedEvent,
    error: str,
    max_attempts: int,
    delay_seconds: float,
) -> str:
    """Record a failed attempt: retry with backoff, or dead-letter at `max_attempts`.

    Returns 'retry', 'dead', or 'lost' if this claim no longer holds the row.
    """
    attempts = event.attempts + 1
    params = {
        "id": event.id,
        "locked_until": event.locked_until,
        "attempts": attempts,
        "error": error[:4000],
    }
    if attempts >= max_attempts:
        moved = session.connection().execute(
            text(
                """
                WITH failed AS (
                    DELETE FROM outbox
                    WHERE id = :id AND status = 'processing'
                      AND locked_until = :locked_until
                    RETURNING id, type, payload
                )
                INSERT INTO outbox_dead_letter (id, type, payload, attempts, last_error)
                SELECT id, type, payload, :attempts, :error FROM failed
                """
            ),
            params,
        )
        return "dead" if getattr(moved, "rowcount", 0) else "lost"
    result = session.connection().execute(
        text(
            """
            UPDATE outbox
            SET status = 'pending',
                attempts = :attempts,
                last_error = :error,
                locked_until = NULL,
                available_at = now() + CAST(:delay AS interval)
            WHERE id = :id AND status = 'processing' AND locked_until = :locked_until
            """
        ),
        {**params, "delay": timedelta(seconds=delay_seconds)},
    )
    return "retry" if getattr(result, "rowcount", 0) else "lost"


def reap_expired(session: Session) -> int:
    """Return processing rows whose lease expired to pending."""
    result = session.connection().execute(
        text(
            """
            UPDATE outbox
            SET status = 'pending', locked_until = NULL
            WHERE status = 'processing' AND locked_until < now()
            """
        )
    )
    return int(getattr(result, "rowcount", 0) or 0)
