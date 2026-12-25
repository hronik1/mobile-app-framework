import os
import uuid
from collections.abc import Generator
from datetime import UTC, datetime, timedelta

import httpx
import pytest

from app.core.config import settings
from app.storage import (
    MemoryStorage,
    ObstoreStorage,
    Storage,
    StorageNotFoundError,
    get_storage,
    s3_storage,
)

TTL = timedelta(minutes=5)


def live_storage(public_endpoint: str | None = None) -> Storage:
    endpoint = os.environ.get("LIVE_S3_ENDPOINT_URL")
    if not endpoint:
        pytest.skip("LIVE_S3_ENDPOINT_URL is not set; ./verify backend sets it")
    assert settings.S3_BUCKET
    return s3_storage(
        settings.S3_BUCKET,
        region=settings.S3_REGION,
        endpoint=endpoint,
        public_endpoint=public_endpoint,
        access_key_id=settings.S3_ACCESS_KEY_ID,
        secret_access_key=settings.S3_SECRET_ACCESS_KEY,
    )


@pytest.fixture(params=["memory", "s3"])
def store(request: pytest.FixtureRequest) -> Storage:
    return MemoryStorage() if request.param == "memory" else live_storage()


@pytest.fixture
def folder(store: Storage) -> Generator[str]:
    name = f"test-{uuid.uuid4().hex}"
    yield name
    for key in store.list(name):
        store.delete(key)


@pytest.mark.parametrize("name", ["a.bin", "with space/ü %2F?#+&=.txt"])
def test_put_then_get_returns_the_bytes(store: Storage, folder: str, name: str) -> None:
    store.put(f"{folder}/{name}", b"first", "application/octet-stream")
    store.put(f"{folder}/{name}", b"second", "application/octet-stream")

    assert store.get(f"{folder}/{name}") == b"second"
    assert store.list(folder) == [f"{folder}/{name}"]


def test_a_missing_key_is_not_found(store: Storage, folder: str) -> None:
    with pytest.raises(StorageNotFoundError):
        store.get(f"{folder}/missing")


def test_delete_removes_the_object_and_can_run_twice(
    store: Storage, folder: str
) -> None:
    store.put(f"{folder}/a", b"1", "text/plain")

    store.delete(f"{folder}/a")
    store.delete(f"{folder}/a")

    assert store.list(folder) == []


def test_list_matches_whole_path_segments(store: Storage, folder: str) -> None:
    for name in ("u/1/a", "u/1/b", "u/10/c"):
        store.put(f"{folder}/{name}", b"1", "text/plain")

    assert store.list(f"{folder}/u/1/") == [f"{folder}/u/1/a", f"{folder}/u/1/b"]
    assert len(store.list(folder)) == 3
    assert f"{folder}/u/10/c" in store.list("")


@pytest.mark.parametrize(
    "key", ["", "/a", "a/", "a//b", "../a", "a/./b", "a\n", "a" * 1025]
)
def test_an_unsafe_key_is_rejected_by_every_operation(key: str) -> None:
    store = MemoryStorage()
    operations = [
        lambda: store.put(key, b"", "text/plain"),
        lambda: store.get(key),
        lambda: store.delete(key),
        lambda: store.presign_upload(key, TTL, "text/plain"),
        lambda: store.presign_download(key, TTL),
    ]

    for operation in operations:
        with pytest.raises(ValueError, match="Invalid storage key"):
            operation()


def test_a_list_prefix_cannot_climb_out() -> None:
    with pytest.raises(ValueError, match="Invalid storage key"):
        MemoryStorage().list("a/../b")


@pytest.mark.parametrize("ttl", [timedelta(0), timedelta(days=8)])
def test_a_signed_url_lifetime_is_bounded(ttl: timedelta) -> None:
    with pytest.raises(ValueError, match="7 days"):
        MemoryStorage().presign_download("a", ttl)


@pytest.mark.parametrize("content_type", ["", "text/plain\r\nx: 1", "text/ü"])
def test_an_unsafe_content_type_is_rejected(content_type: str) -> None:
    store = MemoryStorage()

    with pytest.raises(ValueError, match="content type"):
        store.put("a", b"", content_type)
    with pytest.raises(ValueError, match="content type"):
        store.presign_upload("a", TTL, content_type)


def test_s3_storage_needs_no_static_keys() -> None:
    assert isinstance(s3_storage("bucket", region="us-east-1"), ObstoreStorage)


def test_an_upload_size_limit_must_be_positive() -> None:
    with pytest.raises(ValueError, match="max_bytes"):
        MemoryStorage().presign_upload("a", TTL, "text/plain", max_bytes=0)


def test_fake_signed_urls_are_predictable() -> None:
    now = datetime(2030, 1, 1, tzinfo=UTC)
    store = MemoryStorage(clock=lambda: now)

    upload = store.presign_upload("a b", TTL, "image/png", max_bytes=10)
    download = store.presign_download("a b", TTL)

    assert upload.url == "memory://storage/a%20b?method=PUT&expires_in=300"
    assert (upload.method, upload.headers) == ("PUT", {"Content-Type": "image/png"})
    assert (download.method, download.headers) == ("GET", {})
    assert upload.expires_at == download.expires_at == now + TTL


def test_signed_urls_upload_and_download_over_http() -> None:
    store = live_storage()
    key = f"test-{uuid.uuid4().hex}/with space ü.txt"

    upload = store.presign_upload(key, TTL, "text/plain")
    sent = httpx.put(upload.url, content=b"direct", headers=upload.headers)
    download = httpx.get(store.presign_download(key, TTL).url)
    wrong_method = httpx.get(upload.url)

    assert sent.status_code == 200
    assert (download.content, download.headers["content-type"]) == (
        b"direct",
        "text/plain",
    )
    assert wrong_method.status_code == 403
    store.delete(key)


def test_signed_urls_use_the_public_endpoint() -> None:
    store = live_storage(public_endpoint="http://files.example.test:9000")

    store.put("public-endpoint-check", b"1", "text/plain")
    url = store.presign_download("public-endpoint-check", TTL).url

    assert url.startswith("http://files.example.test:9000/")
    store.delete("public-endpoint-check")


def test_the_storage_fixture_is_what_the_app_gets(storage: MemoryStorage) -> None:
    assert get_storage() is storage


def test_the_s3_backend_is_selected_by_config(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "STORAGE_BACKEND", "s3")
    monkeypatch.setattr(settings, "S3_BUCKET", "bucket")
    monkeypatch.setattr(settings, "S3_ENDPOINT_URL", "http://127.0.0.1:1")
    monkeypatch.setattr(settings, "S3_PUBLIC_ENDPOINT_URL", None)
    get_storage.cache_clear()
    try:
        url = get_storage().presign_download("a", TTL).url
    finally:
        get_storage.cache_clear()

    assert url.startswith("http://127.0.0.1:1/bucket/a?")
