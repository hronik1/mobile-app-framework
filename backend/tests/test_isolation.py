import pytest
from sqlalchemy import Engine
from sqlmodel import Session, select

from app.resources.user import repo as user_repo
from app.resources.user.models import User
from app.resources.user.schemas import UserCreate
from tests.utils.utils import random_email, random_lower_string


def _visible_elsewhere(engine: Engine, email: str) -> bool:
    with Session(engine) as other:
        return other.exec(select(User).where(User.email == email)).first() is not None


def test_uncommitted_test_writes_stay_inside_the_test(
    db: Session, worker_engine: Engine
) -> None:
    email = random_email()
    user_repo.create_user(
        session=db, user_create=UserCreate(email=email, password=random_lower_string())
    )
    assert db.exec(select(User).where(User.email == email)).first() is not None
    assert not _visible_elsewhere(worker_engine, email)


@pytest.mark.commits
def test_commits_marker_writes_for_real(db: Session, worker_engine: Engine) -> None:
    email = random_email()
    user_repo.create_user(
        session=db, user_create=UserCreate(email=email, password=random_lower_string())
    )
    assert _visible_elsewhere(worker_engine, email)
