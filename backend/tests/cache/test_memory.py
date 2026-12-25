import random
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta

import pytest
from pydantic import BaseModel, TypeAdapter

from app.cache import InProcessCache, cache_key, get_cache
from app.core.once import Once
from tests.cache.support import Clock, GatedLoader, in_threads
from tests.utils.otel import metric_points

TTL = timedelta(seconds=100)


class Profile(BaseModel):
    name: str


@pytest.fixture
def clock() -> Clock:
    return Clock()


@pytest.fixture
def cache(clock: Clock) -> InProcessCache:
    return InProcessCache(100, clock=clock, rng=random.Random(1))


def test_fifty_concurrent_misses_run_the_loader_once(cache: InProcessCache) -> None:
    loader = GatedLoader()

    results = in_threads(
        50, lambda: cache.get_or_load("k", loader, TTL), loader.release
    )

    assert results == ["value"] * 50
    assert loader.calls == 1


def test_a_loader_error_reaches_every_waiter_and_is_not_cached(
    cache: InProcessCache,
) -> None:
    loader = GatedLoader(LookupError("gone"))

    def call() -> str:
        with pytest.raises(LookupError):
            cache.get_or_load("k", loader, TTL)
        return "raised"

    assert in_threads(10, call, loader.release) == ["raised"] * 10
    assert loader.calls == 1
    assert cache.get_or_load("k", lambda: "next", TTL) == "next"


def test_delete_forces_a_reload(cache: InProcessCache) -> None:
    cache.get_or_load("k", lambda: "old", TTL)
    cache.delete("k")

    assert cache.get_or_load("k", lambda: "new", TTL) == "new"


def test_clear_drops_every_key(cache: InProcessCache) -> None:
    cache.get_or_load("a", lambda: 1, TTL)
    cache.get_or_load("b", lambda: 1, TTL)
    cache.clear()

    assert cache.get_or_load("a", lambda: 2, TTL) == 2
    assert cache.get_or_load("b", lambda: 2, TTL) == 2


def test_a_load_that_started_before_delete_is_not_stored(
    cache: InProcessCache,
) -> None:
    stale = GatedLoader("old")
    with ThreadPoolExecutor(1) as pool:
        first = pool.submit(cache.get_or_load, "k", stale, TTL)
        assert stale.started.wait(5)
        cache.delete("k")
        assert cache.get_or_load("k", lambda: "new", TTL) == "new"
        stale.release.set()
        assert first.result(5) == "old"

    assert cache.get_or_load("k", lambda: "unused", TTL) == "new"


def test_a_stuck_loader_does_not_block_the_key_forever() -> None:
    cache = InProcessCache(100, wait_timeout=0.05)
    stuck = GatedLoader("late")
    with ThreadPoolExecutor(1) as pool:
        first = pool.submit(cache.get_or_load, "k", stuck, TTL)
        assert stuck.started.wait(5)

        assert cache.get_or_load("k", lambda: "fresh", TTL) == "fresh"

        stuck.release.set()
        assert first.result(5) == "late"
    assert cache.get_or_load("k", lambda: "unused", TTL) == "fresh"


@pytest.mark.parametrize("seed", range(20))
def test_entries_expire_within_ten_percent_of_the_ttl(seed: int) -> None:
    clock = Clock()
    cache = InProcessCache(100, clock=clock, rng=random.Random(seed))
    start = clock.now
    cache.get_or_load("k", lambda: "old", TTL)

    clock.now = start + 110.01

    assert cache.get_or_load("k", lambda: "new", TTL) == "new"


def test_jitter_spreads_expiry_across_keys(cache: InProcessCache, clock: Clock) -> None:
    keys = [str(number) for number in range(50)]
    for key in keys:
        cache.get_or_load(key, lambda: "old", TTL)

    clock.now += 100
    reloaded = [cache.get_or_load(key, lambda: "new", TTL) for key in keys]

    assert set(reloaded) == {"old", "new"}


def test_a_read_near_expiry_refreshes_early(
    cache: InProcessCache, clock: Clock
) -> None:
    cache.get_or_load("k", lambda: "old", TTL)
    clock.now += 50
    assert cache.get_or_load("k", lambda: "new", TTL) == "old"

    clock.now += 39.9
    values = [cache.get_or_load("k", lambda: "new", TTL) for _ in range(200)]

    assert "new" in values


