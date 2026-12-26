from scripts.new_resource.render import field_line, imports_for_fields
from scripts.new_resource.spec import ResourceSpec, plural, snake


def _ids(spec: ResourceSpec) -> list[str]:
    return [f"{snake(p.name)}_id" for p in spec.parents] + [
        f"{snake(o)}_ids" for o in spec.many_to_many
    ]


def render_schemas(spec: ResourceSpec) -> str:
    lines = ["import uuid"]
    lines += imports_for_fields(spec, table=False)
    if any(f.type == "datetime" for f in spec.fields) or True:
        if "from datetime import datetime" not in lines:
            lines.append("from datetime import datetime")
    lines.append("")
    lines.append("from sqlmodel import Field, SQLModel")
    lines.append("")
    for p in spec.parents:
        if snake(p.name) in spec.nests:
            lines.append(
                f"from app.resources.{snake(p.name)}.schemas import {p.name}Public"
            )
    for o in spec.many_to_many:
        if plural(snake(o)) in spec.nests:
            lines.append(f"from app.resources.{snake(o)}.schemas import {o}Public")
    lines.append("")
    lines.append("")
    lines.append(f"class {spec.name}Base(SQLModel):")
    for f in spec.fields:
        lines.append(field_line(f, optional=False, for_table=False))
    lines.append("")
    lines.append("")
    lines.append(f"class {spec.name}Create({spec.name}Base):")
    extra = []
    for p in spec.parents:
        col = f"{snake(p.name)}_id"
        if p.nullable:
            extra.append(f"    {col}: uuid.UUID | None = None")
        else:
            extra.append(f"    {col}: uuid.UUID")
    for o in spec.many_to_many:
        extra.append(f"    {snake(o)}_ids: list[uuid.UUID] = []")
    lines += extra or ["    pass"]
    lines.append("")
    lines.append("")
    lines.append(f"class {spec.name}Update(SQLModel):")
    for f in spec.fields:
        lines.append(field_line(f, optional=True, for_table=False))
    for p in spec.parents:
        lines.append(f"    {snake(p.name)}_id: uuid.UUID | None = None")
    for o in spec.many_to_many:
        lines.append(f"    {snake(o)}_ids: list[uuid.UUID] | None = None")
    if not spec.fields and not spec.parents and not spec.many_to_many:
        lines.append("    pass")
    lines.append("")
    lines.append("")
    lines.append(f"class {spec.name}Public({spec.name}Base):")
    lines.append("    id: uuid.UUID")
    if spec.owner:
        lines.append("    owner_id: uuid.UUID")
    lines.append("    created_at: datetime | None = None")
    for p in spec.parents:
        col = f"{snake(p.name)}_id"
        lines.append(f"    {col}: uuid.UUID{' | None' if p.nullable else ''}")
    for o in spec.many_to_many:
        lines.append(f"    {snake(o)}_ids: list[uuid.UUID] = []")
    if spec.nests:
        lines.append("")
        lines.append("")
        lines.append(f"class {spec.name}Detail({spec.name}Public):")
        for p in spec.parents:
            if snake(p.name) in spec.nests:
                opt = " | None" if p.nullable else ""
                lines.append(f"    {snake(p.name)}: {p.name}Public{opt}")
        for o in spec.many_to_many:
            if plural(snake(o)) in spec.nests:
                lines.append(f"    {plural(snake(o))}: list[{o}Public]")
    for o in spec.many_to_many:
        lines.append("")
        lines.append("")
        lines.append(f"class {spec.name}{o}Ids(SQLModel):")
        lines.append(f"    {snake(o)}_ids: list[uuid.UUID]")
    lines.append("")
    lines.append("")
    lines.append(f"class {plural(spec.name)}Public(SQLModel):")
    lines.append(f"    data: list[{spec.name}Public]")
    lines.append("    count: int")
    lines.append("")
    return "\n".join(lines)


def render_repo(spec: ResourceSpec) -> str:
    me = snake(spec.name)
    return f'''from sqlmodel import col

from app.db.owned_repository import OwnedRepository
from app.resources.{me}.models import {spec.name}
from app.resources.{me}.schemas import {spec.name}Create, {spec.name}Update


class {spec.name}Repository(OwnedRepository[{spec.name}, {spec.name}Create, {spec.name}Update]):
    model = {spec.name}
    not_found_detail = "{spec.name} not found"
    newest_first = col({spec.name}.created_at).desc()
'''
