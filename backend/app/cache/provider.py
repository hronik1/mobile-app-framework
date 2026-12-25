from app.cache.base import Cache
from app.cache.memory import InProcessCache
from app.cache.valkey import ValkeyCache, connect
from app.core.config import settings
from app.core.once import Once


def _build_cache() -> Cache:
    if settings.CACHE_BACKEND == "valkey" and settings.VALKEY_URL:
        return ValkeyCache(connect(settings.VALKEY_URL))
    return InProcessCache(settings.CACHE_MAX_ENTRIES)


get_cache = Once(_build_cache)
