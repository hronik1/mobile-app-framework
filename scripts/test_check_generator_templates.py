import importlib.util
import shutil
import subprocess
import sys
import tempfile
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


class GeneratorTemplates(unittest.TestCase):
    def test_rejects_append_and_newline_join(self) -> None:
        self.assertEqual(gt.findings(OLD_BUILDER), [2])
        self.assertEqual(gt.findings(OLD_EXTEND), [2])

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

    def test_typescript_scope(self) -> None:
        for path in [
            "packages/verify/src/cloud-checks.ts",
            "packages/verify/src/nested/render.ts",
            "packages/tokens/src/generate.ts",
            "scripts/generate.ts",
        ]:
            self.assertTrue(gt.ts_in_scope(path), path)
        for path in [
            "packages/verify/src/cloud.test.ts",
            "packages/verify/src/cloud.spec.ts",
            "packages/verify/src/tests/render.ts",
            "packages/verify/src/types.d.ts",
            "mobile/src/render.ts",
        ]:
            self.assertFalse(gt.ts_in_scope(path), path)

    def test_rejects_typescript_document_builders(self) -> None:
        arrays = [
            """[
  "# Cloud module contract",
  "",
  ...items.map((item) => item.name),
].join("\\n");""",
            """[
  "## Outputs",
  "text",
].join('\\n');""",
            """[
  "| Name | Type |",
  "| --- | --- |",
].join("\\n");""",
            """const lines = [
  "import os",
  "def main(): pass",
];
const result = lines.join("\\n");""",
        ]
        for source in arrays:
            with self.subTest(source=source):
                self.assertEqual(
                    gt.ts_findings("packages/verify/src/render.ts", source.encode()),
                    [1],
                )

    def test_allows_typescript_templates_and_diagnostics(self) -> None:
        sources = [
            """const doc = template.replace("{{inputs}}", inputRows);""",
            """const errors = [
  "missing name",
  "invalid type from input",
  ...failures,
].join("\\n");""",
            """const names = [
  "first",
  "second",
].join(", ");""",
            """const errors = [
  report("# missing"),
  report("failed"),
].join("\\n");""",
            """// [
//   "# Cloud module contract",
// ].join("\\n");""",
        ]
        for source in sources:
            with self.subTest(source=source):
                self.assertEqual(
                    gt.ts_findings("packages/verify/src/render.ts", source.encode()),
                    [],
                )

    def test_cli_rejects_inline_contract_and_accepts_template(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            subprocess.run(["git", "init", "-q", tmp], check=True)
            target = root / "packages/verify/src/cloud-checks.ts"
            target.parent.mkdir(parents=True)
            target.write_text(
                "const doc = [\n"
                '  "# Cloud module contract",\n'
                '  "",\n'
                '  "## Inputs",\n'
                '  "| --- | --- |",\n'
                '].join("\\n");\n'
            )

            def run() -> subprocess.CompletedProcess[str]:
                return subprocess.run(
                    [sys.executable, str(SCRIPT)],
                    cwd=root,
                    capture_output=True,
                    text=True,
                    check=False,
                )

            failed = run()
            self.assertEqual(failed.returncode, 1, failed.stdout + failed.stderr)
            self.assertIn(
                "packages/verify/src/cloud-checks.ts:1: [generator-template]",
                failed.stdout,
            )
            shutil.copyfile(
                SCRIPT.parent.parent / "packages/verify/src/cloud-checks.ts", target
            )
            passed = run()
            self.assertEqual(passed.returncode, 0, passed.stdout + passed.stderr)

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
