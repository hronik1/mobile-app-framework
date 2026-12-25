from typing import Literal

from opentelemetry import metrics

Outcome = Literal["hit", "miss", "stale_refresh"]

Operation = Literal["read", "lock", "write", "unlock", "delete", "decode"]

_meter = metrics.get_meter("app.cache")
_requests = _meter.create_counter(
    "cache.requests", unit="{request}", description="Cache reads by outcome"
)
_loads = _meter.create_counter(
    "cache.loads", unit="{load}", description="Loader calls made by the cache"
)
_errors = _meter.create_counter(
    "cache.errors", unit="{error}", description="Failed Valkey cache operations"
)


def record_request(outcome: Outcome) -> None:
    _requests.add(1, {"outcome": outcome})


def record_load() -> None:
    _loads.add(1)


def record_error(operation: Operation) -> None:
    _errors.add(1, {"operation": operation})
