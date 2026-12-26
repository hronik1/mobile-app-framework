import uuid
from typing import Any

from fastapi import APIRouter

from app.api.deps import CurrentUser, SessionDep
from app.resources.note.schemas import (
    NoteCreate,
    NoteDetail,
    NotePublic,
    NotesPublic,
    NoteTagIds,
    NoteUpdate,
)
from app.resources.note.service import NoteService
from app.resources.note.service import to_public as note_to_public
from app.schemas import Message

router = APIRouter(prefix="/notes", tags=["notes"])


@router.get("/", response_model=NotesPublic)
def read_notes(
    session: SessionDep, current_user: CurrentUser, skip: int = 0, limit: int = 100
) -> Any:
    rows, count = NoteService(session).list_notes(current_user, skip=skip, limit=limit)
    return NotesPublic(data=[note_to_public(row) for row in rows], count=count)


@router.get("/{id}", response_model=NoteDetail)
def read_note(session: SessionDep, current_user: CurrentUser, id: uuid.UUID) -> Any:
    return NoteService(session).get(id, current_user)


@router.post("/", response_model=NotePublic)
def create_note(
    *, session: SessionDep, current_user: CurrentUser, note_in: NoteCreate
) -> Any:
    row = NoteService(session).create(note_in, current_user)
    return note_to_public(row)


@router.put("/{id}", response_model=NotePublic)
def update_note(
    *,
    session: SessionDep,
    current_user: CurrentUser,
    id: uuid.UUID,
    note_in: NoteUpdate,
) -> Any:
    row = NoteService(session).update(id, note_in, current_user)
    return note_to_public(row)


@router.put("/{id}/tags", response_model=NotePublic)
def replace_note_tags(
    *, session: SessionDep, current_user: CurrentUser, id: uuid.UUID, body: NoteTagIds
) -> Any:
    row = NoteService(session).replace_tags(id, body.tag_ids, current_user)
    return note_to_public(row)


@router.delete("/{id}")
def delete_note(
    session: SessionDep, current_user: CurrentUser, id: uuid.UUID
) -> Message:
    NoteService(session).delete(id, current_user)
    return Message(message="Note deleted successfully")
