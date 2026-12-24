import uuid
from typing import Any, ClassVar, cast

from fastapi import HTTPException
from sqlalchemy import UnaryExpression
from sqlmodel import Session, SQLModel, col, func, select

from app.resources.user.models import User


class OwnedRepository[ModelT: SQLModel, CreateT: SQLModel, UpdateT: SQLModel]:
    """Standard operations on rows owned by a user through `owner_id`.

    `ModelT` must be a table with `id`, `owner_id`, and `created_at` columns.
    Reads for a user return only that user's rows, unless the user is a
    superuser. Writes flush but do not commit: the resource service commits.
    See docs/rfcs/0001/a-backend-and-data.md#backend-code-layout.
    """

    model: ClassVar[Any]
    not_found_detail: ClassVar[str]
    newest_first: ClassVar[UnaryExpression[Any]]

    def __init__(self, session: Session) -> None:
        self.session = session

    def get_owned(self, id: uuid.UUID, user: User) -> ModelT:
        """Return the row, or raise 404 if it is missing, then 403 if not owned."""
        row = cast(ModelT | None, self.session.get(self.model, id))
        if row is None:
            raise HTTPException(status_code=404, detail=self.not_found_detail)
        owner_id: uuid.UUID = cast(Any, row).owner_id
        if not user.is_superuser and owner_id != user.id:
            raise HTTPException(status_code=403, detail="Not enough permissions")
        return row

    def list_owned(
        self, user: User, *, skip: int = 0, limit: int = 100
    ) -> tuple[list[ModelT], int]:
        """Return one page of the rows the user may see, and the total count."""
        statement = select(self.model)
        count_statement = select(func.count()).select_from(self.model)
        if not user.is_superuser:
            owned_by_user = col(self.model.owner_id) == user.id
            statement = statement.where(owned_by_user)
            count_statement = count_statement.where(owned_by_user)
        count = self.session.exec(count_statement).one()
        page = statement.order_by(self.newest_first).offset(skip).limit(limit)
        return list(self.session.exec(page).all()), count

    def create(self, data: CreateT, *, owner_id: uuid.UUID) -> ModelT:
        row = cast(
            ModelT, self.model.model_validate(data, update={"owner_id": owner_id})
        )
        self.session.add(row)
        self.session.flush()
        return row

    def update(self, row: ModelT, data: UpdateT) -> ModelT:
        row.sqlmodel_update(data.model_dump(exclude_unset=True))
        self.session.add(row)
        self.session.flush()
        return row

    def delete(self, row: ModelT) -> None:
        self.session.delete(row)
        self.session.flush()
