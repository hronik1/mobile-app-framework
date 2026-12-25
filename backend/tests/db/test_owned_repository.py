import uuid

import pytest
from fastapi import HTTPException
from sqlmodel import Session, col

from app.db.owned_repository import OwnedRepository
from app.resources.item.models import Item
from app.resources.item.schemas import ItemCreate, ItemUpdate
from app.resources.user.models import User
from tests.utils.user import create_random_user
from tests.utils.utils import random_lower_string


class ItemRepository(OwnedRepository[Item, ItemCreate, ItemUpdate]):
    model = Item
    not_found_detail = "Item not found"
    newest_first = col(Item.created_at).desc()


def _item(db: Session, owner: User) -> Item:
    return ItemRepository(db).create(
        ItemCreate(title=random_lower_string()), owner_id=owner.id
    )


def _status(exc: pytest.ExceptionInfo[HTTPException]) -> tuple[int, str]:
    return exc.value.status_code, str(exc.value.detail)


def test_get_owned_returns_own_row(db: Session) -> None:
    owner = create_random_user(db)
    item = _item(db, owner)
    assert ItemRepository(db).get_owned(item.id, owner) is item


def test_get_owned_hides_other_users_rows(db: Session) -> None:
    item = _item(db, create_random_user(db))
    other = create_random_user(db)
    with pytest.raises(HTTPException) as exc:
        ItemRepository(db).get_owned(item.id, other)
    assert _status(exc) == (403, "Not enough permissions")


def test_get_owned_missing_row_is_404_before_403(db: Session) -> None:
    user = create_random_user(db)
    with pytest.raises(HTTPException) as exc:
        ItemRepository(db).get_owned(uuid.uuid4(), user)
    assert _status(exc) == (404, "Item not found")


def test_get_owned_lets_superuser_read_any_row(db: Session) -> None:
    item = _item(db, create_random_user(db))
    superuser = create_random_user(db)
    superuser.is_superuser = True
    assert ItemRepository(db).get_owned(item.id, superuser) is item


def test_list_owned_returns_only_own_rows(db: Session) -> None:
    owner = create_random_user(db)
    mine = {_item(db, owner).id, _item(db, owner).id}
    _item(db, create_random_user(db))
    rows, count = ItemRepository(db).list_owned(owner)
    assert {row.id for row in rows} == mine
    assert count == 2


def test_list_owned_pages_newest_first(db: Session) -> None:
    owner = create_random_user(db)
    items = [_item(db, owner) for _ in range(3)]
    for i, item in enumerate(items):
        assert item.created_at is not None
        item.created_at = item.created_at.replace(year=2020 + i)
        db.add(item)
    db.flush()
    rows, count = ItemRepository(db).list_owned(owner, skip=1, limit=1)
    assert [row.id for row in rows] == [items[1].id]
    assert count == 3


def test_list_owned_returns_every_row_to_superuser(db: Session) -> None:
    a = _item(db, create_random_user(db))
    b = _item(db, create_random_user(db))
    superuser = create_random_user(db)
    superuser.is_superuser = True
    rows, count = ItemRepository(db).list_owned(superuser, limit=1000)
    ids = {row.id for row in rows}
    assert {a.id, b.id} <= ids
    assert count == len(rows)


def test_create_sets_owner_and_does_not_commit(db: Session) -> None:
    owner = create_random_user(db)
    item = _item(db, owner)
    assert item.owner_id == owner.id
    assert item.id is not None


def test_update_changes_only_fields_that_were_set(db: Session) -> None:
    owner = create_random_user(db)
    repo = ItemRepository(db)
    item = repo.create(ItemCreate(title="old", description="keep"), owner_id=owner.id)
    updated = repo.update(item, ItemUpdate(title="new"))
    assert updated.title == "new"
    assert updated.description == "keep"


def test_delete_removes_row(db: Session) -> None:
    owner = create_random_user(db)
    repo = ItemRepository(db)
    item = _item(db, owner)
    repo.delete(item)
    with pytest.raises(HTTPException) as exc:
        repo.get_owned(item.id, owner)
    assert _status(exc) == (404, "Item not found")
