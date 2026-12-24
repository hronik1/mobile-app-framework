"""Create the least-privilege database roles and the declared extensions.

`app_migrator` owns the schema and runs migrations. `app_runtime` can read and
write rows but cannot run DDL. Run as a superuser:
`python -m app.db.provision <database>...`. Idempotent, so it is safe on every
start. See docs/rfcs/0001/j-security.md and
docs/rfcs/0001/i-search-and-extensions.md#postgres-extensions.
"""

import sys
from pathlib import Path
from typing import LiteralString

from psycopg import Connection, sql
from pydantic_settings import BaseSettings, SettingsConfigDict
from sqlalchemy.engine import URL, make_url

EXTENSIONS_FILE = Path(__file__).resolve().parents[2] / "extensions.txt"
MIGRATOR = "app_migrator"
RUNTIME = "app_runtime"


class ProvisionSettings(BaseSettings):
    model_config = SettingsConfigDict(env_file="../.env", extra="ignore")
    DATABASE_URL: str = ""
    POSTGRES_USER: str = "postgres"
    POSTGRES_MAINTENANCE_DB: str = "postgres"
    POSTGRES_PASSWORD: str = ""
    APP_MIGRATOR_PASSWORD: str | None = None
    APP_RUNTIME_PASSWORD: str | None = None


def declared_extensions(path: Path = EXTENSIONS_FILE) -> list[str]:
    lines = (line.split("#", 1)[0].strip() for line in path.read_text().splitlines())
    return [line for line in lines if line]


def require(name: str, value: str | None) -> str:
    if not value:
        raise RuntimeError(f"{name} is not set")
    return value


def role_url(url: str | URL, role: str, password: str) -> URL:
    """The same database URL, logged in as `role`."""
    return make_url(str(url)).set(username=role, password=password)


def _run(conn: Connection, statement: LiteralString, *args: sql.Composable) -> None:
    conn.execute(sql.SQL(statement).format(*args))


def _ensure_role(conn: Connection, role: str, password: str) -> None:
    exists = conn.execute(
        "SELECT 1 FROM pg_roles WHERE rolname = %s", (role,)
    ).fetchone()
    verb = sql.SQL("ALTER" if exists else "CREATE")
    attrs = "WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD {}"
    _run(conn, "{} ROLE {} " + attrs, verb, sql.Identifier(role), sql.Literal(password))


def provision(
    admin_url: URL, databases: list[str], extensions: list[str] | None = None
) -> None:
    """Create or update both roles, then prepare each database. Creates missing databases."""
    settings = ProvisionSettings()
    extensions = declared_extensions() if extensions is None else extensions
    admin = admin_url.set(
        drivername="postgresql", database=settings.POSTGRES_MAINTENANCE_DB
    )
    runtime = sql.Identifier(RUNTIME)
    migrator = sql.Identifier(MIGRATOR)
    with Connection.connect(
        admin.render_as_string(hide_password=False), autocommit=True
    ) as conn:
        _ensure_role(
            conn,
            MIGRATOR,
            require("APP_MIGRATOR_PASSWORD", settings.APP_MIGRATOR_PASSWORD),
        )
        _ensure_role(
            conn,
            RUNTIME,
            require("APP_RUNTIME_PASSWORD", settings.APP_RUNTIME_PASSWORD),
        )
        _run(conn, "ALTER ROLE {} SET statement_timeout = '30s'", runtime)
        _run(
            conn,
            "ALTER ROLE {} SET idle_in_transaction_session_timeout = '60s'",
            runtime,
        )
        for database in databases:
            db = sql.Identifier(database)
            exists = conn.execute(
                "SELECT 1 FROM pg_database WHERE datname = %s", (database,)
            ).fetchone()
            if exists:
                _run(conn, "ALTER DATABASE {} OWNER TO {}", db, migrator)
            else:
                _run(conn, "CREATE DATABASE {} OWNER {}", db, migrator)
            _run(conn, "GRANT CONNECT ON DATABASE {} TO {}", db, runtime)
    for database in databases:
        target = admin.set(database=database).render_as_string(hide_password=False)
        with Connection.connect(target, autocommit=True) as conn:
            for extension in extensions:
                _run(
                    conn, "CREATE EXTENSION IF NOT EXISTS {}", sql.Identifier(extension)
                )
            _run(conn, "GRANT USAGE ON SCHEMA public TO {}", runtime)
            for kind, privileges in (
                ("TABLES", "SELECT, INSERT, UPDATE, DELETE"),
                ("SEQUENCES", "USAGE, SELECT, UPDATE"),
            ):
                # Default privileges cover tables that app_migrator creates later.
                priv, obj = sql.SQL(privileges), sql.SQL(kind)
                _run(
                    conn,
                    "ALTER DEFAULT PRIVILEGES FOR ROLE {} IN SCHEMA public GRANT {} ON {} TO {}",
                    migrator,
                    priv,
                    obj,
                    runtime,
                )
                _run(
                    conn,
                    "GRANT {} ON ALL {} IN SCHEMA public TO {}",
                    priv,
                    obj,
                    runtime,
                )


def main(argv: list[str]) -> None:
    settings = ProvisionSettings()
    url = make_url(settings.DATABASE_URL)
    admin = url.set(
        username=settings.POSTGRES_USER, password=settings.POSTGRES_PASSWORD
    )
    provision(admin, argv or [url.database or "app"])


if __name__ == "__main__":
    main(sys.argv[1:])
