import importlib.util
import subprocess
import sys
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent / "check-generator-templates.py"
spec = importlib.util.spec_from_file_location("check_generator_templates", SCRIPT)
assert spec and spec.loader
gt = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gt)

OLD_BUILDER = """
def render_repo(spec):
    lines = []
    lines.append("from sqlmodel import col")
    lines.append("")
    lines.append(f"class {spec.name}Repository:")
    lines.append("    pass")
    return "\\n".join(lines)
"""

OLD_EXTEND = """
def render(name):
    out = []
    out.extend(["export function " + name + "() {", "  return 1;", "}"])
    return "\\n".join(out) + "\\n"
"""

HELPERS = [
    """
def register(text):
    lines = []
    for line in text.splitlines():
        lines.append(line)
    return "\\n".join(lines) + "\\n"
""",
    """
def names(items):
    found = []
    for item in items:
        found.append(item.name)
    return ", ".join(found)
""",
    """
def errors(rows):
    messages = []
    messages.append("missing name")
    messages.append("bad type")
    return "\\n".join(messages)
""",
]

OLD_FILES = [
    "backend/scripts/new_resource/logic.py",
    "backend/scripts/new_resource/routes.py",
    "backend/scripts/new_resource/schemas.py",
    "backend/scripts/new_resource/tests_render.py",
]


class GeneratorTemplates(unittest.TestCase):
    def test_rejects_append_and_newline_join(self) -> None:
        self.assertEqual(gt.findings(OLD_BUILDER), [2])
        self.assertEqual(gt.findings(OLD_EXTEND), [2])

    def test_rejects_the_previous_string_builders(self) -> None:
        root = SCRIPT.parent.parent
        for rel in OLD_FILES:
            with self.subTest(rel=rel):
                source = subprocess.run(
                    ["git", "show", f"HEAD:{rel}"],
                    cwd=root,
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout
                self.assertTrue(gt.findings(source), rel)

    def test_allows_helper_code(self) -> None:
        for source in HELPERS:
            with self.subTest(source=source):
                self.assertEqual(gt.findings(source), [])

    def test_scope(self) -> None:
        for path in [
            "scripts/generate.py",
            "backend/scripts/new_resource/render.py",
            "tools/codegen/emit.py",
            "pkg/scaffold/main.py",
        ]:
            self.assertTrue(gt.in_scope(path), path)
        for path in [
            "scripts/check-comments.py",
            "backend/scripts/new_resource/test_render.py",
            "backend/app/resources/item/routes.py",
            "scripts/new-resource",
        ]:
            self.assertFalse(gt.in_scope(path), path)

    def test_current_repo_has_no_findings(self) -> None:
        result = subprocess.run(
            [sys.executable, str(SCRIPT)],
            cwd=SCRIPT.parent.parent,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


if __name__ == "__main__":
    unittest.main()
