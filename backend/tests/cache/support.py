import threading
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor


class Clock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


class GatedLoader:
    def __init__(self, result: object = "value") -> None:
        self.result = result
        self.calls = 0
        self.started = threading.Event()
        self.release = threading.Event()

    def __call__(self) -> object:
        self.calls += 1
        self.started.set()
        assert self.release.wait(5)
        if isinstance(self.result, BaseException):
            raise self.result
        return self.result


def in_threads[T](
    count: int, call: Callable[[], T], release: threading.Event
) -> list[T]:
    barrier = threading.Barrier(count + 1)

    def run() -> T:
        barrier.wait(5)
        return call()

    with ThreadPoolExecutor(count) as pool:
        futures = [pool.submit(run) for _ in range(count)]
        barrier.wait(5)
        time.sleep(0.2)
        release.set()
        return [future.result(5) for future in futures]
