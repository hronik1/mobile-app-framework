import builtins
import contextlib
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING

import obstore
from obstore.store import ObjectStore, S3Store

from app.storage.base import (
    SignedMethod,
    SignedUrl,
    StorageNotFoundError,
    check_content_type,
    check_key,
    check_ttl,
)

if TYPE_CHECKING:
    from obstore.store import S3Config

Signer = Callable[[SignedMethod, str, timedelta], str]


def now() -> datetime:
    return datetime.now(UTC)


class ObstoreStorage:
    def __init__(
        self, store: ObjectStore, sign: Signer, clock: Callable[[], datetime] = now
    ) -> None:
        self._store = store
        self._sign = sign
        self._clock = clock

    def put(self, key: str, data: bytes, content_type: str) -> None:
        obstore.put(
            self._store,
            check_key(key),
            data,
            attributes={"Content-Type": check_content_type(content_type)},
        )

    def get(self, key: str) -> bytes:
        try:
            return bytes(obstore.get(self._store, check_key(key)).bytes())
        except FileNotFoundError as error:
            raise StorageNotFoundError(key) from error

    def delete(self, key: str) -> None:
        with contextlib.suppress(FileNotFoundError):
            obstore.delete(self._store, check_key(key))

    def list(self, prefix: str) -> builtins.list[str]:
        if prefix:
            check_key(prefix.removesuffix("/"))
        chunks = obstore.list(self._store, prefix or None)
        return sorted(item["path"] for chunk in chunks for item in chunk)

    def presign_upload(
        self, key: str, ttl: timedelta, content_type: str, max_bytes: int | None = None
    ) -> SignedUrl:
        if max_bytes is not None and max_bytes <= 0:
            raise ValueError("max_bytes must be positive")
        headers = {"Content-Type": check_content_type(content_type)}
        return self._signed("PUT", key, ttl, headers)

    def presign_download(self, key: str, ttl: timedelta) -> SignedUrl:
        return self._signed("GET", key, ttl, {})

    def _signed(
        self,
        method: SignedMethod,
        key: str,
        ttl: timedelta,
        headers: dict[str, str],
    ) -> SignedUrl:
        expires_at = self._clock() + check_ttl(ttl)
        url = self._sign(method, check_key(key), ttl)
        return SignedUrl(url, method, headers, expires_at)


def s3_storage(
    bucket: str,
    *,
    region: str,
    endpoint: str | None = None,
    public_endpoint: str | None = None,
    access_key_id: str | None = None,
    secret_access_key: str | None = None,
) -> ObstoreStorage:
    def connect(url: str | None) -> S3Store:
        config: S3Config = {"region": region}
        if url:
            config["endpoint"] = url
        if access_key_id:
            config["access_key_id"] = access_key_id
        if secret_access_key:
            config["secret_access_key"] = secret_access_key
        allow_http = bool(url and url.startswith("http://"))
        return S3Store(bucket, config=config, client_options={"allow_http": allow_http})

    store = connect(endpoint)
    signing = connect(public_endpoint) if public_endpoint else store

    def sign(method: SignedMethod, key: str, ttl: timedelta) -> str:
        return obstore.sign(signing, method, key, ttl)

    return ObstoreStorage(store, sign)
