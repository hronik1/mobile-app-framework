import builtins
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Literal, Protocol

MAX_KEY_BYTES = 1024
MAX_SIGNED_TTL = timedelta(days=7)

SignedMethod = Literal["GET", "PUT"]


@dataclass(frozen=True)
class SignedUrl:
    url: str
    method: SignedMethod
    headers: dict[str, str]
    expires_at: datetime


class StorageNotFoundError(FileNotFoundError):
    pass


class Storage(Protocol):
    def put(self, key: str, data: bytes, content_type: str) -> None: ...

    def get(self, key: str) -> bytes: ...

    def delete(self, key: str) -> None: ...

    def list(self, prefix: str) -> builtins.list[str]: ...

    def presign_upload(
        self, key: str, ttl: timedelta, content_type: str, max_bytes: int | None = None
    ) -> SignedUrl: ...

    def presign_download(self, key: str, ttl: timedelta) -> SignedUrl: ...


def check_key(key: str) -> str:
    if (
        len(key.encode()) > MAX_KEY_BYTES
        or any(ord(char) < 32 or ord(char) == 127 for char in key)
        or any(segment in ("", ".", "..") for segment in key.split("/"))
    ):
        raise ValueError(f"Invalid storage key: {key!r}")
    return key


def check_content_type(content_type: str) -> str:
    if not content_type or not content_type.isascii() or not content_type.isprintable():
        raise ValueError(f"Invalid content type: {content_type!r}")
    return content_type


def check_ttl(ttl: timedelta) -> timedelta:
    if not timedelta(seconds=1) <= ttl <= MAX_SIGNED_TTL:
        raise ValueError("A signed URL lasts from 1 second to 7 days")
    return ttl
