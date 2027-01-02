#!/usr/bin/env python3
import json
import re
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ANSWERS = ROOT / ".copier-answers.yml"

FEATURES: dict[str, tuple[str, ...]] = {
    "async": ("none", "outbox", "outbox+workflows"),
    "web": ("false", "true"),
    "search": ("none", "postgres", "opensearch"),
    "cache": ("none", "in-process", "valkey"),
    "flags": ("none", "flagd"),
    "observability": ("none", "otlp", "lgtm"),
    "llm": ("none", "llama.rn"),
    "push": ("none", "expo", "direct"),
    "realtime": ("none", "postgres", "valkey"),
    "deploy_driver": ("actions-argo", "octopus"),
}
ORDER = list(FEATURES)
BRANDING_KEYS = ("project_name", "project_slug", "bundle_id", "domain")
BUNDLE_ID = re.compile(r"^[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z][A-Za-z0-9]*)+$")


class ScaffoldError(Exception):
    pass


def load_answers() -> dict[str, object]:
    if not ANSWERS.is_file():
        raise ScaffoldError(
            f"{ANSWERS.name} not found; generate the app with copier copy"
        )
    data: dict[str, object] = {}
    for number, line in enumerate(ANSWERS.read_text().splitlines(), start=1):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        match = re.fullmatch(r"([A-Za-z_][A-Za-z0-9_]*):(?:\s+(.*))?", line)
        if match is None:
            raise ScaffoldError(
                f"{ANSWERS.name}:{number}: expected a top-level key: value"
            )
        raw = match.group(2)
        if raw is None:
            raise ScaffoldError(
                f"{ANSWERS.name}:{number}: {match.group(1)} has no value"
            )
        data[match.group(1)] = scalar(raw)
    return data


def scalar(raw: str) -> object:
    value = raw.strip()
    if value in ("true", "True"):
        return True
    if value in ("false", "False"):
        return False
    if len(value) >= 2 and value[0] == value[-1] == "'":
        return value[1:-1].replace("''", "'")
    if len(value) >= 2 and value[0] == value[-1] == '"':
        return json.loads(value)
    return value


def answer(data: dict[str, object], key: str) -> str:
    value = data.get(key)
    if isinstance(value, bool):
        return "true" if value else "false"
    if not isinstance(value, str) or value == "":
        raise ScaffoldError(f"{ANSWERS.name}: {key} must be a non-empty string")
    return value


def feature_value(data: dict[str, object], key: str) -> str:
    value = answer(data, key)
    if value not in FEATURES[key]:
        raise ScaffoldError(
            f"{ANSWERS.name}: {key} must be one of {', '.join(FEATURES[key])}, got {value!r}"
        )
    return value


def write_framework_yml(data: dict[str, object]) -> None:
    rendered = ", ".join(f"{key}: {feature_value(data, key)}" for key in ORDER)
    (ROOT / "framework.yml").write_text(f"features: {{ {rendered} }}\n")


def substitute(relative: str, pattern: str, replacement: str) -> None:
    path = ROOT / relative
    if not path.is_file():
        raise ScaffoldError(f"{relative} not found")
    text = path.read_text()
    new, count = re.subn(
        pattern, lambda match: match.expand(replacement), text, flags=re.MULTILINE
    )
    if count == 0:
        raise ScaffoldError(f"{relative}: nothing matched {pattern!r}")
    if new != text:
        path.write_text(new)


