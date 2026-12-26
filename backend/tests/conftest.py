import os
import subprocess
from collections.abc import Generator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from opentelemetry.instrumentation.sqlalchemy import SQLAlchemyInstrumentor
from psycopg import sql
from sqlalchemy import Engine, create_engine, text
from sqlalchemy.engine import URL, make_url
from sqlmodel import Session

from app.api.deps import get_db
from app.core.config import settings
from app.core.db import engine as app_engine
from app.core.db import init_db
from app.db.provision import (
    MIGRATOR,
    RUNTIME,
    ProvisionSettings,
    provision,
    require,
    role_url,
)
from app.main import app
from app.storage import MemoryStorage, get_storage, provider
from tests.query_count import QueryBudget
from tests.query_count import assert_max_queries as query_budget
from tests.utils.flags import flags
from tests.utils.user import authentication_token_from_email
from tests.utils.utils import get_superuser_token_headers

__all__ = ["flags"]

settings.FLAGS_PROVIDER = "none"
settings.CACHE_BACKEND = "in_process"
settings.STORAGE_BACKEND = "memory"
settings.TEMPORAL_ENABLED = False

TEMPLATE_DB = "app_test_template"
BACKEND_DIR = Path(__file__).resolve().parent.parent

_test_db_env = Path(__file__).resolve().parents[2] / ".verify-test-db.env"
if _test_db_env.exists():
    for _line in _test_db_env.read_text().splitlines():
        _key, _, _value = _line.partition("=")
        if _key:
            os.environ.setdefault(_key, _value)


def _admin_url(database: str) -> URL:
    url = make_url(str(settings.DATABASE_URL))
    admin = ProvisionSettings()
    password = require("POSTGRES_PASSWORD", admin.POSTGRES_PASSWORD)
    return url.set(username=admin.POSTGRES_USER, password=password, database=database)


def _runtime_url(database: str) -> URL:
    password = require("APP_RUNTIME_PASSWORD", ProvisionSettings().APP_RUNTIME_PASSWORD)
    return role_url(_admin_url(database), RUNTIME, password)


def _migrator_url(database: str) -> URL:
    password = require(
        "APP_MIGRATOR_PASSWORD", ProvisionSettings().APP_MIGRATOR_PASSWORD
    )
    return role_url(_admin_url(database), MIGRATOR, password)


def _recreate_database(name: str, template: str | None = None) -> None:
    admin = create_engine(_admin_url("postgres"), isolation_level="AUTOCOMMIT")
    source = sql.Identifier(template) if template else sql.SQL("template0")
    drop = sql.SQL("DROP DATABASE IF EXISTS {} WITH (FORCE)").format(
        sql.Identifier(name)
    )
    create = sql.SQL("CREATE DATABASE {} OWNER {} TEMPLATE {}").format(
        sql.Identifier(name), sql.Identifier(MIGRATOR), source
    )
    with admin.connect() as conn:
        conn.exec_driver_sql(drop.as_string(None))
        conn.exec_driver_sql(create.as_string(None))
    admin.dispose()


def _drop_database(name: str) -> None:
    admin = create_engine(_admin_url("postgres"), isolation_level="AUTOCOMMIT")
    with admin.connect() as conn:
        drop = sql.SQL("DROP DATABASE IF EXISTS {} WITH (FORCE)").format(
            sql.Identifier(name)
        )
        conn.exec_driver_sql(drop.as_string(None))
    admin.dispose()


def _seed(engine: Engine) -> None:
    with Session(engine) as session:
        init_db(session)


@pytest.hookimpl(tryfirst=True)
def pytest_sessionstart(session: pytest.Session) -> None:
    if hasattr(session.config, "workerinput"):
        return
    provision(_admin_url("postgres"), [])
    _recreate_database(TEMPLATE_DB)
    provision(_admin_url("postgres"), [TEMPLATE_DB])
    template_url = _admin_url(TEMPLATE_DB).render_as_string(hide_password=False)
    subprocess.run(
        ["alembic", "upgrade", "head"],
        cwd=BACKEND_DIR,
        env={**os.environ, "DATABASE_URL": template_url},
        check=True,
    )
    engine = create_engine(_migrator_url(TEMPLATE_DB))
    _seed(engine)
    engine.dispose()


@pytest.fixture(scope="session")
def worker_engine(worker_id: str) -> Generator[Engine]:
    name = f"app_test_{worker_id}"
    _recreate_database(name, template=TEMPLATE_DB)
    engine = create_engine(_runtime_url(name), pool_pre_ping=True)
    yield engine
    engine.dispose()
    _drop_database(name)


@pytest.fixture
def traced_engine(worker_engine: Engine) -> Generator[Engine]:
    instrumentor = SQLAlchemyInstrumentor()
    instrumentor.uninstrument()
    instrumentor.instrument(engine=worker_engine)
    yield worker_engine
    instrumentor.uninstrument()
    instrumentor.instrument(engine=app_engine)


def _truncate(database: str) -> None:
    engine = create_engine(_migrator_url(database))
    with engine.begin() as conn:
        tables = conn.execute(
            text(
                "SELECT tablename FROM pg_tables WHERE schemaname = 'public' "
                "AND tablename <> 'alembic_version'"
            )
        ).scalars()
        names = list(tables)
        if names:
            truncate = sql.SQL("TRUNCATE {} RESTART IDENTITY CASCADE").format(
                sql.SQL(", ").join(map(sql.Identifier, names))
            )
            conn.exec_driver_sql(truncate.as_string(None))
    _seed(engine)
    engine.dispose()


@pytest.fixture
def assert_max_queries() -> QueryBudget:
    return query_budget


@pytest.fixture
def db(request: pytest.FixtureRequest, worker_engine: Engine) -> Generator[Session]:
    if request.node.get_closest_marker("commits"):
        with Session(worker_engine) as session:
            yield session
        _truncate(str(worker_engine.url.database))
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


@pytest.fixture
def storage(monkeypatch: pytest.MonkeyPatch) -> Generator[MemoryStorage]:
    fake = MemoryStorage()
    monkeypatch.setattr(provider, "MemoryStorage", lambda: fake)
    get_storage.cache_clear()
    yield fake
    get_storage.cache_clear()
