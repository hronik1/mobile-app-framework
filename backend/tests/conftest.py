"""Test database isolation.

Each run migrates `app_test_template` once. Each xdist worker clones its own
database from the template. Each test runs inside a transaction that rolls back,
unless it is marked `commits`. See docs/rfcs/0001/a-backend-and-data.md.
"""

import os
import subprocess
from collections.abc import Generator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, create_engine, text
from sqlalchemy.engine import URL, make_url
from sqlmodel import Session

from app.api.deps import get_db
from app.core.config import settings
from app.core.db import init_db
from app.main import app
from tests.utils.user import authentication_token_from_email
from tests.utils.utils import get_superuser_token_headers

TEMPLATE_DB = "app_test_template"
BACKEND_DIR = Path(__file__).resolve().parent.parent


def _url(database: str) -> URL:
    return make_url(str(settings.DATABASE_URL)).set(database=database)


def _recreate_database(name: str, template: str | None = None) -> None:
    admin = create_engine(_url("postgres"), isolation_level="AUTOCOMMIT")
    clone = f' TEMPLATE "{template}"' if template else ""
    with admin.connect() as conn:
        conn.execute(text(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)'))
        conn.execute(text(f'CREATE DATABASE "{name}"{clone}'))
    admin.dispose()


def _drop_database(name: str) -> None:
    admin = create_engine(_url("postgres"), isolation_level="AUTOCOMMIT")
    with admin.connect() as conn:
        conn.execute(text(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)'))
    admin.dispose()


def _seed(engine: Engine) -> None:
    with Session(engine) as session:
        init_db(session)


@pytest.hookimpl(tryfirst=True)
def pytest_sessionstart(session: pytest.Session) -> None:
    """Build the template once per run, before xdist starts its workers."""
    if hasattr(session.config, "workerinput"):
        return
    _recreate_database(TEMPLATE_DB)
    template_url = _url(TEMPLATE_DB).render_as_string(hide_password=False)
    subprocess.run(
        ["alembic", "upgrade", "head"],
        cwd=BACKEND_DIR,
        env={**os.environ, "DATABASE_URL": template_url},
        check=True,
    )
    engine = create_engine(_url(TEMPLATE_DB))
    _seed(engine)
    engine.dispose()


@pytest.fixture(scope="session")
def worker_engine(worker_id: str) -> Generator[Engine]:
    name = f"app_test_{worker_id}"
    _recreate_database(name, template=TEMPLATE_DB)
    engine = create_engine(_url(name), pool_pre_ping=True)
    yield engine
    engine.dispose()
    _drop_database(name)


def _truncate(engine: Engine) -> None:
    with engine.begin() as conn:
        tables = conn.execute(
            text(
                "SELECT tablename FROM pg_tables WHERE schemaname = 'public' "
                "AND tablename <> 'alembic_version'"
            )
        ).scalars()
        names = ", ".join(f'"{table}"' for table in tables)
        if names:
            conn.execute(text(f"TRUNCATE {names} RESTART IDENTITY CASCADE"))
    _seed(engine)


@pytest.fixture
def db(request: pytest.FixtureRequest, worker_engine: Engine) -> Generator[Session]:
    if request.node.get_closest_marker("commits"):
        with Session(worker_engine) as session:
            yield session
        _truncate(worker_engine)
        return
    with worker_engine.connect() as conn:
        outer = conn.begin()
        with Session(bind=conn, join_transaction_mode="create_savepoint") as session:
            yield session
        outer.rollback()


@pytest.fixture
def client(db: Session) -> Generator[TestClient]:
    app.dependency_overrides[get_db] = lambda: db
    with TestClient(app) as c:
        yield c
    app.dependency_overrides.clear()


@pytest.fixture
def superuser_token_headers(client: TestClient) -> dict[str, str]:
    return get_superuser_token_headers(client)


@pytest.fixture
def normal_user_token_headers(client: TestClient, db: Session) -> dict[str, str]:
    return authentication_token_from_email(
        client=client, email=settings.EMAIL_TEST_USER, db=db
    )
