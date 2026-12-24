import logging
import threading
from collections.abc import Callable
from dataclasses import dataclass, replace

from sqlalchemy import Engine
from sqlalchemy.exc import IntegrityError
from sqlmodel import Session

from app.outbox.models import ProcessedEvent
from app.outbox.registry import Event, Handler, handlers_for, settings_for
from app.outbox.store import ClaimedEvent, backoff_seconds, mark_done, mark_failed

logger = logging.getLogger(__name__)


class HandlerTimeout(Exception):
    pass


@dataclass
class Outcome:
    status: str
    error: str | None = None


def run_handler(
    engine: Engine, claimed: ClaimedEvent, target: Handler, timeout: float
) -> Exception | None:
    """Run one handler unless it already processed this event.

    The handler's database writes and its processed_event row commit together.
    Returns the failure, or None on success or when the handler was skipped.
    A handler that exceeds `timeout` fails, but its thread cannot be killed
    and may still finish later.
    """
    failure: list[Exception] = []

    def call() -> None:
        try:
            with Session(engine) as session:
                key = (claimed.id, target.name)
                if session.get(ProcessedEvent, key) is not None:
                    return
                event = Event(
                    type=claimed.type,
                    payload=claimed.payload,
                    id=claimed.id,
                    attempts=claimed.attempts,
                    traceparent=claimed.traceparent,
                )
                session.add(ProcessedEvent(event_id=claimed.id, handler=target.name))
                try:
                    session.flush()
                except IntegrityError:
                    session.rollback()
                    return
                target.fn(event, session)
                session.commit()
        except Exception as exc:
            failure.append(exc)

    thread = threading.Thread(target=call, name=f"handler-{target.name}", daemon=True)
    thread.start()
    thread.join(timeout)
    if thread.is_alive():
        return HandlerTimeout(f"{target.name} exceeded {timeout:g} s")
    return failure[0] if failure else None


def deliver(
    engine: Engine,
    claimed: ClaimedEvent,
    renew: Callable[[ClaimedEvent], ClaimedEvent | None] | None = None,
) -> Outcome:
    """Run every handler of a claimed event, then mark it done, retry, or dead."""
    settings = settings_for(claimed.type)
    handlers = handlers_for(claimed.type)
    failure: Exception | None = None
    if not handlers:
        failure = LookupError(f"no handler registered for {claimed.type!r}")
    current = claimed
    for target in handlers:
        failure = run_handler(engine, current, target, settings.timeout)
        if failure is not None:
            break
        if renew is not None:
            renewed = renew(current)
            if renewed is not None:
                current = renewed

    with Session(engine) as session:
        if failure is None:
            done = mark_done(session, current)
            session.commit()
            return Outcome("done" if done else "lost")
        error = f"{type(failure).__name__}: {failure}"
        status = mark_failed(
            session,
            current,
            error,
            settings.max_attempts,
            backoff_seconds(current.attempts + 1),
        )
        session.commit()
    if status != "lost":
        logger.warning("outbox event %s %s: %s", claimed.id, status, error)
    return Outcome(status, error)


def with_lease(event: ClaimedEvent, locked_until: object) -> ClaimedEvent:
    return replace(event, locked_until=locked_until)
