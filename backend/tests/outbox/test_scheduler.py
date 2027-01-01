import os
import signal
import subprocess
import sys
import threading
from collections.abc import Generator
from contextlib import closing
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from framework_core.outbox import Event, event_type, handler, schedule
from framework_core.outbox.models import OutboxEvent
from framework_core.outbox.scheduler import Scheduler
from sqlalchemy import Engine, text
from sqlmodel import Session, select

from tests.outbox.support import RunningWorker, count, dead_letters, wait_until

pytestmark = pytest.mark.commits

BACKEND_DIR = Path(__file__).resolve().parents[2]


class FakeClock:
    def __init__(self) -> None:
        self.time = datetime(2027, 1, 1, 12, 0, tzinfo=UTC)

    def __call__(self) -> datetime:
        return self.time

    def advance(self, **delta: float) -> None:
        self.time += timedelta(**delta)


@pytest.fixture
def clock() -> FakeClock:
    return FakeClock()


def keys(engine: Engine) -> list[str]:
    with Session(engine) as session:
        return sorted(k for k in session.exec(select(OutboxEvent.dedupe_key)) if k)


def statuses(engine: Engine) -> list[str]:
    with Session(engine) as session:
        return list(session.exec(select(OutboxEvent.status)))


def every_five_minutes(job: str = "report.build") -> None:
    @schedule("*/5 * * * *")
    @handler(job)
    def run(_event: Event, _session: Session) -> None:
        pass


@pytest.fixture
def scheduler(worker_engine: Engine, clock: FakeClock) -> Generator[Scheduler]:
    with closing(Scheduler(worker_engine, now=clock)) as instance:
        yield instance


def test_each_scheduled_time_is_published_once(
    worker_engine: Engine, scheduler: Scheduler, clock: FakeClock
) -> None:
    every_five_minutes()

    for seconds in (0, 30, 269):
        clock.advance(seconds=seconds)
        scheduler.tick()
    assert keys(worker_engine) == ["report.build:2027-01-01T12:00Z"]

    clock.advance(seconds=1)
    scheduler.tick()
    assert keys(worker_engine) == [
        "report.build:2027-01-01T12:00Z",
        "report.build:2027-01-01T12:05Z",
    ]


def test_only_the_latest_missed_run_is_published(
    worker_engine: Engine, scheduler: Scheduler, clock: FakeClock
) -> None:
    every_five_minutes()
    scheduler.tick()

    clock.advance(hours=3, minutes=7)
    scheduler.tick()

    assert keys(worker_engine) == [
        "report.build:2027-01-01T12:00Z",
        "report.build:2027-01-01T15:05Z",
    ]


def test_a_run_too_old_to_deduplicate_is_skipped(
    worker_engine: Engine, scheduler: Scheduler
) -> None:
    @schedule("0 0 20 12 *")
    @handler("yearly.job")
    def run(_event: Event, _session: Session) -> None:
        pass

    scheduler.tick()
    assert keys(worker_engine) == []


def test_only_the_lock_holder_publishes_and_another_takes_over(
    worker_engine: Engine, scheduler: Scheduler, clock: FakeClock
) -> None:
    every_five_minutes()
    assert scheduler.tick()

    with closing(Scheduler(worker_engine, now=clock)) as standby:
        clock.advance(minutes=5)
        assert not standby.tick()
        assert count(worker_engine, OutboxEvent) == 1

        scheduler.close()

        assert wait_until(standby.tick)
        assert count(worker_engine, OutboxEvent) == 2


def test_the_next_lock_holder_does_not_repeat_a_run(
    worker_engine: Engine, clock: FakeClock
) -> None:
    every_five_minutes()
    for _ in range(2):
        with closing(Scheduler(worker_engine, now=clock)) as instance:
            assert wait_until(instance.tick)
    assert keys(worker_engine) == ["report.build:2027-01-01T12:00Z"]


def test_a_dead_lettered_run_is_not_published_again(
    worker_engine: Engine, clock: FakeClock
) -> None:
    event_type("broken.job", max_attempts=1)

    @schedule("0 12 * * *")
    @handler("broken.job")
    def fail(_event: Event, _session: Session) -> None:
        raise RuntimeError("boom")

    with closing(Scheduler(worker_engine, now=clock)) as first:
        first.tick()
    with RunningWorker(worker_engine):
        assert wait_until(lambda: len(dead_letters(worker_engine)) == 1)

    with closing(Scheduler(worker_engine, now=clock)) as second:
        assert wait_until(second.tick)
    assert count(worker_engine, OutboxEvent) == 0


def test_a_scheduled_job_runs_on_the_worker(
    worker_engine: Engine, scheduler: Scheduler
) -> None:
    seen: list[dict[str, object]] = []

    @schedule("0 3 * * *")
    @handler("sessions.purge")
    def purge(event: Event, _session: Session) -> None:
        seen.append(event.payload)

    with RunningWorker(worker_engine):
        scheduler.tick()
        assert wait_until(lambda: statuses(worker_engine) == ["done"])
    assert seen == [{"scheduled_for": "2027-01-01T03:00:00+00:00"}]


def test_run_recovers_after_the_lock_connection_dies(
    worker_engine: Engine, clock: FakeClock
) -> None:
    every_five_minutes()
    stop = threading.Event()
    instance = Scheduler(worker_engine, now=clock, interval=0.05)
    thread = threading.Thread(target=instance.run, args=(stop,), daemon=True)
    thread.start()
    try:
        assert wait_until(lambda: count(worker_engine, OutboxEvent) == 1)
        with worker_engine.connect() as connection:
            killed = connection.execute(
                text(
                    "SELECT pg_terminate_backend(pid) FROM pg_locks "
                    "WHERE locktype = 'advisory' AND database = "
                    "(SELECT oid FROM pg_database WHERE datname = current_database())"
                )
            ).all()
        assert len(killed) == 1
        clock.advance(minutes=5)
        assert wait_until(lambda: count(worker_engine, OutboxEvent) == 2)
    finally:
        stop.set()
        thread.join(10)
    assert not thread.is_alive()


def test_worker_entrypoint_runs_scheduled_jobs(worker_engine: Engine) -> None:
    proc = subprocess.Popen(
        [
            sys.executable,
            "-c",
            "import app.worker as w; "
            "w.HANDLER_MODULES = ('tests.outbox.scheduled_job',); w.main()",
        ],
        cwd=BACKEND_DIR,
        env={
            **os.environ,
            "WORKER_POLL_INTERVAL": "0.1",
            "DATABASE_URL": worker_engine.url.render_as_string(hide_password=False),
        },
    )
    try:
        assert wait_until(lambda: "done" in statuses(worker_engine), timeout=30)
        proc.send_signal(signal.SIGTERM)
        assert proc.wait(timeout=20) == 0
    finally:
        if proc.poll() is None:
            proc.kill()
    assert keys(worker_engine)[0].startswith("test.every_minute:")


def test_schedule_needs_a_handler_below_it() -> None:
    def orphan(_event: Event, _session: Session) -> None:
        pass

    with pytest.raises(ValueError, match="needs exactly one @handler"):
        schedule("* * * * *")(orphan)
    with pytest.raises(ValueError, match="cron"):
        schedule("nightly")
