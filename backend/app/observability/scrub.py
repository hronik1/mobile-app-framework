"""Drop exception text from spans before they leave the process.

A database error quotes row values (`Key (email)=(...) already exists`), and the
instrumentation libraries copy it into the status and the exception event. The
exception type stays.
"""

from collections.abc import Sequence

from opentelemetry.sdk.trace import Event, ReadableSpan
from opentelemetry.sdk.trace.export import SpanExporter, SpanExportResult
from opentelemetry.trace import Status, StatusCode
from opentelemetry.util.types import Attributes

_TEXT_ATTRIBUTES = ("exception.message", "exception.stacktrace")


def _without_text(attributes: Attributes) -> Attributes:
    return {k: v for k, v in (attributes or {}).items() if k not in _TEXT_ATTRIBUTES}


def scrub(span: ReadableSpan) -> ReadableSpan:
    """A copy of `span` that holds exception types but no exception text.

    An error status is described by the exception type, or not at all.
    """
    status = span.status
    if status.status_code is StatusCode.ERROR:
        types = [
            str(kind)
            for event in span.events
            if (kind := (event.attributes or {}).get("exception.type"))
        ]
        status = Status(StatusCode.ERROR, types[-1] if types else None)
    return ReadableSpan(
        name=span.name,
        context=span.context,
        parent=span.parent,
        resource=span.resource,
        attributes=_without_text(span.attributes),
        events=[
            Event(e.name, _without_text(e.attributes), e.timestamp) for e in span.events
        ],
        links=span.links,
        kind=span.kind,
        status=status,
        start_time=span.start_time,
        end_time=span.end_time,
        instrumentation_scope=span.instrumentation_scope,
    )


class ScrubbingSpanExporter(SpanExporter):
    def __init__(self, exporter: SpanExporter) -> None:
        self.exporter = exporter

    def export(self, spans: Sequence[ReadableSpan]) -> SpanExportResult:
        return self.exporter.export([scrub(span) for span in spans])

    def shutdown(self) -> None:
        self.exporter.shutdown()

    def force_flush(self, timeout_millis: int = 30000) -> bool:
        return self.exporter.force_flush(timeout_millis)