def test_readers_keep_the_old_value_while_one_caller_refreshes(
    cache: InProcessCache, clock: Clock
) -> None:
    cache.get_or_load("k", lambda: "old", timedelta(seconds=1000))
    clock.now += 100
    refresh = GatedLoader("new")
    long = timedelta(seconds=10_000_000)
    with ThreadPoolExecutor(1) as pool:
        first = pool.submit(cache.get_or_load, "k", refresh, long)
        assert refresh.started.wait(5)

        assert cache.get_or_load("k", lambda: "unused", long) == "old"

        refresh.release.set()
        assert first.result(5) == "new"


def test_a_failed_early_refresh_serves_the_current_value(
    cache: InProcessCache, clock: Clock
) -> None:
    cache.get_or_load("k", lambda: "old", timedelta(seconds=1000))
    clock.now += 100

    def broken() -> str:
        raise ConnectionError

    assert cache.get_or_load("k", broken, timedelta(seconds=10_000_000)) == "old"


def test_the_oldest_unused_entry_is_evicted_when_full() -> None:
    cache = InProcessCache(2)
    for key in ("a", "b"):
        cache.get_or_load(key, lambda: "old", TTL)
    cache.get_or_load("a", lambda: "new", TTL)
    cache.get_or_load("c", lambda: "old", TTL)

    assert cache.get_or_load("a", lambda: "new", TTL) == "old"
    assert cache.get_or_load("b", lambda: "new", TTL) == "new"


def test_a_codec_round_trips_a_model(cache: InProcessCache) -> None:
    codec = TypeAdapter(Profile)
    cache.get_or_load("k", lambda: Profile(name="Ada"), TTL, codec)

    hit = cache.get_or_load("k", lambda: Profile(name="other"), TTL, codec)

    assert hit == Profile(name="Ada")


def test_callers_cannot_mutate_the_cached_value(cache: InProcessCache) -> None:
    cache.get_or_load("k", lambda: [1], TTL).append(2)

    assert cache.get_or_load("k", lambda: [], TTL) == [1]


def test_a_value_that_is_not_json_needs_a_codec(cache: InProcessCache) -> None:
    with pytest.raises(TypeError):
        cache.get_or_load("k", lambda: Profile(name="Ada"), TTL)


def test_a_ttl_must_be_positive(cache: InProcessCache) -> None:
    with pytest.raises(ValueError, match="positive"):
        cache.get_or_load("k", lambda: 1, timedelta(0))


def test_cache_key_names_the_resource_id_and_schema_version() -> None:
    assert cache_key("item", 7, 2) == "item:7:v2"


def test_get_cache_returns_one_cache_per_process() -> None:
    assert get_cache() is get_cache()


def test_concurrent_first_calls_build_one_instance() -> None:
    def slow_build() -> object:
        time.sleep(0.05)
        return object()

    get = Once(slow_build)
    with ThreadPoolExecutor(10) as pool:
        built = list(pool.map(lambda _: get(), range(10)))

    assert len({id(instance) for instance in built}) == 1


def _counts() -> dict[str, int]:
    return {
        point.attributes["outcome"]: point.value
        for point in metric_points("cache.requests")
    }


def test_requests_are_counted_by_outcome_without_keys(cache: InProcessCache) -> None:
    before = _counts()

    cache.get_or_load("secret-key", lambda: 1, TTL)
    cache.get_or_load("secret-key", lambda: 1, TTL)

    after = _counts()
    assert after["miss"] == before.get("miss", 0) + 1
    assert after["hit"] == before.get("hit", 0) + 1
    assert all(
        set(point.attributes) == {"outcome"}
        for point in metric_points("cache.requests")
    )


def test_one_load_is_counted_for_coalesced_misses() -> None:
    cache = InProcessCache(10)
    loader = GatedLoader()
    before = sum(point.value for point in metric_points("cache.loads"))

    in_threads(5, lambda: cache.get_or_load("k", loader, TTL), loader.release)

    assert sum(point.value for point in metric_points("cache.loads")) == before + 1
