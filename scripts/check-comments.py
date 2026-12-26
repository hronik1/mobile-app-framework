#!/usr/bin/env python3
import ast
import io
import re
import subprocess
import sys
import tokenize
from pathlib import Path

import tree_sitter_bash
import tree_sitter_typescript
from tree_sitter import Language, Parser

TYPESCRIPT = Language(tree_sitter_typescript.language_typescript())
TSX = Language(tree_sitter_typescript.language_tsx())
BASH = Language(tree_sitter_bash.language())
GRAMMARS = {
    ".ts": TYPESCRIPT,
    ".mts": TYPESCRIPT,
    ".cts": TYPESCRIPT,
    ".tsx": TSX,
    ".js": TSX,
    ".jsx": TSX,
    ".mjs": TSX,
    ".cjs": TSX,
    ".sh": BASH,
    ".bash": BASH,
}
PYTHON_SUFFIXES = {".py", ".pyi"}
MIGRATIONS = "backend/app/alembic/versions/"

SUPPRESSION = re.compile(
    r"type:\s*ignore|ty:\s*ignore|pyright:\s*ignore|\bnoqa\b|biome-ignore"
    r"|@ts-(?:ignore|expect-error|nocheck)|eslint-disable",
    re.IGNORECASE,
)
EXTERNAL = re.compile(r"^(?:#|//) external: \S")
CONTRACT_MARKER = re.compile(r"^#\s*phase:\s*contract\s*$")
TRIPLE_SLASH_DIRECTIVE = re.compile(
    r"^/// <(?:reference(?!\s+path\b)|amd-\w+)\s[^>]*/>$"
)

Finding = tuple[int, str, str]


def comment_findings(path: str, line: int, text: str) -> list[Finding]:
    if SUPPRESSION.search(text):
        return [(line, "suppression", "fix the cause instead of silencing it")]
    if EXTERNAL.match(text) or TRIPLE_SLASH_DIRECTIVE.match(text):
        return []
    if path.startswith(MIGRATIONS) and CONTRACT_MARKER.match(text):
        return []
    marker = "#" if text.startswith("#") else "//"
    return [
        (
            line,
            "comment",
            "delete it, or if it records a constraint this repo cannot change, "
            + f"write '{marker} external: <reason>'",
        )
    ]


def scan_python(path: str, source: bytes) -> list[Finding]:
    findings: list[Finding] = []
    try:
        tree = ast.parse(source)
        tokens = list(tokenize.tokenize(io.BytesIO(source).readline))
    except (SyntaxError, tokenize.TokenError) as error:
        return [(getattr(error, "lineno", None) or 1, "parse", "cannot parse")]
    for token in tokens:
        line, column = token.start
        if token.type != tokenize.COMMENT:
            continue
        if (line, column) == (1, 0) and token.string.startswith("#!"):
            continue
        findings += comment_findings(path, line, token.string)
    header = tree.body[0] if path.startswith(MIGRATIONS) and tree.body else None
    for node in ast.walk(tree):
        if (
            node is not header
            and isinstance(node, ast.Expr)
            and isinstance(node.value, ast.Constant)
            and isinstance(node.value.value, str)
        ):
            findings.append(
                (node.lineno, "docstring", "delete it, names and types say what")
            )
    return findings


def scan_tree(path: str, source: bytes, grammar: Language) -> list[Finding]:
    findings: list[Finding] = []
    root = Parser(grammar).parse(source).root_node
    if root.has_error:
        findings.append((1, "parse", "cannot parse, so comments may be hidden"))
    nodes = [root]
    while nodes:
        node = nodes.pop()
        nodes += node.children
        if node.type != "comment":
            continue
        text = source[node.start_byte : node.end_byte].decode()
        if node.start_byte == 0 and text.startswith("#!"):
            continue
        findings += comment_findings(path, node.start_point[0] + 1, text)
    return findings


def scan_source(path: str, source: bytes) -> list[Finding]:
    suffix = Path(path).suffix
    shebang = source.split(b"\n", 1)[0] if source.startswith(b"#!") else b""
    if suffix in PYTHON_SUFFIXES or (not suffix and b"python" in shebang):
        return sorted(scan_python(path, source))
    grammar = GRAMMARS.get(suffix)
    if not suffix and re.search(rb"\b(?:bash|sh)\b", shebang):
        grammar = BASH
    if grammar is None:
        return []
    return sorted(scan_tree(path, source, grammar))


def git(root: Path, *args: str, stdin: str = "") -> list[str]:
    out = subprocess.run(
        ["git", "-C", str(root), *args],
        input=stdin,
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    return [field for field in out.split("\0") if field]


def source_files(root: Path) -> list[str]:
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
    return [path for path in paths if path not in generated]


def main() -> int:
    root = Path(__file__).resolve().parent.parent
    count = 0
    for path in source_files(root):
        for line, category, detail in scan_source(path, (root / path).read_bytes()):
            sys.stdout.write(f"{path}:{line}: {category}: {detail}\n")
            count += 1
    if count:
        sys.stdout.write(f"{count} comment policy finding(s)\n")
    return 1 if count else 0


if __name__ == "__main__":
    sys.exit(main())
