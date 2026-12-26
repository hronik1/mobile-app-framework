import re
from dataclasses import dataclass, field
from pathlib import Path

TYPES = ("str", "text", "int", "float", "bool", "datetime", "uuid", "json")
ON_DELETE = {"cascade": "CASCADE", "set-null": "SET NULL", "restrict": "RESTRICT"}
NAME = re.compile(r"^[A-Z][A-Za-z0-9]*$")
FIELD = re.compile(
    r"^(?P<name>[a-z][a-z0-9_]*)"
    r":(?P<type>str|text|int|float|bool|datetime|uuid|json)"
    r"(?P<optional>\?)?"
    r"(?:=(?P<default>.*))?$"
)
RESERVED = {"id", "owner_id", "created_at"}


class SpecError(Exception):
    pass


@dataclass(frozen=True)
class FieldSpec:
    name: str
    type: str
    nullable: bool
    has_default: bool
    default: str


@dataclass(frozen=True)
class ParentSpec:
    name: str
    on_delete: str

    @property
    def nullable(self) -> bool:
        return self.on_delete == "set-null"


@dataclass
class ResourceSpec:
    name: str
    fields: list[FieldSpec]
    parents: list[ParentSpec] = field(default_factory=list)
    many_to_many: list[str] = field(default_factory=list)
    nests: list[str] = field(default_factory=list)
    owner: bool = True
    event: bool = False


def snake(name: str) -> str:
    return re.sub(r"(?<!^)(?=[A-Z])", "_", name).lower()


def plural(word: str) -> str:
    if word.endswith("f"):
        return word[:-1] + "ves"
    if word.endswith("fe"):
        return word[:-2] + "ves"
    if re.search(r"(s|x|z|ch|sh)$", word):
        return word + "es"
    if re.search(r"[^aeiou]y$", word):
        return word[:-1] + "ies"
    return word + "s"


def resource_dir(root: Path, name: str) -> Path:
    return root / "backend" / "app" / "resources" / snake(name)


def parse_field(raw: str) -> FieldSpec:
    match = FIELD.match(raw)
    if match is None:
        raise SpecError(f"invalid field {raw!r}, expected name:type[?][=default]")
    name = match.group("name")
    if name in RESERVED:
        raise SpecError(f"field {name!r} is reserved")
    default = match.group("default")
    return FieldSpec(
        name=name,
        type=match.group("type"),
        nullable=match.group("optional") is not None,
        has_default=default is not None,
        default=default or "",
    )


def parse_parent(raw: str) -> ParentSpec:
    name, _, mode = raw.partition(":")
    mode = mode or "cascade"
    if mode not in ON_DELETE:
        raise SpecError(f"invalid on-delete {mode!r} for {name}")
    return ParentSpec(name=name, on_delete=mode)


def build_spec(
    name: str,
    fields: str,
    belongs_to: list[str],
    many_to_many: list[str],
    nests: list[str],
    owner: bool,
    event: bool,
) -> ResourceSpec:
    if NAME.match(name) is None:
        raise SpecError(f"resource name {name!r} must be PascalCase")
    parsed = [parse_field(part.strip()) for part in fields.split(",") if part.strip()]
    if not parsed:
        raise SpecError("--fields needs at least one field")
    names = [f.name for f in parsed]
    if len(set(names)) != len(names):
        raise SpecError("duplicate field name")
    parents = [parse_parent(raw) for raw in belongs_to]
    for parent in parents:
        if f"{snake(parent.name)}_id" in names:
            raise SpecError(f"field {snake(parent.name)}_id comes from --belongs-to")
    return ResourceSpec(
        name=name,
        fields=parsed,
        parents=parents,
        many_to_many=list(many_to_many),
        nests=list(nests),
        owner=owner,
        event=event,
    )


def validate_existing(spec: ResourceSpec, root: Path) -> None:
    if resource_dir(root, spec.name).exists():
        raise SpecError(f"resource {spec.name} already exists")
    for parent in spec.parents:
        if not (resource_dir(root, parent.name) / "models.py").exists():
            raise SpecError(f"--belongs-to {parent.name}: resource does not exist")
    for other in spec.many_to_many:
        if not (resource_dir(root, other) / "models.py").exists():
            raise SpecError(f"--many-to-many {other}: resource does not exist")
    relations = {snake(p.name) for p in spec.parents} | {
        plural(snake(o)) for o in spec.many_to_many
    }
    for nest in spec.nests:
        if nest not in relations:
            raise SpecError(f"--nest {nest}: not a declared relation")
