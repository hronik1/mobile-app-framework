import logging

from framework_core.outbox import Event, event_type, handler
from sqlmodel import Session

logger = logging.getLogger(__name__)

NOTE_CREATED = event_type("note.created")


@handler(NOTE_CREATED.name)
def log_note_created(event: Event, _session: Session) -> None:
    logger.info("note %s created", event.payload["note_id"])
