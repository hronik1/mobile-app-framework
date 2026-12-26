import uuid

from sqlmodel import Session

from app.resources.tag.models import Tag
from app.resources.tag.repo import TagRepository
from app.resources.tag.schemas import TagCreate, TagUpdate
from app.resources.user.models import User


class TagService:
    def __init__(self, session: Session) -> None:
        self.session = session
        self.repo = TagRepository(session)

    def list_tags(
        self, user: User, *, skip: int = 0, limit: int = 100
    ) -> tuple[list[Tag], int]:
        return self.repo.list_owned(user, skip=skip, limit=limit)

    def get(self, id: uuid.UUID, user: User) -> Tag:
        row = self.repo.get_owned(id, user)
        return row

    def create(self, data: TagCreate, owner: User) -> Tag:
        row = self.repo.create(data, owner_id=owner.id)
        self.session.commit()
        self.session.refresh(row)
        return row

    def update(self, id: uuid.UUID, data: TagUpdate, user: User) -> Tag:
        row = self.repo.get_owned(id, user)
        row = self.repo.update(row, data)
        self.session.commit()
        self.session.refresh(row)
        return row

    def delete(self, id: uuid.UUID, user: User) -> None:
        row = self.repo.get_owned(id, user)
        self.repo.delete(row)
        self.session.commit()
