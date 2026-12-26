import ast
from pathlib import Path

from scripts.new_resource.render import LAZY, link_class
from scripts.new_resource.routes import parent_child_route
from scripts.new_resource.spec import ResourceSpec, plural, resource_dir, snake


def _class_end(source: str, class_name: str) -> int:
    tree = ast.parse(source)
    for node in tree.body:
        if isinstance(node, ast.ClassDef) and node.name == class_name:
            return node.end_lineno or node.lineno
    raise ValueError(f"class {class_name} not found")


def add_parent_relationships(root: Path, spec: ResourceSpec) -> None:
    child = snake(spec.name)
    child_plural = plural(child)
    for parent in spec.parents:
        path = resource_dir(root, parent.name) / "models.py"
        source = path.read_text()
        if f'back_populates="{child}"' in source or f"{child_plural}:" in source:
            continue
        end = _class_end(source, parent.name)
        lines = source.splitlines()
        rel = (
            f'    {child_plural}: list["{spec.name}"] = Relationship('
            f'back_populates="{snake(parent.name)}", passive_deletes=True, {LAZY})'
        )
        lines.insert(end, rel)
        text = "\n".join(lines) + "\n"
        if "Relationship" not in source.split("class ", 1)[0]:
            text = text.replace(
                "from sqlmodel import Field, SQLModel",
                "from sqlmodel import Field, Relationship, SQLModel",
            )
            if "Relationship" not in text.split("class ", 1)[0]:
                text = "from sqlmodel import Relationship\n" + text
        if "if TYPE_CHECKING:" not in text:
            if "TYPE_CHECKING" not in text:
                text = "from typing import TYPE_CHECKING\n" + text
            text = text.replace(
                "from typing import TYPE_CHECKING\n",
                "from typing import TYPE_CHECKING\n\nif TYPE_CHECKING:\n    pass\n",
                1,
            )
        if f"import {spec.name}" not in text and f"import {spec.name}\n" not in text:
            marker = "if TYPE_CHECKING:\n"
            text = text.replace(
                marker,
                marker + f"    from app.resources.{child}.models import {spec.name}\n",
                1,
            )
        if "from importlib import import_module" not in text:
            text = "from importlib import import_module\n" + text
        hook = f'import_module("app.resources.{child}.models")'
        if hook not in text:
            text = text.rstrip() + "\n" + hook + "\n"
        path.write_text(text.replace("    pass\n", ""))


def add_many_to_many_backrefs(root: Path, spec: ResourceSpec) -> None:
    child = snake(spec.name)
    child_plural = plural(child)
    for other in spec.many_to_many:
        path = resource_dir(root, other) / "models.py"
        source = path.read_text()
        end = _class_end(source, other)
        lines = source.splitlines()
        rel = (
            f'    {child_plural}: list["{spec.name}"] = Relationship('
            f'back_populates="{plural(snake(other))}", link_model={link_class(spec, other)}, {LAZY})'
        )
        lines.insert(end, rel)
        text = "\n".join(lines) + "\n"
        if "Relationship" not in source:
            text = text.replace(
                "from sqlmodel import Field, SQLModel",
                "from sqlmodel import Field, Relationship, SQLModel",
            )
        if "if TYPE_CHECKING:" not in text:
            if "TYPE_CHECKING" not in text:
                text = "from typing import TYPE_CHECKING\n" + text
            text = text.replace(
                "from typing import TYPE_CHECKING\n",
                "from typing import TYPE_CHECKING\n\nif TYPE_CHECKING:\n    pass\n",
                1,
            )
        if f"from app.resources.{child}.models import {spec.name}" not in text:
            text = text.replace(
                "if TYPE_CHECKING:\n",
                "if TYPE_CHECKING:\n"
                f"    from app.resources.{child}.models import {link_class(spec, other)}\n"
                f"    from app.resources.{child}.models import {spec.name}\n",
                1,
            )
        runtime_import = (
            f"from app.resources.{child}.models import {link_class(spec, other)}"
        )
        if (
            f"link_model={link_class(spec, other)}" in text
            and runtime_import not in text.splitlines()
        ):
            text = (
                f"from app.resources.{child}.models import {link_class(spec, other)}\n"
                + text
            )
        if "from importlib import import_module" not in text:
            text = "from importlib import import_module\n" + text
        hook = f'import_module("app.resources.{child}.models")'
        if hook not in text:
            text = text.rstrip() + "\n" + hook + "\n"
        path.write_text(text.replace("    pass\n", ""))


