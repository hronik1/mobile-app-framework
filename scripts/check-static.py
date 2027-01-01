#!/usr/bin/env python3
import ast
import json
import posixpath
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path, PurePosixPath

import tree_sitter_typescript
import yaml
from tree_sitter import Language, Node, Parser

TYPESCRIPT = Language(tree_sitter_typescript.language_typescript())
TSX = Language(tree_sitter_typescript.language_tsx())
SENTINEL_ROOTS = ("packages/verify/", "packages/deploy/", "scripts/")
TEST_PATH = re.compile(
    r"(^|/)(tests|__tests__|fixtures)/|\.(test|spec)\.[jt]sx?$|(^|/)test_[^/]*\.py$"
)
WORKFLOWS = ".github/workflows/"
VERIFY_RUN = re.compile(r"(^|[\s;&|(])\./verify\b|packages/verify\b")
IMPORT = re.compile(
    r"""(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["']([^"']+)["']""",
    re.MULTILINE,
)
TS_SUFFIXES = (".ts", ".tsx", ".mts", ".cts")

Finding = tuple[str, int, str, str]


def repository_files(root: Path) -> tuple[list[str], set[str]]:
    def git(*args: str, stdin: str = "") -> list[str]:
        cmd = ["git", "-C", str(root), *args]
        out = subprocess.run(
            cmd, input=stdin, capture_output=True, text=True, check=True
        )
        return [field for field in out.stdout.split("\0") if field]

    listed = git("ls-files", "-z", "--cached", "--others", "--exclude-standard")
    paths = [p for p in listed if (root / p).is_file() and not (root / p).is_symlink()]
    stdin = "".join(f"{p}\0" for p in paths)
    fields = git("check-attr", "-z", "--stdin", "linguist-generated", stdin=stdin)
    return paths, {
        p
        for p, v in zip(fields[::3], fields[2::3], strict=True)
        if v in {"set", "true"}
    }


def walk(node: Node) -> list[Node]:
    nodes = [node]
    for current in nodes:
        nodes.extend(current.children)
    return nodes


def unwrap(node: Node) -> Node:
    while node.type == "parenthesized_expression" and node.named_child_count == 1:
        node = node.named_children[0]
    return node


def literal_text(node: Node) -> str | None:
    node = unwrap(node)
    if node.type == "string" or (
        node.type == "template_string"
        and all(child.type == "string_fragment" for child in node.named_children)
    ):
        return "".join(
            c.text.decode() for c in node.named_children if c.type == "string_fragment"
        )
    return None


def is_sentinel(node: Node) -> bool:
    node = unwrap(node)
    return literal_text(node) == "" or (node.type == "number" and node.text == b"0")


def ts_missing_test(condition: Node) -> tuple[str, bool] | None:
    condition = unwrap(condition)
    if condition.type == "unary_expression":
        argument = condition.child_by_field_name("argument")
        operator = condition.child_by_field_name("operator")
        if argument is None or operator is None or operator.text != b"!":
            return None
        return unwrap(argument).text.decode(), True
    if condition.type == "binary_expression":
        operator = condition.child_by_field_name("operator")
        left = condition.child_by_field_name("left")
        right = condition.child_by_field_name("right")
        if operator is None or left is None or right is None:
            return None
        op = operator.text.decode()
        if op not in {"===", "!==", "==", "!="}:
            return None
        for candidate, other in ((right, left), (left, right)):
            if candidate.text in {b"undefined", b"null"}:
                return unwrap(other).text.decode(), op in {"===", "=="}
        return None
    if condition.type in {"identifier", "member_expression", "subscript_expression"}:
        return condition.text.decode(), False
    return None


def same_value(tested: str, branch: Node) -> bool:
    branch = unwrap(branch)
    fn = branch.child_by_field_name("function")
    name = tested.encode()
    return branch.text == name or (
        branch.type == "call_expression" and fn is not None and fn.text == name
    )


def ts_ternary_coerces(node: Node) -> bool:
    c = node.child_by_field_name("condition")
    yes = node.child_by_field_name("consequence")
    no = node.child_by_field_name("alternative")
    if c is None or yes is None or no is None:
        return False
    tested = ts_missing_test(c)
    if tested is None:
        return False
    expr, missing = tested
    if (is_sentinel(yes if missing else no)) and same_value(
        expr, no if missing else yes
    ):
        return True
    truthy = unwrap(c).type in {
        "identifier",
        "member_expression",
        "subscript_expression",
    }
    return truthy and is_sentinel(yes) and same_value(expr, no)


def ts_assignments(node: Node) -> list[tuple[bytes, Node]]:
    out: list[tuple[bytes, Node]] = []
    for n in walk(node):
        if n.type in {"variable_declarator", "assignment_expression"}:
            left = n.child_by_field_name(
                "name" if n.type == "variable_declarator" else "left"
            )
            right = n.child_by_field_name(
                "value" if n.type == "variable_declarator" else "right"
            )
            if left is not None and right is not None:
                out.append((left.text, right))
    return out


def uses(tested: str, text: str) -> bool:
    return (
        re.search(r"(?<![\w$.])" + re.escape(tested) + r"(?![\w$])", text) is not None
    )


def ts_statement_coerces(node: Node) -> bool:
    c = node.child_by_field_name("condition")
    tested = ts_missing_test(c) if c is not None else None
    if tested is None:
        return False
    expr, missing = tested
    branches = [
        (node.child_by_field_name("consequence"), missing),
        (node.child_by_field_name("alternative"), not missing),
    ]
    prev = node.prev_named_sibling
    while prev is not None and prev.type == "comment":
        prev = prev.prev_named_sibling
    initial: set[bytes] = set()
    if prev is not None and prev.type in {
        "lexical_declaration",
        "variable_declaration",
        "expression_statement",
    }:
        initial = {name for name, value in ts_assignments(prev) if is_sentinel(value)}
    for branch, absent in branches:
        if branch is None:
            continue
        for name, value in ts_assignments(branch):
            if absent and name.decode() == expr and is_sentinel(value):
                return True
            if not absent and name in initial and uses(expr, value.text.decode()):
                return True
    return False


