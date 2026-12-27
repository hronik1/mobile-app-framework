#!/usr/bin/env python3
import ast
import re
import subprocess
import sys
from pathlib import Path, PurePosixPath

import tree_sitter_typescript
import yaml
from tree_sitter import Language, Node, Parser

TYPESCRIPT = Language(tree_sitter_typescript.language_typescript())
TSX = Language(tree_sitter_typescript.language_tsx())
SENTINEL_ROOTS = ("packages/verify/", "scripts/")
TEST_PATH = re.compile(
    r"(^|/)(tests|__tests__|fixtures)/|\.(test|spec)\.[jt]sx?$|(^|/)test_[^/]*\.py$"
)
WORKFLOWS = ".github/workflows/"
VERIFY_RUN = re.compile(r"(^|[\s;&|(])\./verify\b|packages/verify\b")
VERIFY_TREE = "packages/verify/**"
IMPORT = re.compile(
    r"""(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["']([^"']+)["']""",
    re.MULTILINE,
)
TS_SUFFIXES = (".ts", ".tsx", ".mts", ".cts")

Finding = tuple[str, int, str, str]


def git(root: Path, *args: str, stdin: str = "") -> list[str]:
    out = subprocess.run(
        ["git", "-C", str(root), *args],
        input=stdin,
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    return [field for field in out.split("\0") if field]


def repository_files(root: Path) -> tuple[list[str], set[str]]:
    listed = git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard")
    paths = [
        path
        for path in listed
        if (root / path).is_file() and not (root / path).is_symlink()
    ]
    fields = git(
        root,
        "check-attr",
        "-z",
        "--stdin",
        "linguist-generated",
        stdin="".join(f"{path}\0" for path in paths),
    )
    generated = {
        path
        for path, value in zip(fields[::3], fields[2::3], strict=True)
        if value in {"set", "true"}
    }
    return paths, generated


def walk(node: Node) -> list[Node]:
    nodes = [node]
    for child in node.children:
        nodes += walk(child)
    return nodes


def literal_text(node: Node) -> str | None:
    if node.type == "string":
        return (
            "".join(
                child.text.decode()
                for child in node.named_children
                if child.type == "string_fragment"
            )
            if node.named_children
            else ""
        )
    if node.type == "template_string" and all(
        child.type == "string_fragment" for child in node.named_children
    ):
        return "".join(child.text.decode() for child in node.named_children)
    if node.type == "parenthesized_expression" and node.named_child_count == 1:
        inner = node.named_children[0]
        return literal_text(inner)
    return None


def ts_sentinel_findings(path: str, source: bytes) -> list[Finding]:
    parser = Parser(TSX if path.endswith("x") else TYPESCRIPT)
    root = parser.parse(source).root_node
    if root.has_error:
        return [(path, 1, "parse", "cannot parse, so sentinel coercions may be hidden")]
    findings: list[Finding] = []
    for node in walk(root):
        if node.type != "binary_expression":
            continue
        operator = node.child_by_field_name("operator")
        right = node.child_by_field_name("right")
        if operator is None or right is None:
            continue
        op = operator.text.decode()
        line = node.start_point[0] + 1
        text = literal_text(right)
        if op in {"??", "||"} and text == "":
            findings.append(
                (
                    path,
                    line,
                    "sentinel",
                    f"{op} {right.text.decode()} hides a missing value; fail at the boundary and name it",
                )
            )
        elif op == "??" and right.type == "number" and right.text == b"0":
            findings.append(
                (
                    path,
                    line,
                    "sentinel",
                    "?? 0 hides a missing value; fail at the boundary and name it",
                )
            )
    return findings


def py_sentinel_findings(path: str, source: bytes) -> list[Finding]:
    try:
        tree = ast.parse(source)
    except SyntaxError as error:
        return [(path, error.lineno or 1, "parse", "cannot parse")]
    findings: list[Finding] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.BoolOp) and isinstance(node.op, ast.Or):
            for value in node.values[1:]:
                if isinstance(value, ast.Constant) and value.value == "":
                    findings.append(
                        (
                            path,
                            value.lineno,
                            "sentinel",
                            'or "" hides a missing value; fail at the boundary and name it',
                        )
                    )
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "get"
            and len(node.args) == 2
            and isinstance(node.args[1], ast.Constant)
            and node.args[1].value == ""
        ):
            findings.append(
                (
                    path,
                    node.lineno,
                    "sentinel",
                    '.get(..., "") hides a missing value; fail at the boundary and name it',
                )
            )
    return findings


