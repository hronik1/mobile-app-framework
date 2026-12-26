import ast
from pathlib import Path
from typing import Any

from jinja2 import Environment, FileSystemLoader, StrictUndefined

from scripts.new_resource.spec import (
    ON_DELETE,
    FieldSpec,
    ResourceSpec,
    plural,
    snake,
)

TEMPLATES_DIR = Path(__file__).resolve().parent / "templates"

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

ENV = Environment(
    loader=FileSystemLoader(TEMPLATES_DIR),
    trim_blocks=True,
    lstrip_blocks=True,
    keep_trailing_newline=True,
    undefined=StrictUndefined,
)
ENV.filters["snake"] = snake
ENV.filters["plural"] = plural


def link_class(spec: ResourceSpec, other: str) -> str:
    return spec.name + other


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


def imports_for_fields(spec: ResourceSpec, *, table: bool) -> list[str]:
    found: list[str] = []
    types = {f.type for f in spec.fields}
    if "datetime" in types:
        found.append("from datetime import datetime")
    if "json" in types:
        found.append("from typing import Any")
    if table and types & {"text", "str"}:
        found.append("from sqlalchemy import Text")
    if table and "json" in types:
        found.append("from sqlalchemy.dialects.postgresql import JSONB")
    return found


def render(template: str, context: dict[str, Any]) -> str:
    return ENV.get_template(template).render(context)


def base_context(spec: ResourceSpec) -> dict[str, Any]:
    me = snake(spec.name)
    converts = bool(spec.many_to_many or spec.nests)
    return {
        "name": spec.name,
        "me": me,
        "plural": plural(me),
        "plural_name": plural(spec.name),
        "owner": spec.owner,
        "event": spec.event,
        "nests": spec.nests,
        "lazy": LAZY,
        "converts": converts,
        "convert": f"{me}_to_public"
        if converts
        else f"{spec.name}Public.model_validate",
    }


def relation_context(spec: ResourceSpec) -> dict[str, Any]:
    parents = [
        {
            "name": p.name,
            "snake": snake(p.name),
            "plural": plural(snake(p.name)),
            "nullable": p.nullable,
            "nested": snake(p.name) in spec.nests,
            "on_delete": ON_DELETE[p.on_delete],
            "mode": p.on_delete.replace("-", "_"),
            "cascade": p.on_delete == "cascade",
            "restrict": p.on_delete == "restrict",
            "ref": f"{snake(p.name)}['id']"
            if p.nullable
            else f"data['{snake(p.name)}_id']",
        }
        for p in spec.parents
    ]
    many = [
        {
            "name": o,
            "snake": snake(o),
            "plural": plural(snake(o)),
            "nested": plural(snake(o)) in spec.nests,
            "load": f"selectinload(cast(Any, {spec.name}.{plural(snake(o))}))",
        }
        for o in spec.many_to_many
    ]
    return {"parents": parents, "many_to_many": many}


def models_context(spec: ResourceSpec) -> dict[str, Any]:
    related = [p.name for p in spec.parents] + spec.many_to_many
    runtime = [p.name for p in spec.parents if p.nullable]
    return {
        **base_context(spec),
        **relation_context(spec),
        "related": related,
        "runtime_parents": runtime,
        "typed_related": [n for n in related if n not in runtime],
        "many_to_many": spec.many_to_many,
        "field_imports": [
            line
            for line in imports_for_fields(spec, table=True)
            if line != "from datetime import datetime"
        ],
        "field_lines": [
            field_line(f, optional=False, for_table=True) for f in spec.fields
        ],
    }


def schemas_context(spec: ResourceSpec) -> dict[str, Any]:
    return {
        **base_context(spec),
        **relation_context(spec),
        "field_imports": imports_for_fields(spec, table=False),
        "field_lines": [
            field_line(f, optional=False, for_table=False) for f in spec.fields
        ],
        "update_field_lines": [
            field_line(f, optional=True, for_table=False) for f in spec.fields
        ],
    }


