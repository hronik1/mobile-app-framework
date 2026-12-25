from dataclasses import dataclass

from fastapi import FastAPI
from opentelemetry import metrics, trace
from opentelemetry.exporter.otlp.proto.http.metric_exporter import OTLPMetricExporter
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor
from opentelemetry.instrumentation.httpx import HTTPXClientInstrumentor
from opentelemetry.instrumentation.sqlalchemy import SQLAlchemyInstrumentor
from opentelemetry.metrics import CallbackOptions, Observation
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.metrics.export import (
    InMemoryMetricReader,
    MetricReader,
    PeriodicExportingMetricReader,
)
from opentelemetry.sdk.resources import SERVICE_NAME, Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import (
    BatchSpanProcessor,
    SimpleSpanProcessor,
    SpanExporter,
)
from sqlalchemy import Engine
from sqlalchemy.pool import QueuePool

from app.core.config import settings
from app.observability.scrub import ScrubbingSpanExporter

# The container healthcheck calls this every few seconds.
EXCLUDED_URLS = "api/v1/utils/health-check"
FLUSH_TIMEOUT_MILLIS = 5000


@dataclass(frozen=True)
class Telemetry:
    tracer_provider: TracerProvider
    meter_provider: MeterProvider
    # Set when no OTLP endpoint is configured. Metrics stay in this process.
    local_reader: InMemoryMetricReader | None

    def add_span_exporter(self, exporter: SpanExporter, *, batch: bool = True) -> None:
        """The only way spans leave the process: exception text is removed first."""
        scrubbed = ScrubbingSpanExporter(exporter)
        self.tracer_provider.add_span_processor(
            BatchSpanProcessor(scrubbed) if batch else SimpleSpanProcessor(scrubbed)
        )


_telemetry: Telemetry | None = None


def setup(service_name: str) -> Telemetry:
    """Install the global providers once. Later calls return the first result.

    With `OTEL_EXPORTER_OTLP_ENDPOINT` set, traces and metrics go to that
    collector over OTLP/HTTP. Without it, nothing leaves the process.
    """
    global _telemetry
    if _telemetry is not None:
        return _telemetry
    resource = Resource.create(
        {SERVICE_NAME: settings.OTEL_SERVICE_NAME or service_name}
    )
    tracer_provider = TracerProvider(resource=resource)
    local_reader: InMemoryMetricReader | None = None
    reader: MetricReader
    if settings.OTEL_EXPORTER_OTLP_ENDPOINT:
        base = settings.OTEL_EXPORTER_OTLP_ENDPOINT.rstrip("/")
        reader = PeriodicExportingMetricReader(
            OTLPMetricExporter(endpoint=f"{base}/v1/metrics")
        )
    else:
        reader = local_reader = InMemoryMetricReader()
    meter_provider = MeterProvider(resource=resource, metric_readers=[reader])
    trace.set_tracer_provider(tracer_provider)
    metrics.set_meter_provider(meter_provider)
    HTTPXClientInstrumentor().instrument()
    _telemetry = Telemetry(tracer_provider, meter_provider, local_reader)
    if settings.OTEL_EXPORTER_OTLP_ENDPOINT:
        base = settings.OTEL_EXPORTER_OTLP_ENDPOINT.rstrip("/")
        _telemetry.add_span_exporter(OTLPSpanExporter(endpoint=f"{base}/v1/traces"))
    return _telemetry


def flush() -> None:
    """Export buffered spans and metrics now. Safe to call more than once.

    Call it before a server stops. A process that ends on its own also flushes
    at exit.
    """
    if _telemetry is not None:
        _telemetry.tracer_provider.force_flush(FLUSH_TIMEOUT_MILLIS)
        _telemetry.meter_provider.force_flush(FLUSH_TIMEOUT_MILLIS)


def instrument_app(app: FastAPI) -> None:
    """Server spans and request rate, error, and duration metrics per route."""
    FastAPIInstrumentor.instrument_app(
        app, excluded_urls=EXCLUDED_URLS, exclude_spans=["receive", "send"]
    )


def instrument_engine(engine: Engine) -> None:
    """Query spans and the pool in-use gauge. Call once per process."""
    SQLAlchemyInstrumentor().instrument(engine=engine)

    def in_use(_options: CallbackOptions) -> list[Observation]:
        pool = engine.pool
        return [Observation(pool.checkedout())] if isinstance(pool, QueuePool) else []

    metrics.get_meter(__name__).create_observable_gauge(
        "db.client.connections.in_use",
        callbacks=[in_use],
        unit="{connection}",
        description="Pooled database connections checked out",
    )
