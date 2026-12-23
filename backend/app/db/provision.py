"""Create the least-privilege database roles and the declared extensions.

`app_migrator` owns the schema and runs migrations. `app_runtime` can read and
write rows but cannot run DDL. Run as a superuser:
`python -m app.db.provision <database>...`. Idempotent, so it is safe on every
start. See docs/rfcs/0001/j-security.md and
docs/rfcs/0001/i-search-and-extensions.md#postgres-extensions.
"""

import sys
from pathlib import Path

from psycopg import Connection, sql
from pydantic_settings import BaseSettings, SettingsConfigDict
from sqlalchemy.engine import URL, make_url

EXTENSIONS_FILE = Path(__file__).resolve().parents[2] / "extensions.txt"
MIGRATOR = "app_migrator"
RUNTIME = "app_runtime"


class ProvisionSettings(BaseSettings):
    model_config = SettingsConfigDict(env_file="../.env", extra="ignore")
    DATABASE_URL: str = ""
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


def _ensure_role(conn: Connection, role: str, password: str) -> None:
    exists = conn.execute(
        "SELECT 1 FROM pg_roles WHERE rolname = %s", (role,)
    ).fetchone()
    verb = sql.SQL("ALTER" if exists else "CREATE")
    conn.execute(
        sql.SQL(
            "{} ROLE {} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD {}"
        ).format(verb, sql.Identifier(role), sql.Literal(password))
    )


def provision(
    admin_url: URL, databases: list[str], extensions: list[str] | None = None
) -> None:
    """Create or update both roles, then prepare each database. Creates missing databases."""
    settings = ProvisionSettings()
    extensions = declared_extensions() if extensions is None else extensions
    admin = admin_url.set(drivername="postgresql", database="postgres")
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
        conn.execute(
            sql.SQL("ALTER ROLE {} SET statement_timeout = '30s'").format(
                sql.Identifier(RUNTIME)
            )
        )
        conn.execute(
            sql.SQL(
                "ALTER ROLE {} SET idle_in_transaction_session_timeout = '60s'"
            ).format(sql.Identifier(RUNTIME))
        )
        for database in databases:
            db = sql.Identifier(database)
            exists = conn.execute(
                "SELECT 1 FROM pg_database WHERE datname = %s", (database,)
            ).fetchone()
            if exists:
                conn.execute(
                    sql.SQL("ALTER DATABASE {} OWNER TO {}").format(
                        db, sql.Identifier(MIGRATOR)
                    )
                )
            else:
                conn.execute(
                    sql.SQL("CREATE DATABASE {} OWNER {}").format(
                        db, sql.Identifier(MIGRATOR)
                    )
                )
            conn.execute(
                sql.SQL("GRANT CONNECT ON DATABASE {} TO {}").format(
                    db, sql.Identifier(RUNTIME)
                )
            )
    for database in databases:
        target = admin.set(database=database).render_as_string(hide_password=False)
        with Connection.connect(target, autocommit=True) as conn:
            for extension in extensions:
                conn.execute(
                    sql.SQL("CREATE EXTENSION IF NOT EXISTS {}").format(
                        sql.Identifier(extension)
                    )
                )
            conn.execute(
                sql.SQL("GRANT USAGE ON SCHEMA public TO {}").format(
                    sql.Identifier(RUNTIME)
                )
            )
            for kind, privileges in (
                ("TABLES", "SELECT, INSERT, UPDATE, DELETE"),
                ("SEQUENCES", "USAGE, SELECT, UPDATE"),
            ):
                # Default privileges cover tables that app_migrator creates later.
                conn.execute(
                    sql.SQL(
                        "ALTER DEFAULT PRIVILEGES FOR ROLE {} IN SCHEMA public GRANT {} ON {} TO {}"
                    ).format(
                        sql.Identifier(MIGRATOR),
                        sql.SQL(privileges),
                        sql.SQL(kind),
                        sql.Identifier(RUNTIME),
                    )
                )
                conn.execute(
                    sql.SQL("GRANT {} ON ALL {} IN SCHEMA public TO {}").format(
                        sql.SQL(privileges), sql.SQL(kind), sql.Identifier(RUNTIME)
                    )
                )


def main(argv: list[str]) -> None:
    settings = ProvisionSettings()
    url = make_url(settings.DATABASE_URL)
    admin = url.set(username="postgres", password=settings.POSTGRES_PASSWORD)
    databases = argv or [url.database or "app"]
    provision(admin, databases)


if __name__ == "__main__":
    main(sys.argv[1:])
