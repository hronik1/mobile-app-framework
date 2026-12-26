from scripts.new_resource.spec import (
    FieldSpec,
    ParentSpec,
    ResourceSpec,
    plural,
    snake,
)

SAMPLES = {
    "str": '"sample"',
    "text": '"sample"',
    "int": "1",
    "float": "1.5",
    "bool": "True",
    "datetime": '"2026-01-01T00:00:00Z"',
    "uuid": '"00000000-0000-4000-8000-000000000001"',
    "json": "{}",
}


def payload_fields(spec: ResourceSpec) -> str:
    return ", ".join(f'"{f.name}": {SAMPLES[f.type]}' for f in spec.fields)


def invalid_field(spec: ResourceSpec) -> FieldSpec:
    for f in spec.fields:
        if f.type == "str" and not f.nullable and not f.has_default:
            return f
    return spec.fields[0]


def _parent_lines(
    parent: ParentSpec, parent_name: str, parent_fields: dict[str, str]
) -> list[str]:
    headers = "normal_user_token_headers"
    if not parent.nullable:
        return [f"    data = _owned_payload(client, {headers})"]
    return [
        f'    {parent_name} = _create(client, {headers}, "/{plural(parent_name)}/", {parent_fields[parent.name]})',
        f'    data = _owned_payload(client, {headers}, {parent_name}_id={parent_name}["id"])',
    ]


def _nested_parent_lines(
    spec: ResourceSpec, parent_fields: dict[str, str]
) -> list[str]:
    headers = "normal_user_token_headers"
    nullable = [p for p in spec.parents if p.nullable and snake(p.name) in spec.nests]
    if not nullable:
        return [f"    data = _owned_payload(client, {headers})"]
    lines = []
    args = []
    for p in nullable:
        parent_name = snake(p.name)
        lines.append(
            f'    {parent_name} = _create(client, {headers}, "/{plural(parent_name)}/", {parent_fields[p.name]})'
        )
        args.append(f'{parent_name}_id={parent_name}["id"]')
    lines.append(f"    data = _owned_payload(client, {headers}, {', '.join(args)})")
    return lines


def _delete_lines(parent: ParentSpec, parent_name: str, parent_ref: str) -> list[str]:
    call = (
        f'client.delete(f"{{API}}/{plural(parent_name)}/{{{parent_ref}}}", '
        "headers=normal_user_token_headers)"
    )
    if parent.on_delete == "restrict":
        return [
            "    with pytest.raises(IntegrityError):",
            f"        {call}",
            "    db.rollback()",
        ]
    return [
        f"    deleted = {call}",
        "    assert deleted.status_code == 200, deleted.text",
        "    db.expire_all()",
    ]


