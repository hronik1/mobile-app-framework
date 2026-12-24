#!/usr/bin/env python3
"""Flag environment-, deployment-, or repo-state-dependent literals outside config.

Scans backend/app, backend/scripts, packages/verify/src, and ops/verify, skipping
config and declarative files (settings modules, alembic.ini, compose, .env*,
framework.yml, migrations), tests, and linguist-generated=true files. Categories:
credential, identity, endpoint (literal URL, host:port, database or bucket name),
revision (12-hex Alembic revision or 40-hex commit). Exit 1 on any finding.
"""

import ast
import re
import subprocess
import sys
from pathlib import Path

ROOTS = ("backend/app", "backend/scripts", "packages/verify/src", "ops/verify")
SUFFIXES = {".py", ".ts", ".tsx", ".js", ".mjs", ".sh"}
CONFIG_FILES = {"backend/app/core/config.py"}
NOT_SCANNED = re.compile(
    r"(^|/)(alembic\.ini|compose[^/]*\.ya?ml|\.env[^/]*|framework\.yml)$"
    r"|(^|/)(alembic/versions|tests|__tests__|fixtures)/"
    r"|\.(test|spec)\.[jt]sx?$|(^|/)test_[^/]*\.py$|_test\.py$"
)

SECRET_NAME = re.compile(
    r"(password|passwd|secret|token|api_?key|credential)", re.IGNORECASE
)
NOT_SECRET_NAME = re.compile(
    r"(_env|env_|_var|_name|_file|_path|_header|_type|expire)", re.IGNORECASE
)
# The template's documented "replace me" marker, rejected by settings outside development.
PLACEHOLDERS = {"changethis"}
ENV_VAR_NAME = re.compile(r"^[A-Z][A-Z0-9_]*$")
IDENTITY_KEYS = {"username", "user"}
RESOURCE_KEYS = {"database", "dbname", "db_name", "bucket"}
TS_IDENTITY = IDENTITY_KEYS | {"dbuser", "db_user"}
SHELL_IDENTITY = IDENTITY_KEYS | {"pguser"}
SHELL_RESOURCE = RESOURCE_KEYS | {"pgdatabase"}

URL_CREDENTIALS = re.compile(
    r"""\b[a-z][a-z0-9+.-]*://[^\s/:@$'"]+:[^\s/@$'"]+@""", re.IGNORECASE
)
URL_IDENTITY = re.compile(r"""\b[a-z][a-z0-9+.-]*://[^\s/:@$'"]+@""", re.IGNORECASE)
URL_HOST = re.compile(
    r"""\b(?:https?|wss?|postgres(?:ql)?(?:\+\w+)?|rediss?|amqps?|mongodb(?:\+srv)?|s3|gs)://([^\s/'"\x60]*)""",
    re.IGNORECASE,
)
HOST_PORT = re.compile(
    r"(?:^|[\s/])(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|\[[0-9a-f:]+\]"
    r"|[a-z0-9-]+(?:\.[a-z0-9-]+)+):\d{2,5}(?:$|[/\s])",
    re.IGNORECASE,
)
# GitHub release assets pinned by version and sha256 are dependency pins, not endpoints.
PINNED_RELEASE = re.compile(r"(?i)https://github\.com/[^/]+/[^/]+/releases/download/")
REVISION = re.compile(r"^(?:[0-9a-f]{12}|[0-9a-f]{40})$")

Finding = tuple[int, str, str]


def literal_findings(line: int, value: str) -> list[Finding]:
    out: list[Finding] = []
    if URL_CREDENTIALS.search(value):
        out.append((line, "credential", "URL with embedded credentials"))
    elif URL_IDENTITY.search(value):
        out.append((line, "identity", "URL with a literal user name"))
    for match in URL_HOST.finditer(value):
        host = match.group(1)
        pinned = PINNED_RELEASE.match(value, match.start())
        if host and not pinned and not host.startswith(("$", "{")) and "${" not in host:
            out.append((line, "endpoint", f"literal URL {match.group(0)}"))
    if HOST_PORT.search(value):
        out.append((line, "endpoint", "literal host:port"))
    if REVISION.match(value) and (len(value) == 40 or any(c.isdigit() for c in value)):
        out.append((line, "revision", f"literal revision or commit {value!r}"))
    return out


def named_literal(
    line: int, name: str, value: str, ident: set[str], res: set[str]
) -> list[Finding]:
    key = name.lower()
    if not value or value in PLACEHOLDERS:
        return []
    if (
        SECRET_NAME.search(name)
        and not NOT_SECRET_NAME.search(key)
        and not ENV_VAR_NAME.match(value)
    ):
        return [(line, "credential", f"literal secret in {name!r}")]
    if key in ident:
        return [(line, "identity", f"literal user name {value!r} in {name!r}")]
    if key in res:
        return [(line, "endpoint", f"literal name {value!r} in {name!r}")]
    return []


