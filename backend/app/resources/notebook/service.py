import uuid

from sqlmodel import Session

from app.resources.notebook.models import Notebook
from app.resources.notebook.repo import NotebookRepository
from app.resources.notebook.schemas import (
    NotebookCreate,
    NotebookUpdate,
)
from app.resources.user.models import User


class NotebookService:
    def __init__(self, session: Session) -> None:
        self.session = session
        self.repo = NotebookRepository(session)

    def list_notebooks(
        self, user: User, *, skip: int = 0, limit: int = 100
    ) -> tuple[list[Notebook], int]:
        return self.repo.list_owned(user, skip=skip, limit=limit)

    def get(self, id: uuid.UUID, user: User) -> Notebook:
        row = self.repo.get_owned(id, user)
        return row

    def create(self, data: NotebookCreate, owner: User) -> Notebook:
        row = self.repo.create(data, owner_id=owner.id)
        self.session.commit()
        self.session.refresh(row)
        return row

    def update(self, id: uuid.UUID, data: NotebookUpdate, user: User) -> Notebook:
        row = self.repo.get_owned(id, user)
        row = self.repo.update(row, data)
        self.session.commit()
        self.session.refresh(row)
        return row

    def delete(self, id: uuid.UUID, user: User) -> None:
        row = self.repo.get_owned(id, user)
        self.repo.delete(row)
        self.session.commit()
