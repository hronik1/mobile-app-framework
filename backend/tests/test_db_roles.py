"""Database roles and migration timeouts.

See docs/rfcs/0001/j-security.md and
docs/rfcs/0001/a-backend-and-data.md#postgres-locks.
"""

import os
import shutil
import subprocess
import time
from pathlib import Path

import pytest
from sqlalchemy import Engine, text
from sqlalchemy.exc import ProgrammingError

from tests.conftest import BACKEND_DIR, _migrator_url

LOCK_PROBE_REVISION = """
revision = "lockprobe"
down_revision = "{down}"
branch_labels = None
depends_on = None


def upgrade():
    from alembic import op

    op.execute("LOCK TABLE item IN ACCESS EXCLUSIVE MODE")


def downgrade():
    pass
"""


def _scalar(engine: Engine, sql: str) -> object:
    with engine.connect() as conn:
        return conn.execute(text(sql)).scalar()


def test_runtime_is_the_test_connection(worker_engine: Engine) -> None:
    assert _scalar(worker_engine, "SELECT current_user") == "app_runtime"
    with worker_engine.connect() as conn:
        conn.execute(text('SELECT count(*) FROM "user"'))
        conn.execute(text("SELECT count(*) FROM item"))


@pytest.mark.parametrize(
    "statement",
    [
        "CREATE TABLE runtime_ddl (id int)",
        "ALTER TABLE item ADD COLUMN runtime_ddl int",
        "DROP TABLE item",
        "CREATE SCHEMA runtime_ddl",
        "TRUNCATE item",
    ],
)
def test_runtime_cannot_run_ddl(worker_engine: Engine, statement: str) -> None:
    with worker_engine.connect() as conn, pytest.raises(ProgrammingError) as err:
        conn.execute(text(statement))
    assert "permission denied" in str(err.value) or "must be owner" in str(err.value)


def test_runtime_has_timeouts(worker_engine: Engine) -> None:
    assert _scalar(worker_engine, "SHOW statement_timeout") == "30s"
    assert _scalar(worker_engine, "SHOW idle_in_transaction_session_timeout") == "1min"


def test_migrator_owns_app_tables_and_is_not_superuser(worker_engine: Engine) -> None:
    owners = _scalar(
        worker_engine,
        "SELECT array_agg(DISTINCT tableowner) FROM pg_tables "
        "WHERE schemaname = 'public'",
    )
    assert owners == ["app_migrator"]
    assert (
        _scalar(
            worker_engine,
            "SELECT rolsuper FROM pg_roles WHERE rolname = 'app_migrator'",
        )
        is False
    )


def test_migrations_set_timeouts_offline() -> None:
    out = subprocess.run(
        ["alembic", "upgrade", "head", "--sql"],
        cwd=BACKEND_DIR,
        env=os.environ,
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    assert "SET lock_timeout = '5s'" in out
    assert "SET statement_timeout = '60s'" in out


def test_migration_stops_waiting_for_a_lock(
    worker_engine: Engine, tmp_path: Path
) -> None:
    """A migration blocked by another transaction fails on lock_timeout."""
    database = str(worker_engine.url.database)
    versions = tmp_path / "versions"
    shutil.copytree(BACKEND_DIR / "app" / "alembic" / "versions", versions)
    shutil.copy(BACKEND_DIR / "app" / "alembic" / "env.py", tmp_path / "env.py")
    ini = tmp_path / "alembic.ini"
    ini.write_text(
        (BACKEND_DIR / "alembic.ini")
        .read_text()
        .replace("script_location = app/alembic", f"script_location = {tmp_path}")
    )
    # Ask the copied script directory for its head, in a subprocess so this
    # coverage run does not import the migration files.
    heads = subprocess.run(
        ["alembic", "-c", str(tmp_path / "alembic.ini"), "heads"],
        cwd=BACKEND_DIR,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.split()
    (versions / "lockprobe_probe.py").write_text(
        LOCK_PROBE_REVISION.format(down=heads[0])
    )
    url = _migrator_url(database).render_as_string(hide_password=False)
    blocker = worker_engine.connect()
    try:
        blocker.execute(text("LOCK TABLE item IN ACCESS SHARE MODE"))
        started = time.monotonic()
        result = subprocess.run(
            ["alembic", "-c", str(ini), "upgrade", "head"],
            cwd=BACKEND_DIR,
            env={**os.environ, "DATABASE_URL": url},
            capture_output=True,
            text=True,
        )
        elapsed = time.monotonic() - started
    finally:
        blocker.rollback()
        blocker.close()
    assert result.returncode != 0
    assert "lock timeout" in result.stderr
    assert elapsed < 30
