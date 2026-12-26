import uuid

from fastapi.testclient import TestClient

from app.core.config import settings

API = settings.API_V1_STR


def _payload(**extra: object) -> dict[str, object]:
    data: dict[str, object] = {"title": "sample"}
    data.update(extra)
    return data


def _create(
    client: TestClient, headers: dict[str, str], path: str, data: dict[str, object]
) -> dict[str, object]:
    response = client.post(f"{API}{path}", headers=headers, json=data)
    assert response.status_code == 200, response.text
    body: dict[str, object] = response.json()
    return body


def _owned_payload(
    client: TestClient, headers: dict[str, str], **extra: object
) -> dict[str, object]:
    del client, headers
    return _payload(**extra)


def test_create_notebook_rejects_invalid_input(
    client: TestClient, normal_user_token_headers: dict[str, str]
) -> None:
    data = _owned_payload(client, normal_user_token_headers, title="")
    response = client.post(
        f"{API}/notebooks/", headers=normal_user_token_headers, json=data
    )
    assert response.status_code == 422


def test_create_and_read_notebook(
    client: TestClient, normal_user_token_headers: dict[str, str]
) -> None:
    data = _owned_payload(client, normal_user_token_headers)
    created = _create(client, normal_user_token_headers, "/notebooks/", data)
    read = client.get(
        f"{API}/notebooks/{created['id']}", headers=normal_user_token_headers
    )
    assert read.status_code == 200, read.text
    listed = client.get(f"{API}/notebooks/", headers=normal_user_token_headers)
    assert listed.status_code == 200
    assert listed.json()["count"] >= 1


def test_notebook_cross_user_forbidden(
    client: TestClient,
    normal_user_token_headers: dict[str, str],
    superuser_token_headers: dict[str, str],
) -> None:
    data = _owned_payload(client, superuser_token_headers)
    created = _create(client, superuser_token_headers, "/notebooks/", data)
    response = client.get(
        f"{API}/notebooks/{created['id']}", headers=normal_user_token_headers
    )
    assert response.status_code == 403
    missing = client.get(
        f"{API}/notebooks/{uuid.uuid4()}", headers=normal_user_token_headers
    )
    assert missing.status_code == 404
