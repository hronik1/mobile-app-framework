from sqlmodel import Session

from app.outbox import Event, handler, schedule


@schedule("* * * * *")
@handler("test.every_minute")
def every_minute(_event: Event, _session: Session) -> None:
    pass
