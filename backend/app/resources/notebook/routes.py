import uuid
from typing import Any

from fastapi import APIRouter

from app.api.deps import CurrentUser, SessionDep
from app.resources.note.schemas import NotesPublic
from app.resources.note.service import NoteService
from app.resources.note.service import to_public as note_to_public
from app.resources.notebook.schemas import (
    NotebookCreate,
    NotebookPublic,
    NotebooksPublic,
    NotebookUpdate,
)
from app.resources.notebook.service import NotebookService
from app.schemas import Message

router = APIRouter(prefix="/notebooks", tags=["notebooks"])


@router.get("/", response_model=NotebooksPublic)
def read_notebooks(
    session: SessionDep, current_user: CurrentUser, skip: int = 0, limit: int = 100
) -> Any:
    rows, count = NotebookService(session).list_notebooks(
        current_user, skip=skip, limit=limit
    )
    return NotebooksPublic(
        data=[NotebookPublic.model_validate(row) for row in rows], count=count
    )


@router.get("/{id}", response_model=NotebookPublic)
def read_notebook(session: SessionDep, current_user: CurrentUser, id: uuid.UUID) -> Any:
    return NotebookService(session).get(id, current_user)


@router.post("/", response_model=NotebookPublic)
def create_notebook(
    *, session: SessionDep, current_user: CurrentUser, notebook_in: NotebookCreate
) -> Any:
    row = NotebookService(session).create(notebook_in, current_user)
    return row


@router.put("/{id}", response_model=NotebookPublic)
def update_notebook(
    *,
    session: SessionDep,
    current_user: CurrentUser,
    id: uuid.UUID,
    notebook_in: NotebookUpdate,
) -> Any:
    row = NotebookService(session).update(id, notebook_in, current_user)
    return row


@router.delete("/{id}")
def delete_notebook(
    session: SessionDep, current_user: CurrentUser, id: uuid.UUID
) -> Message:
    NotebookService(session).delete(id, current_user)
    return Message(message="Notebook deleted successfully")


@router.get("/{id}/notes", response_model=NotesPublic)
def read_notebook_notes(
    session: SessionDep,
    current_user: CurrentUser,
    id: uuid.UUID,
    skip: int = 0,
    limit: int = 100,
) -> Any:
    rows, count = NoteService(session).list_for_notebook(
        id, current_user, skip=skip, limit=limit
    )
    return NotesPublic(data=[note_to_public(row) for row in rows], count=count)
