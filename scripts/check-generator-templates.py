#!/usr/bin/env python3
import ast
import subprocess
import sys
from pathlib import Path

GENERATOR_DIRS = {"scripts", "new_resource", "codegen", "scaffold"}
SOURCE_HINTS = (
    "def ",
    "class ",
    "import ",
    "from ",
    "return ",
    "    ",
    "@",
    "):",
    "export ",
    "const ",
    "function ",
)
MESSAGE = 'builds generated source with list appends and "\\n".join; move it into a Jinja2 template file (*.j2)'


def in_scope(path: str) -> bool:
    parts = Path(path).parts
    name = parts[-1] if parts else ""
    if not name.endswith(".py"):
        return False
    if name.startswith("test_") or name.startswith("check-"):
        return False
    return any(part in GENERATOR_DIRS for part in parts[:-1])


def string_text(node: ast.expr) -> str | None:
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.JoinedStr):
        return "".join(
            part.value
            for part in node.values
            if isinstance(part, ast.Constant) and isinstance(part.value, str)
        )
    return None


def looks_like_source(text: str) -> bool:
    return "\n" in text or any(hint in text for hint in SOURCE_HINTS)


def is_newline_join(node: ast.AST) -> bool:
    return (
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr == "join"
        and isinstance(node.func.value, ast.Constant)
        and node.func.value.value == "\n"
    )


def appended_source(node: ast.AST) -> bool:
    if not (
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr in {"append", "extend"}
    ):
        return False
    for arg in node.args:
        items = arg.elts if isinstance(arg, ast.List | ast.Tuple) else [arg]
        for item in items:
            text = string_text(item)
            if text is not None and looks_like_source(text):
                return True
    return False


def findings(source: str) -> list[int]:
    tree = ast.parse(source)
    out: list[int] = []
    for func in ast.walk(tree):
        if not isinstance(func, ast.FunctionDef | ast.AsyncFunctionDef):
            continue
        nodes = list(ast.walk(func))
        if any(appended_source(n) for n in nodes) and any(
            is_newline_join(n) for n in nodes
        ):
            out.append(func.lineno)
    return sorted(out)


def git(root: Path, *args: str) -> str:
    return subprocess.run(
        ["git", *args], cwd=root, capture_output=True, text=True, check=True
    ).stdout


def main() -> int:
    root = Path(git(Path.cwd(), "rev-parse", "--show-toplevel").strip())
    listed = git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard")
    report: list[str] = []
    for rel in sorted({p for p in listed.split("\0") if p}):
        if not in_scope(rel) or not (root / rel).is_file():
            continue
        try:
            lines = findings((root / rel).read_text())
        except SyntaxError as error:
            report.append(f"{rel}:{error.lineno or 1}: [parse] {error.msg}")
            continue
        report += [f"{rel}:{line}: [generator-template] {MESSAGE}" for line in lines]
    sys.stdout.write(
        ("\n".join(report) if report else "generator templates: ok") + "\n"
    )
    return 1 if report else 0


if __name__ == "__main__":
    sys.exit(main())
