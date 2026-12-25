import os
import random
import socket
import uuid
from collections.abc import Callable, Generator
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from typing import cast

import fakeredis
import pytest
from pydantic import BaseModel, TypeAdapter
from valkey import Valkey
from valkey.exceptions import TimeoutError as ValkeyTimeoutError

from app.cache import get_cache, valkey
from app.cache.valkey import ValkeyCache, connect
from app.core.config import settings
from tests.cache.support import GatedLoader, in_threads
from tests.utils.otel import metric_points

TTL = timedelta(seconds=100)
Connect = Callable[[], Valkey]


class Profile(BaseModel):
    name: str


class OtherShape(BaseModel):
    age: int


@pytest.fixture(autouse=True)
def prefix(monkeypatch: pytest.MonkeyPatch) -> str:
    unique = f"test-{uuid.uuid4().hex}"
    monkeypatch.setattr(valkey, "PREFIX", unique)
    return unique


@pytest.fixture(params=["fake", "live"])
def client_factory(request: pytest.FixtureRequest) -> Connect:
    if request.param == "fake":
        server = fakeredis.FakeServer()
        return lambda: fakeredis.FakeValkey(server=server)
    url = os.environ.get("LIVE_VALKEY_URL")
    if not url:
        pytest.skip("LIVE_VALKEY_URL is not set; ./verify backend sets it")
    return lambda: connect(url)


@pytest.fixture
def client(client_factory: Connect) -> Valkey:
    return client_factory()


@pytest.fixture
def key(client: Valkey, prefix: str) -> Generator[str]:
    yield "item:1:v1"
    for name in client.scan_iter(match=f"{prefix}:*"):
        client.delete(name)


def pod(client_factory: Connect, **options: float) -> ValkeyCache:
    return ValkeyCache(client_factory(), rng=random.Random(1), **options)


def unused() -> str:
    raise AssertionError("loader ran")


def test_a_value_loaded_by_one_pod_is_a_hit_on_another(
    client_factory: Connect, key: str
) -> None:
    pod(client_factory).get_or_load(key, lambda: {"n": 1}, TTL)

    assert pod(client_factory).get_or_load(key, unused, TTL) == {"n": 1}


def test_concurrent_misses_across_two_pods_load_once(
    client_factory: Connect, key: str
) -> None:
    pods = [pod(client_factory), pod(client_factory)]
    loader = GatedLoader()
    turn = iter(range(20))

    results = in_threads(
        20,
        lambda: pods[next(turn) % 2].get_or_load(key, loader, TTL),
        loader.release,
    )

    assert results == ["value"] * 20
    assert loader.calls == 1


def test_a_waiting_pod_loads_when_the_holder_fails(
    client_factory: Connect, key: str
) -> None:
    failing = GatedLoader(LookupError("gone"))
    with ThreadPoolExecutor(2) as pool:
        first = pool.submit(pod(client_factory).get_or_load, key, failing, TTL)
        assert failing.started.wait(5)
        second = pool.submit(
            pod(client_factory).get_or_load, key, lambda: "recovered", TTL
        )
        failing.release.set()

        with pytest.raises(LookupError):
            first.result(5)
        assert second.result(5) == "recovered"


def test_a_slow_holder_does_not_release_another_pods_lock(
    client_factory: Connect, client: Valkey, key: str
) -> None:
    lock = f"{valkey.PREFIX}:lock:{key}"
    slow = GatedLoader()
    with ThreadPoolExecutor(1) as pool:
        running = pool.submit(pod(client_factory).get_or_load, key, slow, TTL)
        assert slow.started.wait(5)
        client.set(lock, "another-pod", px=5000)
        slow.release.set()
        running.result(5)

    assert client.get(lock) == b"another-pod"


def test_a_pod_stops_waiting_for_a_lock_that_is_not_released(
    client_factory: Connect, client: Valkey, key: str
) -> None:
    client.set(f"{valkey.PREFIX}:lock:{key}", "dead-pod", px=60_000)

    value = pod(client_factory, lock_wait=0.1).get_or_load(key, lambda: 1, TTL)

    assert value == 1
    assert client.get(f"{valkey.PREFIX}:lock:{key}") == b"dead-pod"


@pytest.mark.parametrize("invalidate", ["delete", "clear"])
def test_a_load_that_started_before_invalidation_is_not_stored(
    client_factory: Connect, key: str, invalidate: str
) -> None:
    stale = GatedLoader("old")
    other = pod(client_factory)
    with ThreadPoolExecutor(1) as pool:
        first = pool.submit(pod(client_factory).get_or_load, key, stale, TTL)
        assert stale.started.wait(5)
        if invalidate == "delete":
            other.delete(key)
        else:
            other.clear()
        stale.release.set()
        assert first.result(5) == "old"

    assert other.get_or_load(key, lambda: "new", TTL) == "new"