def ts_optional_number(node: Node) -> bool:
    if node.type != "call_expression":
        return False
    fn = node.child_by_field_name("function")
    args = node.child_by_field_name("arguments")
    if (
        fn is None
        or args is None
        or fn.text not in {b"Number", b"parseInt", b"Number.parseInt"}
    ):
        return False
    values = [a for a in args.named_children if a.type != "comment"]
    return bool(values) and any(n.type == "optional_chain" for n in walk(values[0]))


def ts_sentinel_findings(path: str, source: bytes) -> list[Finding]:
    root = Parser(TSX if path.endswith("x") else TYPESCRIPT).parse(source).root_node
    if root.has_error:
        return [(path, 1, "parse", "cannot parse, so sentinel coercions may be hidden")]
    findings: list[Finding] = []
    for node in walk(root):
        bad = (node.type == "ternary_expression" and ts_ternary_coerces(node)) or (
            node.type == "if_statement" and ts_statement_coerces(node)
        )
        if node.type in {"binary_expression", "augmented_assignment_expression"}:
            op = node.child_by_field_name("operator")
            right = node.child_by_field_name("right")
            if op is not None and right is not None:
                bad = (
                    op.text in {b"??", b"||", b"??=", b"||="}
                    and literal_text(right) == ""
                ) or (op.text in {b"??", b"??="} and is_sentinel(right))
        if bad:
            detail = "fallbacks to empty values or 0 coerce a missing value"
            findings.append((path, node.start_point[0] + 1, "sentinel", detail))
        if ts_optional_number(node):
            detail = "numeric conversion of an optional-chained value can produce NaN; check for a missing value first"
            findings.append((path, node.start_point[0] + 1, "sentinel", detail))
    return findings


def py_empty(node: ast.expr, number: bool = False) -> bool:
    return isinstance(node, ast.Constant) and (
        node.value == "" or (number and type(node.value) is int and node.value == 0)
    )


def py_missing_test(test: ast.expr) -> tuple[ast.expr | None, bool]:
    if isinstance(test, ast.UnaryOp) and isinstance(test.op, ast.Not):
        return test.operand, True
    if isinstance(test, ast.Compare) and len(test.ops) == 1:
        op = test.ops[0]
        if isinstance(op, (ast.Is, ast.IsNot, ast.Eq, ast.NotEq)):
            for a, b in (
                (test.comparators[0], test.left),
                (test.left, test.comparators[0]),
            ):
                if isinstance(a, ast.Constant) and a.value is None:
                    return b, isinstance(op, (ast.Is, ast.Eq))
        return None, False
    return test, False


def py_assignments(nodes: list[ast.stmt]) -> list[tuple[str, ast.expr]]:
    out: list[tuple[str, ast.expr]] = []
    for n in nodes:
        if isinstance(n, ast.Assign):
            out += [(ast.unparse(t), n.value) for t in n.targets]
        elif isinstance(n, ast.AnnAssign) and n.value is not None:
            out.append((ast.unparse(n.target), n.value))
    return out


def py_statement_lines(tree: ast.AST) -> list[int]:
    lines: list[int] = []
    for parent in ast.walk(tree):
        for _, body in ast.iter_fields(parent):
            if not isinstance(body, list):
                continue
            for i, node in enumerate(body):
                if not isinstance(node, ast.If):
                    continue
                tested, missing = py_missing_test(node.test)
                if tested is None:
                    continue
                expr = ast.unparse(tested)
                initial = {
                    name
                    for name, value in py_assignments(body[max(0, i - 1) : i])
                    if py_empty(value, True)
                }
                bad = any(
                    (absent and name == expr and py_empty(value, True))
                    or (
                        not absent
                        and name in initial
                        and uses(expr, ast.unparse(value))
                    )
                    for branch, absent in (
                        (node.body, missing),
                        (node.orelse, not missing),
                    )
                    for name, value in py_assignments(branch)
                )
                if bad:
                    lines.append(node.lineno)
    return lines


def py_sentinel_findings(path: str, source: bytes) -> list[Finding]:
    try:
        tree = ast.parse(source)
    except SyntaxError as error:
        return [(path, error.lineno or 1, "parse", "cannot parse")]
    lines: list[int] = []
    for node in ast.walk(tree):
        bad = False
        line = getattr(node, "lineno", 1)
        if isinstance(node, ast.BoolOp) and isinstance(node.op, ast.Or):
            bad = any(py_empty(v) for v in node.values[1:])
        elif isinstance(node, ast.IfExp):
            tested, missing = py_missing_test(node.test)
            fallback, other = (
                (node.body, node.orelse) if missing else (node.orelse, node.body)
            )
            bad = (
                tested is not None
                and py_empty(fallback, True)
                and ast.dump(tested) == ast.dump(other)
            )
        elif isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
            bad = (
                node.func.attr == "get"
                and len(node.args) == 2
                and py_empty(node.args[1])
            )
        if bad:
            lines.append(line)
    lines += py_statement_lines(tree)
    detail = "fallbacks to empty values or 0 coerce a missing value"
    return [(path, line, "sentinel", detail) for line in lines]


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
        body = ast.parse(source).body
    except SyntaxError:
        return False
    imports = 0
    for node in body:
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            imports += 1
        elif (
            isinstance(node, ast.Expr)
            and isinstance(node.value, ast.Constant)
            and isinstance(node.value.value, str)
        ):
            continue
        else:
            targets = (
                node.targets
                if isinstance(node, ast.Assign)
                else [node.target]
                if isinstance(node, ast.AnnAssign)
                else []
            )
            if not any(isinstance(t, ast.Name) and t.id == "__all__" for t in targets):
                return False
    return imports > 0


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
    return PurePosixPath(posixpath.normpath(str(path)))


