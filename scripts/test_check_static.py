import importlib.util
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("check-static.py")
spec = importlib.util.spec_from_file_location("check_static", SCRIPT)
assert spec and spec.loader
check_static = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check_static)


def categories(findings: list[tuple[str, int, str, str]]) -> list[str]:
    return [category for _, _, category, _ in findings]


class SentinelTest(unittest.TestCase):
    def test_typescript_empty_and_zero_fallbacks_fail(self) -> None:
        for source in [
            'const a = env.USER ?? "";\n',
            "const a = env.USER ?? '';\n",
            'const a = env.USER || "";\n',
            "const a = env.USER || '';\n",
            "const a = env.PORT ?? 0;\n",
            'const a = env.USER ?? ("");\n',
            "const a = env.USER ?? ``;\n",
        ]:
            with self.subTest(source=source):
                self.assertEqual(
                    categories(
                        check_static.ts_sentinel_findings("a.ts", source.encode())
                    ),
                    ["sentinel"],
                )

    def test_typescript_explicit_checks_and_literals_in_strings_pass(self) -> None:
        for source in [
            'const a = value === undefined ? "" : value;\n',
            "const a = 'x ?? \"\"';\n",
            "const a = env.USER ?? fallback;\n",
            "const a = count ?? 10;\n",
            "const a = count ?? 0.5;\n",
        ]:
            with self.subTest(source=source):
                self.assertEqual(
                    check_static.ts_sentinel_findings("a.ts", source.encode()), []
                )

    def test_python_empty_fallbacks_fail(self) -> None:
        for source in [
            'name = data.get("name") or ""\n',
            "name = data.get('name') or ''\n",
            'name = data.get("name", "")\n',
            "name = data.get('name', '')\n",
        ]:
            with self.subTest(source=source):
                self.assertEqual(
                    categories(
                        check_static.py_sentinel_findings("a.py", source.encode())
                    ),
                    ["sentinel"],
                )

    def test_python_explicit_checks_pass(self) -> None:
        for source in [
            'name = "" if raw is None else raw\n',
            'name = data.get("name", "unknown")\n',
            'text = "or """\n',
        ]:
            with self.subTest(source=source):
                self.assertEqual(
                    check_static.py_sentinel_findings("a.py", source.encode()), []
                )

    def test_scope_is_verify_and_scripts_outside_tests(self) -> None:
        self.assertTrue(
            check_static.TEST_PATH.search("packages/verify/src/e2e.test.ts")
        )
        self.assertIsNone(check_static.TEST_PATH.search("packages/verify/src/e2e.ts"))


class ShimTest(unittest.TestCase):
    def test_python_import_only_modules_are_shims(self) -> None:
        self.assertTrue(
            check_static.python_shim(b"from pkg.mod import A\n\n__all__ = ['A']\n")
        )
        self.assertTrue(check_static.python_shim(b"import pkg.mod\n"))
        self.assertFalse(
            check_static.python_shim(b"from pkg import A\n\ndef f():\n    return A\n")
        )
        self.assertFalse(check_static.python_shim(b"x = 1\n"))

    def test_typescript_reexport_only_modules_are_shims(self) -> None:
        self.assertTrue(check_static.typescript_shim("a.ts", b'export * from "./b";\n'))
        self.assertTrue(
            check_static.typescript_shim(
                "a.ts", b'export { a, type B } from "./b";\nexport * from "./c";\n'
            )
        )
        self.assertFalse(check_static.typescript_shim("a.ts", b"export const a = 1;\n"))
        self.assertFalse(
            check_static.typescript_shim(
                "a.ts", b'import { a } from "./b";\nexport { a };\n'
            )
        )
        self.assertFalse(check_static.typescript_shim("a.ts", b""))


class PathFilterTest(unittest.TestCase):
    def test_globs(self) -> None:
        self.assertTrue(
            check_static.path_matches(
                "packages/verify/src/cli.ts", ["packages/verify/**"]
            )
        )
        self.assertFalse(
            check_static.path_matches(
                "packages/verify/src/cli.ts", ["packages/verify/*"]
            )
        )
        self.assertTrue(
            check_static.path_matches("ops/deploy/chart/Chart.yaml", ["ops/deploy/**"])
        )
        self.assertFalse(
            check_static.path_matches(
                "packages/verify/src/cli.ts", ["packages/**", "!packages/verify/**"]
            )
        )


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


CLI = 'import { helper } from "./errors";\nexport const cli = helper;\n'


class RepositoryTest(unittest.TestCase):
    def test_clean_tree_passes(self) -> None:
        run = run_repo(
            {
                "packages/verify/src/cli.ts": CLI,
                "packages/verify/src/errors.ts": "export const helper = 1;\n",
                ".github/workflows/verify-deploy.yml": (
                    "on:\n  pull_request:\n    paths:\n      - packages/verify/**\njobs:\n  d:\n    steps:\n      - run: ./verify deploy\n"
                ),
            }
        )
        self.assertEqual(run.returncode, 0, run.stdout)

    def test_sentinel_goes_red(self) -> None:
        run = run_repo({"packages/verify/src/a.ts": 'const user = env.USER ?? "";\n'})
        self.assertEqual(run.returncode, 1)
        self.assertIn("packages/verify/src/a.ts:1: sentinel", run.stdout)

    def test_dead_shim_goes_red_and_imported_facade_passes(self) -> None:
        dead = run_repo(
            {
                "mobile/src/dead.ts": 'export * from "./live";\n',
                "mobile/src/live.ts": "export const live = 1;\n",
                "backend/app/dead.py": "from backend.app.live import x\n",
                "backend/app/live.py": "x = 1\n",
            }
        )
        self.assertEqual(dead.returncode, 1)
        self.assertIn("mobile/src/dead.ts:1: dead-shim", dead.stdout)
        self.assertIn("backend/app/dead.py:1: dead-shim", dead.stdout)
        live = run_repo(
            {
                "mobile/src/facade.ts": 'export * from "./live";\n',
                "mobile/src/live.ts": "export const live = 1;\n",
                "mobile/src/app.ts": 'import { live } from "./facade";\nexport { live };\n',
                "backend/app/__init__.py": "from backend.app.live import x\n",
            }
        )
        self.assertEqual(live.returncode, 0, live.stdout)

    def test_path_filter_missing_verify_goes_red(self) -> None:
        run = run_repo(
            {
                "packages/verify/src/cli.ts": CLI,
                "packages/verify/src/errors.ts": "export const helper = 1;\n",
                ".github/workflows/verify-deploy.yml": (
                    "on:\n  pull_request:\n    paths:\n      - ops/deploy/**\n      - packages/verify/src/deploy.ts\njobs:\n  d:\n    steps:\n      - run: ./verify deploy\n"
                ),
            }
        )
        self.assertEqual(run.returncode, 1)
        self.assertIn("path-filter", run.stdout)
        self.assertIn("packages/verify/src/errors.ts", run.stdout)

    def test_path_filter_listing_every_import_passes(self) -> None:
        run = run_repo(
            {
                "packages/verify/src/cli.ts": CLI,
                "packages/verify/src/errors.ts": "export const helper = 1;\n",
                ".github/workflows/verify-deploy.yml": (
                    "on:\n  pull_request:\n    paths:\n      - packages/verify/src/cli.ts\n      - packages/verify/src/errors.ts\n      - verify\njobs:\n  d:\n    steps:\n      - run: ./verify deploy\n"
                ),
            }
        )
        self.assertEqual(run.returncode, 0, run.stdout)


if __name__ == "__main__":
    unittest.main()