def sentinel_findings(root: Path, paths: list[str]) -> list[Finding]:
    findings: list[Finding] = []
    for path in paths:
        if not path.startswith(SENTINEL_ROOTS) or TEST_PATH.search(path):
            continue
        suffix = PurePosixPath(path).suffix
        source = (root / path).read_bytes()
        if suffix in TS_SUFFIXES:
            findings += ts_sentinel_findings(path, source)
        elif suffix == ".py":
            findings += py_sentinel_findings(path, source)
    return findings


def python_shim(source: bytes) -> bool:
    try:
        tree = ast.parse(source)
    except SyntaxError:
        return False
    body = [
        node
        for node in tree.body
        if not (
            isinstance(node, ast.Expr)
            and isinstance(node.value, ast.Constant)
            and isinstance(node.value.value, str)
        )
    ]
    if not any(isinstance(node, (ast.Import, ast.ImportFrom)) for node in body):
        return False

    def is_all(node: ast.stmt) -> bool:
        targets = (
            node.targets
            if isinstance(node, ast.Assign)
            else [node.target]
            if isinstance(node, ast.AnnAssign)
            else []
        )
        return any(
            isinstance(target, ast.Name) and target.id == "__all__"
            for target in targets
        )

    return all(
        isinstance(node, (ast.Import, ast.ImportFrom)) or is_all(node) for node in body
    )


def typescript_shim(path: str, source: bytes) -> bool:
    root = Parser(TSX if path.endswith("x") else TYPESCRIPT).parse(source).root_node
    statements = [child for child in root.named_children if child.type != "comment"]
    return bool(statements) and all(
        statement.type == "export_statement"
        and statement.child_by_field_name("source") is not None
        for statement in statements
    )


def module_candidates(base: PurePosixPath) -> set[str]:
    text = str(base)
    names = {text}
    for suffix in (*TS_SUFFIXES, ".js", ".py"):
        names.add(text + suffix)
        names.add(f"{text}/index{suffix}")
    names.add(f"{text}/__init__.py")
    if text.endswith(".js"):
        names |= {text[:-3] + suffix for suffix in TS_SUFFIXES}
    return names


def normalize(path: PurePosixPath) -> PurePosixPath:
    parts: list[str] = []
    for part in path.parts:
        if part == "..":
            if parts:
                parts.pop()
        elif part != ".":
            parts.append(part)
    return PurePosixPath(*parts)


def imported_files(root: Path, paths: list[str]) -> set[str]:
    known = set(paths)
    imported: set[str] = set()
    for path in paths:
        suffix = PurePosixPath(path).suffix
        parent = PurePosixPath(path).parent
        specs: list[str] = []
        if suffix in (*TS_SUFFIXES, ".js", ".jsx", ".mjs", ".cjs"):
            specs = [
                m.group(1)
                for m in IMPORT.finditer((root / path).read_text(errors="replace"))
            ]
        elif suffix == ".py":
            try:
                tree = ast.parse((root / path).read_bytes())
            except SyntaxError:
                continue
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    specs += [alias.name.replace(".", "/") for alias in node.names]
                elif isinstance(node, ast.ImportFrom):
                    module = "" if node.module is None else node.module
                    base = parent
                    for _ in range(node.level - 1):
                        base = base.parent
                    prefix = (
                        str(normalize(base / module.replace(".", "/")))
                        if node.level
                        else module.replace(".", "/")
                    )
                    specs.append(prefix)
                    specs += [f"{prefix}/{alias.name}" for alias in node.names]
        for spec in specs:
            if spec.startswith("."):
                imported |= module_candidates(normalize(parent / spec)) & known
            else:
                for prefix in ("", "backend/", "packages/framework-core/src/"):
                    imported |= module_candidates(PurePosixPath(prefix + spec)) & known
                tail = spec.split("/")[-1]
                imported |= {c for c in known if PurePosixPath(c).stem == tail}
    return imported