def test_delete_on_one_pod_forces_a_reload_on_another(
    client_factory: Connect, key: str
) -> None:
    first, second = pod(client_factory), pod(client_factory)
    first.get_or_load(key, lambda: "old", TTL)

    second.delete(key)

    assert first.get_or_load(key, lambda: "new", TTL) == "new"


def test_an_entry_gets_a_jittered_expiry(
    client_factory: Connect, client: Valkey, key: str
) -> None:
    pod(client_factory).get_or_load(key, lambda: 1, TTL)

    remaining = cast("int", client.pttl(f"{valkey.PREFIX}:value:{key}"))

    assert 89_000 < remaining <= 110_000


def test_a_read_near_expiry_refreshes_the_shared_entry(
    client_factory: Connect, client: Valkey, key: str
) -> None:
    cache = pod(client_factory)
    cache.get_or_load(key, lambda: "old", TTL)
    client.pexpire(f"{valkey.PREFIX}:value:{key}", 1000)

    assert cache.get_or_load(key, lambda: "new", TTL) == "new"
    assert pod(client_factory).get_or_load(key, unused, TTL) == "new"


def test_a_refresh_serves_the_current_value_while_another_pod_holds_the_lock(
    client_factory: Connect, client: Valkey, key: str
) -> None:
    cache = pod(client_factory)
    cache.get_or_load(key, lambda: "old", TTL)
    client.pexpire(f"{valkey.PREFIX}:value:{key}", 1000)
    client.set(f"{valkey.PREFIX}:lock:{key}", "another-pod", px=5000)

    assert cache.get_or_load(key, unused, TTL) == "old"


def test_a_failed_refresh_serves_the_current_value(
    client_factory: Connect, client: Valkey, key: str
) -> None:
    cache = pod(client_factory)
    cache.get_or_load(key, lambda: "old", TTL)
    client.pexpire(f"{valkey.PREFIX}:value:{key}", 1000)

    assert cache.get_or_load(key, unused, TTL) == "old"


def test_a_model_round_trips_and_an_old_shape_is_reloaded(
    client_factory: Connect, key: str
) -> None:
    codec = TypeAdapter(Profile)
    pod(client_factory).get_or_load(key, lambda: Profile(name="Ada"), TTL, codec)

    hit = pod(client_factory).get_or_load(
        key, lambda: Profile(name="other"), TTL, codec
    )
    reshaped = pod(client_factory).get_or_load(
        key, lambda: OtherShape(age=3), TTL, TypeAdapter(OtherShape)
    )

    assert hit == Profile(name="Ada")
    assert reshaped == OtherShape(age=3)


def _errors() -> int:
    return sum(point.value for point in metric_points("cache.errors"))


@pytest.fixture
def closed_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port: int = sock.getsockname()[1]
    return port


def test_an_unreachable_valkey_falls_through_to_the_loader(closed_port: int) -> None:
    cache = ValkeyCache(connect(f"valkey://127.0.0.1:{closed_port}"))
    before = _errors()

    assert cache.get_or_load("k", lambda: 1, TTL) == 1
    assert cache.get_or_load("k", lambda: 2, TTL) == 2
    cache.delete("k")
    cache.clear()

    assert _errors() == before + 4


def test_concurrent_misses_still_coalesce_during_an_outage(closed_port: int) -> None:
    cache = ValkeyCache(connect(f"valkey://127.0.0.1:{closed_port}"))
    loader = GatedLoader()

    results = in_threads(
        10, lambda: cache.get_or_load("k", loader, TTL), loader.release
    )

    assert results == ["value"] * 10
    assert loader.calls == 1


@pytest.mark.parametrize("failing", ["set", "mget", "evalsha"])
def test_a_timeout_partway_through_a_load_still_returns_the_value(
    monkeypatch: pytest.MonkeyPatch, failing: str
) -> None:
    client = fakeredis.FakeValkey()
    real = client.execute_command

    def flaky(*args: object, **options: object) -> object:
        if str(args[0]).lower() == failing:
            raise ValkeyTimeoutError
        return real(*args, **options)

    monkeypatch.setattr(client, "execute_command", flaky)
    before = _errors()

    assert ValkeyCache(client).get_or_load("k", lambda: 1, TTL) == 1
    assert _errors() > before


def test_a_failure_after_locking_releases_the_lock(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = fakeredis.FakeValkey()
    real = client.execute_command

    def fail_mget(*args: object, **options: object) -> object:
        if str(args[0]).lower() == "mget":
            raise ValkeyTimeoutError
        return real(*args, **options)

    monkeypatch.setattr(client, "execute_command", fail_mget)

    assert ValkeyCache(client).get_or_load("k", lambda: 1, TTL) == 1
    assert client.get(f"{valkey.PREFIX}:lock:k") is None


def test_the_valkey_backend_is_selected_by_config(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "CACHE_BACKEND", "valkey")
    monkeypatch.setattr(settings, "VALKEY_URL", "valkey://127.0.0.1:1/0")
    get_cache.cache_clear()
    try:
        assert isinstance(get_cache(), ValkeyCache)
    finally:
        get_cache.cache_clear()
