"""A handler's database error quotes row values. They must not reach spans."""

import pytest
from sqlalchemy import Engine
from sqlmodel import Session

from app.outbox import Event, handler
from app.outbox.delivery import deliver
from app.outbox.models import OutboxEvent
from app.outbox.store import claim
from app.resources.user.models import User
from tests.outbox.support import LEASE
from tests.utils.otel import assert_errors_without, span_exporter

EMAIL = "victim@private.example"


@pytest.mark.commits
def test_a_failing_handler_query_keeps_the_email_out_of_spans(
    traced_engine: Engine,
) -> None:
    @handler("demo.duplicate")
    def insert_twice(_event: Event, session: Session) -> None:
        session.add(User(email=EMAIL, hashed_password="x"))
        session.add(User(email=EMAIL, hashed_password="x"))
        session.flush()

    with Session(traced_engine) as session:
        session.add(OutboxEvent(type="demo.duplicate", payload={}))
        session.commit()
        (claimed,) = claim(session, ["default"], 1, LEASE, [])
        session.commit()
    spans = span_exporter()

    outcome = deliver(traced_engine, claimed)

    # The database error does quote the address, so the spans had it to leak.
    assert outcome.error and EMAIL in outcome.error
    assert_errors_without(spans, EMAIL)
