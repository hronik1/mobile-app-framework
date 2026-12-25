"""One trace from the request, through the outbox row, to the handler."""

import uuid

import pytest
from fastapi.testclient import TestClient
from opentelemetry import trace
from opentelemetry.instrumentation.utils import suppress_instrumentation
from opentelemetry.sdk.trace import ReadableSpan
from sqlalchemy import Engine
from sqlmodel import Session, select

from app.core.config import settings
from app.outbox import Event, handler, publish
from app.outbox.delivery import deliver
from app.outbox.metrics import register_outbox_gauges
from app.outbox.models import OutboxDeadLetter, OutboxEvent, utcnow
from app.outbox.store import claim
from app.resources.item.events import log_item_created
from tests.outbox.support import LEASE, RunningWorker, status_of, wait_until
from tests.utils.otel import json_logs, metric_points, span_exporter

TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"
TRACEPARENT = f"00-{TRACE_ID}-1111111111111111-01"


def span_id(span: ReadableSpan) -> str:
    assert span.context
    return trace.format_span_id(span.context.span_id)


def parent_id(span: ReadableSpan) -> str:
    assert span.parent
    return trace.format_span_id(span.parent.span_id)


@pytest.mark.commits
def test_request_insert_and_handler_share_one_trace(
    traced_engine: Engine,
    client: TestClient,
    superuser_token_headers: dict[str, str],
) -> None:
    handler("item.created")(log_item_created)
    spans = span_exporter()

    with json_logs() as logs:
        response = client.post(
            f"{settings.API_V1_STR}/items/",
            headers={**superuser_token_headers, "traceparent": TRACEPARENT},
            json={"title": "traced"},
        )
        assert response.status_code == 200
        # The test reads the database through its own, uninstrumented queries.
        with suppress_instrumentation(), Session(traced_engine) as session:
            row = session.exec(select(OutboxEvent)).one()
            event_id, traceparent = row.id, row.traceparent

        def done() -> bool:
            with suppress_instrumentation():
                return status_of(traced_engine, event_id) == "done"

        with RunningWorker(traced_engine):
            assert wait_until(done)

    finished = spans.get_finished_spans()
    (server,) = [s for s in finished if s.kind == trace.SpanKind.SERVER]
    (handled,) = [s for s in finished if s.name == "outbox.handle item.created"]
    (insert,) = [
        s
        for s in finished
        if str((s.attributes or {}).get("db.statement")).startswith(
            "INSERT INTO outbox"
        )
    ]
    assert traceparent == f"00-{TRACE_ID}-{span_id(server)}-01"
    assert parent_id(insert) == parent_id(handled) == span_id(server)
    # Claim and maintenance queries add no traces of their own.
    assert {
        trace.format_trace_id(s.context.trace_id) for s in finished if s.context
    } == {TRACE_ID}

    (request_log,) = [line for line in logs if line["message"] == "request"]
    (handler_log,) = [
        line for line in logs if line["logger"] == "app.resources.item.events"
    ]
    assert request_log["trace_id"] == handler_log["trace_id"] == TRACE_ID
    assert request_log["request_id"] == response.headers["X-Request-ID"]
    assert handler_log["span_id"] == span_id(handled)


def test_publish_keeps_an_explicit_traceparent(db: Session) -> None:
    tracer = trace.get_tracer(__name__)
    span_exporter()

    with tracer.start_as_current_span("publisher"):
        explicit = publish(db, Event("demo", traceparent=TRACEPARENT))
    outside = publish(db, Event("demo"))

    assert db.get_one(OutboxEvent, explicit).traceparent == TRACEPARENT
    assert db.get_one(OutboxEvent, outside).traceparent is None


@pytest.mark.commits
def test_a_failing_handler_is_visible_without_its_message(
    worker_engine: Engine,
) -> None:
    @handler("demo.fail")
    def fail(_event: Event, _session: Session) -> None:
        raise ValueError("secret value")

    with Session(worker_engine) as session:
        publish(session, Event("demo.fail", traceparent=TRACEPARENT))
        session.commit()
        (claimed,) = claim(session, ["default"], 1, LEASE, [])
        session.commit()
    spans = span_exporter()

    with json_logs() as logs:
        assert deliver(worker_engine, claimed).status == "retry"

    (handled,) = [s for s in spans.get_finished_spans() if "outbox" in s.name]
    assert handled.status.status_code == trace.StatusCode.ERROR
    assert handled.status.description == "ValueError"
    assert "secret value" not in handled.to_json()
    assert "secret value" not in str(logs)
    assert logs[0]["trace_id"] == TRACE_ID
    assert any(
        point.attributes["handler"].endswith(".fail")
        and point.attributes["outcome"] == "error"
        for point in metric_points("outbox.handler.duration")
    )


@pytest.mark.commits
def test_outbox_gauges_report_lag_and_dead_letters(worker_engine: Engine) -> None:
    register_outbox_gauges(worker_engine, ["default", "idle"])
    with Session(worker_engine) as session:
        publish(
            session,
            Event("demo", available_at=utcnow().replace(year=utcnow().year - 1)),
        )
        session.add(
            OutboxDeadLetter(
                id=uuid.uuid4(), type="demo", payload={}, attempts=8, last_error="x"
            )
        )
        session.commit()

    lag = {p.attributes["queue"]: p.value for p in metric_points("outbox.lag")}
    (dead,) = metric_points("outbox.dead_letters")

    assert lag["default"] > 300 * 86400
    assert lag["idle"] == 0
    assert dead.value == 1
