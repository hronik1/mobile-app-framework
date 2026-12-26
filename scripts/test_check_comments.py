import importlib.util
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("check-comments.py")
spec = importlib.util.spec_from_file_location("check_comments", SCRIPT)
assert spec and spec.loader
check_comments = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check_comments)

MIGRATION = "backend/app/alembic/versions/abc_add.py"


def categories(path: str, source: str) -> list[str]:
    return [
        category for _, category, _ in check_comments.scan_source(path, source.encode())
    ]


class CheckCommentsTest(unittest.TestCase):
    def test_suppressions_fail_even_when_marked_external(self) -> None:
        for path, source in [
            ("a.py", "x = 1  # type: ignore[type-arg]\n"),
            ("a.py", "x = 1  # NOQA\n"),
            ("a.py", "x = 1  # ty: ignore\n"),
            ("a.py", "x = 1  # external: stubs are wrong  # type: ignore\n"),
            ("a.ts", "// biome-ignore lint: x\nconst a = 1\n"),
            ("a.ts", "// external: @ts-ignore\nconst a = 1\n"),
            ("a.ts", "// @ts-expect-error\nconst a = 1\n"),
            ("a.tsx", "/* eslint-disable */\nconst a = 1\n"),
        ]:
            with self.subTest(source=source):
                self.assertEqual(categories(path, source), ["suppression"])

    def test_python_comments_and_docstrings_fail(self) -> None:
        self.assertEqual(categories("a.py", "x = 1  # set x\n"), ["comment"])
        for source in [
            '"""Module."""\n',
            'def f():\n    """Narrate."""\n',
            'class A:\n    """Narrate."""\n',
            'x = 1\n"""About x."""\n',
        ]:
            with self.subTest(source=source):
                self.assertEqual(categories("a.py", source), ["docstring"])

    def test_typescript_and_shell_comments_fail(self) -> None:
        for path, source in [
            ("a.ts", "const a = 1 // one\n"),
            ("a.ts", "/** Adds. */\nfunction add() {}\n"),
            ("a.tsx", "const a = <p>\n  {/* note */}\n</p>\n"),
            ("a.ts", "const a = `${1 /* one */}`\n"),
            ("a.sh", "echo hi # greet\n"),
            ("verify", "#!/usr/bin/env bash\n# run\n"),
        ]:
            with self.subTest(source=source):
                self.assertEqual(categories(path, source), ["comment"])

    def test_comment_markers_inside_literals_pass(self) -> None:
        for path, source in [
            ("a.py", 'url = "https://x/#a  # noqa"\n'),
            ("a.ts", 'const url = "https://x//y"\n'),
            ("a.ts", "const re = /\\/\\/ eslint-disable/\n"),
            ("a.ts", "const t = `// not ${1} /* one */`\n"),
            ("a.tsx", "const a = <a>https://x // y, don't</a>\n"),
            ("a.sh", "echo \"# no\" '# no' ${#x}\n"),
        ]:
            with self.subTest(source=source):
                self.assertEqual(categories(path, source), [])

    def test_external_constraints_shebangs_and_directives_pass(self) -> None:
        for path, source in [
            ("a.py", "#!/usr/bin/env python3\n# external: uvicorn re-raises SIGTERM\n"),
            ("a.ts", "// external: docker exits 0\nconst a = 1\n"),
            ("a.d.ts", '/// <reference types="vite/client" />\n'),
            ("a.sh", "#!/usr/bin/env bash\ntrue\n"),
        ]:
            with self.subTest(source=source):
                self.assertEqual(categories(path, source), [])

    def test_reference_path_directives_fail(self) -> None:
        for path, source in [
            ("a.ts", '/// <reference path="../types.d.ts" />\n'),
            ("a.d.ts", '/// <reference path="./other.d.ts" />\n'),
        ]:
            with self.subTest(source=source):
                self.assertEqual(categories(path, source), ["comment"])

    def test_external_needs_a_reason_and_a_line_comment(self) -> None:
        self.assertEqual(categories("a.py", "# external:\n"), ["comment"])
        self.assertEqual(categories("a.ts", "/* external: x */\n"), ["comment"])

    def test_migrations_keep_only_their_metadata_header(self) -> None:
        header = '"""Add x\n\nRevision ID: abc\n"""\n# phase: contract\n'
        self.assertEqual(categories(MIGRATION, header), [])
        body = 'def upgrade():\n    """Narrate."""\n    # why\n    pass\n'
        self.assertEqual(categories(MIGRATION, header + body), ["docstring", "comment"])
        self.assertEqual(categories("a.py", header), ["docstring", "comment"])

    def test_unparsable_source_fails(self) -> None:
        self.assertEqual(categories("a.py", "def (:\n"), ["parse"])
        self.assertIn("parse", categories("a.ts", "const = = {\n"))

    def test_repository_run_skips_generated_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            subprocess.run(["git", "init", "-q", tmp], check=True)
            (root / ".gitattributes").write_text("gen/** linguist-generated=true\n")
            (root / "gen").mkdir()
            (root / "gen/a.ts").write_text("// generated\n")
            (root / "a.ts").write_text("// narrate\n")
            (root / "scripts").mkdir()
            script = root / "scripts/check-comments.py"
            script.write_bytes(SCRIPT.read_bytes())
            run = subprocess.run(
                [sys.executable, str(script)],
                capture_output=True,
                text=True,
                check=False,
            )
        self.assertEqual(run.returncode, 1)
        self.assertIn("a.ts:1: comment", run.stdout)
        self.assertNotIn("gen/a.ts", run.stdout)


if __name__ == "__main__":
    unittest.main()
