import uuid
from datetime import datetime

from sqlmodel import Field, SQLModel


class TagBase(SQLModel):
    name: str = Field(max_length=255, min_length=1)


class TagCreate(TagBase):
    pass


class TagUpdate(SQLModel):
    name: str | None = Field(default=None, max_length=255, min_length=1)


class TagPublic(TagBase):
    id: uuid.UUID
    owner_id: uuid.UUID
    created_at: datetime | None = None


class TagsPublic(SQLModel):
    data: list[TagPublic]
    count: int
