import logging
import random
import time
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass
from datetime import timedelta
from typing import cast

from app.cache.base import Codec, JsonCodec
from app.cache.coalesce import Flight, SingleFlight
from app.cache.metrics import record_load, record_request
from app.cache.policy import jittered, refresh_due, ttl_seconds

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class _Entry:
    data: bytes
    expires_at: float


class InProcessCache:
    def __init__(
        self,
        max_entries: int,
        *,
        wait_timeout: float = 30.0,
        clock: Callable[[], float] = time.monotonic,
        rng: random.Random | None = None,
    ) -> None:
        self._max_entries = max_entries
        self._clock = clock
        self._rng = rng or random.Random()
        self._flights = SingleFlight(wait_timeout)
        self._entries: OrderedDict[str, _Entry] = OrderedDict()

    def get_or_load[T](
        self,
        key: str,
        loader: Callable[[], T],
        ttl: timedelta,
        codec: Codec[T] | None = None,
    ) -> T:
        seconds = ttl_seconds(ttl)
        chosen = codec or cast("Codec[T]", JsonCodec())
        return chosen.validate_json(
            self._bytes(key, lambda: chosen.dump_json(loader()), seconds)
        )

    def delete(self, key: str) -> None:
        with self._flights.lock:
            self._entries.pop(key, None)
            self._flights.forget(key)

    def clear(self) -> None:
        with self._flights.lock:
            self._entries.clear()
            self._flights.forget_all()

    def _bytes(self, key: str, load: Callable[[], bytes], seconds: float) -> bytes:
        def counted() -> bytes:
            record_load()
            return load()

        def commit(data: bytes) -> None:
            self._store(key, data, seconds)

        outcome_recorded = False
        while True:
            stale: _Entry | None = None
            flight: Flight
            with self._flights.lock:
                entry = self._live_entry(key)
                if entry is not None:
                    remaining = entry.expires_at - self._clock()
                    if self._flights.busy(key) or not refresh_due(
                        remaining, seconds, self._rng
                    ):
                        record_request("hit")
                        return entry.data
                    stale = entry
                flight, leader = self._flights.join(key)
            if not outcome_recorded:
                record_request("miss" if stale is None else "stale_refresh")
                outcome_recorded = True
            if leader:
                try:
                    return self._flights.lead(key, flight, counted, commit)
                except Exception:
                    if stale is None:
                        raise
                    logger.warning("Early cache refresh failed", exc_info=True)
                    return stale.data
            data = self._flights.wait(key, flight)
            if data is not None:
                return data

    def _live_entry(self, key: str) -> _Entry | None:
        entry = self._entries.get(key)
        if entry is None:
            return None
        if entry.expires_at <= self._clock():
            del self._entries[key]
            return None
        self._entries.move_to_end(key)
        return entry

    def _store(self, key: str, data: bytes, seconds: float) -> None:
        expires_at = self._clock() + jittered(seconds, self._rng)
        self._entries[key] = _Entry(data, expires_at)
        self._entries.move_to_end(key)
        while len(self._entries) > self._max_entries:
            self._entries.popitem(last=False)
