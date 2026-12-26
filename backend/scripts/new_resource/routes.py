from scripts.new_resource.spec import ResourceSpec, plural, snake


def render_routes(spec: ResourceSpec) -> str:
    me = snake(spec.name)
    name = spec.name
    plural_name = plural(name)
    detail = f"{name}Detail" if spec.nests else f"{name}Public"
    schema_names = [
        f"{name}Create",
        f"{name}Public",
        f"{plural_name}Public",
        f"{name}Update",
    ]
    if spec.nests:
        schema_names.append(f"{name}Detail")
    for o in spec.many_to_many:
        schema_names.append(f"{name}{o}Ids")
    lines = [
        "import uuid",
        "from typing import Any",
        "",
        "from fastapi import APIRouter",
        "",
        "from app.api.deps import CurrentUser, SessionDep",
        f"from app.resources.{me}.schemas import (",
    ]
    for s in sorted(schema_names):
        lines.append(f"    {s},")
    lines.append(")")
    lines.append(f"from app.resources.{me}.service import {name}Service")
    if spec.many_to_many or spec.nests:
        lines.append(
            f"from app.resources.{me}.service import to_public as {me}_to_public"
        )
    lines.append("from app.schemas import Message")
    lines.append("")
    lines.append(f'router = APIRouter(prefix="/{plural(me)}", tags=["{plural(me)}"])')
    lines.append("")
    lines.append("")
    convert = (
        f"{me}_to_public"
        if (spec.many_to_many or spec.nests)
        else f"{name}Public.model_validate"
    )
    lines.append(f'@router.get("/", response_model={plural_name}Public)')
    lines.append(f"def read_{plural(me)}(")
    lines.append(
        "    session: SessionDep, current_user: CurrentUser, skip: int = 0, limit: int = 100"
    )
    lines.append(") -> Any:")
    lines.append(
        f"    rows, count = {name}Service(session).list_{plural(me)}(current_user, skip=skip, limit=limit)"
    )
    lines.append(
        f"    return {plural_name}Public(data=[{convert}(row) for row in rows], count=count)"
    )
    lines.append("")
    lines.append("")
    lines.append(f'@router.get("/{{id}}", response_model={detail})')
    lines.append(
        f"def read_{me}(session: SessionDep, current_user: CurrentUser, id: uuid.UUID) -> Any:"
    )
    lines.append(f"    return {name}Service(session).get(id, current_user)")
    lines.append("")
    lines.append("")
    lines.append(f'@router.post("/", response_model={name}Public)')
    lines.append(f"def create_{me}(")
    lines.append(
        f"    *, session: SessionDep, current_user: CurrentUser, {me}_in: {name}Create"
    )
    lines.append(") -> Any:")
    lines.append(f"    row = {name}Service(session).create({me}_in, current_user)")
    lines.append(
        f"    return {convert}(row)"
        if convert == f"{me}_to_public"
        else "    return row"
    )
    lines.append("")
    lines.append("")
    lines.append(f'@router.put("/{{id}}", response_model={name}Public)')
    lines.append(f"def update_{me}(")
    lines.append(
        f"    *, session: SessionDep, current_user: CurrentUser, id: uuid.UUID, {me}_in: {name}Update"
    )
    lines.append(") -> Any:")
    lines.append(f"    row = {name}Service(session).update(id, {me}_in, current_user)")
    lines.append(
        f"    return {convert}(row)"
        if convert == f"{me}_to_public"
        else "    return row"
    )
    lines.append("")
    for o in spec.many_to_many:
        on = snake(o)
        lines.append("")
        lines.append(
            f'@router.put("/{{id}}/{plural(on)}", response_model={name}Public)'
        )
        lines.append(f"def replace_{me}_{plural(on)}(")
        lines.append(
            f"    *, session: SessionDep, current_user: CurrentUser, id: uuid.UUID, body: {name}{o}Ids"
        )
        lines.append(") -> Any:")
        lines.append(
            f"    row = {name}Service(session).replace_{plural(on)}(id, body.{on}_ids, current_user)"
        )
        lines.append(f"    return {convert}(row)")
        lines.append("")
    lines.append("")
    lines.append('@router.delete("/{id}")')
    lines.append(
        f"def delete_{me}(session: SessionDep, current_user: CurrentUser, id: uuid.UUID) -> Message:"
    )
    lines.append(f"    {name}Service(session).delete(id, current_user)")
    lines.append(f'    return Message(message="{name} deleted successfully")')
    lines.append("")
    return "\n".join(lines)


def render_events(spec: ResourceSpec) -> str:
    me = snake(spec.name)
    return f'''import logging

from sqlmodel import Session

from app.outbox import Event, event_type, handler

logger = logging.getLogger(__name__)

{me.upper()}_CREATED = event_type("{me}.created")


@handler({me.upper()}_CREATED.name)
def log_{me}_created(event: Event, _session: Session) -> None:
    logger.info("{me} %s created", event.payload["{me}_id"])
'''


def parent_child_route(parent: str, spec: ResourceSpec) -> str:
    me = snake(spec.name)
    convert = (
        f"{me}_to_public"
        if spec.many_to_many or spec.nests
        else f"{spec.name}Public.model_validate"
    )
    parent_name = snake(parent)
    plural_name = plural(spec.name)
    return f"""

@router.get("/{{id}}/{plural(me)}", response_model={plural_name}Public)
def read_{parent_name}_{plural(me)}(
    session: SessionDep,
    current_user: CurrentUser,
    id: uuid.UUID,
    skip: int = 0,
    limit: int = 100,
) -> Any:
    rows, count = {spec.name}Service(session).list_for_{parent_name}(
        id, current_user, skip=skip, limit=limit
    )
    return {plural_name}Public(
        data=[{convert}(row) for row in rows], count=count
    )
"""
