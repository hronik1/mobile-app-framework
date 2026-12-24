"""Behavior tests for scripts/check-config-boundary.py."""

import importlib.util
import subprocess
import sys
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent / "check-config-boundary.py"
spec = importlib.util.spec_from_file_location("check_config_boundary", SCRIPT)
assert spec and spec.loader
cb = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cb)

BT = chr(96)
SHA = "a3d2be7" + "0" * 33

CATCHES = [
    ("identity", "a.py", 'url = base.set(username="postgres")\n'),
    ("identity", "a.py", 'url = "postgresql://app_runtime@db/app"\n'),
    ("identity", "a.ts", 'const o = { user: "admin" };\n'),
    ("endpoint", "a.py", 'url = base.set(database="app_migrate")\n'),
    ("endpoint", "a.py", 'API = "http://localhost:8000"\n'),
    ("endpoint", "a.ts", 'const bucket = "s3://app-uploads";\n'),
    ("endpoint", "a.ts", 'const api = "https://api.example.com/v1";\n'),
    ("endpoint", "a.ts", 'const loc = "s3://app-uploads";\n'),
    ("endpoint", "a.sh", "PGHOSTPORT=db.internal:5432\n"),
    ("endpoint", "a.ts", 'connect("db.internal:5432");\n'),
    ("revision", "a.py", 'BASELINE = "fe56fa70289e"\n'),
    ("revision", "a.ts", f'const pinned = "{SHA}";\n'),
    ("credential", "a.py", 'password = "hunter2secret"\n'),
    ("credential", "a.py", 'engine(password="hunter2secret")\n'),
    ("credential", "a.ts", 'const apiToken = "abc123xyz";\n'),
    ("credential", "a.sh", "DB_PASSWORD=hunter2\n"),
    ("credential", "a.py", 'URL = "postgresql://u:hunter2@db/app"\n'),
]
ALLOWS = [
    ("a.py", "url = base.set(username=settings.POSTGRES_USER)\n"),
    ("a.py", 'password = os.environ["DB_PASSWORD"]\n'),
    ("a.py", 'password = ""\nmarker = "changethis"\n'),
    ("a.ts", "const api = " + BT + "http://" + "$" + "{port}" + BT + ";\n"),
    ("a.ts", "// see http://localhost:8000\n"),
    ("a.sh", "# curl http://localhost:8000\n"),
    ("a.ts", 'const sha256 = "' + "ab12" * 16 + '";\n'),
    ("a.py", 'name = "deadbeefcafe"\n'),
    ("a.ts", 'url: "https://github.com/org/tool/releases/download/v1.0.0/tool";\n'),
    (
        "a.py",
        (
            '"""Docs mention http://localhost:8000."""\n'
            "class ProvisionSettings(BaseSettings):\n"
            '    POSTGRES_USER: str = "postgres"\n'
            '    FRONTEND_HOST: str = "http://localhost:5173"\n'
        ),
    ),
]
NOT_SCANNED = [
    "backend/app/core/config.py",
    "backend/app/alembic/versions/fe56fa70289e_add.py",
    "backend/tests/conftest.py",
    "packages/verify/src/verify.test.ts",
    "ops/verify/compose.yml",
    "backend/app/email-templates/new_account.html",
    "frontend/src/main.tsx",
]
SCANNED = [
    "backend/app/db/provision.py",
    "backend/scripts/migration_db_checks.py",
    "packages/verify/src/compose.ts",
    "ops/verify/api/client.ts",
]


def categories(name: str, source: str) -> set[str]:
    return {category for _, category, _ in cb.check_file(Path(name), source)}


class ConfigBoundary(unittest.TestCase):
    def test_catches_each_category(self) -> None:
        for category, name, source in CATCHES:
            with self.subTest(source=source):
                self.assertIn(category, categories(name, source))

    def test_allows_config_dynamic_discovery_and_comments(self) -> None:
        for name, source in ALLOWS:
            with self.subTest(source=source):
                self.assertEqual(categories(name, source), set())

    def test_scope(self) -> None:
        for path in NOT_SCANNED:
            self.assertFalse(cb.in_scope(path, set()), path)
        self.assertFalse(cb.in_scope(SCANNED[3], {SCANNED[3]}))
        for path in SCANNED:
            self.assertTrue(cb.in_scope(path, set()), path)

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
