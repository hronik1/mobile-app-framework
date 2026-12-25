import threading
from collections.abc import Callable
from concurrent.futures import Future

type Flight = Future[bytes]


class SingleFlight:
    def __init__(self, wait_timeout: float) -> None:
        self.lock = threading.RLock()
        self._flights: dict[str, Flight] = {}
        self._wait_timeout = wait_timeout

    def join(self, key: str) -> tuple[Flight, bool]:
        with self.lock:
            flight = self._flights.get(key)
            if flight is not None:
                return flight, False
            flight = self._flights[key] = Future()
            return flight, True

    def busy(self, key: str) -> bool:
        with self.lock:
            return key in self._flights

    def lead(
        self,
        key: str,
        flight: Flight,
        load: Callable[[], bytes],
        commit: Callable[[bytes], None],
    ) -> bytes:
        try:
            data = load()
            with self.lock:
                if self._flights.get(key) is flight:
                    commit(data)
                    del self._flights[key]
        except BaseException as error:
            self._drop(key, flight)
            flight.set_exception(error)
            raise
        flight.set_result(data)
        return data

    def wait(self, key: str, flight: Flight) -> bytes | None:
        try:
            return flight.result(self._wait_timeout)
        except TimeoutError:
            if flight.done():
                raise
            self._drop(key, flight)
            return None

    def forget(self, key: str) -> None:
        with self.lock:
            self._flights.pop(key, None)

    def forget_all(self) -> None:
        with self.lock:
            self._flights.clear()

    def _drop(self, key: str, flight: Flight) -> None:
        with self.lock:
            if self._flights.get(key) is flight:
                del self._flights[key]
