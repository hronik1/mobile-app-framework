import uuid
from datetime import UTC, datetime
from importlib import import_module
from typing import TYPE_CHECKING

from sqlmodel import Field, Relationship

from app.resources.user.schemas import UserBase

if TYPE_CHECKING:
    from app.resources.item.models import Item
    from app.resources.note.models import Note
    from app.resources.notebook.models import Notebook
    from app.resources.tag.models import Tag


def get_datetime_utc() -> datetime:
    return datetime.now(UTC)


class User(UserBase, table=True):
    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    hashed_password: str
    created_at: datetime | None = Field(default_factory=get_datetime_utc)
    items: list[Item] = Relationship(back_populates="owner", cascade_delete=True)
    notebooks: list[Notebook] = Relationship(
        back_populates="owner", cascade_delete=True, passive_deletes=True
    )
    tags: list[Tag] = Relationship(
        back_populates="owner", cascade_delete=True, passive_deletes=True
    )
    notes: list[Note] = Relationship(
        back_populates="owner", cascade_delete=True, passive_deletes=True
    )


import_module("app.resources.item.models")
import_module("app.resources.notebook.models")
import_module("app.resources.tag.models")
import_module("app.resources.note.models")
