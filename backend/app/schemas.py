import uuid

from sqlmodel import Field, SQLModel

from app.flags.registry import FlagValue


class Message(SQLModel):
    message: str


class MetaPublic(SQLModel):
    api_version: str
    min_supported_app_version: str
    image_digest: str | None = None
    flags: dict[str, FlagValue]


class Token(SQLModel):
    access_token: str
    token_type: str = "bearer"


class TokenPayload(SQLModel):
    sub: uuid.UUID


class NewPassword(SQLModel):
    token: str
    new_password: str = Field(min_length=8, max_length=128)
