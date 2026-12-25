import uuid

from sqlmodel import Field, SQLModel

from app.flags.registry import FlagValue


class Message(SQLModel):
    message: str


class MetaPublic(SQLModel):
    api_version: str
    min_supported_app_version: str
    # Public flags only, evaluated for this caller.
    flags: dict[str, FlagValue]


class Token(SQLModel):
    access_token: str
    token_type: str = "bearer"


class TokenPayload(SQLModel):
    # A UUID, so that another token signed with SECRET_KEY, such as a password
    # reset token whose sub is an email, is refused before the user lookup.
    sub: uuid.UUID


class NewPassword(SQLModel):
    token: str
    new_password: str = Field(min_length=8, max_length=128)
