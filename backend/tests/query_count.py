from collections.abc import Callable, Iterator
from contextlib import AbstractContextManager, contextmanager
from typing import Any

from sqlalchemy import Connection, Engine, event
from sqlalchemy.orm import Session

TRANSACTION_CONTROL = (
    "SAVEPOINT",
    "RELEASE SAVEPOINT",
    "ROLLBACK TO SAVEPOINT",
    "BEGIN",
    "COMMIT",
    "ROLLBACK",
)


def _engine(bind: Engine | Session) -> Engine:
    target = bind.get_bind() if isinstance(bind, Session) else bind
    if isinstance(target, Connection):
        return target.engine
    return target


@contextmanager
def assert_max_queries(bind: Engine | Session, max_queries: int) -> Iterator[list[str]]:
    engine = _engine(bind)
    statements: list[str] = []

    def record(
        _conn: Any,
        _cursor: Any,
        statement: str,
        _parameters: Any,
        _context: Any,
        _executemany: bool,
    ) -> None:
        if not statement.lstrip().upper().startswith(TRANSACTION_CONTROL):
            statements.append(statement)

    event.listen(engine, "before_cursor_execute", record)
    try:
        yield statements
    finally:
        event.remove(engine, "before_cursor_execute", record)
    if len(statements) > max_queries:
        executed = "\n".join(statements)
        raise AssertionError(
            f"expected at most {max_queries} queries, "
            f"{len(statements)} ran:\n{executed}"
        )


type QueryBudget = Callable[[Engine | Session, int], AbstractContextManager[list[str]]]
