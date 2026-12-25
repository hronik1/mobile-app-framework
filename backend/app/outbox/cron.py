"""Five-field cron expressions in UTC, at minute resolution.

Fields are minute, hour, day of month, month, and day of week (0 or 7 is
Sunday). Each takes `*`, numbers, ranges, lists, and steps on `*` or a range.
Names such as `MON` and macros such as `@daily` are not supported.
"""

import re
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta

_PART = re.compile(r"(\*|([0-9]+)(?:-([0-9]+))?)(?:/([0-9]+))?")


@dataclass(frozen=True)
class Cron:
    expression: str
    minutes: frozenset[int]
    hours: frozenset[int]
    days: frozenset[int]
    months: frozenset[int]
    weekdays: frozenset[int]
    either_day: bool

    def matches_date(self, day: date) -> bool:
        if day.month not in self.months:
            return False
        in_month = day.day in self.days
        in_week = day.isoweekday() % 7 in self.weekdays
        # As in Vixie cron: when both day fields are restricted, either one matches.
        return (in_month or in_week) if self.either_day else (in_month and in_week)

    def matches(self, when: datetime) -> bool:
        utc = _as_utc(when)
        return (
            utc.minute in self.minutes
            and utc.hour in self.hours
            and self.matches_date(utc.date())
        )

    def latest(self, now: datetime, within: timedelta) -> datetime | None:
        """The last matching minute at or before `now`, no older than `within`."""
        end = _as_utc(now)
        start = end - within
        day = end.date()
        while day >= start.date():
            if self.matches_date(day):
                for hour in sorted(self.hours, reverse=True):
                    for minute in sorted(self.minutes, reverse=True):
                        when = datetime(
                            day.year, day.month, day.day, hour, minute, tzinfo=UTC
                        )
                        if when <= end:
                            return when if when >= start else None
            day -= timedelta(days=1)
        return None


def parse_cron(expression: str) -> Cron:
    fields = expression.split()
    if len(fields) != 5:
        raise ValueError(f"cron {expression!r} must have 5 fields")
    minute, hour, day, month, weekday = fields
    return Cron(
        expression=expression,
        minutes=_values(minute, 0, 59),
        hours=_values(hour, 0, 23),
        days=_values(day, 1, 31),
        months=_values(month, 1, 12),
        weekdays=frozenset(value % 7 for value in _values(weekday, 0, 7)),
        either_day=not (day.startswith("*") or weekday.startswith("*")),
    )


def _values(field: str, low: int, high: int) -> frozenset[int]:
    values: set[int] = set()
    for part in field.split(","):
        match = _PART.fullmatch(part)
        if match is None:
            raise ValueError(f"invalid cron field {field!r}")
        base, first, last, step = match.groups()
        if step is not None and base != "*" and last is None:
            raise ValueError(f"cron step needs * or a range: {field!r}")
        start = low if base == "*" else int(first)
        end = high if base == "*" else int(last or first)
        if not low <= start <= end <= high or step == "0":
            raise ValueError(f"cron field {field!r} is out of range {low}-{high}")
        values.update(range(start, end + 1, int(step or 1)))
    return frozenset(values)


def _as_utc(when: datetime) -> datetime:
    if when.tzinfo is None:
        raise ValueError("cron times must be timezone-aware")
    return when.astimezone(UTC)
