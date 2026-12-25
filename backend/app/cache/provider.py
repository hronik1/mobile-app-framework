from app.cache.base import Cache
from app.cache.memory import InProcessCache
from app.core.config import settings
from app.core.once import Once


def _build_cache() -> Cache:
    return InProcessCache(settings.CACHE_MAX_ENTRIES)


get_cache = Once(_build_cache)
