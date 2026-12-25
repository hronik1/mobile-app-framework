import pytest
from pydantic import ValidationError

from app.core.config import Settings, settings


def test_the_valkey_backend_needs_a_url() -> None:
    values = settings.model_dump(exclude={"emails_enabled"})
    values.update(CACHE_BACKEND="valkey", VALKEY_URL=None)

    with pytest.raises(ValidationError, match="VALKEY_URL"):
        Settings.model_validate(values)
