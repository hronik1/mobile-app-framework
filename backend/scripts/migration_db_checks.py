import os
import subprocess
import sys
from pathlib import Path

from alembic.config import Config
from alembic.script import ScriptDirectory
from psycopg import Connection, sql
from sqlalchemy.engine import make_url

from app.db.provision import (
    MIGRATOR,
    RUNTIME,
    ProvisionSettings,
    provision,
    require,
    role_url,
)

BACKEND = Path(__file__).resolve().parent.parent
results: list[bool] = []


def report(name: str, ok: bool, detail: str = "") -> None:
    results.append(ok)
    suffix = f": {detail}" if detail else ""
    sys.stdout.write(f"{'ok  ' if ok else 'FAIL'} {name}{suffix}\n")


def alembic(database_url: str, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["alembic", *args],
        cwd=BACKEND,
        env={**os.environ, "DATABASE_URL": database_url},
        capture_output=True,
        text=True,
    )


def last_line(result: subprocess.CompletedProcess[str]) -> str:
    lines = [
        line.strip()
        for line in (result.stderr + result.stdout).splitlines()
        if line.strip() and not line.startswith("(Background on this error")
    ]
    return lines[-1][:200] if lines else f"exit {result.returncode}"


def counts(conn: Connection) -> dict[str, int]:
    tables = conn.execute(
        "SELECT tablename FROM pg_tables WHERE schemaname = 'public' "
        "AND tablename <> 'alembic_version' ORDER BY tablename"
    ).fetchall()
    out: dict[str, int] = {}
    for (table,) in tables:
        row = conn.execute(
            sql.SQL("SELECT count(*) FROM {}").format(sql.Identifier(table))
        ).fetchone()
        out[table] = int(row[0]) if row else 0
    return out


def seed(conn: Connection) -> int:
    """Insert one user and one item, filling required columns by type (ids have no DB default)."""
    literals = {
        "uuid": "gen_random_uuid()",
        "character varying": "'seed'",
        "text": "'seed'",
        "boolean": "false",
        "integer": "0",
        "bigint": "0",
        "timestamp with time zone": "now()",
        "timestamp without time zone": "now()",
    }

    def insert(table: str, overrides: dict[str, str]) -> object:
        columns = conn.execute(
            "SELECT column_name, data_type FROM information_schema.columns "
            "WHERE table_schema = 'public' AND table_name = %s "
            "AND is_nullable = 'NO' AND column_default IS NULL ORDER BY ordinal_position",
            (table,),
        ).fetchall()
        names = [c for c, _ in columns]
        values = [overrides.get(c) or literals.get(t, "'seed'") for c, t in columns]
        row = conn.execute(
            sql.SQL("INSERT INTO {} ({}) VALUES ({}) RETURNING id").format(
                sql.Identifier(table),
                sql.SQL(", ").join(map(sql.Identifier, names)),
                sql.SQL(", ").join(sql.SQL(v) for v in values),
            )
        ).fetchone()
        assert row is not None
        return row[0]

    user_id = insert("user", {"email": "'seed@example.com'"})
    owner = sql.Literal(user_id).as_string(conn)
    insert("item", {"owner_id": owner, "title": "'seed'"})
    return 2


def main() -> int:
    settings = ProvisionSettings()
    admin = make_url(settings.DATABASE_URL).set(
        username=settings.POSTGRES_USER,
        password=require("POSTGRES_PASSWORD", settings.POSTGRES_PASSWORD),
    )
    base_db = require("DATABASE_URL database", admin.database)
    migrate_db = os.environ.get("MIGRATE_DB") or f"{base_db}_migrate"
    seeded_db = os.environ.get("SEEDED_DB") or f"{base_db}_migrate_seeded"
    provision(admin, [migrate_db, seeded_db])
    migrator_pw = require("APP_MIGRATOR_PASSWORD", settings.APP_MIGRATOR_PASSWORD)
    runtime_pw = require("APP_RUNTIME_PASSWORD", settings.APP_RUNTIME_PASSWORD)

    def url(role: str, password: str, database: str) -> str:
        return role_url(admin.set(database=database), role, password).render_as_string(
            hide_password=False
        )

    def pg(role: str, password: str, database: str) -> Connection:
        dsn = (
            role_url(admin.set(database=database), role, password)
            .set(drivername="postgresql")
            .render_as_string(hide_password=False)
        )
        return Connection.connect(dsn, autocommit=True)

    migrate = url(MIGRATOR, migrator_pw, migrate_db)

    result = alembic(migrate, "upgrade", "head")
    report(
        "upgrade from empty",
        result.returncode == 0,
        "" if result.returncode == 0 else last_line(result),
    )

    result = alembic(migrate, "check")
    report(
        "alembic check",
        result.returncode == 0,
        "" if result.returncode == 0 else last_line(result),
    )

    script = ScriptDirectory.from_config(Config(str(BACKEND / "alembic.ini")))
    heads = script.get_heads()
    previous = script.get_revision(heads[0]).down_revision if len(heads) == 1 else None
    if len(heads) != 1:
        report("seeded upgrade", False, f"expected one head, found {len(heads)}")
    elif previous is None or not isinstance(previous, str):
        report("seeded upgrade", True, "head is the first revision, nothing to seed")
    else:
        seeded = url(MIGRATOR, migrator_pw, seeded_db)
        result = alembic(seeded, "upgrade", previous)
        with pg(MIGRATOR, migrator_pw, seeded_db) as conn:
            if result.returncode == 0:
                seed(conn)
            before = counts(conn)
        result2 = alembic(seeded, "upgrade", "head")
        with pg(MIGRATOR, migrator_pw, seeded_db) as conn:
            after = counts(conn)
        kept = all(after.get(t) == n for t, n in before.items())
        ok = result.returncode == 0 and result2.returncode == 0 and kept
        detail = f"{previous} -> head, rows {after}"
        if not ok:
            detail = f"{last_line(result2) if result2.returncode else ''} before {before} after {after}"
        report("seeded upgrade keeps rows", ok, detail)

    down = alembic(migrate, "downgrade", "-1")
    up = alembic(migrate, "upgrade", "head")
    ok = down.returncode == 0 and up.returncode == 0
    report(
        "downgrade -1 and upgrade head",
        ok,
        "" if ok else last_line(down if down.returncode else up),
    )

    with pg(RUNTIME, runtime_pw, migrate_db) as conn:
        try:
            conn.execute("CREATE TABLE runtime_ddl_probe (id int)")
            report("app_runtime cannot CREATE TABLE", False, "CREATE TABLE succeeded")
        except Exception as error:  # psycopg.errors.InsufficientPrivilege
            denied = "permission denied" in str(error)
            report(
                "app_runtime cannot CREATE TABLE",
                denied,
                "" if denied else str(error).strip(),
            )
    with pg(MIGRATOR, migrator_pw, migrate_db) as conn:
        owners = conn.execute(
            "SELECT DISTINCT tableowner FROM pg_tables WHERE schemaname = 'public'"
        ).fetchall()
        ok = owners == [("app_migrator",)]
        report("app_migrator owns app tables", ok, "" if ok else f"owners {owners}")

    passed = sum(results)
    sys.stdout.write(f"migration db checks: {passed}/{len(results)} passed\n")
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
