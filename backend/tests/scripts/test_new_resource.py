import shutil
from pathlib import Path

import pytest

from scripts.new_resource.__main__ import main
from scripts.new_resource.spec import (
    SpecError,
    build_spec,
    parse_field,
    plural,
    snake,
)

REPO = Path(__file__).resolve().parents[3]


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    shutil.copytree(
        REPO / "backend" / "app" / "resources",
        tmp_path / "backend" / "app" / "resources",
    )
    main_py = tmp_path / "backend" / "app" / "api" / "main.py"
    main_py.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy(REPO / "backend" / "app" / "api" / "main.py", main_py)
    return tmp_path


def run(repo: Path, *args: str) -> int:
    return main([*args, "--root", str(repo), "--no-migrate", "--no-client"])


def test_field_syntax() -> None:
    body = parse_field("body:text=")
    assert body.has_default and body.default == "" and not body.nullable
    nickname = parse_field("nickname:str?")
    assert nickname.nullable and not nickname.has_default
    with pytest.raises(SpecError, match="invalid field"):
        parse_field("title:money")


def test_names() -> None:
    assert snake("Shelf") == "shelf"
    assert snake("ReadingList") == "reading_list"
    assert plural("shelf") == "shelves"
    assert plural("category") == "categories"


def test_belongs_to_defaults_to_cascade_and_rejects_unknown_mode() -> None:
    spec = build_spec("Memo", "title:str", ["Shelf"], [], [], True, False)
    assert spec.parents[0].on_delete == "cascade"
    with pytest.raises(SpecError, match="on-delete"):
        build_spec("Memo", "title:str", ["Shelf:drop"], [], [], True, False)


def test_generates_resource_files(repo: Path) -> None:
    assert run(repo, "Shelf", "--fields", "title:str") == 0
    folder = repo / "backend" / "app" / "resources" / "shelf"
    assert sorted(p.name for p in folder.iterdir()) == [
        "__init__.py",
        "models.py",
        "repo.py",
        "routes.py",
        "schemas.py",
        "service.py",
    ]
    models = (folder / "models.py").read_text()
    assert 'foreign_key="user.id"' in models
    assert "index=True" in models
    main_py = (repo / "backend" / "app" / "api" / "main.py").read_text()
    assert "include_router(shelves.router)" in main_py
    init = (repo / "backend" / "app" / "resources" / "__init__.py").read_text()
    assert "shelf_models" in init.split("__all__")[1]
    assert (repo / "backend" / "tests" / "resources" / "shelf").is_dir()
    assert (folder / "__init__.py").read_bytes() == b""
    assert (
        repo / "backend" / "tests" / "resources" / "shelf" / "__init__.py"
    ).read_bytes() == b""


def test_relationships_edit_parent_and_target(repo: Path) -> None:
    assert run(repo, "Shelf", "--fields", "title:str") == 0
    assert run(repo, "Label", "--fields", "name:str") == 0
    assert (
        run(
            repo,
            "Memo",
            "--fields",
            "title:str,body:text=",
            "--belongs-to",
            "Shelf",
            "--many-to-many",
            "Label",
            "--nest",
            "shelf",
            "--nest",
            "labels",
            "--event",
        )
        == 0
    )
    resources = repo / "backend" / "app" / "resources"
    memo = (resources / "memo" / "models.py").read_text()
    assert 'foreign_key="shelf.id", ondelete="CASCADE", index=True' in memo
    assert '__tablename__ = "memo_label"' in memo
    assert '{"lazy": "raise"}' in memo
    shelf = (resources / "shelf" / "models.py").read_text()
    assert "passive_deletes=True" in shelf
    assert "/{id}/memos" in (resources / "shelf" / "routes.py").read_text()
    assert "link_model=MemoLabel" in (resources / "label" / "models.py").read_text()
    assert (resources / "memo" / "events.py").exists()
    assert "MemoDetail" in (resources / "memo" / "schemas.py").read_text()


def test_set_null_makes_foreign_key_nullable(repo: Path) -> None:
    assert run(repo, "Shelf", "--fields", "title:str") == 0
    assert (
        run(repo, "Memo", "--fields", "title:str", "--belongs-to", "Shelf:set-null")
        == 0
    )
    memo = (repo / "backend" / "app" / "resources" / "memo" / "models.py").read_text()
    assert "shelf_id: uuid.UUID | None" in memo
    assert 'ondelete="SET NULL"' in memo


@pytest.mark.parametrize(
    ("args", "message"),
    [
        (
            ["Memo", "--fields", "title:str", "--belongs-to", "Missing"],
            "does not exist",
        ),
        (
            ["Memo", "--fields", "title:str", "--many-to-many", "Missing"],
            "does not exist",
        ),
        (["Memo", "--fields", "title:money"], "invalid field"),
        (["Memo", "--fields", "title:str", "--nest", "shelf"], "not a declared"),
        (["item", "--fields", "title:str"], "PascalCase"),
        (["Item", "--fields", "title:str"], "already exists"),
    ],
)
def test_rejects_invalid_input(
    repo: Path, args: list[str], message: str, capsys: pytest.CaptureFixture[str]
) -> None:
    assert run(repo, *args) == 2
    assert message in capsys.readouterr().err
    assert not (repo / "backend" / "app" / "resources" / "memo").exists()


def test_nested_parent_without_many_to_many_imports_cast(repo: Path) -> None:
    assert run(repo, "Shelf", "--fields", "title:str") == 0
    assert (
        run(
            repo,
            "Memo",
            "--fields",
            "title:str",
            "--belongs-to",
            "Shelf",
            "--nest",
            "shelf",
        )
        == 0
    )
    service = repo / "backend" / "app" / "resources" / "memo" / "service.py"
    source = service.read_text()
    assert "from typing import Any, cast" in source
    compile(source, str(service), "exec")


def test_set_null_tests_create_their_own_parent(repo: Path) -> None:
    assert run(repo, "Shelf", "--fields", "title:str") == 0
    assert (
        run(
            repo,
            "Memo",
            "--fields",
            "title:str",
            "--belongs-to",
            "Shelf:set-null",
            "--nest",
            "shelf",
        )
        == 0
    )
    tests = (
        repo / "backend" / "tests" / "resources" / "memo" / "test_memo.py"
    ).read_text()
    assert "data['shelf_id']" not in tests
    assert 'shelf_id=shelf["id"]' in tests
    assert "shelf['id']" in tests
    models = (repo / "backend" / "app" / "resources" / "memo" / "models.py").read_text()
    assert "from app.resources.shelf.models import Shelf" in models


def test_restrict_tests_expect_parent_delete_to_fail(repo: Path) -> None:
    assert run(repo, "Shelf", "--fields", "title:str") == 0
    assert (
        run(
            repo,
            "Memo",
            "--fields",
            "title:str",
            "--belongs-to",
            "Shelf:restrict",
        )
        == 0
    )
    tests = (
        repo / "backend" / "tests" / "resources" / "memo" / "test_memo.py"
    ).read_text()
    restrict = tests.split("def test_memo_shelf_delete_restrict(")[1].split("\ndef ")[0]
    assert "pytest.raises(IntegrityError)" in restrict
    assert "deleted.status_code == 200" not in restrict
