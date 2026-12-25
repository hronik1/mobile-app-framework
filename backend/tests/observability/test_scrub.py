"""A database error quotes row values. They must not reach exported spans."""

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.exc import IntegrityError
from sqlmodel import Session

from app.core.config import settings
from app.resources.user import repo as user_repo
from app.resources.user.models import User
from tests.utils.otel import assert_errors_without, span_exporter

EMAIL = "victim@private.example"


@pytest.mark.usefixtures("traced_engine")
def test_duplicate_signup_keeps_the_email_out_of_spans(
    client: TestClient,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db.add(User(email=EMAIL, hashed_password="x"))
    db.commit()
    # As in a signup race, both requests pass the existence check.
    monkeypatch.setattr(user_repo, "get_user_by_email", lambda **_: None)
    spans = span_exporter()

    with pytest.raises(IntegrityError, match=EMAIL):
        client.post(
            f"{settings.API_V1_STR}/users/signup",
            json={"email": EMAIL, "password": "a-long-password"},
        )

    assert_errors_without(spans, EMAIL)
    assert any("IntegrityError" in s.to_json() for s in spans.get_finished_spans())
