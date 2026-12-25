from datetime import UTC, datetime, timedelta, timezone

import pytest

from app.outbox.cron import parse_cron

WEEK = timedelta(days=7)


def at(month: int, day: int, hour: int = 0, minute: int = 0) -> datetime:
    return datetime(2027, month, day, hour, minute, tzinfo=UTC)


@pytest.mark.parametrize(
    ("expression", "matching", "not_matching"),
    [
        ("* * * * *", at(1, 1, 13, 37), None),
        ("0 3 * * *", at(1, 1, 3), at(1, 1, 3, 1)),
        ("*/15 * * * *", at(1, 1, 0, 45), at(1, 1, 0, 50)),
        ("10-20/5 * * * *", at(1, 1, 0, 20), at(1, 1, 0, 25)),
        ("0 9-17 * * *", at(1, 1, 17), at(1, 1, 18)),
        ("0,30 0 * * *", at(1, 1, 0, 30), at(1, 1, 0, 15)),
        ("0 0 * 3,6-7 *", at(7, 4), at(8, 4)),
        # 2027-01-01 is a Friday, 2027-01-03 a Sunday.
        ("0 0 * * 0", at(1, 3), at(1, 1)),
        ("0 0 * * 7", at(1, 3), at(1, 1)),
        ("0 0 * * 1-5", at(1, 1), at(1, 3)),
        # Both day fields restricted: the 13th or any Friday.
        ("0 0 13 * 5", at(1, 13), at(1, 14)),
        ("0 0 13 * 5", at(1, 1), at(1, 2)),
        # A day field starting with * does not widen the other one.
        ("0 0 */2 * 5", at(1, 1), at(1, 3)),
        ("0 0 13 * *", at(1, 13), at(1, 1)),
    ],
)
def test_matches(
    expression: str, matching: datetime, not_matching: datetime | None
) -> None:
    cron = parse_cron(expression)
    assert cron.matches(matching)
    if not_matching is not None:
        assert not cron.matches(not_matching)


@pytest.mark.parametrize(
    "expression",
    [
        "* * * *",
        "* * * * * *",
        "@daily",
        "60 * * * *",
        "* 24 * * *",
        "* * 0 * *",
        "* * * 13 *",
        "* * * * 8",
        "5-1 * * * *",
        "*/0 * * * *",
        "5/15 * * * *",
        "1,,2 * * * *",
        "-1 * * * *",
        "* * * * MON",
    ],
)
def test_invalid_expressions_are_rejected(expression: str) -> None:
    with pytest.raises(ValueError, match="cron"):
        parse_cron(expression)


@pytest.mark.parametrize(
    ("expression", "now", "expected"),
    [
        ("0 3 * * *", at(1, 2, 3), at(1, 2, 3)),
        ("0 3 * * *", at(1, 2, 2, 59), at(1, 1, 3)),
        ("*/5 * * * *", at(1, 2, 3, 4), at(1, 2, 3)),
        ("59 23 * * *", at(3, 1), at(2, 28, 23, 59)),
    ],
)
def test_latest_is_the_last_match_at_or_before_now(
    expression: str, now: datetime, expected: datetime
) -> None:
    assert parse_cron(expression).latest(now + timedelta(seconds=59), WEEK) == expected


def test_latest_ignores_matches_older_than_the_window() -> None:
    monthly = parse_cron("0 0 1 * *")
    assert monthly.latest(at(1, 8), WEEK) == at(1, 1)
    assert monthly.latest(at(1, 8, 0, 1), WEEK) is None
    assert parse_cron("0 0 30 2 *").latest(at(3, 1), WEEK) is None


def test_times_are_read_in_utc() -> None:
    cron = parse_cron("0 3 * * *")
    chicago = timezone(timedelta(hours=-6))
    assert cron.matches(datetime(2027, 1, 1, 21, tzinfo=chicago) - timedelta(days=1))
    with pytest.raises(ValueError, match="timezone-aware"):
        cron.matches(datetime(2027, 1, 1, 3))
