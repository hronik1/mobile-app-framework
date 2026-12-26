import uuid
from typing import Any

from fastapi import APIRouter

from app.api.deps import CurrentUser, SessionDep
from app.resources.tag.schemas import (
    TagCreate,
    TagPublic,
    TagsPublic,
    TagUpdate,
)
from app.resources.tag.service import TagService
from app.schemas import Message

router = APIRouter(prefix="/tags", tags=["tags"])


@router.get("/", response_model=TagsPublic)
def read_tags(
    session: SessionDep, current_user: CurrentUser, skip: int = 0, limit: int = 100
) -> Any:
    rows, count = TagService(session).list_tags(current_user, skip=skip, limit=limit)
    return TagsPublic(data=[TagPublic.model_validate(row) for row in rows], count=count)


@router.get("/{id}", response_model=TagPublic)
def read_tag(session: SessionDep, current_user: CurrentUser, id: uuid.UUID) -> Any:
    return TagService(session).get(id, current_user)


@router.post("/", response_model=TagPublic)
def create_tag(
    *, session: SessionDep, current_user: CurrentUser, tag_in: TagCreate
) -> Any:
    row = TagService(session).create(tag_in, current_user)
    return row


@router.put("/{id}", response_model=TagPublic)
def update_tag(
    *, session: SessionDep, current_user: CurrentUser, id: uuid.UUID, tag_in: TagUpdate
) -> Any:
    row = TagService(session).update(id, tag_in, current_user)
    return row


@router.delete("/{id}")
def delete_tag(
    session: SessionDep, current_user: CurrentUser, id: uuid.UUID
) -> Message:
    TagService(session).delete(id, current_user)
    return Message(message="Tag deleted successfully")