def python_findings(source: str) -> list[Finding]:
    tree = ast.parse(source)
    skip: set[int] = set()
    for node in ast.walk(tree):
        if (
            isinstance(
                node, ast.Module | ast.FunctionDef | ast.AsyncFunctionDef | ast.ClassDef
            )
            and node.body
            and isinstance(node.body[0], ast.Expr)
            and isinstance(node.body[0].value, ast.Constant)
        ):
            skip.add(id(node.body[0].value))
        if isinstance(node, ast.ClassDef) and any(
            (isinstance(b, ast.Name) and b.id.endswith("BaseSettings"))
            or (isinstance(b, ast.Attribute) and b.attr.endswith("BaseSettings"))
            for b in node.bases
        ):
            for stmt in node.body:
                if (
                    isinstance(stmt, ast.AnnAssign | ast.Assign)
                    and stmt.value is not None
                ):
                    skip.update(id(n) for n in ast.walk(stmt.value))

    def literal(node: ast.expr | None) -> str | None:
        if (
            isinstance(node, ast.Constant)
            and isinstance(node.value, str)
            and id(node) not in skip
        ):
            return node.value
        return None

    out: list[Finding] = []
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.Constant)
            and isinstance(node.value, str)
            and id(node) not in skip
        ):
            out += literal_findings(node.lineno, node.value)
        elif (
            isinstance(node, ast.keyword)
            and node.arg
            and (v := literal(node.value)) is not None
        ):
            out += named_literal(
                node.value.lineno, node.arg, v, IDENTITY_KEYS, RESOURCE_KEYS
            )
        elif (
            isinstance(node, ast.Assign | ast.AnnAssign)
            and (v := literal(node.value)) is not None
        ):
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            for target in targets:
                if isinstance(target, ast.Name):
                    out += named_literal(node.value.lineno, target.id, v, set(), set())
                elif isinstance(target, ast.Attribute):
                    out += named_literal(
                        node.value.lineno, target.attr, v, set(), set()
                    )
        elif isinstance(node, ast.Dict):
            for key, value in zip(node.keys, node.values, strict=True):
                if (
                    isinstance(key, ast.Constant)
                    and isinstance(key.value, str)
                    and (v := literal(value)) is not None
                ):
                    out += named_literal(
                        value.lineno, key.value, v, IDENTITY_KEYS, RESOURCE_KEYS
                    )
    return out


Q = "[\"'\x60]"
QUOTED = re.compile(r"(?P<q>" + Q + r")(?P<body>(?:\\.|(?!(?P=q)).)*)(?P=q)")
NAMED_TEXT = re.compile(
    r"(?:^|[\s{(,;])(?:(?:const|let|var|export)\s+)?(?P<name>[A-Za-z_]\w*)\s*[:=]\s*"
    r"(?P<q>" + Q + r")(?P<body>(?:\\.|(?!(?P=q)).)*)(?P=q)"
)
SHELL_ASSIGN = re.compile(
    r"""(?:^|\s)(?P<name>[A-Za-z_]\w*)=(?P<q>["']?)(?P<body>[^\s"']*)(?P=q)"""
)


def strip_comments(text: str, suffix: str) -> str:
    """Drop comments. A // right after : belongs to a URL, not a comment."""
    if suffix == ".sh":
        return re.sub(r"(?m)(^|\s)#.*$", "", text)
    text = re.sub(
        r"/\*.*?\*/", lambda m: "\n" * m.group(0).count("\n"), text, flags=re.DOTALL
    )
    return re.sub(r"(?m)(?<!:)//.*$", "", text)


def text_findings(source: str, suffix: str) -> list[Finding]:
    shell = suffix == ".sh"
    out: list[Finding] = []
    for number, line in enumerate(strip_comments(source, suffix).splitlines(), 1):
        for match in QUOTED.finditer(line):
            out += literal_findings(number, match.group("body"))
        for match in (SHELL_ASSIGN if shell else NAMED_TEXT).finditer(line):
            name, body = match.group("name"), match.group("body")
            out += named_literal(
                number,
                name,
                body,
                SHELL_IDENTITY if shell else TS_IDENTITY,
                SHELL_RESOURCE if shell else RESOURCE_KEYS,
            )
            if shell and not match.group("q"):
                out += literal_findings(number, body)
    return out


def in_scope(path: str, generated: set[str]) -> bool:
    return (
        any(path.startswith(r + "/") for r in ROOTS)
        and Path(path).suffix in SUFFIXES
        and path not in CONFIG_FILES
        and path not in generated
        and not NOT_SCANNED.search(path)
    )


def git(root: Path, *args: str, stdin: str = "") -> str:
    return subprocess.run(
        ["git", *args],
        cwd=root,
        input=stdin,
        capture_output=True,
        text=True,
        check=True,
    ).stdout


def check_file(path: Path, source: str) -> list[Finding]:
    findings = (
        python_findings(source)
        if path.suffix == ".py"
        else text_findings(source, path.suffix)
    )
    return sorted(set(findings))


def main() -> int:
    root = Path(git(Path.cwd(), "rev-parse", "--show-toplevel").strip())
    listed = git(
        root,
        "ls-files",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
        "--",
        *ROOTS,
    )
    candidates = sorted({p for p in listed.split("\0") if p})
    attrs = git(
        root, "check-attr", "--stdin", "linguist-generated", stdin="\n".join(candidates)
    )
    generated = {
        line.rsplit(": ", 2)[0]
        for line in attrs.splitlines()
        if line.endswith(": true")
    }
    report: list[str] = []
    for rel in candidates:
        if not in_scope(rel, generated):
            continue
        try:
            findings = check_file(Path(rel), (root / rel).read_text())
        except SyntaxError as error:
            findings = [(error.lineno or 1, "parse", str(error.msg))]
        report += [
            f"{rel}:{line}: [{category}] {message}"
            for line, category, message in findings
        ]
    print("\n".join(report) if report else "config boundary: ok")
    return 1 if report else 0


if __name__ == "__main__":
    sys.exit(main())
