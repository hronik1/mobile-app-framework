"""Item events. The worker imports this module to register the handlers."""

import logging

from sqlmodel import Session

from app.outbox import Event, event_type, handler

logger = logging.getLogger(__name__)

ITEM_CREATED = event_type("item.created")


@handler(ITEM_CREATED.name)
def log_item_created(event: Event, _session: Session) -> None:
    """The example consumer. Replace it with the side effect a new item needs."""
    logger.info("item %s created", event.payload["item_id"])
