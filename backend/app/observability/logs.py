"""One JSON object per line on stdout.

Exception messages are left out because they can carry row values or request
data. The type and the stack stay.
"""

import json
import logging
import sys
import traceback
from contextvars import ContextVar
from datetime import UTC, datetime

from opentelemetry import trace

request_id_var: ContextVar[str | None] = ContextVar("request_id", default=None)

# The only `extra=` keys that reach the output.
EXTRA_FIELDS = ("method", "route", "status_code", "duration_ms")


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        span = trace.get_current_span().get_span_context()
        entry: dict[str, object] = {
            "timestamp": datetime.fromtimestamp(record.created, UTC).isoformat(),
            "level": record.levelname,
            "logger": record.name,
            "message": record.getMessage(),
            "trace_id": trace.format_trace_id(span.trace_id) if span.is_valid else None,
            "span_id": trace.format_span_id(span.span_id) if span.is_valid else None,
            "request_id": request_id_var.get(),
        }
        for key in EXTRA_FIELDS:
            if key in record.__dict__:
                entry[key] = record.__dict__[key]
        if record.exc_info and record.exc_info[0]:
            entry["exc_type"] = record.exc_info[0].__name__
            entry["stack"] = "".join(traceback.format_tb(record.exc_info[2]))
        return json.dumps(entry, default=str)


class _JsonStdoutHandler(logging.StreamHandler):  # type: ignore[type-arg]
    def __init__(self) -> None:
        super().__init__(sys.stdout)
        self.setFormatter(JsonFormatter())


def configure_logging() -> None:
    """Send the root logger and the server loggers to stdout as JSON."""
    root = logging.getLogger()
    for existing in root.handlers[:]:
        # Plain `basicConfig` handlers. Subclasses, such as test capture, stay.
        if type(existing) is logging.StreamHandler:
            root.removeHandler(existing)
    if not any(isinstance(h, _JsonStdoutHandler) for h in root.handlers):
        root.addHandler(_JsonStdoutHandler())
    root.setLevel(logging.INFO)
    for name in ("uvicorn", "uvicorn.error", "uvicorn.access", "fastapi_cli"):
        server = logging.getLogger(name)
        server.handlers.clear()
        server.propagate = True
    # httpx logs every request URL at INFO.
    logging.getLogger("httpx").setLevel(logging.WARNING)
    # It logs raw paths, which can hold email addresses.
    # RequestContextMiddleware logs the route template instead.
    logging.getLogger("uvicorn.access").disabled = True
