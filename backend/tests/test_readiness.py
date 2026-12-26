import signal
import subprocess
import sys
from collections.abc import Generator
from pathlib import Path
from types import FrameType

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, create_engine

from app import main
from app.lifecycle import drain_on_sigterm, readiness
from app.main import app
from app.min_version import APP_VERSION_HEADER

OLD_APP = {APP_VERSION_HEADER: "0.0.1"}


@pytest.fixture(autouse=True)
def fresh_readiness() -> Generator[None]:
    readiness.reset_draining()
    yield
    readiness.reset_draining()


def unreachable_engine() -> Engine:
    return create_engine(
        "postgresql+psycopg://nobody@127.0.0.1:1/none",
        connect_args={"connect_timeout": 1},
    )


def test_healthz_is_ok_without_the_database(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(main, "engine", unreachable_engine())
    response = client.get("/healthz")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


def test_readyz_is_ok_when_the_database_answers(client: TestClient) -> None:
    response = client.get("/readyz")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


def test_readyz_is_unavailable_when_the_database_fails(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(main, "engine", unreachable_engine())
    response = client.get("/readyz")
    assert response.status_code == 503
    assert response.json() == {"status": "unavailable"}


def test_readyz_is_unavailable_on_a_connection_os_error(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    broken = create_engine("postgresql+psycopg://nobody@127.0.0.1:1/none")

    def refuse() -> None:
        raise OSError("connection refused")

    monkeypatch.setattr(broken, "connect", refuse)
    monkeypatch.setattr(main, "engine", broken)
    response = client.get("/readyz")
    assert response.status_code == 503
    assert response.json() == {"status": "unavailable"}


def test_readyz_reports_draining_before_checking_the_database(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(main, "engine", unreachable_engine())
    readiness.mark_draining()
    response = client.get("/readyz")
    assert response.status_code == 503
    assert response.json() == {"status": "draining"}


@pytest.mark.parametrize("path", ["/healthz", "/readyz"])
def test_probes_skip_the_min_version_check(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, path: str
) -> None:
    monkeypatch.setattr(
        main.settings, "MIN_SUPPORTED_APP_VERSION", "9.9.9", raising=False
    )
    assert client.get(path, headers=OLD_APP).status_code == 200
    assert client.get("/api/v1/users/me", headers=OLD_APP).status_code == 426


def test_probes_stay_out_of_the_openapi_schema(client: TestClient) -> None:
    paths = client.get("/api/v1/openapi.json").json()["paths"]
    assert "/healthz" not in paths
    assert "/readyz" not in paths


def test_sigterm_marks_draining_and_chains_to_the_server_handler() -> None:
    seen: list[int] = []
    original = signal.getsignal(signal.SIGTERM)

    def server_handler(signum: int, _frame: FrameType | None) -> None:
        seen.append(signum)

    signal.signal(signal.SIGTERM, server_handler)
    try:
        restore = drain_on_sigterm(readiness)
        handler = signal.getsignal(signal.SIGTERM)
        assert callable(handler)
        handler(signal.SIGTERM, None)
        assert readiness.is_draining()
        assert seen == [signal.SIGTERM]
        restore()
        assert signal.getsignal(signal.SIGTERM) is server_handler
    finally:
        signal.signal(signal.SIGTERM, original)


SIG_DFL_CHILD = """
import os
import signal
import sys
from pathlib import Path

from app.lifecycle import Readiness, drain_on_sigterm

marker = Path(sys.argv[1])
state = Readiness()
mark = state.mark_draining

def record() -> None:
    mark()
    marker.write_text("draining" if state.is_draining() else "not-draining")

state.mark_draining = record
signal.signal(signal.SIGTERM, signal.SIG_DFL)
drain_on_sigterm(state)
os.kill(os.getpid(), signal.SIGTERM)
print("survived")
"""


def test_sigterm_with_the_default_disposition_drains_then_exits(tmp_path: Path) -> None:
    marker = tmp_path / "draining"
    result = subprocess.run(
        [sys.executable, "-c", SIG_DFL_CHILD, str(marker)],
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert result.returncode == -signal.SIGTERM
    assert "survived" not in result.stdout
    assert marker.read_text() == "draining"


def test_lifespan_shutdown_marks_draining_and_startup_resets_it() -> None:
    readiness.mark_draining()
    with TestClient(app):
        assert not readiness.is_draining()
    assert readiness.is_draining()
