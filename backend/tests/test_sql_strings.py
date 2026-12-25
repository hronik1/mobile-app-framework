import re
from pathlib import Path

BACKEND = Path(__file__).resolve().parent.parent
TEXT_FSTRING = re.compile(r"""\btext\(\s*f["']""")


def test_no_sql_built_with_text_fstring() -> None:
    files = [
        path
        for folder in ("app", "tests", "scripts")
        for path in (BACKEND / folder).rglob("*.py")
        if "alembic" not in path.parts
    ]
    assert files
    offenders = [
        f"{path.relative_to(BACKEND)}:{number}"
        for path in files
        for number, line in enumerate(path.read_text().splitlines(), start=1)
        if TEXT_FSTRING.search(line)
    ]
    assert offenders == []
