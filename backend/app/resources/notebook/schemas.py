import uuid
from datetime import datetime

from sqlmodel import Field, SQLModel


class NotebookBase(SQLModel):
    title: str = Field(max_length=255, min_length=1)


class NotebookCreate(NotebookBase):
    pass


class NotebookUpdate(SQLModel):
    title: str | None = Field(default=None, max_length=255, min_length=1)


class NotebookPublic(NotebookBase):
    id: uuid.UUID
    owner_id: uuid.UUID
    created_at: datetime | None = None


class NotebooksPublic(SQLModel):
    data: list[NotebookPublic]
    count: int
