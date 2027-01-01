from collections.abc import Callable
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient
from openfeature.evaluation_context import EvaluationContext
from openfeature.flag_evaluation import FlagResolutionDetails
from openfeature.provider.in_memory_provider import InMemoryFlag
from sqlmodel import Session

from app.core.config import Settings, settings
from app.core.security import create_access_token
from app.flags import INTERNAL_EXAMPLE, WELCOME_BANNER
from app.resources.user.models import User
from app.utils import generate_password_reset_token
from tests.utils.flags import SetFlags
from tests.utils.user import create_random_user

META = f"{settings.API_V1_STR}/meta"


def _who(
    flag: InMemoryFlag[str], context: EvaluationContext
) -> FlagResolutionDetails[str]:
    if not context.targeting_key:
        return FlagResolutionDetails(value=flag.variants[flag.default_variant])
    attributes = context.attributes
    assert attributes["user_id"] == context.targeting_key
    return FlagResolutionDetails(
        value=f"{context.targeting_key} {attributes['is_superuser']}"
    )


@pytest.fixture
def targeted(flags: SetFlags) -> None:
    flags(
        {
            WELCOME_BANNER.key: InMemoryFlag(
                "anonymous", {"anonymous": "anonymous"}, context_evaluator=_who
            ),
            INTERNAL_EXAMPLE.key: True,
        }
    )


def _banner(client: TestClient, token: str | None = None) -> str:
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    response = client.get(META, headers=headers)
    assert response.status_code == 200
    banner: str = response.json()["flags"][WELCOME_BANNER.key]
    return banner


def test_meta_has_the_versions_and_only_public_flags(
    client: TestClient, flags: SetFlags, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "MIN_SUPPORTED_APP_VERSION", "1.4.0")
    monkeypatch.setattr(settings, "IMAGE_DIGEST", None)
    flags({WELCOME_BANNER.key: "Hi", INTERNAL_EXAMPLE.key: True})

    assert client.get(META).json() == {
        "api_version": "v1",
        "min_supported_app_version": "1.4.0",
        "flags": {WELCOME_BANNER.key: "Hi"},
    }


@pytest.mark.parametrize(
    ("digest", "expected"),
    [
        (None, None),
        ("sha256:" + "a" * 64, "sha256:" + "a" * 64),
    ],
    ids=["unset", "set"],
)
def test_meta_reports_the_image_digest_from_the_environment(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    digest: str | None,
    expected: str | None,
) -> None:
    if digest is None:
        monkeypatch.delenv("IMAGE_DIGEST", raising=False)
    else:
        monkeypatch.setenv("IMAGE_DIGEST", digest)
    configured = Settings()
    monkeypatch.setattr(settings, "IMAGE_DIGEST", configured.IMAGE_DIGEST)

    response = client.get(META)

    assert response.status_code == 200
    if expected is None:
        assert "image_digest" not in response.json()
    else:
        assert response.json()["image_digest"] == expected


@pytest.mark.usefixtures("targeted")
def test_a_signed_in_user_gets_their_own_flags(client: TestClient, db: Session) -> None:
    user = create_random_user(db)
    token = create_access_token(user.id, timedelta(minutes=5))

    assert _banner(client) == "anonymous"
    assert _banner(client, token) == f"{user.id} False"


def _expired(user: User) -> str:
    return create_access_token(user.id, timedelta(minutes=-1))


def _inactive(user: User) -> str:
    user.is_active = False
    return create_access_token(user.id, timedelta(minutes=5))


@pytest.mark.usefixtures("targeted")
@pytest.mark.parametrize(
    "bad_token",
    [
        lambda _: "not-a-jwt",
        _expired,
        _inactive,
        lambda _: create_access_token(
            "00000000-0000-0000-0000-000000000000", timedelta(minutes=5)
        ),
        lambda user: generate_password_reset_token(user.email),
    ],
    ids=["garbage", "expired", "inactive user", "no such user", "reset token"],
)
def test_a_bad_session_never_blocks_the_launch_check(
    client: TestClient, db: Session, bad_token: Callable[[User], str]
) -> None:
    user = create_random_user(db)
    token = bad_token(user)
    db.add(user)
    db.commit()

    assert _banner(client, token) == "anonymous"


def test_a_reset_token_does_not_sign_in(client: TestClient, db: Session) -> None:
    token = generate_password_reset_token(create_random_user(db).email)
    response = client.get(
        f"{settings.API_V1_STR}/users/me",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert response.status_code == 403
