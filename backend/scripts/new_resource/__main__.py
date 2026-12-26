import argparse
import subprocess
import sys
from pathlib import Path

from scripts.new_resource.edit import (
    add_many_to_many_backrefs,
    add_owner_backref,
    add_parent_relationships,
    add_parent_routes,
    register,
)
from scripts.new_resource.logic import render_service
from scripts.new_resource.render import render_models
from scripts.new_resource.routes import render_events, render_routes
from scripts.new_resource.schemas import render_repo, render_schemas
from scripts.new_resource.spec import (
    ResourceSpec,
    SpecError,
    build_spec,
    plural,
    resource_dir,
    snake,
    validate_existing,
)
from scripts.new_resource.tests_render import parent_payload, render_tests


def repo_root() -> Path:
    return Path(__file__).resolve().parents[3]


def write(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if content and not content.endswith("\n"):
        content += "\n"
    path.write_text(content)


def generate(spec: ResourceSpec, root: Path) -> list[Path]:
    folder = resource_dir(root, spec.name)
    written = []
    files = {
        folder / "__init__.py": "",
        folder / "models.py": render_models(spec),
        folder / "schemas.py": render_schemas(spec),
        folder / "repo.py": render_repo(spec),
        folder / "service.py": render_service(spec),
        folder / "routes.py": render_routes(spec),
    }
    if spec.event:
        files[folder / "events.py"] = render_events(spec)
    tests = (
        root
        / "backend"
        / "tests"
        / "resources"
        / snake(spec.name)
        / f"test_{snake(spec.name)}.py"
    )
    related = [p.name for p in spec.parents] + spec.many_to_many
    payloads = {
        name: parent_payload((resource_dir(root, name) / "models.py").read_text(), name)
        for name in related
    }
    files[tests] = render_tests(spec, payloads)
    init = tests.parent / "__init__.py"
    files[init] = ""
    for path, content in files.items():
        write(path, content)
        written.append(path)
    add_owner_backref(root, spec)
    add_parent_relationships(root, spec)
    add_many_to_many_backrefs(root, spec)
    add_parent_routes(root, spec)
    register(root, spec)
    return written


def run_ruff(root: Path, paths: list[Path]) -> None:
    existing = [str(p) for p in paths if p.exists()]
    extra = [
        root / "backend" / "app" / "resources",
        root / "backend" / "app" / "api" / "main.py",
    ]
    targets = existing + [str(p) for p in extra]
    subprocess.run(["ruff", "format", *targets], cwd=root / "backend", check=False)
    subprocess.run(
        ["ruff", "check", "--fix", *targets], cwd=root / "backend", check=False
    )


def run_migrate(root: Path, spec: ResourceSpec) -> None:
    subprocess.run(
        [
            "alembic",
            "revision",
            "--autogenerate",
            "-m",
            f"add {snake(spec.name)}",
        ],
        cwd=root / "backend",
        check=True,
    )
    versions = root / "backend" / "app" / "alembic" / "versions"
    for path in versions.glob("*.py"):
        lines = path.read_text().splitlines()
        kept = [line for line in lines if not line.strip().startswith("# ###")]
        if kept != lines:
            path.write_text("\n".join(kept) + "\n")


def run_client(root: Path) -> None:
    subprocess.run([str(root / "scripts" / "generate-client.sh")], cwd=root, check=True)


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(prog="new-resource")
    parser.add_argument("name")
    parser.add_argument("--fields", required=True)
    parser.add_argument("--belongs-to", action="append", default=[])
    parser.add_argument("--many-to-many", action="append", default=[])
    parser.add_argument("--nest", action="append", default=[])
    parser.add_argument("--no-owner", action="store_true")
    parser.add_argument("--event", action="store_true")
    parser.add_argument("--no-migrate", action="store_true")
    parser.add_argument("--no-client", action="store_true")
    parser.add_argument("--root", type=Path, default=None)
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    root = args.root.resolve() if args.root else repo_root()
    try:
        if args.no_owner:
            raise SpecError("--no-owner is not supported yet")
        spec = build_spec(
            args.name,
            args.fields,
            args.belongs_to,
            args.many_to_many,
            args.nest,
            owner=not args.no_owner,
            event=args.event,
        )
        validate_existing(spec, root)
        written = generate(spec, root)
    except SpecError as exc:
        sys.stderr.write(f"new-resource: {exc}\n")
        return 2
    run_ruff(root, written)
    if not args.no_migrate:
        run_migrate(root, spec)
    if not args.no_client:
        run_client(root)
    sys.stdout.write(f"created {spec.name} ({plural(snake(spec.name))})\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
