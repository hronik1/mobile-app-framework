from sqlmodel import col

from app.db.owned_repository import OwnedRepository
from app.resources.item.models import Item
from app.resources.item.schemas import ItemCreate, ItemUpdate


class ItemRepository(OwnedRepository[Item, ItemCreate, ItemUpdate]):
    model = Item
    not_found_detail = "Item not found"
    newest_first = col(Item.created_at).desc()
