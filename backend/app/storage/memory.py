from collections.abc import Callable
from datetime import datetime, timedelta
from urllib.parse import quote

from obstore.store import MemoryStore

from app.storage.base import SignedMethod
from app.storage.obstore import ObstoreStorage, now


def _fake_url(method: SignedMethod, key: str, ttl: timedelta) -> str:
    seconds = int(ttl.total_seconds())
    return f"memory://storage/{quote(key)}?method={method}&expires_in={seconds}"


class MemoryStorage(ObstoreStorage):
    def __init__(self, clock: Callable[[], datetime] = now) -> None:
        super().__init__(MemoryStore(), _fake_url, clock)
