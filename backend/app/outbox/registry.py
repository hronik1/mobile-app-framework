import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Protocol

from sqlmodel import Session

DEFAULT_QUEUE = "default"
DEFAULT_MAX_ATTEMPTS = 8
DEFAULT_TIMEOUT_SECONDS = 30.0


@dataclass(frozen=True)
class Event:
    """An outbox event. `id` is None until `publish()` assigns or stores it."""

    type: str
    payload: dict[str, Any] = field(default_factory=dict)
    id: uuid.UUID | None = None
    attempts: int = 0
    traceparent: str | None = None
    available_at: datetime | None = None


@dataclass(frozen=True)
class EventType:
    name: str
    max_attempts: int = DEFAULT_MAX_ATTEMPTS
    timeout: float = DEFAULT_TIMEOUT_SECONDS
    queue: str = DEFAULT_QUEUE
    concurrency: int | None = None


class HandlerFn(Protocol):
    __module__: str
    __qualname__: str

    def __call__(self, event: Event, session: Session) -> None: ...


@dataclass(frozen=True)
class Handler:
    name: str
    fn: HandlerFn


_event_types: dict[str, EventType] = {}
_handlers: dict[str, list[Handler]] = {}


def event_type(
    name: str,
    *,
    max_attempts: int = DEFAULT_MAX_ATTEMPTS,
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
    queue: str = DEFAULT_QUEUE,
    concurrency: int | None = None,
) -> EventType:
    """Declare settings for an event type. See Appendix B, Python interface."""
    if max_attempts < 1:
        raise ValueError(f"max_attempts for {name!r} must be at least 1")
    if timeout <= 0:
        raise ValueError(f"timeout for {name!r} must be positive")
    if concurrency is not None and concurrency < 1:
        raise ValueError(f"concurrency for {name!r} must be at least 1")
    declared = EventType(name, max_attempts, timeout, queue, concurrency)
    _event_types[name] = declared
    return declared


def settings_for(name: str) -> EventType:
    """Settings of an event type, or the defaults if it was not declared."""
    return _event_types.get(name) or EventType(name)


def handler_name(fn: HandlerFn) -> str:
    return f"{fn.__module__}.{fn.__qualname__}"


def handler(name: str) -> Callable[[HandlerFn], HandlerFn]:
    """Register a function to handle events of type `name`."""

    def register(fn: HandlerFn) -> HandlerFn:
        registered = _handlers.setdefault(name, [])
        key = handler_name(fn)
        if any(h.name == key for h in registered):
            raise ValueError(f"handler {key} is already registered for {name!r}")
        registered.append(Handler(key, fn))
        return fn

    return register


def handlers_for(name: str) -> list[Handler]:
    return list(_handlers.get(name, []))


def reset_registry() -> None:
    """Forget every declaration and handler. For tests."""
    _event_types.clear()
    _handlers.clear()
