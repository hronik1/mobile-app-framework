import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parent
ROOT = SCRIPTS.parent
SECRETS = (
    "SECRET_KEY",
    "POSTGRES_PASSWORD",
    "FIRST_SUPERUSER_PASSWORD",
    "APP_MIGRATOR_PASSWORD",
    "APP_RUNTIME_PASSWORD",
    "MINIO_ROOT_PASSWORD",
)


def parse_env(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    for line in path.read_text().splitlines():
        if "=" in line and not line.startswith("#"):
            key, value = line.split("=", 1)
            values[key] = value
    return values


class InitEnvTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp())
        (self.tmp / "scripts").mkdir()
        shutil.copy(SCRIPTS / "init-env", self.tmp / "scripts" / "init-env")
        shutil.copy(ROOT / ".env.example", self.tmp / ".env.example")

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp)

    def run_init(self, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(self.tmp / "scripts" / "init-env"), *args],
            capture_output=True,
            text=True,
            check=False,
        )

    def test_writes_fresh_secrets_and_keeps_other_lines(self) -> None:
        result = self.run_init()
        self.assertEqual(result.returncode, 0, result.stderr)
        env = parse_env(self.tmp / ".env")
        example = parse_env(self.tmp / ".env.example")
        for key in SECRETS:
            self.assertEqual(example[key], "changethis")
            self.assertNotEqual(env[key], "changethis")
            self.assertGreaterEqual(len(env[key]), 32)
        self.assertEqual(len({env[key] for key in SECRETS}), len(SECRETS))
        self.assertNotIn("changethis", (self.tmp / ".env").read_text())
        self.assertEqual(env["DATABASE_URL"], example["DATABASE_URL"])
        self.assertEqual(env["POSTGRES_DB"], example["POSTGRES_DB"])
        self.assertEqual(os.stat(self.tmp / ".env").st_mode & 0o777, 0o600)

    def test_existing_env_is_kept_unless_force(self) -> None:
        self.assertEqual(self.run_init().returncode, 0)
        before = (self.tmp / ".env").read_text()
        kept = self.run_init()
        self.assertEqual(kept.returncode, 0, kept.stderr)
        self.assertEqual((self.tmp / ".env").read_text(), before)
        forced = self.run_init("--force")
        self.assertEqual(forced.returncode, 0, forced.stderr)
        self.assertNotEqual((self.tmp / ".env").read_text(), before)
        self.assertNotIn("changethis", (self.tmp / ".env").read_text())

    def test_project_name_comes_from_copier_answers(self) -> None:
        (self.tmp / ".copier-answers.yml").write_text(
            "project_name: Acme Notes\nproject_slug: acme-notes\n"
        )
        self.assertEqual(self.run_init().returncode, 0)
        self.assertEqual(parse_env(self.tmp / ".env")["PROJECT_NAME"], '"Acme Notes"')

    def test_unknown_argument_fails(self) -> None:
        result = self.run_init("--wat")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.tmp / ".env").exists())

    def test_missing_example_fails(self) -> None:
        (self.tmp / ".env.example").unlink()
        result = self.run_init()
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.tmp / ".env").exists())


class FeatureCliTest(unittest.TestCase):
    def run_feature(self, script: str, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(SCRIPTS / script), *args],
            capture_output=True,
            text=True,
            check=False,
        )

    def test_unknown_feature_lists_available_features(self) -> None:
        for script in ("enable-feature", "disable-feature"):
            result = self.run_feature(script, "deploy_driver")
            self.assertEqual(result.returncode, 2)
            self.assertIn("unknown feature 'deploy_driver'", result.stderr)
            self.assertIn("push", result.stderr)
            self.assertNotIn("deploy_driver,", result.stderr)