def imported_files(root: Path, paths: list[str], candidates: set[str]) -> set[str]:
    known = set(paths)
    imported: set[str] = set()
    for path in paths:
        parent = PurePosixPath(path).parent
        suffix = PurePosixPath(path).suffix
        targets: list[PurePosixPath] = []
        bare: list[str] = []
        if suffix in (*TS_SUFFIXES, ".js", ".jsx", ".mjs", ".cjs"):
            for m in IMPORT.finditer((root / path).read_text(errors="replace")):
                spec = m.group(1)
                if spec.startswith("."):
                    targets.append(normalize(parent / spec))
                else:
                    bare.append(spec)
        elif suffix == ".py":
            try:
                tree = ast.parse((root / path).read_bytes())
            except SyntaxError:
                continue
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    roots = [a.name for a in node.names]
                    names = [r.replace(".", "/") for r in roots]
                elif isinstance(node, ast.ImportFrom):
                    mod = node.module.replace(".", "/") if node.module else ""
                    names = [mod, *[f"{mod}/{a.name}" for a in node.names]]
                    if node.level:
                        base = (
                            parent
                            if node.level == 1
                            else parent.parents[node.level - 2]
                        )
                        targets += [normalize(base / n) for n in names]
                        names = []
                else:
                    continue
                for n in names:
                    targets += [
                        PurePosixPath(pre + n)
                        for pre in ("", "backend/", "packages/framework-core/src/")
                    ]
        for target in targets:
            imported |= module_candidates(target) & known
        tails = {b.split("/")[-1] for b in bare}
        imported |= {c for c in candidates if PurePosixPath(c).stem in tails}
    return imported


def shim_findings(root: Path, paths: list[str], generated: set[str]) -> list[Finding]:
    candidates: set[str] = set()
    for path in set(paths) - generated:
        name = PurePosixPath(path).name
        if path.endswith(".py") and name != "__init__.py":
            shim = python_shim((root / path).read_bytes())
        elif path.endswith((".ts", ".tsx")) and name not in {"index.ts", "index.tsx"}:
            shim = typescript_shim(path, (root / path).read_bytes())
        else:
            shim = False
        if shim:
            candidates.add(path)
    dead = candidates - imported_files(root, paths, candidates) if candidates else set()
    compat = compat_shim_findings(root, paths, generated)
    flagged = {f[0] for f in compat}
    return [
        (p, 1, "dead-shim", "re-export-only module that nothing imports; delete it")
        for p in sorted(dead - flagged)
    ] + compat


def glob_regex(pattern: str) -> re.Pattern[str]:
    mapping = {"**/": ".*", "**": ".*", "*": "[^/]*", "?": "[^/]"}
    parts = re.split(r"(\*\*/|\*\*|\*|\?)", pattern)
    return re.compile(
        "".join(mapping[p] if p in mapping else re.escape(p) for p in parts) + r"\Z"
    )


def path_matches(path: str, patterns: list[str]) -> bool:
    matched = False
    for pattern in patterns:
        negated = pattern.startswith("!")
        if glob_regex(pattern[1:] if negated else pattern).match(path):
            matched = not negated
    return matched


def transitive_imports(root: Path, entry: str, known: set[str]) -> set[str]:
    seen: set[str] = set()
    queue = [entry]
    while queue:
        current = queue.pop()
        if current in seen:
            continue
        seen.add(current)
        if current.endswith((*TS_SUFFIXES, ".js", ".mjs")):
            for match in IMPORT.finditer((root / current).read_text(errors="replace")):
                spec = match.group(1)
                if spec.startswith("."):
                    base = normalize(PurePosixPath(current).parent / spec)
                    queue += sorted(module_candidates(base) & known)
    return seen


def workflow_findings(root: Path, paths: list[str]) -> list[Finding]:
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
        if not isinstance(document, dict) or not VERIFY_RUN.search(text):
            continue
        on = document.get("on", document.get(True))
        if not isinstance(on, dict):
            continue
        for event in ("pull_request", "push"):
            config = on.get(event)
            if not isinstance(config, dict) or "paths" not in config:
                continue
            patterns = config["paths"]
            line = next(
                (
                    n
                    for n, l in enumerate(text.splitlines(), 1)
                    if re.match(r"\s*paths:", l)
                ),
                1,
            )
            if not isinstance(patterns, list) or not all(
                isinstance(p, str) for p in patterns
            ):
                findings.append(
                    (
                        path,
                        line,
                        "path-filter",
                        f"on.{event}.paths must be a list of strings",
                    )
                )
                continue
            known = set(paths)
            deps = transitive_imports(root, "packages/verify/src/cli.ts", known)
            deps |= {"verify"} & known
            steps = workflow_steps(document)
            runs = [s["run"] for s in steps if isinstance(s.get("run"), str)]
            if any(BUN_INSTALL.search(r) for r in runs):
                deps |= set(BUN_INPUTS) & known
                deps |= {
                    p
                    for p in known
                    if PurePosixPath(p).name == "package.json"
                    and p.split("/")[0] in {"frontend", "packages"}
                }
            runs_deploy = any(DEPLOY_RUN.search(r) for r in runs)
            docker_sources_seen = deps if runs_deploy else set()
            for dockerfile, context in workflow_dockerfiles(
                root, steps, docker_sources_seen
            ):
                deps |= docker_inputs(root, dockerfile, context, known)
            deps |= lint_scan_files(root, known, runs_deploy)
            missing = sorted(d for d in deps if not path_matches(d, patterns))
            if missing:
                detail = f"on.{event}.paths misses {', '.join(missing[:5])}; add patterns that cover them"
                findings.append((path, line, "path-filter", detail))
    return findings


JS_SUFFIXES = (*TS_SUFFIXES, ".js", ".jsx", ".mjs", ".cjs")
SHIM_BASELINE: frozenset[str] = frozenset()
BUN_INSTALL = re.compile(r"(^|[\s;&|(])bun\s+(ci|install)\b")
BUN_INPUTS = ("package.json", "bun.lock", ".tool-versions")
DOCKER_BUILD = re.compile(r"\bdocker\s+(buildx\s+)?build\b")
DOCKERFILE_FLAG = re.compile(
    r"""["'](?:-f|--file)["']\s*,\s*["']([^"']+)["']|(?:^|\s)(?:-f|--file)[=\s]+["']?([^\s"']+)"""
)
DEPLOY_RUN = re.compile(r"\./verify\s+deploy\b")
DEPENDENCY_FIELDS = (
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
)
NODE_BUILTINS = frozenset(
    [
        "assert",
        "async_hooks",
        "buffer",
        "child_process",
        "cluster",
        "console",
        "constants",
        "crypto",
        "dgram",
        "diagnostics_channel",
        "dns",
        "domain",
        "events",
        "fs",
        "http",
        "http2",
        "https",
        "inspector",
        "module",
        "net",
        "os",
        "path",
        "perf_hooks",
        "process",
        "punycode",
        "querystring",
        "readline",
        "repl",
        "stream",
        "string_decoder",
        "sys",
        "timers",
        "tls",
        "trace_events",
        "tty",
        "url",
        "util",
        "v8",
        "vm",
        "wasi",
        "worker_threads",
        "zlib",
    ]
)
COMPOSE_FILE = re.compile(r"(docker-)?compose[^/]*\.ya?ml\Z")