def render_tests(spec: ResourceSpec, parent_fields: dict[str, str]) -> str:
    me = snake(spec.name)
    base = plural(me)
    required_parents = [p for p in spec.parents if not p.nullable]
    lines = ["import uuid", ""]
    if any(p.on_delete == "restrict" for p in spec.parents):
        lines += ["import pytest", "from sqlalchemy.exc import IntegrityError", ""]
    lines += [
        "from fastapi.testclient import TestClient",
        "from sqlmodel import Session, col, select",
        "",
        "from app.core.config import settings",
    ]
    if spec.event:
        lines.append("from app.outbox.models import OutboxEvent")
    if spec.nests:
        lines.append("from tests.query_count import QueryBudget")
    lines += [
        "",
        "API = settings.API_V1_STR",
        "",
        "",
        "def _payload(**extra: object) -> dict[str, object]:",
        f"    data: dict[str, object] = {{{payload_fields(spec)}}}",
        "    data.update(extra)",
        "    return data",
        "",
        "",
        "def _create(",
        "    client: TestClient, headers: dict[str, str], path: str, data: dict[str, object]",
        ") -> dict[str, object]:",
        '    response = client.post(f"{API}{path}", headers=headers, json=data)',
        "    assert response.status_code == 200, response.text",
        "    body: dict[str, object] = response.json()",
        "    return body",
        "",
        "",
        "def _owned_payload(",
        "    client: TestClient, headers: dict[str, str], **extra: object",
        ") -> dict[str, object]:",
    ]
    for p in required_parents:
        parent_name = snake(p.name)
        lines.append(
            f'    extra.setdefault("{parent_name}_id", _create(client, headers, "/{plural(parent_name)}/", {parent_fields[p.name]})["id"])'
        )
    if not required_parents:
        lines.append("    del client, headers")
    lines += [
        "    return _payload(**extra)",
        "",
        "",
        f"def test_create_{me}_rejects_invalid_input(",
        "    client: TestClient, normal_user_token_headers: dict[str, str]",
        ") -> None:",
    ]
    bad = invalid_field(spec)
    bad_value = '""' if bad.type in ("str", "text") else '"not-a-valid-value"'
    lines += [
        f"    data = _owned_payload(client, normal_user_token_headers, {bad.name}={bad_value})",
        f'    response = client.post(f"{{API}}/{base}/", headers=normal_user_token_headers, json=data)',
        "    assert response.status_code == 422",
        "",
        "",
        f"def test_create_and_read_{me}(",
        "    client: TestClient, normal_user_token_headers: dict[str, str]",
        ") -> None:",
        *_nested_parent_lines(spec, parent_fields),
        f'    created = _create(client, normal_user_token_headers, "/{base}/", data)',
        f"    read = client.get(f\"{{API}}/{base}/{{created['id']}}\", headers=normal_user_token_headers)",
        "    assert read.status_code == 200, read.text",
    ]
    for p in spec.parents:
        lines.append(
            f'    assert read.json()["{snake(p.name)}_id"] == data.get("{snake(p.name)}_id")'
        )
    for o in spec.many_to_many:
        lines.append(f'    assert read.json()["{snake(o)}_ids"] == []')
    if spec.nests:
        for p in spec.parents:
            if snake(p.name) in spec.nests:
                lines.append(
                    f'    assert read.json()["{snake(p.name)}"]["id"] == data["{snake(p.name)}_id"]'
                )
        for o in spec.many_to_many:
            if plural(snake(o)) in spec.nests:
                lines.append(f'    assert read.json()["{plural(snake(o))}"] == []')
    lines += [
        f'    listed = client.get(f"{{API}}/{base}/", headers=normal_user_token_headers)',
        "    assert listed.status_code == 200",
        '    assert listed.json()["count"] >= 1',
    ]
    if spec.nests:
        for p in spec.parents:
            if snake(p.name) in spec.nests:
                lines.append(
                    f'    assert "{snake(p.name)}" not in listed.json()["data"][0]'
                )
    lines += [
        "",
        "",
        f"def test_{me}_cross_user_forbidden(",
        "    client: TestClient,",
        "    normal_user_token_headers: dict[str, str],",
        "    superuser_token_headers: dict[str, str],",
        ") -> None:",
        "    data = _owned_payload(client, superuser_token_headers)",
        f'    created = _create(client, superuser_token_headers, "/{base}/", data)',
        f"    response = client.get(f\"{{API}}/{base}/{{created['id']}}\", headers=normal_user_token_headers)",
        "    assert response.status_code == 403",
        f'    missing = client.get(f"{{API}}/{base}/{{uuid.uuid4()}}", headers=normal_user_token_headers)',
        "    assert missing.status_code == 404",
        "",
    ]
    for p in spec.parents:
        parent_name = snake(p.name)
        parent_ref = (
            f"{parent_name}['id']" if p.nullable else f"data['{parent_name}_id']"
        )
        lines += [
            "",
            f"def test_{me}_rejects_another_users_{parent_name}(",
            "    client: TestClient,",
            "    normal_user_token_headers: dict[str, str],",
            "    superuser_token_headers: dict[str, str],",
            ") -> None:",
            f'    foreign = _create(client, superuser_token_headers, "/{plural(parent_name)}/", {parent_fields[p.name]})',
            f'    data = _owned_payload(client, normal_user_token_headers, {parent_name}_id=foreign["id"])',
            f'    response = client.post(f"{{API}}/{base}/", headers=normal_user_token_headers, json=data)',
            "    assert response.status_code == 404",
            f"    nested = client.get(f\"{{API}}/{plural(parent_name)}/{{foreign['id']}}/{base}\", headers=normal_user_token_headers)",
            "    assert nested.status_code == 404",
            "",
            "",
            f"def test_{me}_{parent_name}_delete_{p.on_delete.replace('-', '_')}(",
            "    client: TestClient, normal_user_token_headers: dict[str, str], db: Session",
            ") -> None:",
            *_parent_lines(p, parent_name, parent_fields),
            f'    created = _create(client, normal_user_token_headers, "/{base}/", data)',
            *_delete_lines(p, parent_name, parent_ref),
            f"    read = client.get(f\"{{API}}/{base}/{{created['id']}}\", headers=normal_user_token_headers)",
        ]
        if p.on_delete == "cascade":
            lines.append("    assert read.status_code == 404")
        elif p.on_delete == "set-null":
            lines.append("    assert read.status_code == 200, read.text")
            lines.append(f'    assert read.json()["{parent_name}_id"] is None')
        else:
            lines.append("    assert read.status_code == 200, read.text")
        lines += [
            "",
            "",
            f"def test_list_{parent_name}_{base}(",
            "    client: TestClient, normal_user_token_headers: dict[str, str]",
            ") -> None:",
            *_parent_lines(p, parent_name, parent_fields),
            f'    created = _create(client, normal_user_token_headers, "/{base}/", data)',
            f'    listed = client.get(f"{{API}}/{plural(parent_name)}/{{{parent_ref}}}/{base}", headers=normal_user_token_headers)',
            "    assert listed.status_code == 200, listed.text",
            '    assert [row["id"] for row in listed.json()["data"]] == [created["id"]]',
            "",
        ]
    for o in spec.many_to_many:
        on = snake(o)
        ons = plural(on)
        lines += [
            "",
            f"def test_{me}_rejects_another_users_{on}(",
            "    client: TestClient,",
            "    normal_user_token_headers: dict[str, str],",
            "    superuser_token_headers: dict[str, str],",
            ") -> None:",
            f'    foreign = _create(client, superuser_token_headers, "/{ons}/", {parent_fields[o]})',
            f'    data = _owned_payload(client, normal_user_token_headers, {on}_ids=[foreign["id"]])',
            f'    response = client.post(f"{{API}}/{base}/", headers=normal_user_token_headers, json=data)',
            "    assert response.status_code == 404",
            "",
            "",
            f"def test_{me}_{ons}_dedupe_and_replace(",
            "    client: TestClient, normal_user_token_headers: dict[str, str]",
            ") -> None:",
            "    headers = normal_user_token_headers",
            f'    first = _create(client, headers, "/{ons}/", {parent_fields[o]})["id"]',
            f'    second = _create(client, headers, "/{ons}/", {parent_fields[o]})["id"]',
            f"    data = _owned_payload(client, headers, {on}_ids=[first, first])",
            f'    created = _create(client, headers, "/{base}/", data)',
            f'    assert created["{on}_ids"] == [first]',
            f'    replaced = client.put(f"{{API}}/{base}/{{created[\'id\']}}/{ons}", headers=headers, json={{"{on}_ids": [second, second, first]}})',
            "    assert replaced.status_code == 200, replaced.text",
            f'    assert sorted(replaced.json()["{on}_ids"]) == sorted([second, first])',
            f'    cleared = client.put(f"{{API}}/{base}/{{created[\'id\']}}/{ons}", headers=headers, json={{"{on}_ids": []}})',
            f'    assert cleared.json()["{on}_ids"] == []',
            "",
        ]
    if spec.nests:
        lines += [
            "",
            f"def test_{me}_detail_query_count_is_constant(",
            "    client: TestClient,",
            "    normal_user_token_headers: dict[str, str],",
            "    db: Session,",
            "    assert_max_queries: QueryBudget,",
            ") -> None:",
            "    headers = normal_user_token_headers",
        ]
        for o in spec.many_to_many:
            on = snake(o)
            lines.append(
                f'    tags = [_create(client, headers, "/{plural(on)}/", {parent_fields[o]})["id"] for _ in range(5)]'
            )
            lines.append(f"    data = _owned_payload(client, headers, {on}_ids=tags)")
        if not spec.many_to_many:
            lines.append("    data = _owned_payload(client, headers)")
        lines += [
            f'    created = _create(client, headers, "/{base}/", data)',
            f"    client.get(f\"{{API}}/{base}/{{created['id']}}\", headers=headers)",
            "    with assert_max_queries(db, DETAIL_QUERY_BUDGET) as statements:",
            f"        detail = client.get(f\"{{API}}/{base}/{{created['id']}}\", headers=headers)",
            "    assert detail.status_code == 200, detail.text",
            "    assert statements",
            "",
        ]
    if spec.event:
        lines += [
            "",
            f"def test_create_{me}_writes_outbox_event(client: TestClient, normal_user_token_headers: dict[str, str], db: Session) -> None:",
            "    data = _owned_payload(client, normal_user_token_headers)",
            f'    created = _create(client, normal_user_token_headers, "/{base}/", data)',
            f'    events = db.exec(select(OutboxEvent).where(col(OutboxEvent.type) == "{me}.created")).all()',
            f'    assert [event.payload["{me}_id"] for event in events] == [created["id"]]',
            "",
        ]
    text = "\n".join(lines) + "\n"
    if spec.nests:
        text = text.replace("DETAIL_QUERY_BUDGET", "12")
    if "Session" not in text.split("def ")[0] or "db: Session" not in text:
        if "db: Session" not in text:
            text = text.replace("from sqlmodel import Session, col, select\n", "")
    if "select(OutboxEvent)" not in text and "col, select" in text:
        text = text.replace(
            "from sqlmodel import Session, col, select", "from sqlmodel import Session"
        )
    if "uuid.uuid4" not in text:
        text = text.replace("import uuid\n\n", "")
    return text


def parent_payload(models_source: str, name: str) -> str:
    import ast

    tree = ast.parse(models_source)
    values: list[str] = []
    for node in tree.body:
        if not isinstance(node, ast.ClassDef) or node.name != name:
            continue
        for stmt in node.body:
            if not isinstance(stmt, ast.AnnAssign) or not isinstance(
                stmt.target, ast.Name
            ):
                continue
            field = stmt.target.id
            if field in ("id", "owner_id", "created_at") or field.endswith("_id"):
                continue
            if stmt.value is not None and "default" in ast.unparse(stmt.value):
                continue
            annotation = ast.unparse(stmt.annotation)
            kind = {
                "str": '"sample"',
                "int": "1",
                "float": "1.5",
                "bool": "True",
                "datetime": '"2026-01-01T00:00:00Z"',
                "uuid.UUID": '"00000000-0000-4000-8000-000000000001"',
            }.get(annotation.replace(" | None", ""))
            if kind is None:
                continue
            values.append(f'"{field}": {kind}')
    return "{" + ", ".join(values) + "}"
