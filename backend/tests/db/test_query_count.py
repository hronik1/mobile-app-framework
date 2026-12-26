import pytest
from sqlalchemy import Engine, text
from sqlmodel import Session

from tests.query_count import QueryBudget


def test_passes_within_budget(
    assert_max_queries: QueryBudget, worker_engine: Engine
) -> None:
    with assert_max_queries(worker_engine, 2) as statements:
        with worker_engine.connect() as conn:
            conn.execute(text("SELECT 1"))
            conn.execute(text("SELECT 2"))
    assert len(statements) == 2


def test_fails_over_budget_and_lists_sql(
    assert_max_queries: QueryBudget, db: Session
) -> None:
    with pytest.raises(AssertionError, match="SELECT 4") as failure:
        with assert_max_queries(db, 1):
            db.execute(text("SELECT 3"))
            db.execute(text("SELECT 4"))
    assert "expected at most 1 queries, 2 ran" in str(failure.value)


def test_stops_counting_after_block(
    assert_max_queries: QueryBudget, worker_engine: Engine
) -> None:
    with assert_max_queries(worker_engine, 0) as statements:
        pass
    with worker_engine.connect() as conn:
        conn.execute(text("SELECT 1"))
    assert statements == []