def workflow_steps(document: dict[str, object]) -> list[dict[str, object]]:
    jobs = document.get("jobs")
    if not isinstance(jobs, dict):
        return []
    steps: list[dict[str, object]] = []
    for job in jobs.values():
        if isinstance(job, dict) and isinstance(job.get("steps"), list):
            steps += [s for s in job["steps"] if isinstance(s, dict)]
    return steps


def dockerignore_rules(text: str) -> list[tuple[re.Pattern[str], bool]]:
    rules: list[tuple[re.Pattern[str], bool]] = []
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        negated = line.startswith("!")
        if negated:
            line = line[1:].strip()
        line = line.strip("/")
        if not line or line == ".":
            continue
        if "/" not in line:
            line = f"**/{line}"
        rules.append((glob_regex(line), negated))
    return rules


def docker_ignored(path: str, rules: list[tuple[re.Pattern[str], bool]]) -> bool:
    parts = path.split("/")
    prefixes = ["/".join(parts[:i]) for i in range(1, len(parts) + 1)]
    ignored = False
    for pattern, negated in rules:
        if any(pattern.match(p) for p in prefixes):
            ignored = not negated
    return ignored


def docker_sources(text: str) -> list[str]:
    joined = re.sub(r"\\\n\s*", " ", text)
    sources: list[str] = []
    for line in joined.splitlines():
        stripped = line.strip()
        for mount in re.findall(r"--mount=(\S+)", stripped):
            options = dict(o.split("=", 1) for o in mount.split(",") if "=" in o)
            source = options.get("source", options.get("src"))
            if (
                options.get("type") == "bind"
                and source is not None
                and "from" not in options
            ):
                sources.append(source)
        if not stripped.upper().startswith(("COPY ", "ADD ")):
            continue
        rest = stripped.split(None, 1)[1]
        flags = re.findall(r"--(\S+)", rest)
        if any(f == "from" or f.startswith("from=") for f in flags):
            continue
        rest = re.sub(r"--\S+\s*", "", rest).strip()
        if rest.startswith("["):
            try:
                items = json.loads(rest)
            except json.JSONDecodeError:
                continue
            args = [a for a in items if isinstance(a, str)]
        else:
            args = rest.split()
        sources += args[:-1]
    return sources


def docker_inputs(
    root: Path, dockerfile: str, context: str, known: set[str]
) -> set[str]:
    context = "" if context in {".", ""} else context.strip("/")
    docker_file = posixpath.normpath(posixpath.join(context, dockerfile))
    if docker_file not in known:
        return set()
    specific = f"{docker_file}.dockerignore"
    ignore = (
        specific
        if specific in known
        else posixpath.normpath(posixpath.join(context, ".dockerignore"))
    )
    rules = dockerignore_rules((root / ignore).read_text()) if ignore in known else []
    inputs = {docker_file}
    if ignore in known:
        inputs.add(ignore)
    prefix = f"{context}/" if context else ""
    context_files = [p[len(prefix) :] for p in known if p.startswith(prefix)]
    for source in docker_sources((root / docker_file).read_text()):
        source = posixpath.normpath(source)
        if source in {".", "/", ""}:
            inputs |= {
                prefix + p for p in context_files if not docker_ignored(p, rules)
            }
            continue
        pattern = glob_regex(source)
        for p in context_files:
            under = p == source or p.startswith(source + "/")
            if (under or pattern.match(p)) and not docker_ignored(p, rules):
                inputs.add(prefix + p)
    return inputs


def workflow_dockerfiles(
    root: Path, steps: list[dict[str, object]], sources: set[str]
) -> set[tuple[str, str]]:
    found: set[tuple[str, str]] = set()
    for step in steps:
        uses = step.get("uses")
        if isinstance(uses, str) and uses.startswith("docker/build-push-action"):
            with_ = step.get("with")
            if isinstance(with_, dict):
                context = with_.get("context", ".")
                file = with_.get("file")
                if isinstance(context, str):
                    name = (
                        file
                        if isinstance(file, str)
                        else posixpath.join(context, "Dockerfile")
                    )
                    found.add((name, context))
        run = step.get("run")
        if isinstance(run, str) and DOCKER_BUILD.search(run):
            match = DOCKERFILE_FLAG.search(run)
            words = run.split()
            context = words[-1] if words else "."
            name = next((g for g in match.groups() if g), None) if match else None
            found.add((name if name is not None else "Dockerfile", context))
    texts = [
        (root / source).read_text(errors="replace")
        for source in sources
        if source.endswith(JS_SUFFIXES)
    ]
    builds = any(
        DOCKER_BUILD.search(text) or '"docker", "build"' in text for text in texts
    )
    for text in texts if builds else []:
        for match in DOCKERFILE_FLAG.finditer(text):
            name = next((g for g in match.groups() if g), None)
            if (
                name is not None
                and "${" not in name
                and "Dockerfile" in PurePosixPath(name).name
            ):
                found.add((name, "."))
    return found


def lint_scan_files(root: Path, known: set[str], runs_deploy: bool) -> set[str]:
    leak = "packages/verify/src/cloud-leak.ts"
    if not runs_deploy or leak not in known:
        return set()
    text = (root / leak).read_text()
    files: set[str] = set()
    roots = re.search(r"const ROOTS = \[([^\]]*)\]", text)
    if roots is not None:
        for value in re.findall(r'"([^"]+)"', roots.group(1)):
            files |= {p for p in known if p == value or p.startswith(value + "/")}
    compose = re.search(r"const COMPOSE_DIRS = \[([^\]]*)\]", text)
    if compose is not None:
        for value in re.findall(r'"([^"]*)"', compose.group(1)):
            prefix = "" if value == "" else value + "/"
            files |= {
                p
                for p in known
                if p.startswith(prefix)
                and "/" not in p[len(prefix) :]
                and COMPOSE_FILE.match(p[len(prefix) :])
            }
    return files


