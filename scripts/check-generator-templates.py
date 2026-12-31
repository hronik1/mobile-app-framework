#!/usr/bin/env python3
import ast
import re
import subprocess
import sys
from pathlib import Path

import tree_sitter_typescript
from tree_sitter import Language, Node, Parser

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
    if name.startswith(("test_", "check-")):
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


TS_ROOTS = (
    "packages/verify/src/",
    "packages/tokens/src/",
    "packages/deploy/src/",
    "scripts/",
)
TS_TEST = re.compile(r"(^|/)(tests|__tests__|fixtures)/|\.(test|spec)\.[cm]?tsx?$")
TS_MESSAGE = 'builds a generated document with an array and .join("\\n"); move it into a template file'
TS_DOCUMENT = re.compile(
    r"\s*(?:"
    r"#{1,6}\s+\S"
    r"|\|\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|"
    r"|(?:async\s+)?def\s+\w+\s*\("
    r"|class\s+\w+.*:"
    r"|import\s+\S"
    r"|from\s+\S+\s+import\s+\S"
    r"|export\s+(?:default\s+)?(?:const|let|function|class|type|interface|enum)\b"
    r"|(?:const|let|function)\s+\w+"
    r"|<!DOCTYPE\s+html>|<html\b"
    r")"
)
WRAPPERS = {"parenthesized_expression", "as_expression", "satisfies_expression"}
FUNCTIONS = {
    "function_declaration",
    "function_expression",
    "arrow_function",
    "method_definition",
    "program",
}


def ts_in_scope(path: str) -> bool:
    return (
        path.startswith(TS_ROOTS)
        and path.endswith((".ts", ".tsx", ".mts", ".cts"))
        and not path.endswith(".d.ts")
        and not TS_TEST.search(path)
    )


def tree_nodes(node: Node) -> list[Node]:
    nodes = [node]
    for child in nodes:
        nodes.extend(child.named_children)
    return nodes


def ts_text(node: Node) -> str:
    return (node.text or b"").decode()


def ts_separator(node: Node) -> bool:
    return node.type in {"string", "template_string"} and ts_text(node)[1:-1] in {
        "\\n",
        "\\r\\n",
        "\n",
    }


def ts_document(node: Node) -> bool:
    if node.type in {"string", "template_string"}:
        if node.type == "string":
            text = ts_text(node)[1:-1]
        else:
            text = "".join(
                "VALUE" if c.type == "template_substitution" else ts_text(c)
                for c in node.named_children
            )
        return any(
            TS_DOCUMENT.match(line) for line in text.replace("\\n", "\n").splitlines()
        )
    if node.type in {"array", "spread_element"}:
        return any(ts_document(c) for c in node.named_children)
    if node.type in WRAPPERS and node.named_children:
        return ts_document(node.named_children[0])
    if node.type == "call_expression":
        fn = node.child_by_field_name("function")
        args = node.child_by_field_name("arguments")
        if fn is not None and fn.type == "member_expression" and args is not None:
            prop = fn.child_by_field_name("property")
            if prop is not None and prop.text in {b"map", b"flatMap"}:
                for callback in args.named_children:
                    if callback.type == "arrow_function":
                        body = callback.child_by_field_name("body")
                        if body is not None and body.type == "statement_block":
                            if any(
                                ts_document(v)
                                for n in tree_nodes(body)
                                if n.type == "return_statement"
                                for v in n.named_children
                            ):
                                return True
                        elif body is not None and ts_document(body):
                            return True
    if node.type == "ternary_expression":
        return any(
            ts_document(c)
            for field in ("consequence", "alternative")
            if (c := node.child_by_field_name(field)) is not None
        )
    if node.type == "binary_expression":
        left = node.child_by_field_name("left")
        return left is not None and ts_document(left)
    return False


def ts_unwrap(node: Node) -> Node:
    while node.type in WRAPPERS and node.named_children:
        node = node.named_children[0]
    return node


def ts_array(node: Node, collection: Node) -> Node:
    collection = ts_unwrap(collection)
    if collection.type != "identifier":
        return collection
    scope = node.parent
    while scope is not None:
        if scope.type in FUNCTIONS:
            matches = [
                n
                for n in tree_nodes(scope)
                if n.type == "variable_declarator"
                and n.start_byte < node.start_byte
                and (name := n.child_by_field_name("name")) is not None
                and name.text == collection.text
            ]
            if matches:
                latest = max(matches, key=lambda n: n.start_byte)
                value = latest.child_by_field_name("value")
                if value is not None:
                    return ts_unwrap(value)
                return collection
        scope = scope.parent
    return collection


def ts_findings(path: str, source: bytes) -> list[int]:
    language = (
        tree_sitter_typescript.language_tsx()
        if path.endswith(".tsx")
        else tree_sitter_typescript.language_typescript()
    )
    root = Parser(Language(language)).parse(source).root_node
    if root.has_error:
        raise SyntaxError("cannot parse TypeScript", (path, 1, 1, ""))
    out: set[int] = set()
    for node in tree_nodes(root):
        if node.type != "call_expression":
            continue
        fn = node.child_by_field_name("function")
        args = node.child_by_field_name("arguments")
        if fn is None or fn.type != "member_expression" or args is None:
            continue
        prop = fn.child_by_field_name("property")
        collection = fn.child_by_field_name("object")
        separators = [c for c in args.named_children if c.type != "comment"]
        if (
            prop is not None
            and prop.text == b"join"
            and collection is not None
            and len(separators) == 1
            and ts_separator(separators[0])
        ):
            array = ts_array(node, collection)
            if (
                array.type == "array"
                and array.start_point.row < array.end_point.row
                and ts_document(array)
            ):
                out.add(array.start_point.row + 1)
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
        ts = ts_in_scope(rel)
        if not (ts or in_scope(rel)) or not (root / rel).is_file():
            continue
        try:
            source = (root / rel).read_text()
            lines = ts_findings(rel, source.encode()) if ts else findings(source)
        except SyntaxError as error:
            report.append(f"{rel}:{error.lineno or 1}: [parse] {error.msg}")
            continue
        message = TS_MESSAGE if ts else MESSAGE
        report += [f"{rel}:{line}: [generator-template] {message}" for line in lines]
    sys.stdout.write(
        ("\n".join(report) if report else "generator templates: ok") + "\n"
    )
    return 1 if report else 0


if __name__ == "__main__":
    sys.exit(main())
