"""Static checks on Alembic migrations: contract markers and extensions. Exit 1 on a finding.
See docs/rfcs/0001/a-backend-and-data.md#changing-an-existing-resource
"""

import ast
import os
import re
import sys
from pathlib import Path

BACKEND = Path(__file__).resolve().parent.parent
VERSIONS = BACKEND / "app" / "alembic" / "versions"
EXTENSIONS_FILE = BACKEND / "extensions.txt"

ALEMBIC_INI = BACKEND / "alembic.ini"


def lint_baseline() -> str:
    env = os.environ.get("MIGRATION_LINT_BASELINE")
    if env is not None:
        return env.strip()
    text = ALEMBIC_INI.read_text() if ALEMBIC_INI.exists() else ""
    match = re.search(r"^lint_baseline\s*=\s*(.*)$", text, re.MULTILINE)
    return match.group(1).strip() if match else ""


CONTRACT_MARKER = re.compile(r"^#\s*phase:\s*contract\s*$", re.MULTILINE)

# Operations that drop data or rewrite a column. Expand and contract allows
# them only in a migration marked `# phase: contract`.
DESTRUCTIVE_OPS = {"drop_column", "drop_table"}
RAW_DESTRUCTIVE = re.compile(
    r"\b(DROP\s+TABLE|DROP\s+COLUMN|ALTER\s+(COLUMN\s+)?\S+\s+(SET\s+DATA\s+)?TYPE)\b",
    re.IGNORECASE,
)
CREATE_EXTENSION = re.compile(
    r"\bCREATE\s+EXTENSION\s+(IF\s+NOT\s+EXISTS\s+)?\"?([\w-]+)", re.IGNORECASE
)


def _assignments(tree: ast.Module) -> dict[str, object]:
    values: dict[str, object] = {}
    for node in tree.body:
        targets = (
            [node.target]
            if isinstance(node, ast.AnnAssign) and node.value is not None
            else node.targets
            if isinstance(node, ast.Assign)
            else []
        )
        for target in targets:
            if isinstance(target, ast.Name):
                try:
                    values[target.id] = ast.literal_eval(
                        node.value  # type: ignore[arg-type]
                    )
                except ValueError:
                    pass
    return values


def _parents(value: object) -> list[str]:
    if value is None:
        return []
    if isinstance(value, str):
        return [value]
    if isinstance(value, tuple | list):
        return [str(v) for v in value]
    return []


class Migration:
    def __init__(self, path: Path) -> None:
        self.path = path
        self.source = path.read_text()
        self.tree = ast.parse(self.source, filename=str(path))
        ids = _assignments(self.tree)
        self.revision = str(ids.get("revision"))
        self.down = _parents(ids.get("down_revision"))

    def upgrade(self) -> ast.FunctionDef | None:
        for node in self.tree.body:
            if isinstance(node, ast.FunctionDef) and node.name == "upgrade":
                return node
        return None


def load(versions: Path = VERSIONS) -> dict[str, Migration]:
    migrations = [Migration(p) for p in sorted(versions.glob("*.py"))]
    return {m.revision: m for m in migrations}


def after_baseline(migrations: dict[str, Migration], baseline: str) -> list[Migration]:
    if not baseline:
        return [m for _, m in sorted(migrations.items())]
    if baseline not in migrations:
        raise ValueError(f"lint_baseline {baseline!r} is not in {VERSIONS.name}/")
    old: set[str] = set()
    stack = [baseline]
    while stack:
        rev = stack.pop()
        if rev in old or rev not in migrations:
            continue
        old.add(rev)
        stack.extend(migrations[rev].down)
    return [m for rev, m in sorted(migrations.items()) if rev not in old]


def _call_name(node: ast.Call) -> str:
    func = node.func
    if isinstance(func, ast.Attribute):
        return func.attr
    if isinstance(func, ast.Name):
        return func.id
    return ""


def _strings(node: ast.AST) -> list[str]:
    return [
        n.value
        for n in ast.walk(node)
        if isinstance(n, ast.Constant) and isinstance(n.value, str)
    ]


def destructive_operations(migration: Migration) -> list[str]:
    upgrade = migration.upgrade()
    if upgrade is None:
        return []
    found: list[str] = []
    for node in ast.walk(upgrade):
        if not isinstance(node, ast.Call):
            continue
        name = _call_name(node)
        if name in DESTRUCTIVE_OPS:
            found.append(f"{name}()")
        elif name == "alter_column" and any(k.arg == "type_" for k in node.keywords):
            found.append("alter_column(type_=...)")
        elif name in {"execute", "exec_driver_sql"}:
            for value in _strings(node):
                if RAW_DESTRUCTIVE.search(value):
                    found.append("raw SQL drop or type change")
    return found


def contract_marker_findings(migrations: list[Migration]) -> list[str]:
    findings = []
    for m in migrations:
        ops = destructive_operations(m)
        if ops and not CONTRACT_MARKER.search(m.source):
            findings.append(
                f"{m.path.name}: {', '.join(ops)} without '# phase: contract'"
            )
    return findings


def extension_findings(migrations: list[Migration]) -> list[str]:
    findings = []
    for m in migrations:
        for match in CREATE_EXTENSION.finditer(m.source):
            findings.append(
                f"{m.path.name}: CREATE EXTENSION {match.group(2)}. Create "
                "extensions through backend/extensions.txt, never in a migration"
            )
    return findings


def declared_extensions(path: Path = EXTENSIONS_FILE) -> list[str]:
    lines = (line.split("#", 1)[0].strip() for line in path.read_text().splitlines())
    return [line for line in lines if line]


def main() -> int:
    try:
        checked = after_baseline(load(), lint_baseline())
    except ValueError as err:
        sys.stdout.write(f"migration lint: {err}\n")
        return 1
    findings = contract_marker_findings(checked) + extension_findings(checked)
    # Every declared extension name is a plain identifier.
    for name in declared_extensions():
        if not re.fullmatch(r"[\w-]+", name):
            findings.append(f"backend/extensions.txt: invalid extension name {name!r}")
    for finding in findings:
        sys.stdout.write(f"migration lint: {finding}\n")
    sys.stdout.write(
        f"migration lint: {len(checked)} migrations checked, {len(findings)} findings\n"
    )
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main())
