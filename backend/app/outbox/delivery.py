import logging
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, replace

from opentelemetry import context as otel_context
from opentelemetry import metrics, trace
from opentelemetry.instrumentation.utils import suppress_instrumentation
from sqlalchemy import Engine
from sqlalchemy.exc import IntegrityError
from sqlmodel import Session

from app.observability.propagation import context_from
from app.outbox.models import ProcessedEvent
from app.outbox.registry import Event, Handler, handlers_for, settings_for
from app.outbox.store import ClaimedEvent, backoff_seconds, mark_done, mark_failed

logger = logging.getLogger(__name__)
tracer = trace.get_tracer(__name__)
handler_duration = metrics.get_meter(__name__).create_histogram(
    "outbox.handler.duration",
    unit="s",
    description="Time one handler call took, including failed and timed out calls",
)


class HandlerTimeout(Exception):
    pass


@dataclass
class Outcome:
    status: str
    error: str | None = None


def run_handler(
    engine: Engine, claimed: ClaimedEvent, target: Handler, timeout: float
) -> Exception | None:
    """Run one handler in a span under the trace that published the event.

    A failure marks the span with the exception type. The message stays out,
    because it can carry row values.
    """
    labels = {"event.type": claimed.type, "handler": target.name}
    started = time.perf_counter()
    with tracer.start_as_current_span(
        f"outbox.handle {claimed.type}",
        context=context_from(claimed.traceparent),
        kind=trace.SpanKind.CONSUMER,
        attributes={
            **labels,
            "event.id": str(claimed.id),
            "attempts": claimed.attempts,
        },
        record_exception=False,
        set_status_on_exception=False,
    ) as span:
        failure = _call_handler(engine, claimed, target, timeout)
        if failure is not None:
            kind = type(failure).__name__
            span.add_event("exception", {"exception.type": kind})
            span.set_status(trace.Status(trace.StatusCode.ERROR, kind))
            logger.warning("outbox handler %s failed: %s", target.name, kind)
    handler_duration.record(
        time.perf_counter() - started,
        {**labels, "outcome": "ok" if failure is None else "error"},
    )
    return failure


def _call_handler(
    engine: Engine, claimed: ClaimedEvent, target: Handler, timeout: float
) -> Exception | None:
    """Run one handler unless it already processed this event.

    The handler's database writes and its processed_event row commit together.
    Returns the failure, or None on success or when the handler was skipped.
    A handler that exceeds `timeout` fails, but its thread cannot be killed
    and may still finish later.
    """
    failure: list[Exception] = []

    # A new thread starts with an empty context, so hand it the handler span.
    span_context = otel_context.get_current()

    def call() -> None:
        otel_context.attach(span_context)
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

    with suppress_instrumentation(), Session(engine) as session:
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
        kind = type(failure).__name__
        logger.warning("outbox event %s %s: %s", claimed.id, status, kind)
    return Outcome(status, error)


def with_lease(event: ClaimedEvent, locked_until: object) -> ClaimedEvent:
    return replace(event, locked_until=locked_until)