def top_package(path: str) -> str:
    parts = path.split("/")
    if parts[0] == "packages" and len(parts) > 1:
        return "/".join(parts[:2])
    return parts[0]


def shim_targets(root: Path, path: str) -> list[str]:
    parent = PurePosixPath(path).parent
    targets: list[str] = []
    if path.endswith(".py"):
        try:
            body = ast.parse((root / path).read_bytes()).body
        except SyntaxError:
            return []
        for node in body:
            if isinstance(node, ast.Import):
                targets += ["pkg:" + a.name for a in node.names]
            elif isinstance(node, ast.ImportFrom):
                if node.level:
                    base = parent if node.level == 1 else parent.parents[node.level - 2]
                    mod = node.module.replace(".", "/") if node.module else ""
                    targets.append("path:" + str(normalize(base / mod)))
                elif node.module:
                    targets.append("pkg:" + node.module)
    else:
        tree = Parser(TSX if path.endswith("x") else TYPESCRIPT).parse(
            (root / path).read_bytes()
        )
        for statement in tree.root_node.named_children:
            source = statement.child_by_field_name("source")
            if statement.type != "export_statement" or source is None:
                continue
            spec = literal_text(source)
            if spec is None:
                continue
            if spec.startswith("."):
                targets.append("path:" + str(normalize(parent / spec)))
            else:
                targets.append("bare:" + spec)
    return targets


def target_package(target: str, shim: str) -> str | None:
    kind, _, value = target.partition(":")
    if kind == "path":
        return top_package(value)
    if kind == "pkg":
        head = value.split(".")[0]
        if head == "app":
            return "backend"
        if head == "framework_core":
            return "packages/framework-core"
        return head
    if value.startswith(("@/", "#")):
        return top_package(shim)
    parts = value.split("/")
    return "/".join(parts[:2]) if value.startswith("@") else parts[0]


def compat_shim_findings(
    root: Path, paths: list[str], generated: set[str]
) -> list[Finding]:
    findings: list[Finding] = []
    for path in sorted(set(paths) - generated - SHIM_BASELINE):
        name = PurePosixPath(path).name
        if path.endswith(".py") and name != "__init__.py":
            shim = python_shim((root / path).read_bytes())
        elif path.endswith((".ts", ".tsx")) and name not in {"index.ts", "index.tsx"}:
            shim = typescript_shim(path, (root / path).read_bytes())
        else:
            continue
        if not shim:
            continue
        own = top_package(path)
        others = sorted(
            {
                package
                for t in shim_targets(root, path)
                if (package := target_package(t, path)) is not None and package != own
            }
        )
        if others:
            findings.append(
                (
                    path,
                    1,
                    "compat-shim",
                    f"re-export-only module forwards {', '.join(others)}; import that package directly",
                )
            )
    return findings


def package_name(spec: str) -> str:
    parts = spec.split("/")
    return "/".join(parts[:2]) if spec.startswith("@") else parts[0]


def declared_dependencies(root: Path, manifest: str) -> set[str]:
    try:
        data = json.loads((root / manifest).read_text())
    except (OSError, json.JSONDecodeError):
        return set()
    if not isinstance(data, dict):
        return set()
    names: set[str] = set()
    for field in DEPENDENCY_FIELDS:
        deps = data.get(field)
        if isinstance(deps, dict):
            names |= set(deps)
    return names


def alias_prefixes(root: Path, directory: PurePosixPath) -> set[str]:
    prefixes: set[str] = set()
    current = directory
    while True:
        config = current / "tsconfig.json"
        if (root / config).is_file():
            try:
                text = (root / config).read_text()
                data = json.loads(re.sub(r"/\*.*?\*/", "", text, flags=re.DOTALL))
            except json.JSONDecodeError:
                data = None
            options = data.get("compilerOptions") if isinstance(data, dict) else None
            paths = options.get("paths") if isinstance(options, dict) else None
            if isinstance(paths, dict):
                prefixes |= {k.removesuffix("*") for k in paths}
            break
        if str(current) == ".":
            break
        current = current.parent
    return prefixes


def module_specifiers(path: str, source: bytes) -> list[tuple[int, str]]:
    tree = Parser(TSX if path.endswith(("x", ".js", ".jsx")) else TYPESCRIPT).parse(
        source
    )
    found: list[tuple[int, str]] = []
    for node in walk(tree.root_node):
        spec: Node | None = None
        if node.type in {"import_statement", "export_statement"}:
            spec = node.child_by_field_name("source")
        elif node.type == "call_expression":
            fn = node.child_by_field_name("function")
            args = node.child_by_field_name("arguments")
            if fn is None or args is None:
                continue
            is_import = fn.type == "import"
            is_require = fn.type == "identifier" and fn.text == b"require"
            if (is_import or is_require) and args.named_child_count >= 1:
                spec = args.named_children[0]
        elif node.type == "import_require_clause":
            spec = next((c for c in node.named_children if c.type == "string"), None)
        if spec is None:
            continue
        text = literal_text(spec)
        if text is not None:
            found.append((spec.start_point[0] + 1, text))
    return found


