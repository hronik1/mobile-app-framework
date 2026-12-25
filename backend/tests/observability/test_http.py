import asyncio
import logging
import sys
import uuid
from typing import Any

import pytest
from fastapi.testclient import TestClient
from opentelemetry import trace
from starlette.types import Receive, Scope, Send

from app.core.config import settings
from app.core.db import engine
from app.observability import RequestContextMiddleware
from app.observability.logs import JsonFormatter
from tests.utils.otel import json_logs, metric_points, span_exporter

TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"
TRACEPARENT = f"00-{TRACE_ID}-1111111111111111-01"
EMAIL = "nobody@example.com"
RECOVERY = f"{settings.API_V1_STR}/password-recovery/{EMAIL}"
# The duration metric has the route without the /api/v1 mount prefix.
METRIC_ROUTE = "/password-recovery/{email}"


def test_request_is_traced_and_logged_without_the_raw_path(client: TestClient) -> None:
    spans = span_exporter()
    with json_logs() as logs:
        response = client.post(
            f"{RECOVERY}?token=s3cret",
            headers={"traceparent": TRACEPARENT, "X-Request-ID": "req-123"},
        )

    assert response.status_code == 200
    assert response.headers["X-Request-ID"] == "req-123"
    (line,) = [line for line in logs if line["message"] == "request"]
    assert line["trace_id"] == TRACE_ID
    assert line["request_id"] == "req-123"
    assert line["route"] == f"{settings.API_V1_STR}/password-recovery/{{email}}"
    assert line["status_code"] == 200
    (server,) = [s for s in spans.get_finished_spans() if s.kind.name == "SERVER"]
    assert format(server.context.trace_id, "032x") == TRACE_ID
    assert format(server.context.span_id, "016x") == line["span_id"]
    exported = f"{line} {server.name} {dict(server.attributes or {})}"
    assert EMAIL not in exported
    assert "s3cret" not in exported


@pytest.mark.parametrize("sampled", ["01", "00"])
def test_the_logged_route_does_not_depend_on_sampling(
    client: TestClient, sampled: str
) -> None:
    headers = {"traceparent": f"00-{TRACE_ID}-1111111111111111-{sampled}"}

    with json_logs() as logs:
        client.get(f"{settings.API_V1_STR}/items/{uuid.uuid4()}", headers=headers)

    (line,) = [line for line in logs if line["message"] == "request"]
    assert line["route"] == f"{settings.API_V1_STR}/items/{{id}}"


def test_request_id_is_generated_when_missing_or_unsafe(client: TestClient) -> None:
    url = f"{settings.API_V1_STR}/openapi.json"
    first = client.get(url).headers["X-Request-ID"]
    second = client.get(url, headers={"X-Request-ID": "a b<script>"})

    assert len(first) == 32
    assert second.headers["X-Request-ID"] not in (first, "a b<script>")


def test_request_duration_is_recorded_per_route(client: TestClient) -> None:
    client.post(RECOVERY)

    points = metric_points("http.server.duration")
    assert any(
        METRIC_ROUTE in point.attributes.values() and point.count > 0
        for point in points
    )
    assert not any(EMAIL in str(dict(point.attributes)) for point in points)


def test_pool_gauge_counts_checked_out_connections() -> None:
    def in_use() -> int:
        (point,) = metric_points("db.client.connections.in_use")
        return int(point.value)

    before = in_use()
    with engine.connect():
        assert in_use() == before + 1
    assert in_use() == before


def test_log_lines_omit_exception_messages() -> None:
    try:
        raise ValueError(f"duplicate key {EMAIL}")
    except ValueError:
        record = logging.LogRecord(
            "app", logging.ERROR, __file__, 1, "failed", (), sys.exc_info()
        )

    line = JsonFormatter().format(record)

    assert '"exc_type": "ValueError"' in line
    assert "test_log_lines_omit_exception_messages" in line
    assert EMAIL not in line


def test_a_request_cancelled_before_the_response_hides_its_url() -> None:
    async def cancelled(_scope: Scope, _receive: Receive, _send: Send) -> None:
        raise asyncio.CancelledError

    async def no_io(*_args: object) -> Any:
        raise AssertionError("the app is cancelled before any I/O")

    scope = {"type": "http", "method": "GET", "path": RECOVERY, "headers": []}
    spans = span_exporter()
    tracer = trace.get_tracer(__name__)

    # The attributes the instrumentation puts on a server span at its start.
    with tracer.start_as_current_span(
        "server", attributes={"http.target": RECOVERY, "http.url": RECOVERY}
    ):
        with pytest.raises(asyncio.CancelledError):
            asyncio.run(RequestContextMiddleware(cancelled)(scope, no_io, no_io))

    (server,) = spans.get_finished_spans()
    assert EMAIL not in server.to_json()
