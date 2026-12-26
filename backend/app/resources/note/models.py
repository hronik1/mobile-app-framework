import uuid
from datetime import datetime
from importlib import import_module
from typing import TYPE_CHECKING

from sqlalchemy import Text
from sqlmodel import Field, Relationship, SQLModel

from app.resources.user.models import User, get_datetime_utc

if TYPE_CHECKING:
    from app.resources.notebook.models import Notebook
    from app.resources.tag.models import Tag


class NoteTag(SQLModel, table=True):
    __tablename__ = "note_tag"
    note_id: uuid.UUID = Field(
        foreign_key="note.id", ondelete="CASCADE", primary_key=True
    )
    tag_id: uuid.UUID = Field(
        foreign_key="tag.id", ondelete="CASCADE", primary_key=True, index=True
    )


class Note(SQLModel, table=True):
    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    title: str = Field(max_length=255, sa_type=Text, min_length=1)
    body: str = Field(default="", sa_type=Text)
    created_at: datetime | None = Field(default_factory=get_datetime_utc)
    owner_id: uuid.UUID = Field(
        foreign_key="user.id", nullable=False, ondelete="CASCADE", index=True
    )
    notebook_id: uuid.UUID = Field(
        foreign_key="notebook.id", ondelete="CASCADE", index=True
    )
    owner: User | None = Relationship(back_populates="notes")
    notebook: Notebook = Relationship(
        back_populates="notes", sa_relationship_kwargs={"lazy": "raise"}
    )
    tags: list[Tag] = Relationship(
        back_populates="notes",
        link_model=NoteTag,
        sa_relationship_kwargs={"lazy": "raise"},
    )

    @property
    def tag_ids(self) -> list[uuid.UUID]:
        return [item.id for item in self.tags]


import_module("app.resources.notebook.models")
import_module("app.resources.tag.models")
