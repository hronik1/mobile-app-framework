import ast
from pathlib import Path

from scripts.new_resource.render import link_class, parent_child_route, snippet
from scripts.new_resource.spec import ResourceSpec, plural, resource_dir, snake


def _class_end(source: str, class_name: str) -> int:
    tree = ast.parse(source)
    for node in tree.body:
        if isinstance(node, ast.ClassDef) and node.name == class_name:
            return node.end_lineno or node.lineno
    raise ValueError(f"class {class_name} not found")


def _ensure_type_checking(text: str) -> str:
    if "if TYPE_CHECKING:" in text:
        return text
    if "TYPE_CHECKING" not in text:
        text = snippet("type_checking_import") + "\n" + text
    return text.replace(
        snippet("type_checking_import") + "\n",
        snippet("type_checking_import")
        + "\n\n"
        + snippet("type_checking_block")
        + "\n",
        1,
    )


def _add_import_module_hook(text: str, module: str) -> str:
    if snippet("import_module_import") not in text:
        text = snippet("import_module_import") + "\n" + text
    hook = snippet("import_module_hook", module=module)
    if hook not in text:
        text = text.rstrip() + "\n" + hook + "\n"
    return text


def add_parent_relationships(root: Path, spec: ResourceSpec) -> None:
    child = snake(spec.name)
    child_plural = plural(child)
    for parent in spec.parents:
        path = resource_dir(root, parent.name) / "models.py"
        source = path.read_text()
        if 'back_populates="' + child + '"' in source or child_plural + ":" in source:
            continue
        end = _class_end(source, parent.name)
        lines = source.splitlines()
        lines.insert(
            end,
            snippet(
                "parent_backref",
                plural=child_plural,
                name=spec.name,
                parent_snake=snake(parent.name),
            ),
        )
        text = "\n".join(lines) + "\n"
        if "Relationship" not in source.split("class ", 1)[0]:
            text = text.replace(
                "from sqlmodel import Field, SQLModel",
                "from sqlmodel import Field, Relationship, SQLModel",
            )
            if "Relationship" not in text.split("class ", 1)[0]:
                text = snippet("relationship_import") + "\n" + text
        text = _ensure_type_checking(text)
        if "import " + spec.name not in text:
            marker = "if TYPE_CHECKING:\n"
            text = text.replace(
                marker,
                marker + snippet("models_import", module=child, name=spec.name) + "\n",
                1,
            )
        text = _add_import_module_hook(text, child)
        path.write_text(text.replace("    pass\n", ""))


def add_many_to_many_backrefs(root: Path, spec: ResourceSpec) -> None:
    child = snake(spec.name)
    child_plural = plural(child)
    for other in spec.many_to_many:
        path = resource_dir(root, other) / "models.py"
        source = path.read_text()
        end = _class_end(source, other)
        lines = source.splitlines()
        link = link_class(spec, other)
        lines.insert(
            end,
            snippet(
                "many_to_many_backref",
                plural=child_plural,
                name=spec.name,
                other_plural=plural(snake(other)),
                link=link,
            ),
        )
        text = "\n".join(lines) + "\n"
        if "Relationship" not in source:
            text = text.replace(
                "from sqlmodel import Field, SQLModel",
                "from sqlmodel import Field, Relationship, SQLModel",
            )
        text = _ensure_type_checking(text)
        child_import = snippet("models_import", module=child, name=spec.name)
        if child_import not in text:
            text = text.replace(
                "if TYPE_CHECKING:\n",
                "if TYPE_CHECKING:\n"
                + snippet("models_import", module=child, name=link)
                + "\n"
                + child_import
                + "\n",
                1,
            )
        runtime_import = snippet("runtime_models_import", module=child, name=link)
        if "link_model=" + link in text and runtime_import not in text.splitlines():
            text = runtime_import + "\n" + text
        text = _add_import_module_hook(text, child)
        path.write_text(text.replace("    pass\n", ""))


def add_owner_backref(root: Path, spec: ResourceSpec) -> None:
    if not spec.owner:
        return
    path = root / "backend" / "app" / "resources" / "user" / "models.py"
    source = path.read_text()
    me = snake(spec.name)
    plural_name = plural(me)
    if plural_name + ":" in source:
        return
    end = _class_end(source, "User")
    lines = source.splitlines()
    lines.insert(end, snippet("owner_backref", plural=plural_name, name=spec.name))
    text = "\n".join(lines) + "\n"
    child_import = snippet("models_import", module=me, name=spec.name)
    if child_import not in text:
        text = text.replace(
            "if TYPE_CHECKING:\n",
            "if TYPE_CHECKING:\n" + child_import + "\n",
            1,
        )
    hook = snippet("import_module_hook", module=me)
    if hook not in text:
        text = text.rstrip() + "\n" + hook + "\n"
    path.write_text(text)


def add_parent_routes(root: Path, spec: ResourceSpec) -> None:
    for parent in spec.parents:
        path = resource_dir(root, parent.name) / "routes.py"
        text = path.read_text()
        route = parent_child_route(parent.name, spec)
        if "/" + plural(snake(spec.name)) + '"' in text:
            continue
        imports = (
            snippet(
                "parent_route_imports",
                module=snake(spec.name),
                name=spec.name,
                plural_name=plural(spec.name),
                converts=bool(spec.many_to_many or spec.nests),
            )
            + "\n"
        )
        if snippet("uuid_import") not in text:
            text = snippet("uuid_import") + "\n" + text
        text = imports + text
        path.write_text(text.rstrip() + "\n" + route)


def _insert_after_resource_imports(text: str, line: str) -> str:
    lines = text.splitlines()
    insert_at = 0
    for i, existing in enumerate(lines):
        if existing.startswith("from app.resources."):
            insert_at = i + 1
    lines.insert(insert_at, line)
    return "\n".join(lines) + "\n"


def register(root: Path, spec: ResourceSpec) -> None:
    me = snake(spec.name)
    init = root / "backend" / "app" / "resources" / "__init__.py"
    text = init.read_text()
    line = snippet("models_registration", module=me)
    if line not in text:
        text = _insert_after_resource_imports(text, line)
    if spec.event:
        event_line = snippet("events_registration", module=me)
        if event_line not in text:
            text = _insert_after_resource_imports(text, event_line)
    names = [
        existing.split(" as ")[1].strip()
        for existing in text.splitlines()
        if existing.startswith("from app.resources.")
        and " as " in existing
        and " import routes" not in existing
    ]
    lines = []
    skipping = False
    for existing in text.splitlines():
        if existing.startswith("__all__"):
            skipping = not existing.rstrip().endswith("]")
            continue
        if skipping:
            skipping = existing.strip() != "]"
            continue
        lines.append(existing)
    while lines and lines[-1] == "":
        lines.pop()
    lines.append(snippet("all_exports", names=sorted(names)))
    init.write_text("\n".join(lines) + "\n")

    main = root / "backend" / "app" / "api" / "main.py"
    text = main.read_text()
    imp = snippet("routes_registration", module=me, plural=plural(me))
    if imp not in text:
        text = _insert_after_resource_imports(text, imp)
    include = snippet("include_router", plural=plural(me))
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
