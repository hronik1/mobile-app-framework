import json
from collections.abc import Callable
from datetime import timedelta
from typing import Any, Protocol


class Codec[T](Protocol):
    def dump_json(self, instance: T, /) -> bytes: ...

    def validate_json(self, data: bytes, /) -> T: ...


class JsonCodec:
    def dump_json(self, instance: Any, /) -> bytes:
        return json.dumps(instance, separators=(",", ":")).encode()

    def validate_json(self, data: bytes, /) -> Any:
        return json.loads(data)


class Cache(Protocol):
    def get_or_load[T](
        self,
        key: str,
        loader: Callable[[], T],
        ttl: timedelta,
        codec: Codec[T] | None = None,
    ) -> T: ...

    def delete(self, key: str) -> None: ...

    def clear(self) -> None: ...


def cache_key(resource: str, id: object, schema_version: int) -> str:
    return f"{resource}:{id}:v{schema_version}"
