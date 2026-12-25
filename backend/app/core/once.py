import threading
from collections.abc import Callable


class Once[T]:
    def __init__(self, build: Callable[[], T]) -> None:
        self._build = build
        self._lock = threading.Lock()
        self._built: list[T] = []

    def __call__(self) -> T:
        with self._lock:
            if not self._built:
                self._built.append(self._build())
            return self._built[0]

    def cache_clear(self) -> None:
        with self._lock:
            self._built.clear()
