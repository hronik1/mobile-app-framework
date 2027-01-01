import os
import signal
import subprocess
import sys
import threading
import time
import uuid
from datetime import timedelta

import pytest
from framework_core.outbox import Event, event_type, handler
from framework_core.outbox.models import OutboxEvent
from framework_core.outbox.retention import delete_done_events
from sqlalchemy import Engine
from sqlmodel import Session

from app.resources.item.models import Item
from tests.outbox.support import (
    RunningWorker,
    count,
    item_titles,
    owner_id,
    publish_row,
    status_of,
    wait_until,
)

pytestmark = pytest.mark.commits


def add_item(session: Session, owner: uuid.UUID, title: str) -> None:
    session.add(Item(title=title, owner_id=owner))


def test_two_workers_run_each_handler_once(worker_engine: Engine) -> None:
    owner = owner_id(worker_engine)

    @handler("item.created")
    def record(event: Event, session: Session) -> None:
        add_item(session, owner, str(event.id))

    ids = [publish_row(worker_engine, "item.created") for _ in range(20)]
    with (
        RunningWorker(worker_engine, concurrency=4),
        RunningWorker(worker_engine, concurrency=4),
    ):
        assert wait_until(
            lambda: all(status_of(worker_engine, i) == "done" for i in ids)
        )

    titles = item_titles(worker_engine)
    assert sorted(titles) == sorted(str(i) for i in ids)


def test_workers_only_read_their_queues(worker_engine: Engine) -> None:
    seen: list[str] = []
    lock = threading.Lock()

    def note(event: Event, _session: Session) -> None:
        with lock:
            seen.append(event.type)

    handler("fast.job")(note)
    handler("slow.job")(note)
    event_type("slow.job", queue="slow")

    fast = publish_row(worker_engine, "fast.job")
    slow = publish_row(worker_engine, "slow.job", queue="slow")
    with RunningWorker(worker_engine, queues=("default",)):
        assert wait_until(lambda: status_of(worker_engine, fast) == "done")
        time.sleep(0.3)
        assert status_of(worker_engine, slow) == "pending"
    with RunningWorker(worker_engine, queues=("slow",)):
        assert wait_until(lambda: status_of(worker_engine, slow) == "done")
    assert seen == ["fast.job", "slow.job"]


def test_type_concurrency_caps_in_flight_events(worker_engine: Engine) -> None:
    event_type("capped", concurrency=1)
    state = {"now": 0, "max": 0}
    lock = threading.Lock()

    @handler("capped")
    def track(_event: Event, _session: Session) -> None:
        with lock:
            state["now"] += 1
            state["max"] = max(state["max"], state["now"])
        time.sleep(0.3)
        with lock:
            state["now"] -= 1

    ids = [publish_row(worker_engine, "capped") for _ in range(4)]
    with RunningWorker(worker_engine, concurrency=4):
        assert wait_until(
            lambda: all(status_of(worker_engine, i) == "done" for i in ids)
        )
    assert state["max"] == 1


def test_worker_concurrency_caps_handler_threads(worker_engine: Engine) -> None:
    state = {"now": 0, "max": 0}
    lock = threading.Lock()

    @handler("parallel")
    def track(_event: Event, _session: Session) -> None:
        with lock:
            state["now"] += 1
            state["max"] = max(state["max"], state["now"])
        time.sleep(0.3)
        with lock:
            state["now"] -= 1

    ids = [publish_row(worker_engine, "parallel") for _ in range(6)]
    with RunningWorker(worker_engine, concurrency=2):
        assert wait_until(
            lambda: all(status_of(worker_engine, i) == "done" for i in ids)
        )
    assert state["max"] == 2


def test_retention_runs_in_the_worker(worker_engine: Engine) -> None:
    with Session(worker_engine) as session:
        session.add(
            OutboxEvent(
                type="old",
                payload={},
                status="done",
                created_at=OutboxEvent(type="x", payload={}).created_at
                - timedelta(days=9),
            )
        )
        session.commit()
    with RunningWorker(worker_engine, retention_interval=0.0):
        assert wait_until(lambda: count(worker_engine, OutboxEvent) == 0)
    with Session(worker_engine) as session:
        assert delete_done_events(session) == 0


def test_worker_stops_gracefully_and_finishes_in_flight_handlers(
    worker_engine: Engine,
) -> None:
    owner = owner_id(worker_engine)
    started = threading.Event()

    @handler("slow.done")
    def slow(event: Event, session: Session) -> None:
        started.set()
        time.sleep(0.5)
        add_item(session, owner, str(event.id))

    event_id = publish_row(worker_engine, "slow.done")
    running = RunningWorker(worker_engine)
    with running:
        assert started.wait(10)
    assert not running.thread.is_alive()
    assert status_of(worker_engine, event_id) == "done"
    assert item_titles(worker_engine) == [str(event_id)]


def test_worker_entrypoint_stops_on_sigterm(worker_engine: Engine) -> None:
    proc = subprocess.Popen(
        [sys.executable, "-m", "app.worker"],
        env={
            **os.environ,
            "WORKER_POLL_INTERVAL": "0.1",
            "DATABASE_URL": worker_engine.url.render_as_string(hide_password=False),
        },
    )
    try:
        time.sleep(3)
        assert proc.poll() is None, "worker exited early"
        proc.send_signal(signal.SIGTERM)
        assert proc.wait(timeout=20) == 0
    finally:
        if proc.poll() is None:
            proc.kill()


def test_worker_stops_claiming_after_stop_and_finishes_the_current_batch(
    worker_engine: Engine,
) -> None:
    owner = owner_id(worker_engine)
    started = threading.Event()
    release = threading.Event()

    @handler("slow.drain")
    def slow(event: Event, session: Session) -> None:
        started.set()
        assert release.wait(10)
        add_item(session, owner, str(event.id))

    current = publish_row(worker_engine, "slow.drain")
    running = RunningWorker(worker_engine, concurrency=1)
    with running:
        assert started.wait(10)
        running.worker.stop()
        later = publish_row(worker_engine, "slow.drain")
        release.set()
    assert not running.thread.is_alive()
    assert status_of(worker_engine, current) == "done"
    assert item_titles(worker_engine) == [str(current)]
    assert status_of(worker_engine, later) == "pending"
