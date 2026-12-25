import json
import logging
import sys
import traceback
from contextvars import ContextVar
from datetime import UTC, datetime
from typing import TextIO

from opentelemetry import trace

request_id_var: ContextVar[str | None] = ContextVar("request_id", default=None)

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


class _JsonStdoutHandler(logging.StreamHandler[TextIO]):
    def __init__(self) -> None:
        super().__init__(sys.stdout)
        self.setFormatter(JsonFormatter())


def configure_logging() -> None:
    root = logging.getLogger()
    for existing in root.handlers[:]:
        if type(existing) is logging.StreamHandler:
            root.removeHandler(existing)
    if not any(isinstance(h, _JsonStdoutHandler) for h in root.handlers):
        root.addHandler(_JsonStdoutHandler())
    root.setLevel(logging.INFO)
    for name in ("uvicorn", "uvicorn.error", "uvicorn.access", "fastapi_cli"):
        server = logging.getLogger(name)
        server.handlers.clear()
        server.propagate = True
    # external: httpx logs every request URL at INFO.
    logging.getLogger("httpx").setLevel(logging.WARNING)
    # external: uvicorn.access logs raw paths, which can hold email addresses.
    logging.getLogger("uvicorn.access").disabled = True
