import logging
import random
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from datetime import timedelta
from typing import cast

from valkey import Valkey
from valkey.backoff import NoBackoff
from valkey.exceptions import ValkeyError
from valkey.retry import Retry

from app.cache.base import Codec, JsonCodec
from app.cache.coalesce import SingleFlight
from app.cache.metrics import Operation, record_error, record_load, record_request
from app.cache.policy import jittered, refresh_due, ttl_seconds

logger = logging.getLogger(__name__)

PREFIX = "cache"
GENERATION_TTL_SECONDS = 3600

UNLOCK = """
if redis.call('get', KEYS[1]) == ARGV[1] then
    return redis.call('del', KEYS[1])
end
return 0
"""

WRITE_IF_NOT_INVALIDATED = """
if (redis.call('get', KEYS[1]) or '') == ARGV[1]
    and (redis.call('get', KEYS[2]) or '') == ARGV[2] then
    redis.call('set', KEYS[3], ARGV[3], 'PX', ARGV[4])
    return 1
end
return 0
"""


def connect(url: str, timeout: float = 0.25) -> Valkey:
    return Valkey.from_url(
        url,
        socket_timeout=timeout,
        socket_connect_timeout=timeout,
        retry=Retry(NoBackoff(), 0),
    )


@dataclass(frozen=True)
class _Entry:
    data: bytes
    remaining: float


def _failed(operation: Operation, error: Exception) -> None:
    record_error(operation)
    logger.warning("Cache %s failed: %s", operation, type(error).__name__)


class ValkeyCache:
    def __init__(
        self,
        client: Valkey,
        *,
        lock_ttl: float = 5.0,
        lock_wait: float = 2.0,
        poll_interval: float = 0.05,
        wait_timeout: float = 30.0,
        rng: random.Random | None = None,
    ) -> None:
        self._client = client
        self._lock_ms = int(lock_ttl * 1000)
        self._lock_wait = lock_wait
        self._poll_interval = poll_interval
        self._rng = rng or random.Random()
        self._flights = SingleFlight(wait_timeout)
        self._unlock = client.register_script(UNLOCK)
        self._write = client.register_script(WRITE_IF_NOT_INVALIDATED)

    def get_or_load[T](
        self,
        key: str,
        loader: Callable[[], T],
        ttl: timedelta,
        codec: Codec[T] | None = None,
    ) -> T:
        seconds = ttl_seconds(ttl)
        chosen = codec or cast("Codec[T]", JsonCodec())

        def load() -> bytes:
            record_load()
            return chosen.dump_json(loader())

        return chosen.validate_json(self._bytes(key, load, seconds, chosen))

    def delete(self, key: str) -> None:
        try:
            pipe = self._client.pipeline(transaction=True)
            pipe.incr(self._key("gen", key))
            pipe.expire(self._key("gen", key), GENERATION_TTL_SECONDS)
            pipe.delete(self._key("value", key), self._key("lock", key))
            pipe.execute()
        except ValkeyError as error:
            _failed("delete", error)
        self._flights.forget(key)

    def clear(self) -> None:
        try:
            self._client.incr(f"{PREFIX}:epoch")
            for kind in ("value", "lock"):
                for name in self._client.scan_iter(match=f"{PREFIX}:{kind}:*"):
                    self._client.delete(name)
        except ValkeyError as error:
            _failed("delete", error)
        self._flights.forget_all()

    def _key(self, kind: str, key: str) -> str:
        return f"{PREFIX}:{kind}:{key}"

    def _bytes[T](
        self, key: str, load: Callable[[], bytes], seconds: float, codec: Codec[T]
    ) -> bytes:
        available = True
        entry: _Entry | None = None
        try:
            entry = self._read(key, codec)
        except ValkeyError as error:
            _failed("read", error)
            available = False
        if entry is not None and (
            self._flights.busy(key)
            or not refresh_due(entry.remaining, seconds, self._rng)
        ):
            record_request("hit")
            return entry.data
        record_request("miss" if entry is None else "stale_refresh")

        def fill() -> bytes:
            if not available:
                return load()
            return self._load_across_pods(key, load, seconds, codec, entry)

        while True:
            flight, leader = self._flights.join(key)
            if leader:
                try:
                    return self._flights.lead(key, flight, fill, lambda _: None)
                except Exception:
                    if entry is None:
                        raise
                    logger.warning("Early cache refresh failed", exc_info=True)
                    return entry.data
            data = self._flights.wait(key, flight)
            if data is not None:
                return data

    def _read[T](self, key: str, codec: Codec[T]) -> _Entry | None:
        name = self._key("value", key)
        pipe = self._client.pipeline(transaction=True)
        pipe.get(name)
        pipe.pttl(name)
        data, remaining_ms = pipe.execute()
        if data is None:
            return None
        try:
            codec.validate_json(data)
        except ValueError as error:
            _failed("decode", error)
            return None
        return _Entry(data, max(remaining_ms, 0) / 1000)

    def _load_across_pods[T](
        self,
        key: str,
        load: Callable[[], bytes],
        seconds: float,
        codec: Codec[T],
        stale: _Entry | None,
    ) -> bytes:
        lock = self._key("lock", key)
        token = uuid.uuid4().hex
        floor = stale.remaining if stale else 0.0
        deadline = time.monotonic() + self._lock_wait
        generation: list[bytes | None] | None = None
        try:
            while not self._client.set(lock, token, nx=True, px=self._lock_ms):
                if stale is not None:
                    return stale.data
                entry = self._read(key, codec)
                if entry is not None:
                    return entry.data
                if time.monotonic() >= deadline:
                    break
                time.sleep(self._poll_interval)
            entry = self._read(key, codec)
            if entry is None or entry.remaining <= floor:
                entry = None
                generation = cast(
                    "list[bytes | None]",
                    self._client.mget(f"{PREFIX}:epoch", self._key("gen", key)),
                )
        except ValkeyError as error:
            _failed("lock", error)
            self._release(lock, token)
            return load()
        try:
            if entry is not None:
                return entry.data
            data = load()
            self._store(key, data, seconds, generation)
            return data
        finally:
            self._release(lock, token)

    def _store(
        self,
        key: str,
        data: bytes,
        seconds: float,
        generation: list[bytes | None] | None,
    ) -> None:
        if generation is None:
            return
        epoch, current = generation
        try:
            self._write(
                keys=[
                    f"{PREFIX}:epoch",
                    self._key("gen", key),
                    self._key("value", key),
                ],
                args=[
                    epoch or b"",
                    current or b"",
                    data,
                    max(int(jittered(seconds, self._rng) * 1000), 1),
                ],
            )
        except ValkeyError as error:
            _failed("write", error)

    def _release(self, lock: str, token: str) -> None:
        try:
            self._unlock(keys=[lock], args=[token])
        except ValkeyError as error:
            _failed("unlock", error)
