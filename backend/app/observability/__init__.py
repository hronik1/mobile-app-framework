"""OpenTelemetry setup and JSON logs for the backend and the worker.

See docs/rfcs/0001/h-platform-services.md#logs-metrics-and-traces-with-opentelemetry.
"""

from app.observability.logs import configure_logging
from app.observability.requests import RequestContextMiddleware
from app.observability.setup import (
    Telemetry,
    flush,
    instrument_app,
    instrument_engine,
    setup,
)

__all__ = [
    "RequestContextMiddleware",
    "Telemetry",
    "configure_logging",
    "flush",
    "instrument_app",
    "instrument_engine",
    "setup",
]
