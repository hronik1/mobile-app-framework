"""Buffered spans reach the collector when the server is stopped."""

import os
import signal
import socket
import subprocess
import sys
import threading
import urllib.request
from collections.abc import Generator
from contextlib import suppress
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from tests.outbox.support import wait_until

BACKEND_DIR = Path(__file__).resolve().parents[2]


@pytest.fixture
def collector() -> Generator[tuple[str, list[str]]]:
    """A fake OTLP endpoint that records the paths posted to it."""
    paths: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            self.rfile.read(int(self.headers["Content-Length"]))
            paths.append(self.path)
            self.send_response(200)
            self.end_headers()

        def log_message(self, format: str, *args: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_port}", paths
    server.shutdown()
    server.server_close()


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port: int = sock.getsockname()[1]
        return port


def test_sigterm_flushes_buffered_spans(collector: tuple[str, list[str]]) -> None:
    endpoint, paths = collector
    port = free_port()
    server = subprocess.Popen(
        [sys.executable, "-m", "fastapi", "run", "--port", str(port)],
        cwd=BACKEND_DIR,
        env={
            **os.environ,
            "OTEL_EXPORTER_OTLP_ENDPOINT": endpoint,
            # Longer than the test, so that only shutdown can export.
            "OTEL_BSP_SCHEDULE_DELAY": "600000",
        },
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    url = f"http://127.0.0.1:{port}/api/v1/openapi.json"

    def answered() -> bool:
        with suppress(OSError), urllib.request.urlopen(url, timeout=1):
            return True
        return False

    try:
        assert wait_until(answered, timeout=60)
        assert "/v1/traces" not in paths
        server.send_signal(signal.SIGTERM)
        server.wait(timeout=30)
    finally:
        server.kill()

    assert "/v1/traces" in paths
