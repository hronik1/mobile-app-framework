from collections.abc import Sequence

from opentelemetry import metrics
from opentelemetry.instrumentation.utils import suppress_instrumentation
from opentelemetry.metrics import CallbackOptions, Observation
from sqlalchemy import Engine, func
from sqlmodel import Session, col, select

from app.outbox.models import OutboxDeadLetter, OutboxEvent


def register_outbox_gauges(engine: Engine, queues: Sequence[str]) -> None:
    """Outbox lag per queue and the dead-letter count. Call once per process.

    Both are read from the database, so every worker replica reports the same
    values. Aggregate them with max, not sum.
    """

    def lag(_options: CallbackOptions) -> list[Observation]:
        # Time since the oldest pending row became due. Delayed jobs do not count.
        age = func.extract("epoch", func.now() - func.min(OutboxEvent.available_at))
        statement = (
            select(col(OutboxEvent.queue), age)
            .where(
                col(OutboxEvent.status) == "pending",
                col(OutboxEvent.available_at) <= func.now(),
                col(OutboxEvent.queue).in_(queues),
            )
            .group_by(col(OutboxEvent.queue))
        )
        with suppress_instrumentation(), Session(engine) as session:
            ages = dict(session.exec(statement).all())
        return [
            Observation(float(ages.get(queue, 0)), {"queue": queue}) for queue in queues
        ]

    def dead_letters(_options: CallbackOptions) -> list[Observation]:
        statement = select(func.count()).select_from(OutboxDeadLetter)
        with suppress_instrumentation(), Session(engine) as session:
            return [Observation(session.exec(statement).one())]

    meter = metrics.get_meter(__name__)
    meter.create_observable_gauge(
        "outbox.lag",
        callbacks=[lag],
        unit="s",
        description="Age of the oldest due pending outbox row",
    )
    meter.create_observable_gauge(
        "outbox.dead_letters",
        callbacks=[dead_letters],
        unit="{event}",
        description="Rows in outbox_dead_letter",
    )
