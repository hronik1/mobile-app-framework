import warnings
from typing import Literal, Self

from pydantic import (
    EmailStr,
    Field,
    HttpUrl,
    PostgresDsn,
    computed_field,
    field_validator,
    model_validator,
)
from pydantic_settings import BaseSettings, SettingsConfigDict

from app.core.versions import parse_version


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        # Use top level .env file (one level above ./backend/)
        env_file="../.env",
        env_ignore_empty=True,
        extra="ignore",
    )
    API_V1_STR: str = "/api/v1"
    SECRET_KEY: str
    # 60 minutes * 24 hours * 8 days = 8 days
    ACCESS_TOKEN_EXPIRE_MINUTES: int = 60 * 24 * 8
    FRONTEND_HOST: str = "http://localhost:5173"
    FASTAPI_ENV: Literal["development"] | None = None

    PROJECT_NAME: str
    SENTRY_DSN: HttpUrl | None = None
    # Base URL of the OpenTelemetry Collector (OTLP/HTTP). Unset exports nothing.
    OTEL_EXPORTER_OTLP_ENDPOINT: str | None = None
    OTEL_SERVICE_NAME: str | None = None
    # "none" gives every feature flag its default. compose.yml sets "flagd".
    FLAGS_PROVIDER: Literal["flagd", "none"] = "none"
    FLAGD_HOST: str = "localhost"
    # flagd's sync port. The backend evaluates flags in process.
    FLAGD_PORT: int = 8015
    # Apps older than this get 426. MAJOR.MINOR.PATCH.
    MIN_SUPPORTED_APP_VERSION: str = "0.0.0"

    @field_validator("MIN_SUPPORTED_APP_VERSION")
    @classmethod
    def _require_app_version(cls, value: str) -> str:
        if parse_version(value) is None:
            raise ValueError("MIN_SUPPORTED_APP_VERSION must be MAJOR.MINOR.PATCH")
        return value

    CACHE_BACKEND: Literal["in_process", "valkey"] = "in_process"
    CACHE_MAX_ENTRIES: int = Field(default=10_000, gt=0)
    VALKEY_URL: str | None = None

    @model_validator(mode="after")
    def _require_valkey_url(self) -> Self:
        if self.CACHE_BACKEND == "valkey" and not self.VALKEY_URL:
            raise ValueError("CACHE_BACKEND=valkey needs VALKEY_URL")
        return self

    STORAGE_BACKEND: Literal["memory", "s3"] = "memory"
    S3_BUCKET: str | None = None
    S3_REGION: str = "us-east-1"
    S3_ENDPOINT_URL: str | None = None
    S3_PUBLIC_ENDPOINT_URL: str | None = None
    S3_ACCESS_KEY_ID: str | None = None
    S3_SECRET_ACCESS_KEY: str | None = None

    @model_validator(mode="after")
    def _require_s3_bucket(self) -> Self:
        if self.STORAGE_BACKEND == "s3" and not self.S3_BUCKET:
            raise ValueError("STORAGE_BACKEND=s3 needs S3_BUCKET")
        return self

    DATABASE_URL: PostgresDsn

    @field_validator("DATABASE_URL", mode="before")
    @classmethod
    def _use_psycopg_driver(cls, value: str | PostgresDsn) -> str:
        database_url = str(value)
        for scheme in ("postgres://", "postgresql://"):
            if database_url.startswith(scheme):
                return database_url.replace(scheme, "postgresql+psycopg://", 1)
        return database_url

    SMTP_TLS: bool = True
    SMTP_SSL: bool = False
    SMTP_PORT: int = 587
    SMTP_HOST: str | None = None
    SMTP_USER: str | None = None
    SMTP_PASSWORD: str | None = None
    EMAILS_FROM_EMAIL: EmailStr | None = None
    EMAILS_FROM_NAME: str | None = None

    @model_validator(mode="after")
    def _set_default_emails_from(self) -> Self:
        if not self.EMAILS_FROM_NAME:
            self.EMAILS_FROM_NAME = self.PROJECT_NAME
        return self

    EMAIL_RESET_TOKEN_EXPIRE_HOURS: int = 48

    @computed_field  # type: ignore[prop-decorator]
    @property
    def emails_enabled(self) -> bool:
        return bool(self.SMTP_HOST and self.EMAILS_FROM_EMAIL)

    EMAIL_TEST_USER: EmailStr = "test@example.com"
    FIRST_SUPERUSER: EmailStr
    FIRST_SUPERUSER_PASSWORD: str

    WORKER_QUEUES: str = "default"
    WORKER_CONCURRENCY: int = 8
    WORKER_POLL_INTERVAL: float = 1.0

    def _check_default_secret(self, var_name: str, value: str | None) -> None:
        if value == "changethis":
            message = (
                f'The value of {var_name} is "changethis", '
                "for security, please change it, at least for deployments."
            )
            if self.FASTAPI_ENV == "development":
                warnings.warn(message, stacklevel=1)
            else:
                raise ValueError(message)

    @model_validator(mode="after")
    def _enforce_non_default_secrets(self) -> Self:
        self._check_default_secret("SECRET_KEY", self.SECRET_KEY)
        self._check_default_secret("S3_SECRET_ACCESS_KEY", self.S3_SECRET_ACCESS_KEY)
        for host in self.DATABASE_URL.hosts():
            self._check_default_secret("DATABASE_URL password", host["password"])
        self._check_default_secret(
            "FIRST_SUPERUSER_PASSWORD", self.FIRST_SUPERUSER_PASSWORD
        )

        return self


settings = Settings()  # type: ignore # ty: ignore[unused-ignore-comment]
