import signal
from collections.abc import Callable
from types import FrameType


class Readiness:
    def __init__(self) -> None:
        self._draining = False

    def mark_draining(self) -> None:
        self._draining = True

    def reset_draining(self) -> None:
        self._draining = False

    def is_draining(self) -> bool:
        return self._draining


readiness = Readiness()


def drain_on_sigterm(state: Readiness) -> Callable[[], None]:
    previous = signal.getsignal(signal.SIGTERM)

    def handle(signum: int, frame: FrameType | None) -> None:
        state.mark_draining()
        if callable(previous):
            previous(signum, frame)
        elif previous == signal.SIG_DFL:
            signal.signal(signum, signal.SIG_DFL)
            signal.raise_signal(signum)

    signal.signal(signal.SIGTERM, handle)

    def restore() -> None:
        if signal.getsignal(signal.SIGTERM) is handle and previous is not None:
            signal.signal(signal.SIGTERM, previous)

    return restore
