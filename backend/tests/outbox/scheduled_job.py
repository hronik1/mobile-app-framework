from framework_core.outbox import Event, handler, schedule
from sqlmodel import Session


@schedule("* * * * *")
@handler("test.every_minute")
def every_minute(_event: Event, _session: Session) -> None:
    pass