def add_owner_backref(root: Path, spec: ResourceSpec) -> None:
    if not spec.owner:
        return
    path = root / "backend" / "app" / "resources" / "user" / "models.py"
    source = path.read_text()
    plural_name = plural(snake(spec.name))
    if f"{plural_name}:" in source:
        return
    end = _class_end(source, "User")
    lines = source.splitlines()
    lines.insert(
        end,
        f'    {plural_name}: list["{spec.name}"] = Relationship('
        f'back_populates="owner", cascade_delete=True, passive_deletes=True)',
    )
    text = "\n".join(lines) + "\n"
    if f"from app.resources.{snake(spec.name)}.models import {spec.name}" not in text:
        text = text.replace(
            "if TYPE_CHECKING:\n",
            "if TYPE_CHECKING:\n"
            f"    from app.resources.{snake(spec.name)}.models import {spec.name}\n",
            1,
        )
    hook = f'import_module("app.resources.{snake(spec.name)}.models")'
    if hook not in text:
        text = text.rstrip() + "\n" + hook + "\n"
    path.write_text(text)


def add_parent_routes(root: Path, spec: ResourceSpec) -> None:
    for parent in spec.parents:
        path = resource_dir(root, parent.name) / "routes.py"
        text = path.read_text()
        snippet = parent_child_route(parent.name, spec)
        if f'/{plural(snake(spec.name))}"' in text:
            continue
        imports = (
            f"from app.resources.{snake(spec.name)}.schemas import "
            f"{spec.name}Public, {plural(spec.name)}Public\n"
            f"from app.resources.{snake(spec.name)}.service import {spec.name}Service"
            + (
                f", to_public as {snake(spec.name)}_to_public"
                if spec.many_to_many or spec.nests
                else ""
            )
            + "\n"
        )
        if "import uuid" not in text:
            text = "import uuid\n" + text
        text = imports + text
        path.write_text(text.rstrip() + "\n" + snippet)


def register(root: Path, spec: ResourceSpec) -> None:
    me = snake(spec.name)
    init = root / "backend" / "app" / "resources" / "__init__.py"
    text = init.read_text()
    line = f"from app.resources.{me} import models as {me}_models"
    if line not in text:
        lines = text.splitlines()
        insert_at = 0
        for i, existing in enumerate(lines):
            if existing.startswith("from app.resources."):
                insert_at = i + 1
        lines.insert(insert_at, line)
        text = "\n".join(lines) + "\n"
    if spec.event:
        event_line = f"from app.resources.{me} import events as {me}_events"
        if event_line not in text:
            lines = text.splitlines()
            insert_at = 0
            for i, existing in enumerate(lines):
                if existing.startswith("from app.resources."):
                    insert_at = i + 1
            lines.insert(insert_at, event_line)
            text = "\n".join(lines) + "\n"
    names = [
        line.split(" as ")[1].strip()
        for line in text.splitlines()
        if line.startswith("from app.resources.")
        and " as " in line
        and " import routes" not in line
    ]
    lines = []
    skipping = False
    for line in text.splitlines():
        if line.startswith("__all__"):
            skipping = not line.rstrip().endswith("]")
            continue
        if skipping:
            skipping = line.strip() != "]"
            continue
        lines.append(line)
    while lines and lines[-1] == "":
        lines.pop()
    lines.append("__all__ = [" + ", ".join(f'"{n}"' for n in sorted(names)) + "]")
    init.write_text("\n".join(lines) + "\n")

    main = root / "backend" / "app" / "api" / "main.py"
    text = main.read_text()
    imp = f"from app.resources.{me} import routes as {plural(me)}"
    if imp not in text:
        lines = text.splitlines()
        insert_at = 0
        for i, existing in enumerate(lines):
            if existing.startswith("from app.resources."):
                insert_at = i + 1
        lines.insert(insert_at, imp)
        text = "\n".join(lines) + "\n"
    include = f"api_router.include_router({plural(me)}.router)"
    if include not in text:
        lines = text.splitlines()
        insert_at = len(lines)
        for i, existing in enumerate(lines):
            if existing.startswith("if settings.FASTAPI_ENV"):
                insert_at = i
                break
        lines.insert(insert_at, include)
        text = "\n".join(lines) + "\n"
    main.write_text(text)