def shim_findings(root: Path, paths: list[str], generated: set[str]) -> list[Finding]:
    candidates: list[str] = []
    for path in paths:
        if path in generated:
            continue
        name = PurePosixPath(path).name
        source = (root / path).read_bytes()
        if (
            path.endswith(".py")
            and name != "__init__.py"
            and python_shim(source)
            or path.endswith((".ts", ".tsx"))
            and name not in {"index.ts", "index.tsx"}
            and typescript_shim(path, source)
        ):
            candidates.append(path)
    imported = imported_files(root, paths) if candidates else set()
    return [
        (path, 1, "dead-shim", "re-export-only module that nothing imports; delete it")
        for path in candidates
        if path not in imported
    ]


def glob_regex(pattern: str) -> re.Pattern[str]:
    out = ""
    index = 0
    while index < len(pattern):
        char = pattern[index]
        if pattern.startswith("**", index):
            out += ".*"
            index += 2
            if pattern.startswith("/", index):
                index += 1
        elif char == "*":
            out += "[^/]*"
            index += 1
        elif char == "?":
            out += "[^/]"
            index += 1
        else:
            out += re.escape(char)
            index += 1
    return re.compile(out + r"\Z")


def path_matches(path: str, patterns: list[str]) -> bool:
    matched = False
    for pattern in patterns:
        negated = pattern.startswith("!")
        if glob_regex(pattern[1:] if negated else pattern).match(path):
            matched = not negated
    return matched


def resolve_import(importer: str, spec: str, known: set[str]) -> str | None:
    if not spec.startswith("."):
        return None
    base = normalize(PurePosixPath(importer).parent / spec)
    for candidate in sorted(module_candidates(base)):
        if candidate in known:
            return candidate
    return None


def transitive_imports(root: Path, entry: str, known: set[str]) -> set[str]:
    seen = {entry}
    queue = [entry]
    while queue:
        current = queue.pop()
        if not current.endswith((*TS_SUFFIXES, ".js", ".mjs")):
            continue
        for match in IMPORT.finditer((root / current).read_text(errors="replace")):
            target = resolve_import(current, match.group(1), known)
            if target and target not in seen:
                seen.add(target)
                queue.append(target)
    return seen


def workflow_triggers(document: object) -> dict[str, object]:
    if not isinstance(document, dict):
        return {}
    on = document.get("on", document.get(True))
    if isinstance(on, dict):
        return {str(key): value for key, value in on.items()}
    return {}


def workflow_findings(root: Path, paths: list[str]) -> list[Finding]:
    known = set(paths)
    findings: list[Finding] = []
    for path in paths:
        if not (path.startswith(WORKFLOWS) and path.endswith((".yml", ".yaml"))):
            continue
        text = (root / path).read_text()
        try:
            document = yaml.safe_load(text)
        except yaml.YAMLError:
            findings.append((path, 1, "parse", "cannot parse workflow"))
            continue
        if not VERIFY_RUN.search(text):
            continue
        for event, config in workflow_triggers(document).items():
            if event not in {"pull_request", "push"} or not isinstance(config, dict):
                continue
            patterns = config.get("paths")
            if patterns is None:
                continue
            if not isinstance(patterns, list) or not all(
                isinstance(p, str) for p in patterns
            ):
                findings.append(
                    (
                        path,
                        1,
                        "path-filter",
                        f"on.{event}.paths must be a list of strings",
                    )
                )
                continue
            if VERIFY_TREE in patterns:
                continue
            missing = sorted(
                imported
                for imported in transitive_imports(
                    root, "packages/verify/src/cli.ts", known
                )
                if not path_matches(imported, patterns)
            )
            if missing:
                line = next(
                    (
                        n
                        for n, l in enumerate(text.split("\n"), 1)
                        if re.match(r"\s*paths:", l)
                    ),
                    1,
                )
                findings.append(
                    (
                        path,
                        line,
                        "path-filter",
                        f"on.{event}.paths misses {', '.join(missing[:5])}; add {VERIFY_TREE}",
                    )
                )
    return findings


def main() -> int:
    root = Path(__file__).resolve().parent.parent
    paths, generated = repository_files(root)
    findings = (
        sentinel_findings(root, [p for p in paths if p not in generated])
        + shim_findings(root, paths, generated)
        + workflow_findings(root, paths)
    )
    for path, line, category, detail in sorted(findings):
        sys.stdout.write(f"{path}:{line}: {category}: {detail}\n")
    if findings:
        sys.stdout.write(f"{len(findings)} static check finding(s)\n")
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main())
