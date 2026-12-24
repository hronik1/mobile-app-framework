import uuid
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import BigInteger, Column, DateTime, Index, text
from sqlalchemy.dialects.postgresql import JSONB
from sqlmodel import Field, SQLModel


def utcnow() -> datetime:
    return datetime.now(UTC)


def _now() -> Any:
    return text("now()")


class OutboxEvent(SQLModel, table=True):
    """One outbox row. See docs/rfcs/0001/b-async-and-workflows.md#tables."""

    __tablename__ = "outbox"
    __table_args__ = (
        Index(
            "outbox_ready",
            "queue",
            "available_at",
            postgresql_where=text("status = 'pending'"),
        ),
    )

    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    type: str
    queue: str = Field(
        default="default", sa_column_kwargs={"server_default": "default"}
    )
    payload: dict[str, Any] = Field(sa_column=Column(JSONB, nullable=False))
    status: str = Field(
        default="pending", sa_column_kwargs={"server_default": "pending"}
    )
    attempts: int = Field(
        default=0,
        sa_column=Column(BigInteger, nullable=False, server_default="0"),
    )
    available_at: datetime = Field(
        default_factory=utcnow,
        sa_column=Column(
            DateTime(timezone=True), nullable=False, server_default=_now()
        ),
    )
    locked_until: datetime | None = Field(
        default=None, sa_column=Column(DateTime(timezone=True), nullable=True)
    )
    dedupe_key: str | None = Field(default=None, unique=True)
    last_error: str | None = None
    traceparent: str | None = None
    created_at: datetime = Field(
        default_factory=utcnow,
        sa_column=Column(
            DateTime(timezone=True), nullable=False, server_default=_now()
        ),
    )


class OutboxDeadLetter(SQLModel, table=True):
    __tablename__ = "outbox_dead_letter"

    id: uuid.UUID = Field(primary_key=True)
    type: str
    payload: dict[str, Any] = Field(sa_column=Column(JSONB, nullable=False))
    attempts: int = Field(sa_column=Column(BigInteger, nullable=False))
    last_error: str
    failed_at: datetime = Field(
        default_factory=utcnow,
        sa_column=Column(
            DateTime(timezone=True), nullable=False, server_default=_now()
        ),
    )


class ProcessedEvent(SQLModel, table=True):
    __tablename__ = "processed_event"

    event_id: uuid.UUID = Field(primary_key=True)
    handler: str = Field(primary_key=True)
    processed_at: datetime = Field(
        default_factory=utcnow,
        sa_column=Column(
            DateTime(timezone=True), nullable=False, server_default=_now()
        ),
    )
