"""Contract-marker and extension lints on migrations."""

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

import migration_lint as ml  # noqa: E402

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
    write(tmp_path, ml.BASELINE, None, "    op.create_table('t')")
    return tmp_path


def checked(versions: Path) -> list[ml.Migration]:
    return ml.after_baseline(ml.load(versions))


def test_repository_migrations_pass() -> None:
    migrations = ml.after_baseline(ml.load())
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
    write(versions, "new1", ml.BASELINE, body)
    findings = ml.contract_marker_findings(checked(versions))
    assert len(findings) == 1
    assert "# phase: contract" in findings[0]


def test_destructive_upgrade_with_marker_passes(versions: Path) -> None:
    write(
        versions,
        "new1",
        ml.BASELINE,
        "    op.drop_column('user', 'full_name')",
        marker="# phase: contract\n",
    )
    assert ml.contract_marker_findings(checked(versions)) == []


def test_destructive_downgrade_is_not_flagged(versions: Path) -> None:
    write(versions, "new1", ml.BASELINE, "    op.add_column('user', sa.Column('x'))")
    path = versions / "new1_m.py"
    path.write_text(
        path.read_text().replace(
            "def downgrade():\n    pass",
            "def downgrade():\n    op.drop_column('user', 'x')",
        )
    )
    assert ml.contract_marker_findings(checked(versions)) == []


def test_additive_upgrade_passes(versions: Path) -> None:
    write(
        versions,
        "new1",
        ml.BASELINE,
        "    op.add_column('user', sa.Column('given_name', sa.String()))\n"
        "    op.alter_column('user', 'email', nullable=False)",
    )
    assert ml.contract_marker_findings(checked(versions)) == []


@pytest.mark.parametrize(
    "body",
    [
        "    op.execute('CREATE EXTENSION IF NOT EXISTS \"vector\"')",
        "    op.execute('create extension postgis')",
    ],
)
def test_create_extension_in_migration_fails(versions: Path, body: str) -> None:
    write(versions, "new1", ml.BASELINE, body)
    findings = ml.extension_findings(checked(versions))
    assert len(findings) == 1
    assert "extensions.txt" in findings[0]


def test_merge_revision_after_baseline_is_checked(versions: Path) -> None:
    write(versions, "a", ml.BASELINE, "    pass")
    write(versions, "b", ml.BASELINE, "    pass")
    (versions / "m_m.py").write_text(
        'revision = "m"\ndown_revision = ("a", "b")\n\n'
        "def upgrade():\n    op.drop_table('legacy')\n\ndef downgrade():\n    pass\n"
    )
    assert {m.revision for m in checked(versions)} == {"a", "b", "m"}
    assert len(ml.contract_marker_findings(checked(versions))) == 1