def undeclared_dependency_findings(
    root: Path, paths: list[str], generated: set[str]
) -> list[Finding]:
    known = set(paths)
    root_deps = (
        declared_dependencies(root, "package.json")
        if "package.json" in known
        else set()
    )
    findings: list[Finding] = []
    manifest_cache: dict[str, set[str]] = {}
    alias_cache: dict[PurePosixPath, set[str]] = {}
    for path in paths:
        if path in generated or not path.endswith(JS_SUFFIXES):
            continue
        directory = PurePosixPath(path).parent
        manifest: str | None = None
        current = directory
        while True:
            candidate = (
                str(current / "package.json") if str(current) != "." else "package.json"
            )
            if candidate in known:
                manifest = candidate
                break
            if str(current) == ".":
                break
            current = current.parent
        if manifest is None:
            continue
        if manifest not in manifest_cache:
            manifest_cache[manifest] = declared_dependencies(root, manifest)
        declared = manifest_cache[manifest] | root_deps
        for line, spec in module_specifiers(path, (root / path).read_bytes()):
            if spec.startswith(("./", "../", "/", "node:", "bun:")) or spec in {
                ".",
                "..",
            }:
                continue
            name = package_name(spec)
            if name in NODE_BUILTINS or name == "bun":
                continue
            if directory not in alias_cache:
                alias_cache[directory] = alias_prefixes(root, directory)
            if (
                any(
                    spec.startswith(prefix)
                    for prefix in alias_cache[directory]
                    if prefix.endswith("/")
                )
                or spec in alias_cache[directory]
            ):
                continue
            if name in declared:
                continue
            findings.append(
                (
                    path,
                    line,
                    "undeclared-dependency",
                    f'"{name}" is imported but not declared in {manifest} or package.json',
                )
            )
    return findings


def cloud_leak_ci_findings(root: Path, paths: list[str]) -> list[Finding]:
    if "packages/verify/src/cloud-leak.ts" not in paths:
        return []
    path = ".github/workflows/verify.yml"
    finding: list[Finding] = [
        (
            path,
            1,
            "path-filter",
            "must run ./verify deploy --static unconditionally on every pull request",
        )
    ]
    if path not in paths:
        return finding
    try:
        doc = yaml.safe_load((root / path).read_text())
    except yaml.YAMLError:
        return [(path, 1, "parse", "cannot parse workflow")]
    if not isinstance(doc, dict):
        return finding
    on = doc.get("on", doc.get(True))
    if isinstance(on, dict):
        pr = on.get("pull_request", False)
        if pr is not None and pr != {}:
            return finding
    elif on != "pull_request" and not (isinstance(on, list) and "pull_request" in on):
        return finding
    jobs = doc.get("jobs")
    if not isinstance(jobs, dict):
        return finding
    commands = (
        "./verify deploy --static --json",
        "./verify deploy --static",
        "./verify deploy --json",
        "./verify deploy",
    )
    for job in jobs.values():
        if (
            not isinstance(job, dict)
            or {"if", "continue-on-error", "needs"} & job.keys()
        ):
            continue
        defaults = [
            d.get("run")
            for d in (doc.get("defaults"), job.get("defaults"))
            if isinstance(d, dict)
        ]
        if any(isinstance(d, dict) and "working-directory" in d for d in defaults):
            continue
        steps = job.get("steps")
        if not isinstance(steps, list):
            continue
        for step in steps:
            if (
                isinstance(step, dict)
                and step.get("run") in commands
                and not {"if", "continue-on-error", "working-directory"} & step.keys()
            ):
                return []
    return finding


def main() -> int:
    root = Path(__file__).resolve().parent.parent
    paths, generated = repository_files(root)
    findings = (
        sentinel_findings(root, [p for p in paths if p not in generated])
        + shim_findings(root, paths, generated)
        + workflow_findings(root, paths)
        + cloud_leak_ci_findings(root, paths)
        + undeclared_dependency_findings(root, paths, generated)
    )
    for path, line, category, detail in sorted(findings):
        sys.stdout.write(f"{path}:{line}: {category}: {detail}\n")
    if findings:
        sys.stdout.write(f"{len(findings)} static check finding(s)\n")
    return 1 if findings else 0


SCRIPT = Path(__file__).resolve()


def scan(path: str, source: str) -> list[str]:
    fn = py_sentinel_findings if path.endswith(".py") else ts_sentinel_findings
    return [category for _, _, category, _ in fn(path, source.encode())]


def run_repo(files: dict[str, str]) -> subprocess.CompletedProcess[str]:
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        subprocess.run(["git", "init", "-q", tmp], check=True)
        (root / "scripts").mkdir()
        (root / "scripts/check-static.py").write_bytes(SCRIPT.read_bytes())
        for name, content in files.items():
            target = root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content)
        return subprocess.run(
            [sys.executable, str(root / "scripts/check-static.py")],
            capture_output=True,
            text=True,
            check=False,
        )