def service_context(spec: ResourceSpec) -> dict[str, Any]:
    rels = relation_context(spec)
    ids = [f"{snake(o)}_ids" for o in spec.many_to_many]
    return {
        **base_context(spec),
        **rels,
        "nested_parent": any(snake(p.name) in spec.nests for p in spec.parents),
        "cleared_ids": ", ".join(f"{r!r}: []" for r in ids),
        "none_ids": ", ".join(f"{r!r}: None" for r in ids),
        "id_set": ", ".join(repr(r) for r in ids),
    }


def routes_context(spec: ResourceSpec) -> dict[str, Any]:
    names = [
        f"{spec.name}Create",
        f"{spec.name}Public",
        f"{plural(spec.name)}Public",
        f"{spec.name}Update",
    ]
    if spec.nests:
        names.append(f"{spec.name}Detail")
    names += [f"{spec.name}{o}Ids" for o in spec.many_to_many]
    return {
        **base_context(spec),
        **relation_context(spec),
        "schema_names": sorted(names),
        "detail": f"{spec.name}Detail" if spec.nests else f"{spec.name}Public",
    }


def invalid_field(spec: ResourceSpec) -> FieldSpec:
    for f in spec.fields:
        if f.type == "str" and not f.nullable and not f.has_default:
            return f
    return spec.fields[0]


def tests_context(spec: ResourceSpec, payloads: dict[str, str]) -> dict[str, Any]:
    rels = relation_context(spec)
    parents: list[dict[str, Any]] = rels["parents"]
    many: list[dict[str, Any]] = rels["many_to_many"]
    for p in parents:
        p["payload"] = payloads[p["name"]]
        p["arg"] = f'{p["snake"]}_id={p["snake"]}["id"]'
    for m in many:
        m["payload"] = payloads[m["name"]]
    bad = invalid_field(spec)
    return {
        **base_context(spec),
        "parents": parents,
        "many_to_many": many,
        "has_restrict": any(p.on_delete == "restrict" for p in spec.parents),
        "uses_db": bool(spec.parents or spec.nests or spec.event),
        "payload_fields": ", ".join(
            f'"{f.name}": {SAMPLES[f.type]}' for f in spec.fields
        ),
        "bad_field": bad.name,
        "bad_value": '""' if bad.type in ("str", "text") else '"not-a-valid-value"',
        "nullable_nested": [p for p in parents if p["nullable"] and p["nested"]],
    }


def render_models(spec: ResourceSpec) -> str:
    return render("models.py.j2", models_context(spec))


def render_schemas(spec: ResourceSpec) -> str:
    return render("schemas.py.j2", schemas_context(spec))


def render_repo(spec: ResourceSpec) -> str:
    return render("repo.py.j2", base_context(spec))


def render_service(spec: ResourceSpec) -> str:
    return render("service.py.j2", service_context(spec))


def render_routes(spec: ResourceSpec) -> str:
    return render("routes.py.j2", routes_context(spec))


def render_events(spec: ResourceSpec) -> str:
    return render("events.py.j2", base_context(spec))


def render_tests(spec: ResourceSpec, payloads: dict[str, str]) -> str:
    return render("test_resource.py.j2", tests_context(spec, payloads))


def parent_child_route(parent: str, spec: ResourceSpec) -> str:
    return render(
        "parent_route.py.j2", {**base_context(spec), "parent_snake": snake(parent)}
    )


def parent_payload(models_source: str, name: str) -> str:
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
            kind = {
                "str": '"sample"',
                "int": "1",
                "float": "1.5",
                "bool": "True",
                "datetime": '"2026-01-01T00:00:00Z"',
                "uuid.UUID": '"00000000-0000-4000-8000-000000000001"',
            }.get(ast.unparse(stmt.annotation).replace(" | None", ""))
            if kind is None:
                continue
            values.append(f'"{field}": {kind}')
    return "{" + ", ".join(values) + "}"


def snippet(macro: str, **context: Any) -> str:
    module = ENV.get_template("edit_snippets.py.j2").module
    render_macro = getattr(module, macro)
    if macro.endswith("backref") and macro != "owner_backref":
        context = {**context, "lazy": LAZY}
    return str(render_macro(**context))
