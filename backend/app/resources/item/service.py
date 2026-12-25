import uuid

from sqlmodel import Session

from app.outbox import Event, publish
from app.resources.item.events import ITEM_CREATED
from app.resources.item.models import Item
from app.resources.item.repo import ItemRepository
from app.resources.item.schemas import ItemCreate, ItemUpdate
from app.resources.user.models import User


class ItemService:
    """Item use cases. The only place that commits item writes."""

    def __init__(self, session: Session) -> None:
        self.session = session
        self.repo = ItemRepository(session)

    def list_items(
        self, user: User, *, skip: int = 0, limit: int = 100
    ) -> tuple[list[Item], int]:
        return self.repo.list_owned(user, skip=skip, limit=limit)

    def get(self, id: uuid.UUID, user: User) -> Item:
        return self.repo.get_owned(id, user)

    def create(self, data: ItemCreate, owner: User) -> Item:
        item = self.repo.create(data, owner_id=owner.id)
        publish(self.session, Event(ITEM_CREATED.name, {"item_id": str(item.id)}))
        self.session.commit()
        self.session.refresh(item)
        return item

    def update(self, id: uuid.UUID, data: ItemUpdate, user: User) -> Item:
        item = self.repo.get_owned(id, user)
        item = self.repo.update(item, data)
        self.session.commit()
        self.session.refresh(item)
        return item

    def delete(self, id: uuid.UUID, user: User) -> None:
        item = self.repo.get_owned(id, user)
        self.repo.delete(item)
        self.session.commit()
