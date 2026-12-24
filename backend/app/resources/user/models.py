import uuid
from datetime import UTC, datetime
from importlib import import_module
from typing import TYPE_CHECKING

from sqlmodel import Field, Relationship

from app.resources.user.schemas import UserBase

if TYPE_CHECKING:
    from app.resources.item.models import Item


def get_datetime_utc() -> datetime:
    return datetime.now(UTC)


# Database model, database table inferred from class name
class User(UserBase, table=True):
    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    hashed_password: str
    created_at: datetime | None = Field(default_factory=get_datetime_utc)
    items: list[Item] = Relationship(back_populates="owner", cascade_delete=True)


# Import Item after User is defined, so the relationship resolves.
import_module("app.resources.item.models")
