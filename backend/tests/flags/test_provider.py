import socket
from collections.abc import Generator

import pytest

from app.core.config import settings
from app.flags import WELCOME_BANNER, evaluate, init_flags, provider, shutdown_flags
from tests.utils.flags import SetFlags


@pytest.fixture
def closed_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port: int = sock.getsockname()[1]
    return port


@pytest.fixture
def unreachable_flagd(
    monkeypatch: pytest.MonkeyPatch, closed_port: int
) -> Generator[None]:
    monkeypatch.setattr(settings, "FLAGS_PROVIDER", "flagd")
    monkeypatch.setattr(settings, "FLAGD_HOST", "127.0.0.1")
    monkeypatch.setattr(settings, "FLAGD_PORT", closed_port)
    monkeypatch.setattr(provider, "SYNC_DEADLINE_MS", 100)
    yield
    shutdown_flags()


@pytest.mark.usefixtures("unreachable_flagd")
def test_an_unreachable_flagd_leaves_defaults_and_does_not_stop_startup() -> None:
    init_flags()
    assert evaluate(WELCOME_BANNER) == WELCOME_BANNER.default


def test_the_none_provider_leaves_a_test_provider_alone(flags: SetFlags) -> None:
    flags({WELCOME_BANNER.key: "Hi"})
    init_flags()
    shutdown_flags()
    assert evaluate(WELCOME_BANNER) == "Hi"
