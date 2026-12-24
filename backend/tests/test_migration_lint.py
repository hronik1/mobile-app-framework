"""Contract-marker and extension lints on migrations."""

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

import migration_lint as ml  # noqa: E402

BASELINE = "base"
HEADER = 'revision = "{rev}"\ndown_revision = {down}\n'


def write(
    versions: Path, rev: str, down: str | None, body: str, marker: str = ""
) -> None:
    down_literal = "None" if down is None else f'"{down}"'
    (versions / f"{rev}_m.py").write_text(
        f"{marker}{HEADER.format(rev=rev, down=down_literal)}\n"
        f"def upgrade():\n{body}\n\ndef downgrade():\n    pass\n"
    )


@pytest.fixture
def versions(tmp_path: Path) -> Path:
    write(tmp_path, BASELINE, None, "    op.create_table('t')")
    return tmp_path


def checked(versions: Path) -> list[ml.Migration]:
    return ml.after_baseline(ml.load(versions), BASELINE)


@pytest.mark.parametrize("env", [None, " "])
def test_unset_or_blank_baseline_checks_all_migrations(
    versions: Path, monkeypatch: pytest.MonkeyPatch, env: str | None
) -> None:
    monkeypatch.setattr(ml, "ALEMBIC_INI", versions / "missing.ini")
    monkeypatch.delenv("MIGRATION_LINT_BASELINE", raising=False)
    if env is not None:
        monkeypatch.setenv("MIGRATION_LINT_BASELINE", env)
    assert ml.lint_baseline() == ""
    assert len(ml.after_baseline(ml.load(versions), ml.lint_baseline())) == 1


def test_configured_baseline_skips_it_and_ancestors(versions: Path) -> None:
    write(versions, "new1", BASELINE, "    pass")
    write(versions, "new2", "new1", "    pass")
    assert {m.revision for m in checked(versions)} == {"new1", "new2"}


def test_unknown_baseline_is_an_error(
    versions: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    with pytest.raises(ValueError, match="nope"):
        ml.after_baseline(ml.load(versions), "nope")
    monkeypatch.setenv("MIGRATION_LINT_BASELINE", "nope")
    assert ml.main() == 1


def test_repository_migrations_pass() -> None:
    migrations = ml.after_baseline(ml.load(), ml.lint_baseline())
    assert ml.contract_marker_findings(migrations) == []
    assert ml.extension_findings(migrations) == []
    assert ml.main() == 0


def test_baseline_history_is_not_checked(versions: Path) -> None:
    assert checked(versions) == []
    # The template history drops columns and creates uuid-ossp.
    assert any(
        "drop_column" in ml.destructive_operations(m) or ml.extension_findings([m])
        for m in ml.load().values()
    )


@pytest.mark.parametrize(
    "body",
    [
        "    op.drop_column('user', 'full_name')",
        "    op.drop_table('legacy')",
        "    op.alter_column('user', 'email', type_=sa.Text())",
        "    op.execute('ALTER TABLE item DROP COLUMN title')",
        "    op.execute('ALTER TABLE item ALTER COLUMN title TYPE text')",
    ],
)
def test_destructive_upgrade_without_marker_fails(versions: Path, body: str) -> None:
    write(versions, "new1", BASELINE, body)
    findings = ml.contract_marker_findings(checked(versions))
    assert len(findings) == 1
    assert "# phase: contract" in findings[0]


def test_destructive_upgrade_with_marker_passes(versions: Path) -> None:
    body = "    op.drop_column('user', 'full_name')"
    write(versions, "new1", BASELINE, body, marker="# phase: contract\n")
    assert ml.contract_marker_findings(checked(versions)) == []


def test_destructive_downgrade_is_not_flagged(versions: Path) -> None:
    write(versions, "new1", BASELINE, "    op.add_column('user', sa.Column('x'))")
    path = versions / "new1_m.py"
    path.write_text(
        path.read_text().replace(
            "def downgrade():\n    pass",
            "def downgrade():\n    op.drop_column('user', 'x')",
        )
    )
    assert ml.contract_marker_findings(checked(versions)) == []


def test_additive_upgrade_passes(versions: Path) -> None:
    body = "    op.add_column('user', sa.Column('n', sa.String()))\n    op.alter_column('user', 'email', nullable=False)"
    write(versions, "new1", BASELINE, body)
    assert ml.contract_marker_findings(checked(versions)) == []


@pytest.mark.parametrize(
    "body",
    [
        "    op.execute('CREATE EXTENSION IF NOT EXISTS \"vector\"')",
        "    op.execute('create extension postgis')",
    ],
)
def test_create_extension_in_migration_fails(versions: Path, body: str) -> None:
    write(versions, "new1", BASELINE, body)
    findings = ml.extension_findings(checked(versions))
    assert len(findings) == 1
    assert "extensions.txt" in findings[0]


def test_merge_revision_after_baseline_is_checked(versions: Path) -> None:
    write(versions, "a", BASELINE, "    pass")
    write(versions, "b", BASELINE, "    pass")
    (versions / "m_m.py").write_text(
        'revision = "m"\ndown_revision = ("a", "b")\n\n'
        "def upgrade():\n    op.drop_table('legacy')\n\ndef downgrade():\n    pass\n"
    )
    assert {m.revision for m in checked(versions)} == {"a", "b", "m"}
    assert len(ml.contract_marker_findings(checked(versions))) == 1
