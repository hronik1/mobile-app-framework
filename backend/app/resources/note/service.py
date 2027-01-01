import uuid
from typing import Any, cast

from fastapi import HTTPException
from framework_core.outbox import Event, publish
from sqlalchemy.orm import joinedload, selectinload
from sqlmodel import Session, col, func, select

from app.resources.note.events import NOTE_CREATED
from app.resources.note.models import Note, NoteTag
from app.resources.note.repo import NoteRepository
from app.resources.note.schemas import NoteCreate, NotePublic, NoteUpdate
from app.resources.notebook.repo import NotebookRepository
from app.resources.tag.repo import TagRepository
from app.resources.user.models import User


def to_public(row: Note) -> NotePublic:
    public = NotePublic.model_validate(row)
    public.tag_ids = [item.id for item in row.tags]
    return public


class NoteService:
    def __init__(self, session: Session) -> None:
        self.session = session
        self.repo = NoteRepository(session)

    def _load(self) -> tuple[Any, ...]:
        return (selectinload(cast(Any, Note.tags)),)

    def list_notes(
        self, user: User, *, skip: int = 0, limit: int = 100
    ) -> tuple[list[Note], int]:
        statement = select(Note).options(*self._load())
        count_statement = select(func.count()).select_from(Note)
        if not user.is_superuser:
            owned = col(Note.owner_id) == user.id
            statement = statement.where(owned)
            count_statement = count_statement.where(owned)
        count = self.session.exec(count_statement).one()
        page = statement.order_by(col(Note.created_at).desc()).offset(skip).limit(limit)
        return list(self.session.exec(page).all()), count

    def get(self, id: uuid.UUID, user: User) -> Note:
        row = self.repo.get_owned(id, user)
        statement = select(Note).where(col(Note.id) == row.id)
        statement = statement.options(joinedload(cast(Any, Note.notebook)))
        statement = statement.options(*self._load())
        return self.session.exec(statement).one()

    def _own_notebook(self, id: uuid.UUID | None, user: User) -> None:
        if id is None:
            return
        try:
            NotebookRepository(self.session).get_owned(id, user)
        except HTTPException as exc:
            if exc.status_code == 403:
                raise HTTPException(status_code=404, detail="Notebook not found")
            raise

    def _own_tags(self, ids: list[uuid.UUID], user: User) -> list[uuid.UUID]:
        unique = list(dict.fromkeys(ids))
        for item_id in unique:
            try:
                TagRepository(self.session).get_owned(item_id, user)
            except HTTPException as exc:
                if exc.status_code == 403:
                    raise HTTPException(status_code=404, detail="Tag not found")
                raise
        return unique

    def _set_tags(self, row: Note, ids: list[uuid.UUID]) -> None:
        link = NoteTag
        existing = self.session.exec(
            select(link).where(col(link.note_id) == row.id)
        ).all()
        for item in existing:
            self.session.delete(item)
        self.session.flush()
        for item_id in ids:
            self.session.add(link(note_id=row.id, tag_id=item_id))
        self.session.flush()
        self.session.expire(row, ["tags"])

    def create(self, data: NoteCreate, owner: User) -> Note:
        self._own_notebook(data.notebook_id, owner)
        tag_ids = self._own_tags(data.tag_ids, owner)
        stored = data.model_copy(update={"tag_ids": []})
        row = self.repo.create(stored, owner_id=owner.id)
        self._set_tags(row, tag_ids)
        publish(self.session, Event(NOTE_CREATED.name, {"note_id": str(row.id)}))
        self.session.commit()
        return self.get(row.id, owner)

    def update(self, id: uuid.UUID, data: NoteUpdate, user: User) -> Note:
        row = self.repo.get_owned(id, user)
        if "notebook_id" in data.model_fields_set:
            self._own_notebook(data.notebook_id, user)
        tag_ids = data.tag_ids
        if "tag_ids" in data.model_fields_set and tag_ids is not None:
            tag_ids = self._own_tags(tag_ids, user)
        stored = data.model_copy(update={"tag_ids": None})
        stored = NoteUpdate.model_validate(
            stored.model_dump(exclude_unset=True, exclude={"tag_ids"})
        )
        row = self.repo.update(row, stored)
        if "tag_ids" in data.model_fields_set and tag_ids is not None:
            self._set_tags(row, tag_ids)
        self.session.commit()
        return self.get(row.id, user)

    def replace_tags(self, id: uuid.UUID, ids: list[uuid.UUID], user: User) -> Note:
        row = self.repo.get_owned(id, user)
        unique = self._own_tags(ids, user)
        self._set_tags(row, unique)
        self.session.commit()
        return self.get(row.id, user)

    def delete(self, id: uuid.UUID, user: User) -> None:
        row = self.repo.get_owned(id, user)
        self.repo.delete(row)
        self.session.commit()

    def list_for_notebook(
        self, notebook_id: uuid.UUID, user: User, *, skip: int = 0, limit: int = 100
    ) -> tuple[list[Note], int]:
        try:
            NotebookRepository(self.session).get_owned(notebook_id, user)
        except HTTPException as exc:
            if exc.status_code == 403:
                raise HTTPException(status_code=404, detail="Notebook not found")
            raise
        statement = select(Note).where(col(Note.notebook_id) == notebook_id)
        statement = statement.options(*self._load())
        count_statement = (
            select(func.count())
            .select_from(Note)
            .where(col(Note.notebook_id) == notebook_id)
        )
        if not user.is_superuser:
            statement = statement.where(col(Note.owner_id) == user.id)
            count_statement = count_statement.where(col(Note.owner_id) == user.id)
        count = self.session.exec(count_statement).one()
        page = statement.order_by(col(Note.created_at).desc()).offset(skip).limit(limit)
        return list(self.session.exec(page).all()), count
