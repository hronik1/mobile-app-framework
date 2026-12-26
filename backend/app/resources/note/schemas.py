import uuid
from datetime import datetime

from sqlmodel import Field, SQLModel

from app.resources.notebook.schemas import NotebookPublic
from app.resources.tag.schemas import TagPublic


class NoteBase(SQLModel):
    title: str = Field(max_length=255, min_length=1)
    body: str = Field(default="")


class NoteCreate(NoteBase):
    notebook_id: uuid.UUID
    tag_ids: list[uuid.UUID] = []


class NoteUpdate(SQLModel):
    title: str | None = Field(default=None, max_length=255, min_length=1)
    body: str | None = Field(default="")
    notebook_id: uuid.UUID | None = None
    tag_ids: list[uuid.UUID] | None = None


class NotePublic(NoteBase):
    id: uuid.UUID
    owner_id: uuid.UUID
    created_at: datetime | None = None
    notebook_id: uuid.UUID
    tag_ids: list[uuid.UUID] = []


class NoteDetail(NotePublic):
    notebook: NotebookPublic
    tags: list[TagPublic]


class NoteTagIds(SQLModel):
    tag_ids: list[uuid.UUID]


class NotesPublic(SQLModel):
    data: list[NotePublic]
    count: int
