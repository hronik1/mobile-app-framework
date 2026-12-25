import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings, settings
from app.min_version import APP_VERSION_HEADER

ROUTE = f"{settings.API_V1_STR}/users/me"
REFUSAL = {
    "detail": "App version is no longer supported. Please update.",
    "min_supported_app_version": "1.10.0",
}


@pytest.fixture(autouse=True)
def minimum(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "MIN_SUPPORTED_APP_VERSION", "1.10.0")


@pytest.mark.parametrize("version", ["1.9.9", "0.0.0", "1.9.0-beta.1", "1.2.3+45"])
def test_an_older_app_is_told_to_update(client: TestClient, version: str) -> None:
    response = client.get(ROUTE, headers={APP_VERSION_HEADER: version})
    assert response.status_code == 426
    assert response.json() == REFUSAL


@pytest.mark.parametrize(
    "version",
    [
        "1.10.0",
        "1.10.1",
        "2.0.0",
        "1.10.0-rc.1",
        # Not versions: a broken header must not lock an app out.
        "",
        "1.9",
        "v1.0.0",
        "one",
        "1" * 5000 + ".0.0",
    ],
)
def test_other_requests_reach_the_route(client: TestClient, version: str) -> None:
    # 401 is the route's own answer to a request with no token.
    assert client.get(ROUTE, headers={APP_VERSION_HEADER: version}).status_code == 401


def test_a_request_without_a_version_reaches_the_route(client: TestClient) -> None:
    assert client.get(ROUTE).status_code == 401


@pytest.mark.parametrize(
    "path",
    [
        f"{settings.API_V1_STR}/meta",
        f"{settings.API_V1_STR}/utils/health-check/",
        f"{settings.API_V1_STR}/openapi.json",
        "/docs",
        "/redoc",
    ],
)
def test_an_older_app_can_still_read_exempt_paths(
    client: TestClient, path: str
) -> None:
    response = client.get(path, headers={APP_VERSION_HEADER: "0.0.1"})
    assert response.status_code == 200


def test_the_refusal_has_cors_headers_and_a_request_id(client: TestClient) -> None:
    response = client.get(
        ROUTE,
        headers={APP_VERSION_HEADER: "1.0.0", "Origin": settings.FRONTEND_HOST},
    )
    assert response.status_code == 426
    assert response.headers["access-control-allow-origin"] == settings.FRONTEND_HOST
    assert response.headers["x-request-id"]


@pytest.mark.parametrize("value", ["1.2", "latest", ""])
def test_a_minimum_that_is_not_a_version_fails_startup(value: str) -> None:
    with pytest.raises(ValueError, match="MIN_SUPPORTED_APP_VERSION"):
        Settings(MIN_SUPPORTED_APP_VERSION=value)  # type: ignore[call-arg]
