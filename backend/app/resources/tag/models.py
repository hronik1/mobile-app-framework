from importlib import import_module
from typing import TYPE_CHECKING

from app.resources.note.models import NoteTag

if TYPE_CHECKING:
    from app.resources.note.models import Note, NoteTag
import uuid
from datetime import datetime

from sqlalchemy import Text
from sqlmodel import Field, Relationship, SQLModel

from app.resources.user.models import User, get_datetime_utc


class Tag(SQLModel, table=True):
    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    name: str = Field(max_length=255, sa_type=Text, min_length=1)
    created_at: datetime | None = Field(default_factory=get_datetime_utc)
    owner_id: uuid.UUID = Field(
        foreign_key="user.id", nullable=False, ondelete="CASCADE", index=True
    )
    owner: User | None = Relationship(back_populates="tags")
    notes: list[Note] = Relationship(
        back_populates="tags",
        link_model=NoteTag,
        sa_relationship_kwargs={"lazy": "raise"},
    )


import_module("app.resources.note.models")
