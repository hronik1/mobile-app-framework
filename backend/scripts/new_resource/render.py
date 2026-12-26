from scripts.new_resource.spec import (
    ON_DELETE,
    FieldSpec,
    ResourceSpec,
    plural,
    snake,
)

PY_TYPES = {
    "str": "str",
    "text": "str",
    "int": "int",
    "float": "float",
    "bool": "bool",
    "datetime": "datetime",
    "uuid": "uuid.UUID",
    "json": "dict[str, Any]",
}

LAZY = 'sa_relationship_kwargs={"lazy": "raise"}'


def literal(f: FieldSpec) -> str:
    value = f.default
    if f.type in ("str", "text", "datetime", "uuid"):
        return repr(value)
    if f.type == "bool":
        return "True" if value.lower() in ("true", "1") else "False"
    if f.type == "json":
        return "None" if value == "" else value
    return value or "0"


def annotation(f: FieldSpec) -> str:
    base = PY_TYPES[f.type]
    return f"{base} | None" if f.nullable else base


def column_args(f: FieldSpec, *, for_table: bool) -> str:
    args: list[str] = []
    if f.has_default:
        args.append(f"default={literal(f)}")
    elif f.nullable:
        args.append("default=None")
    if f.type == "str":
        args.append("max_length=255")
        if for_table:
            args.append("sa_type=Text")
        if not f.nullable and not (f.has_default and f.default == ""):
            args.append("min_length=1")
    if f.type == "text" and for_table:
        args.append("sa_type=Text")
    if f.type == "json" and for_table:
        args.append("sa_type=JSONB")
    if f.nullable:
        args.append("nullable=True")
    return ", ".join(args)


def field_line(f: FieldSpec, *, optional: bool, for_table: bool) -> str:
    ann = annotation(f)
    args = column_args(f, for_table=for_table)
    if optional:
        if not f.nullable:
            ann = f"{PY_TYPES[f.type]} | None"
        if "default=" not in args:
            args = "default=None" + (", " + args if args else "")
    if args:
        return f"    {f.name}: {ann} = Field({args})"
    return f"    {f.name}: {ann}"


def link_class(spec: ResourceSpec, other: str) -> str:
    return spec.name + other


def imports_for_fields(spec: ResourceSpec, *, table: bool) -> list[str]:
    lines: list[str] = []
    types = {f.type for f in spec.fields}
    if "datetime" in types:
        lines.append("from datetime import datetime")
    if "json" in types:
        lines.append("from typing import Any")
    sa = []
    if table and types & {"text", "str"}:
        sa.append("Text")
    if sa:
        lines.append(f"from sqlalchemy import {', '.join(sa)}")
    if table and "json" in types:
        lines.append("from sqlalchemy.dialects.postgresql import JSONB")
    return lines


def render_models(spec: ResourceSpec) -> str:
    me = snake(spec.name)
    lines: list[str] = ["import uuid", "from datetime import datetime"]
    lines += [
        line
        for line in imports_for_fields(spec, table=True)
        if line != "from datetime import datetime"
    ]
    related = [p.name for p in spec.parents] + spec.many_to_many
    lines.append("")
    sqlmodel = ["Field", "SQLModel"]
    if spec.owner or related:
        sqlmodel = ["Field", "Relationship", "SQLModel"]
    lines.append(f"from sqlmodel import {', '.join(sqlmodel)}")
    lines.append("")
    if spec.owner:
        lines.append("from app.resources.user.models import User, get_datetime_utc")
    else:
        lines.append("from app.resources.user.models import get_datetime_utc")
    runtime = [p.name for p in spec.parents if p.nullable]
    typed = [name for name in related if name not in runtime]
    for name in runtime:
        lines.append(f"from app.resources.{snake(name)}.models import {name}")
    if typed:
        lines.append("from typing import TYPE_CHECKING")
        lines.append("")
        lines.append("if TYPE_CHECKING:")
        for name in typed:
            lines.append(f"    from app.resources.{snake(name)}.models import {name}")
    lines.append("")
    lines.append("")
    for other in spec.many_to_many:
        them = snake(other)
        lines.append(f"class {link_class(spec, other)}(SQLModel, table=True):")
        lines.append(f'    __tablename__ = "{me}_{them}"')
        lines.append(
            f"    {me}_id: uuid.UUID = Field("
            f'foreign_key="{me}.id", ondelete="CASCADE", primary_key=True)'
        )
        lines.append(
            f"    {them}_id: uuid.UUID = Field("
            f'foreign_key="{them}.id", ondelete="CASCADE", primary_key=True, index=True)'
        )
        lines.append("")
        lines.append("")
    lines.append(f"class {spec.name}(SQLModel, table=True):")
    lines.append(
        "    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)"
    )
    for f in spec.fields:
        lines.append(field_line(f, optional=False, for_table=True))
    lines.append(
        "    created_at: datetime | None = Field(default_factory=get_datetime_utc)"
    )
    if spec.owner:
        lines.append("    owner_id: uuid.UUID = Field(")
        lines.append(
            '        foreign_key="user.id", nullable=False, ondelete="CASCADE", index=True'
        )
        lines.append("    )")
    for p in spec.parents:
        col = f"{snake(p.name)}_id"
        null = ", nullable=True" if p.nullable else ""
        lines.append(f"    {col}: uuid.UUID{' | None' if p.nullable else ''} = Field(")
        lines.append(
            f'        foreign_key="{snake(p.name)}.id"{null}, '
            f'ondelete="{ON_DELETE[p.on_delete]}", index=True'
        )
        lines.append("    )")
    if spec.owner:
        lines.append(
            f'    owner: User | None = Relationship(back_populates="{plural(me)}")'
        )
    for p in spec.parents:
        rel = snake(p.name)
        opt = " | None" if p.nullable else ""
        lines.append(
            f'    {rel}: "{p.name}{opt}" = Relationship(back_populates="{plural(me)}", {LAZY})'
        )
    for other in spec.many_to_many:
        rel = plural(snake(other))
        lines.append(
            f'    {rel}: list["{other}"] = Relationship('
            f'back_populates="{plural(me)}", link_model={link_class(spec, other)}, {LAZY})'
        )
    for other in spec.many_to_many:
        rel = plural(snake(other))
        lines.append("")
        lines.append("    @property")
        lines.append(f"    def {snake(other)}_ids(self) -> list[uuid.UUID]:")
        lines.append(f"        return [item.id for item in self.{rel}]")
    if related:
        lines.insert(1, "from importlib import import_module")
        lines.append("")
        for name in related:
            lines.append(f'import_module("app.resources.{snake(name)}.models")')
    lines.append("")
    return "\n".join(lines)
