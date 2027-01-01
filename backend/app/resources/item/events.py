import logging

from framework_core.outbox import Event, event_type, handler
from sqlmodel import Session

logger = logging.getLogger(__name__)

ITEM_CREATED = event_type("item.created")


@handler(ITEM_CREATED.name)
def log_item_created(event: Event, _session: Session) -> None:
    logger.info("item %s created", event.payload["item_id"])
