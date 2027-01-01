import uuid

from fastapi.testclient import TestClient
from framework_core.outbox.models import OutboxEvent
from sqlmodel import Session, col, select

from app.core.config import settings
from tests.query_count import QueryBudget

API = settings.API_V1_STR


def _payload(**extra: object) -> dict[str, object]:
    data: dict[str, object] = {"title": "sample", "body": "sample"}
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
    extra.setdefault(
        "notebook_id",
        _create(client, headers, "/notebooks/", {"title": "sample"})["id"],
    )
    return _payload(**extra)


def test_create_note_rejects_invalid_input(
    client: TestClient, normal_user_token_headers: dict[str, str]
) -> None:
    data = _owned_payload(client, normal_user_token_headers, title="")
    response = client.post(
        f"{API}/notes/", headers=normal_user_token_headers, json=data
    )
    assert response.status_code == 422


def test_create_and_read_note(
    client: TestClient, normal_user_token_headers: dict[str, str]
) -> None:
    data = _owned_payload(client, normal_user_token_headers)
    created = _create(client, normal_user_token_headers, "/notes/", data)
    read = client.get(f"{API}/notes/{created['id']}", headers=normal_user_token_headers)
    assert read.status_code == 200, read.text
    assert read.json()["notebook_id"] == data.get("notebook_id")
    assert read.json()["tag_ids"] == []
    assert read.json()["notebook"]["id"] == data["notebook_id"]
    assert read.json()["tags"] == []
    listed = client.get(f"{API}/notes/", headers=normal_user_token_headers)
    assert listed.status_code == 200
    assert listed.json()["count"] >= 1
    assert "notebook" not in listed.json()["data"][0]


def test_note_cross_user_forbidden(
    client: TestClient,
    normal_user_token_headers: dict[str, str],
    superuser_token_headers: dict[str, str],
) -> None:
    data = _owned_payload(client, superuser_token_headers)
    created = _create(client, superuser_token_headers, "/notes/", data)
    response = client.get(
        f"{API}/notes/{created['id']}", headers=normal_user_token_headers
    )
    assert response.status_code == 403
    missing = client.get(
        f"{API}/notes/{uuid.uuid4()}", headers=normal_user_token_headers
    )
    assert missing.status_code == 404


def test_note_rejects_another_users_notebook(
    client: TestClient,
    normal_user_token_headers: dict[str, str],
    superuser_token_headers: dict[str, str],
) -> None:
    foreign = _create(
        client, superuser_token_headers, "/notebooks/", {"title": "sample"}
    )
    data = _owned_payload(client, normal_user_token_headers, notebook_id=foreign["id"])
    response = client.post(
        f"{API}/notes/", headers=normal_user_token_headers, json=data
    )
    assert response.status_code == 404
    nested = client.get(
        f"{API}/notebooks/{foreign['id']}/notes", headers=normal_user_token_headers
    )
    assert nested.status_code == 404


def test_note_notebook_delete_cascade(
    client: TestClient, normal_user_token_headers: dict[str, str], db: Session
) -> None:
    data = _owned_payload(client, normal_user_token_headers)
    created = _create(client, normal_user_token_headers, "/notes/", data)
    deleted = client.delete(
        f"{API}/notebooks/{data['notebook_id']}", headers=normal_user_token_headers
    )
    assert deleted.status_code == 200, deleted.text
    db.expire_all()
    read = client.get(f"{API}/notes/{created['id']}", headers=normal_user_token_headers)
    assert read.status_code == 404


def test_list_notebook_notes(
    client: TestClient, normal_user_token_headers: dict[str, str]
) -> None:
    data = _owned_payload(client, normal_user_token_headers)
    created = _create(client, normal_user_token_headers, "/notes/", data)
    listed = client.get(
        f"{API}/notebooks/{data['notebook_id']}/notes",
        headers=normal_user_token_headers,
    )
    assert listed.status_code == 200, listed.text
    assert [row["id"] for row in listed.json()["data"]] == [created["id"]]


def test_note_rejects_another_users_tag(
    client: TestClient,
    normal_user_token_headers: dict[str, str],
    superuser_token_headers: dict[str, str],
) -> None:
    foreign = _create(client, superuser_token_headers, "/tags/", {"name": "sample"})
    data = _owned_payload(client, normal_user_token_headers, tag_ids=[foreign["id"]])
    response = client.post(
        f"{API}/notes/", headers=normal_user_token_headers, json=data
    )
    assert response.status_code == 404


def test_note_tags_dedupe_and_replace(
    client: TestClient, normal_user_token_headers: dict[str, str]
) -> None:
    headers = normal_user_token_headers
    first = _create(client, headers, "/tags/", {"name": "sample"})["id"]
    second = _create(client, headers, "/tags/", {"name": "sample"})["id"]
    data = _owned_payload(client, headers, tag_ids=[first, first])
    created = _create(client, headers, "/notes/", data)
    assert created["tag_ids"] == [first]
    replaced = client.put(
        f"{API}/notes/{created['id']}/tags",
        headers=headers,
        json={"tag_ids": [second, second, first]},
    )
    assert replaced.status_code == 200, replaced.text
    assert sorted(replaced.json()["tag_ids"]) == sorted([second, first])
    cleared = client.put(
        f"{API}/notes/{created['id']}/tags", headers=headers, json={"tag_ids": []}
    )
    assert cleared.json()["tag_ids"] == []


def test_note_detail_query_count_is_constant(
    client: TestClient,
    normal_user_token_headers: dict[str, str],
    db: Session,
    assert_max_queries: QueryBudget,
) -> None:
    headers = normal_user_token_headers
    tags = [
        _create(client, headers, "/tags/", {"name": "sample"})["id"] for _ in range(5)
    ]
    data = _owned_payload(client, headers, tag_ids=tags)
    created = _create(client, headers, "/notes/", data)
    client.get(f"{API}/notes/{created['id']}", headers=headers)
    with assert_max_queries(db, 12) as statements:
        detail = client.get(f"{API}/notes/{created['id']}", headers=headers)
    assert detail.status_code == 200, detail.text
    assert statements


def test_create_note_writes_outbox_event(
    client: TestClient, normal_user_token_headers: dict[str, str], db: Session
) -> None:
    data = _owned_payload(client, normal_user_token_headers)
    created = _create(client, normal_user_token_headers, "/notes/", data)
    events = db.exec(
        select(OutboxEvent).where(col(OutboxEvent.type) == "note.created")
    ).all()
    assert [event.payload["note_id"] for event in events] == [created["id"]]