class ScaffoldAnswersTest(unittest.TestCase):
    def test_missing_answers_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "scripts").mkdir()
            shutil.copy(
                SCRIPTS / "scaffold-answers.py",
                root / "scripts" / "scaffold-answers.py",
            )
            result = subprocess.run(
                [sys.executable, str(root / "scripts" / "scaffold-answers.py")],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(".copier-answers.yml not found", result.stderr)


class DeployDriverScaffoldTest(unittest.TestCase):
    ANSWERS = (
        "project_name: Acme Notes\nproject_slug: acme-notes\nbundle_id: com.acme.notes\n"
        "domain: acme.example.com\nasync: outbox\nweb: true\nsearch: none\ncache: in-process\n"
        "flags: flagd\nobservability: otlp\nllm: llama.rn\npush: expo\nrealtime: postgres\n"
    )

    def scaffold(
        self, driver_line: str
    ) -> tuple[subprocess.CompletedProcess[str], Path]:
        root = Path(self.tmp.name)
        (root / "scripts").mkdir()
        shutil.copy(
            SCRIPTS / "scaffold-answers.py", root / "scripts" / "scaffold-answers.py"
        )
        for relative in (
            ".env.example",
            "frontend/index.html",
            "frontend/src/components/Common/Footer.tsx",
            "package.json",
            "compose.yml",
            "mobile/app.json",
            "mobile/scripts/maestro-flows.ts",
            "mobile/tests/unit/maestro-flows.test.ts",
        ):
            target = root / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(ROOT / relative, target)
        maestro = root / "mobile/.maestro"
        maestro.mkdir(parents=True, exist_ok=True)
        for flow in (ROOT / "mobile/.maestro").glob("*.yaml"):
            shutil.copy(flow, maestro / flow.name)
        drivers = root / "ops/deploy/drivers/actions-argo"
        drivers.mkdir(parents=True)
        (drivers / "index.ts").write_text("export const driver = 'actions-argo';\n")
        template = root / "ops/deploy/driver-templates/octopus"
        template.mkdir(parents=True)
        (template / "index.ts").write_text("export const driver = 'octopus';\n")
        (root / ".copier-answers.yml").write_text(self.ANSWERS + driver_line)
        result = subprocess.run(
            [sys.executable, str(root / "scripts" / "scaffold-answers.py")],
            capture_output=True,
            text=True,
            check=False,
        )
        return result, root

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_octopus_replaces_actions_argo_and_removes_templates(self) -> None:
        result, root = self.scaffold("deploy_driver: octopus\n")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            sorted(p.name for p in (root / "ops/deploy/drivers").iterdir()), ["octopus"]
        )
        self.assertEqual(
            (root / "ops/deploy/drivers/octopus/index.ts").read_text(),
            "export const driver = 'octopus';\n",
        )
        self.assertFalse((root / "ops/deploy/driver-templates").exists())
        self.assertIn("deploy_driver: octopus", (root / "framework.yml").read_text())
        again = subprocess.run(
            [sys.executable, str(root / "scripts" / "scaffold-answers.py")],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(again.returncode, 0, again.stderr)
        self.assertEqual(
            sorted(p.name for p in (root / "ops/deploy/drivers").iterdir()), ["octopus"]
        )

    def test_actions_argo_removes_templates(self) -> None:
        result, root = self.scaffold("deploy_driver: actions-argo\n")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            sorted(p.name for p in (root / "ops/deploy/drivers").iterdir()),
            ["actions-argo"],
        )
        self.assertFalse((root / "ops/deploy/driver-templates").exists())

    def test_unknown_deploy_driver_fails_and_names_the_value(self) -> None:
        result, root = self.scaffold("deploy_driver: harness\n")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(
            "deploy_driver must be one of actions-argo, octopus, got 'harness'",
            result.stderr,
        )
        self.assertTrue((root / "ops/deploy/drivers/actions-argo").is_dir())
        self.assertTrue((root / "ops/deploy/driver-templates/octopus").is_dir())

    def test_missing_deploy_driver_fails(self) -> None:
        result, _ = self.scaffold("")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("deploy_driver must be a non-empty string", result.stderr)


if __name__ == "__main__":
    unittest.main()
