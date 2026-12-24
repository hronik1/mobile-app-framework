"""Compatibility imports for code not yet moved to `app.resources`."""

import uuid

from sqlmodel import Session

from app.resources.item.models import Item
from app.resources.item.repo import ItemRepository
from app.resources.item.schemas import ItemCreate
from app.resources.user.repo import authenticate as authenticate
from app.resources.user.repo import create_user as create_user
from app.resources.user.repo import get_user_by_email as get_user_by_email
from app.resources.user.repo import update_user as update_user


def create_item(*, session: Session, item_in: ItemCreate, owner_id: uuid.UUID) -> Item:
    item = ItemRepository(session).create(item_in, owner_id=owner_id)
    session.commit()
    session.refresh(item)
    return item