def apply_branding(data: dict[str, object]) -> None:
    name = answer(data, "project_name")
    slug = answer(data, "project_slug")
    bundle = answer(data, "bundle_id")
    if any(char in name for char in '"\\<>'):
        raise ScaffoldError(
            "project_name must not contain quotes, backslashes, or angle brackets"
        )
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", slug):
        raise ScaffoldError(
            f"project_slug must match ^[a-z0-9][a-z0-9-]*$, got {slug!r}"
        )
    if not BUNDLE_ID.fullmatch(bundle):
        raise ScaffoldError(f"bundle_id must be a dotted identifier, got {bundle!r}")
    scheme = re.sub(r"[^a-z0-9]", "", slug)

    substitute(".env.example", r"^PROJECT_NAME=.*$", f'PROJECT_NAME="{name}"')
    substitute("frontend/index.html", r"<title>.*</title>", f"<title>{name}</title>")
    substitute(
        "frontend/src/components/Common/Footer.tsx",
        r"^(\s*)\S.* - \{currentYear\}$",
        rf"\g<1>{name} - {{currentYear}}",
    )
    substitute("package.json", r'^(\s*"name": )"[^"]*"', rf'\g<1>"{slug}"')
    substitute(
        "compose.yml",
        r"^(\s*image: )(?:backend|[a-z0-9-]+-backend):latest$",
        rf"\g<1>{slug}-backend:latest",
    )
    substitute("mobile/app.json", r'^(\s*"name": )"[^"]*"', rf'\g<1>"{name}"')
    substitute("mobile/app.json", r'^(\s*"slug": )"[^"]*"', rf'\g<1>"{slug}"')
    substitute("mobile/app.json", r'^(\s*"scheme": )"[^"]*"', rf'\g<1>"{scheme}"')
    substitute(
        "mobile/app.json", r'^(\s*"bundleIdentifier": )"[^"]*"', rf'\g<1>"{bundle}"'
    )
    substitute("mobile/app.json", r'^(\s*"package": )"[^"]*"', rf'\g<1>"{bundle}"')
    for flow in sorted((ROOT / "mobile/.maestro").glob("*.yaml")):
        substitute(str(flow.relative_to(ROOT)), r"^appId: \S+$", f"appId: {bundle}")
    substitute(
        "mobile/scripts/maestro-flows.ts",
        r'^export const APP_ID = "[^"]*"$',
        f'export const APP_ID = "{bundle}"',
    )
    substitute(
        "mobile/tests/unit/maestro-flows.test.ts",
        r'(appId = )"[^"]*"',
        rf'\g<1>"{bundle}"',
    )
    substitute(
        "mobile/tests/unit/maestro-flows.test.ts",
        r"appId must be [^,]+, got",
        f"appId must be {bundle}, got",
    )


def remove(path: Path) -> None:
    if path.is_symlink() or path.is_file():
        path.unlink()
    elif path.is_dir():
        shutil.rmtree(path)


def apply_deploy_driver(driver: str) -> None:
    drivers = ROOT / "ops" / "deploy" / "drivers"
    templates = ROOT / "ops" / "deploy" / "driver-templates"
    if driver == "octopus":
        source = templates / "octopus"
        installed = drivers / "octopus"
        if source.is_dir():
            remove(installed)
            drivers.mkdir(parents=True, exist_ok=True)
            shutil.copytree(source, installed)
        elif not installed.is_dir():
            raise ScaffoldError(
                "deploy_driver is octopus, but neither ops/deploy/driver-templates/octopus nor ops/deploy/drivers/octopus exists"
            )
        remove(drivers / "actions-argo")
    elif driver == "actions-argo":
        if not (drivers / "actions-argo").is_dir():
            raise ScaffoldError(
                "deploy_driver is actions-argo, but ops/deploy/drivers/actions-argo is missing"
            )
        remove(drivers / "octopus")
    else:
        raise ScaffoldError(
            f"deploy_driver must be one of {', '.join(FEATURES['deploy_driver'])}, got {driver!r}"
        )
    remove(templates)


def main() -> int:
    try:
        data = load_answers()
        for key in BRANDING_KEYS:
            answer(data, key)
        write_framework_yml(data)
        apply_deploy_driver(feature_value(data, "deploy_driver"))
        apply_branding(data)
    except ScaffoldError as error:
        print(f"scaffold-answers: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