class StaticCheckTest(unittest.TestCase):
    def check(self, path: str, blob: str, expected: list[str]) -> None:
        for source in blob.strip().splitlines():
            with self.subTest(source=source):
                source = (
                    "\n".join(source.split(" | ")) if path.endswith(".py") else source
                )
                self.assertEqual(scan(path, source), expected)

    def test_sentinels_fail(self) -> None:
        self.check(
            "a.ts",
            """
const a = env.USER ?? "";
const a = env.USER ?? '';
const a = env.USER || "";
const a = env.USER || '';
const a = env.PORT ?? 0;
const a = env.USER ?? ("");
const a = env.USER ?? ``;
const a = x === undefined ? "" : x;
const a = value !== undefined ? value : '';
const a = value == null ? 0 : value;
const a = value ? "" : value;
const a = !value ? "" : value;
const a = Number(match?.[1]);
const a = parseInt(x?.y, 10);
const a = Number.parseInt(x?.y.trim(), 10);
const a = Number(x?.[y]);
let x = ""; if (y !== undefined) x = y;
let x = 0; if (y !== null) { x = y; }
x = ""; if (y === undefined) { throw new Error("missing"); } else { x = y.trim(); }
if (x === undefined) x = "";
if (!x) { x = 0; }
let n = 0; if (y) n = y;
""",
            ["sentinel"],
        )
        self.check(
            "a.py",
            """
name = data.get("name") or ""
name = data.get('name') or ''
name = data.get("name", "")
name = data.get('name', '')
name = "" if raw is None else raw
name = raw if raw is not None else ''
count = 0 if raw is None else raw
if x is None: x = ""
if not x: |     x = 0
x = "" | if y is not None: |     x = y
x = 0 | if y is None: |     raise ValueError("missing") | else: |     x = y
""",
            ["sentinel"],
        )

    def test_non_sentinels_pass(self) -> None:
        self.check(
            "a.ts",
            """
const a = 'x ?? ""';
const a = env.USER ?? fallback;
const a = count ?? 10;
const a = count ?? 0.5;
const a = flag ? "a" : "b";
const a = ok ? 1 : 0;
const a = rows.length === 0 ? 0 : sum / rows.length;
const a = Number(match[1]);
const a = parseInt(x.y, 10);
const a = Number("?.");
const a = String(x?.y);
const a = Number.isInteger(x?.y);
let x = ""; if (y !== undefined) z = y;
let x = "default"; if (y !== undefined) x = y;
let count = 0; if (ready) count += 1;
if (x === undefined) throw new Error("missing x");
if (x === undefined) { throw new Error("missing x"); } else { x = ""; }
let x = ""; if (y !== undefined) x = other.y;
if (x === undefined) x = fallback;
if (x !== undefined) x = x.trim();
""",
            [],
        )
        self.check(
            "a.py",
            """
name = data.get("name", "unknown")
text = 'or ""'
code = 1 if report else 0
label = "a" if flag else "b"
if x is None: |     raise ValueError("missing x")
if x is not None: |     x = ""
x = "default" | if y is not None: |     x = y
x = "" | if y is not None: |     z = y
count = 0 | if ready: |     count += 1
""",
            [],
        )

    def repo(self, files: dict[str, str], code: int, *expected: str) -> None:
        run = run_repo(files)
        self.assertEqual(run.returncode, code, run.stdout)
        for text in expected:
            self.assertIn(text, run.stdout)

    def test_cloud_leak_lint_runs_on_every_pull_request(self) -> None:
        flow = "packages/verify/src/cloud-leak.ts"
        base = {flow: "export {};\n", "packages/verify/src/cli.ts": "export {};\n"}

        def repo(trigger: str, step: str = "./verify deploy --static --json"):
            return {
                **base,
                ".github/workflows/verify.yml": f"on:\n{trigger}jobs:\n  verify:\n    steps:\n      - run: {step}\n",
            }

        self.repo(repo("  pull_request:\n"), 0)
        for files in (
            repo("  pull_request:\n    paths: [backend/**]\n"),
            repo("  pull_request:\n    paths-ignore: [infra/**]\n"),
            repo("  pull_request:\n    branches: [release]\n"),
            repo("  push:\n"),
            repo("  pull_request:\n", "./verify backend --json"),
            repo("  pull_request:\n", "./verify deploy --static\n        if: false"),
            base,
        ):
            self.repo(files, 1, "path-filter", "every pull request")

    def test_repository_runs(self) -> None:
        self.assertTrue(python_shim(b"from pkg.mod import A\n\n__all__ = ['A']\n"))
        self.assertFalse(python_shim(b"from pkg import A\n\ndef f():\n    return A\n"))
        self.assertTrue(typescript_shim("a.ts", b'export * from "./b";\n'))
        self.assertFalse(typescript_shim("a.ts", b"export const a = 1;\n"))
        self.assertTrue(
            path_matches("packages/verify/src/cli.ts", ["packages/verify/**"])
        )
        self.assertFalse(
            path_matches("packages/verify/src/cli.ts", ["packages/verify/*"])
        )
        self.assertFalse(
            path_matches(
                "packages/verify/src/cli.ts", ["packages/**", "!packages/verify/**"]
            )
        )
        base = {
            "verify": "#!/usr/bin/env bash\n",
            "mobile/outside.ts": "export const outside = 1;\n",
            "packages/verify/src/cli.ts": 'import { helper } from "./errors";\nexport * from "../../../mobile/outside";\n',
            "packages/verify/src/errors.ts": "export const helper = 1;\n",
        }
        flow = ".github/workflows/verify-deploy.yml"
        head = "on:\n  pull_request:\n    paths:\n"
        tail = "jobs:\n  d:\n    steps:\n      - run: ./verify deploy\n"
        sep = "\n      - "

        def paths(*entries: str) -> dict[str, str]:
            return {**base, flow: head + "      - " + sep.join(entries) + "\n" + tail}

        full = ["verify", "packages/verify/**", "mobile/outside.ts"]
        self.repo(paths(*full), 0)
        self.repo(
            paths("verify", "packages/verify/src/deploy.ts", "mobile/outside.ts"),
            1,
            "errors.ts",
        )
        self.repo(paths(*full[:2]), 1, "path-filter", "mobile/outside.ts")
        self.repo(paths(*full[1:]), 1, "path-filter", "misses verify;")
        self.repo(
            {"packages/verify/src/a.ts": 'const user = env.USER ?? "";\n'},
            1,
            "sentinel",
        )
        self.repo(
            {"packages/verify/src/a.ts": 'const u = v === undefined ? "" : v;\n'},
            1,
            "a.ts:1: sentinel",
        )
        dead = {
            "mobile/src/dead.ts": 'export * from "./live";\n',
            "mobile/src/live.ts": "export const live = 1;\n",
            "backend/app/dead.py": "from backend.app.live import x\n",
            "backend/app/live.py": "x = 1\n",
        }
        self.repo(
            dead,
            1,
            "mobile/src/dead.ts:1: dead-shim",
            "backend/app/dead.py:1: dead-shim",
        )
        live = {
            "mobile/src/facade.ts": 'export * from "./live";\n',
            "mobile/src/live.ts": "export const live = 1;\n",
            "mobile/src/app.ts": 'import { live } from "./facade";\nexport { live };\n',
        }
        self.repo(live, 0)

    def test_path_filter_inputs(self) -> None:
        flow = ".github/workflows/verify-deploy.yml"

        def workflow(
            paths: list[str], run: str = "./verify deploy --json", bun: bool = True
        ) -> str:
            steps = "      - run: bun ci\n" if bun else ""
            return (
                "on:\n  pull_request:\n    paths:\n"
                + "".join(f"      - {p}\n" for p in paths)
                + f"jobs:\n  d:\n    steps:\n{steps}      - run: {run}\n"
            )

        base = {
            "verify": "#!/usr/bin/env bash\n",
            "packages/verify/src/cli.ts": "export {};\n",
            "package.json": "{}\n",
            "bun.lock": "{}\n",
            ".tool-versions": "bun 1.3.12\n",
        }
        covered = [
            "verify",
            "packages/verify/**",
            "package.json",
            "bun.lock",
            ".tool-versions",
        ]
        self.repo({**base, flow: workflow(covered)}, 0)
        self.repo(
            {**base, flow: workflow([*covered[:3], ".tool-versions"])},
            1,
            "path-filter",
            "bun.lock",
        )
        self.repo(
            {**base, flow: workflow(covered[:4])}, 1, "path-filter", ".tool-versions"
        )
        self.repo(
            {
                **base,
                flow: "on:\n  pull_request:\njobs:\n  d:\n    steps:\n      - run: bun ci\n      - run: ./verify deploy\n",
            },
            0,
        )

        docker = {
            **base,
            "packages/verify/src/cli.ts": 'import { drill } from "./drill";\nexport { drill };\n',
            "packages/verify/src/drill.ts": 'const build = ["-f", "backend/Dockerfile", "."];\nexport const drill = ["docker", "build", ...build];\n',
            "backend/Dockerfile": "FROM scratch\nCOPY ./backend/app /app\nRUN --mount=type=bind,source=uv.lock uv sync\n",
            "backend/app/main.py": "x = 1\n",
            "backend/tests/test_x.py": "x = 1\n",
            "uv.lock": "\n",
            ".dockerignore": "backend/tests\nmobile\n",
            "mobile/app.ts": "export {};\n",
        }
        docker_paths = [
            *covered,
            "backend/Dockerfile",
            "backend/app/**",
            "uv.lock",
            ".dockerignore",
        ]
        self.repo({**docker, flow: workflow(docker_paths)}, 0)
        self.repo(
            {**docker, flow: workflow([p for p in docker_paths if p != "uv.lock"])},
            1,
            "uv.lock",
        )
        self.repo(
            {
                **docker,
                flow: workflow([p for p in docker_paths if p != "backend/app/**"]),
            },
            1,
            "backend/app/main.py",
        )
        self.repo(
            {
                **docker,
                flow: workflow([p for p in docker_paths if p != ".dockerignore"]),
            },
            1,
            ".dockerignore",
        )
        self.repo(
            {**docker, flow: workflow(covered, run="./verify cloud --static")},
            0,
        )

        leak = {
            **base,
            "packages/verify/src/cli.ts": 'import { leaks } from "./cloud-leak";\nexport { leaks };\n',
            "packages/verify/src/cloud-leak.ts": 'const ROOTS = ["frontend", "infra"];\nconst COMPOSE_DIRS = [""];\nexport const leaks = 1;\n',
            ".github/workflows/verify.yml": "on:\n  pull_request:\njobs:\n  verify:\n    steps:\n      - run: ./verify deploy --static --json\n",
            "frontend/src/a.ts": "export {};\n",
            "infra/main.tf": "\n",
            "compose.yml": "\n",
        }
        leak_paths = [*covered, "frontend/**", "infra/**", "compose.yml"]
        self.repo({**leak, flow: workflow(leak_paths)}, 0)
        self.repo(
            {**leak, flow: workflow([*covered, "frontend/**", "compose.yml"])},
            1,
            "infra/main.tf",
        )
        self.repo(
            {**leak, flow: workflow([*covered, "frontend/**", "infra/**"])},
            1,
            "compose.yml",
        )
        self.repo(
            {
                **leak,
                flow: workflow(
                    [*covered, "frontend/**"], run="./verify cloud --static"
                ),
            },
            0,
        )

    def test_compat_shims(self) -> None:
        cross = {
            "mobile/src/llm/types.ts": 'export * from "../../../packages/llm/src/types";\n',
            "packages/llm/src/types.ts": "export type T = 1;\n",
            "mobile/src/app.ts": 'import type { T } from "./llm/types";\nexport type { T };\n',
            "backend/app/outbox/models.py": "from framework_core.outbox.models import OutboxEvent\n",
            "packages/framework-core/src/framework_core/outbox/models.py": "class OutboxEvent:\n    pass\n",
            "backend/app/use.py": "from app.outbox.models import OutboxEvent\n",
        }
        self.repo(
            cross,
            1,
            "mobile/src/llm/types.ts:1: compat-shim",
            "backend/app/outbox/models.py:1: compat-shim",
        )
        self.repo(
            {
                "mobile/src/facade.ts": 'export * from "./live";\n',
                "mobile/src/live.ts": "export const live = 1;\n",
                "mobile/src/app.ts": 'import { live } from "./facade";\nexport { live };\n',
                "backend/app/__init__.py": "from framework_core.outbox import Event\n",
                "mobile/src/llm/index.ts": 'export * from "../../../packages/llm/src/index";\n',
                "packages/llm/src/index.ts": "export const a = 1;\n",
                "mobile/src/use.ts": 'import { a } from "./llm";\nexport { a };\n',
            },
            0,
        )

    def test_undeclared_dependencies(self) -> None:
        self.repo(
            {
                "packages/llm/package.json": '{"name": "@framework/llm"}',
                "packages/llm/src/llama-rn.ts": 'export const load = () => import("llama.rn");\n',
            },
            1,
            "packages/llm/src/llama-rn.ts:1: undeclared-dependency",
            '"llama.rn"',
        )
        self.repo(
            {
                "packages/llm/package.json": '{"name": "@framework/llm", "peerDependencies": {"llama.rn": "*"}}',
                "packages/llm/src/llama-rn.ts": 'export const load = () => import("llama.rn");\n',
                "packages/llm/src/ok.ts": 'import { readFileSync } from "node:fs";\nimport { test } from "bun:test";\nimport { x } from "./llama-rn";\nconst s = \'import("nope")\';\nexport { readFileSync, test, x, s };\n',
            },
            0,
        )
        self.repo(
            {
                "package.json": '{"devDependencies": {"knip": "6"}}',
                "frontend/package.json": '{"dependencies": {"react": "19"}}',
                "frontend/tsconfig.json": '{"compilerOptions": {"paths": {"@/*": ["./src/*"]}}}',
                "frontend/src/a.ts": 'import React from "react";\nimport k from "knip";\nimport { b } from "@/b";\nconst c = require("left-pad");\nexport { React, k, b, c };\n',
            },
            1,
            '"left-pad"',
        )


if __name__ == "__main__":
    if sys.argv[1:] == ["--test"]:
        unittest.main(argv=sys.argv[:1])
    sys.exit(main())
