import subprocess
import sys
from datetime import UTC, datetime

from framework_core import Event, handler, publish
from framework_core.outbox.cron import parse_cron
from framework_core.outbox.registry import handlers_for, reset_registry
from framework_core.propagation import context_from, current_traceparent


def test_imports_without_the_backend_app() -> None:
    probe = "import sys, framework_core, framework_core.outbox.worker; sys.exit('app' in sys.modules)"
    subprocess.run([sys.executable, "-c", probe], check=True)


def test_public_api_is_exported() -> None:
    assert callable(publish)
    assert Event.__name__ == "Event"
    assert callable(handler)


def test_cron_matches_in_utc() -> None:
    cron = parse_cron("0 3 * * *")
    assert cron.matches(datetime(2027, 1, 1, 3, 0, tzinfo=UTC))
    assert not cron.matches(datetime(2027, 1, 1, 3, 1, tzinfo=UTC))


def test_handler_registers_by_event_name() -> None:
    reset_registry()

    @handler("standalone.created")
    def on_created(_session: object, _event: object) -> None:
        return None

    assert [h.fn for h in handlers_for("standalone.created")] == [on_created]
    reset_registry()


def test_traceparent_round_trip() -> None:
    assert context_from(None) is not None
    assert current_traceparent() is None or len(current_traceparent() or "") == 55
