"""In-memory view of the spans, logs, and metrics the app produces."""

import json
import logging
from collections.abc import Generator
from contextlib import contextmanager
from typing import Any

from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import StatusCode

from app.observability import setup
from app.observability.logs import JsonFormatter

_exporter: InMemorySpanExporter | None = None


def span_exporter() -> InMemorySpanExporter:
    """The one exporter on the global tracer provider, emptied."""
    global _exporter
    if _exporter is None:
        _exporter = InMemorySpanExporter()
        setup("tests").add_span_exporter(_exporter, batch=False)
    _exporter.clear()
    return _exporter


@contextmanager
def json_logs() -> Generator[list[dict[str, Any]]]:
    """Parsed JSON log lines, formatted at emit time like the stdout handler."""
    lines: list[dict[str, Any]] = []
    formatter = JsonFormatter()

    class Capture(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            lines.append(json.loads(formatter.format(record)))

    handler = Capture()
    root = logging.getLogger()
    level = root.level
    root.addHandler(handler)
    root.setLevel(logging.INFO)
    try:
        yield lines
    finally:
        root.removeHandler(handler)
        root.setLevel(level)


def metric_points(name: str) -> list[Any]:
    """Data points of one metric. Needs the OTLP endpoint to be unset."""
    reader = setup("tests").local_reader
    assert reader is not None, "unset OTEL_EXPORTER_OTLP_ENDPOINT for tests"
    data = reader.get_metrics_data()
    if data is None:
        return []
    return [
        point
        for resource in data.resource_metrics
        for scope in resource.scope_metrics
        for metric in scope.metrics
        if metric.name == name
        for point in metric.data.data_points
    ]


def assert_errors_without(spans: InMemorySpanExporter, secret: str) -> None:
    """Some span failed, and none of them holds `secret`."""
    finished = spans.get_finished_spans()
    assert any(s.status.status_code is StatusCode.ERROR for s in finished)
    assert not [s.name for s in finished if secret in s.to_json()]
