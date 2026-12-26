from scripts.new_resource.render import link_class
from scripts.new_resource.spec import ResourceSpec, plural, snake


def _relation_fields(spec: ResourceSpec) -> list[str]:
    return [f"{snake(o)}_ids" for o in spec.many_to_many]


def render_service(spec: ResourceSpec) -> str:
    me = snake(spec.name)
    name = spec.name
    rels = _relation_fields(spec)
    lines: list[str] = ["import uuid", ""]
    if spec.parents or spec.many_to_many:
        lines.append("from fastapi import HTTPException")
    nested_parent = any(snake(p.name) in spec.nests for p in spec.parents)
    if spec.many_to_many or nested_parent:
        lines.append("from typing import Any, cast")
    if spec.many_to_many:
        lines.append("from sqlalchemy.orm import selectinload")
    if nested_parent:
        lines.append("from sqlalchemy.orm import joinedload")
    lines.append("from sqlmodel import Session, col, func, select")
    lines.append("")
    if spec.event:
        lines.append("from app.outbox import Event, publish")
        lines.append(f"from app.resources.{me}.events import {me.upper()}_CREATED")
    lines.append(f"from app.resources.{me}.models import {name}")
    for o in spec.many_to_many:
        lines.append(f"from app.resources.{me}.models import {link_class(spec, o)}")
    lines.append(f"from app.resources.{me}.repo import {name}Repository")
    lines.append(
        f"from app.resources.{me}.schemas import {name}Create, {name}Public, {name}Update"
    )
    for p in spec.parents:
        lines.append(f"from app.resources.{snake(p.name)}.models import {p.name}")
        lines.append(
            f"from app.resources.{snake(p.name)}.repo import {p.name}Repository"
        )
    for o in spec.many_to_many:
        lines.append(f"from app.resources.{snake(o)}.models import {o}")
        lines.append(f"from app.resources.{snake(o)}.repo import {o}Repository")
    lines.append("from app.resources.user.models import User")
    lines.append("")
    lines.append("")
    if spec.many_to_many or spec.nests:
        lines.append(f"def to_public(row: {name}) -> {name}Public:")
        lines.append(f"    public = {name}Public.model_validate(row)")
        for o in spec.many_to_many:
            rel = plural(snake(o))
            lines.append(f"    public.{snake(o)}_ids = [item.id for item in row.{rel}]")
        lines.append("    return public")
        lines.append("")
        lines.append("")
    lines.append(f"class {name}Service:")
    lines.append("    def __init__(self, session: Session) -> None:")
    lines.append("        self.session = session")
    lines.append(f"        self.repo = {name}Repository(session)")
    lines.append("")
    loads = []
    for o in spec.many_to_many:
        loads.append(f"selectinload(cast(Any, {name}.{plural(snake(o))}))")
    if loads:
        lines.append("    def _load(self) -> tuple[Any, ...]:")
        lines.append(f"        return ({', '.join(loads)},)")
        lines.append("")
    lines.append(f"    def list_{plural(me)}(")
    lines.append("        self, user: User, *, skip: int = 0, limit: int = 100")
    lines.append(f"    ) -> tuple[list[{name}], int]:")
    if spec.many_to_many:
        lines.append(f"        statement = select({name}).options(*self._load())")
        lines.append(
            f"        count_statement = select(func.count()).select_from({name})"
        )
        lines.append("        if not user.is_superuser:")
        lines.append(f"            owned = col({name}.owner_id) == user.id")
        lines.append("            statement = statement.where(owned)")
        lines.append("            count_statement = count_statement.where(owned)")
        lines.append("        count = self.session.exec(count_statement).one()")
        lines.append(
            f"        page = statement.order_by(col({name}.created_at).desc()).offset(skip).limit(limit)"
        )
        lines.append("        return list(self.session.exec(page).all()), count")
    else:
        lines.append(
            "        return self.repo.list_owned(user, skip=skip, limit=limit)"
        )
    lines.append("")
    lines.append(f"    def get(self, id: uuid.UUID, user: User) -> {name}:")
    lines.append("        row = self.repo.get_owned(id, user)")
    if spec.nests or loads:
        lines.append(
            f"        statement = select({name}).where(col({name}.id) == row.id)"
        )
        for p in spec.parents:
            if snake(p.name) in spec.nests:
                lines.append(
                    f"        statement = statement.options(joinedload(cast(Any, {name}.{snake(p.name)})))"
                )
        if loads:
            lines.append("        statement = statement.options(*self._load())")
        lines.append("        return self.session.exec(statement).one()")
    else:
        lines.append("        return row")
    lines.append("")
    for p in spec.parents:
        parent_name = snake(p.name)
        lines.append(
            f"    def _own_{parent_name}(self, id: uuid.UUID | None, user: User) -> None:"
        )
        lines.append("        if id is None:")
        lines.append("            return")
        lines.append("        try:")
        lines.append(
            f"            {p.name}Repository(self.session).get_owned(id, user)"
        )
        lines.append("        except HTTPException as exc:")
        lines.append("            if exc.status_code == 403:")
        lines.append(
            f'                raise HTTPException(status_code=404, detail="{p.name} not found")'
        )
        lines.append("            raise")
        lines.append("")
    for o in spec.many_to_many:
        on = snake(o)
        lines.append(
            f"    def _own_{plural(on)}(self, ids: list[uuid.UUID], user: User) -> list[uuid.UUID]:"
        )
        lines.append("        unique = list(dict.fromkeys(ids))")
        lines.append("        for item_id in unique:")
        lines.append("            try:")
        lines.append(
            f"                {o}Repository(self.session).get_owned(item_id, user)"
        )
        lines.append("            except HTTPException as exc:")
        lines.append("                if exc.status_code == 403:")
        lines.append(
            f'                    raise HTTPException(status_code=404, detail="{o} not found")'
        )
        lines.append("                raise")
        lines.append("        return unique")
        lines.append("")
        lines.append(
            f"    def _set_{plural(on)}(self, row: {name}, ids: list[uuid.UUID]) -> None:"
        )
        lines.append(f"        link = {link_class(spec, o)}")
        lines.append(
            f"        existing = self.session.exec(select(link).where(col(link.{me}_id) == row.id)).all()"
        )
        lines.append("        for item in existing:")
        lines.append("            self.session.delete(item)")
        lines.append("        self.session.flush()")
        lines.append("        for item_id in ids:")
        lines.append(
            f"            self.session.add(link({me}_id=row.id, {on}_id=item_id))"
        )
        lines.append("        self.session.flush()")
        lines.append(f'        self.session.expire(row, ["{plural(on)}"])')
        lines.append("")
    lines.append(f"    def create(self, data: {name}Create, owner: User) -> {name}:")
    for p in spec.parents:
        lines.append(
            f"        self._own_{snake(p.name)}(data.{snake(p.name)}_id, owner)"
        )
    for o in spec.many_to_many:
        lines.append(
            f"        {snake(o)}_ids = self._own_{plural(snake(o))}(data.{snake(o)}_ids, owner)"
        )
    if rels:
        lines.append(
            f"        stored = data.model_copy(update={{{', '.join(repr(r) + ': []' for r in rels)}}})"
        )
        lines.append("        row = self.repo.create(stored, owner_id=owner.id)")
        for o in spec.many_to_many:
            lines.append(f"        self._set_{plural(snake(o))}(row, {snake(o)}_ids)")
    else:
        lines.append("        row = self.repo.create(data, owner_id=owner.id)")
    if spec.event:
        lines.append(
            f'        publish(self.session, Event({me.upper()}_CREATED.name, {{"{me}_id": str(row.id)}}))'
        )
    lines.append("        self.session.commit()")
    if loads:
        lines.append("        return self.get(row.id, owner)")
    else:
        lines.append("        self.session.refresh(row)")
        lines.append("        return row")
    lines.append("")
    lines.append(
        f"    def update(self, id: uuid.UUID, data: {name}Update, user: User) -> {name}:"
    )
    lines.append("        row = self.repo.get_owned(id, user)")
    for p in spec.parents:
        parent_name = snake(p.name)
        lines.append(f'        if "{parent_name}_id" in data.model_fields_set:')
        lines.append(
            f"            self._own_{parent_name}(data.{parent_name}_id, user)"
        )
    for o in spec.many_to_many:
        on = snake(o)
        lines.append(f"        {on}_ids = data.{on}_ids")
        lines.append(
            f'        if "{on}_ids" in data.model_fields_set and {on}_ids is not None:'
        )
        lines.append(f"            {on}_ids = self._own_{plural(on)}({on}_ids, user)")
    if rels:
        lines.append(
            f"        stored = data.model_copy(update={{{', '.join(repr(r) + ': None' for r in rels)}}})"
        )
        lines.append(
            f"        stored = {name}Update.model_validate(stored.model_dump(exclude_unset=True, exclude={{{', '.join(repr(r) for r in rels)}}}))"
        )
        lines.append("        row = self.repo.update(row, stored)")
        for o in spec.many_to_many:
            on = snake(o)
            lines.append(
                f'        if "{on}_ids" in data.model_fields_set and {on}_ids is not None:'
            )
            lines.append(f"            self._set_{plural(on)}(row, {on}_ids)")
    else:
        lines.append("        row = self.repo.update(row, data)")
    lines.append("        self.session.commit()")
    if loads:
        lines.append("        return self.get(row.id, user)")
    else:
        lines.append("        self.session.refresh(row)")
        lines.append("        return row")
    lines.append("")
    for o in spec.many_to_many:
        on = snake(o)
        lines.append(
            f"    def replace_{plural(on)}(self, id: uuid.UUID, ids: list[uuid.UUID], user: User) -> {name}:"
        )
        lines.append("        row = self.repo.get_owned(id, user)")
        lines.append(f"        unique = self._own_{plural(on)}(ids, user)")
        lines.append(f"        self._set_{plural(on)}(row, unique)")
        lines.append("        self.session.commit()")
        lines.append("        return self.get(row.id, user)")
        lines.append("")
    lines.append("    def delete(self, id: uuid.UUID, user: User) -> None:")
    lines.append("        row = self.repo.get_owned(id, user)")
    lines.append("        self.repo.delete(row)")
    lines.append("        self.session.commit()")
    if spec.parents:
        lines.append("")
        for p in spec.parents:
            parent_name = snake(p.name)
            lines.append(f"    def list_for_{parent_name}(")
            lines.append(
                f"        self, {parent_name}_id: uuid.UUID, user: User, *, skip: int = 0, limit: int = 100"
            )
            lines.append(f"    ) -> tuple[list[{name}], int]:")
            lines.append("        try:")
            lines.append(
                f"            {p.name}Repository(self.session).get_owned({parent_name}_id, user)"
            )
            lines.append("        except HTTPException as exc:")
            lines.append("            if exc.status_code == 403:")
            lines.append(
                f'                raise HTTPException(status_code=404, detail="{p.name} not found")'
            )
            lines.append("            raise")
            lines.append(
                f"        statement = select({name}).where(col({name}.{parent_name}_id) == {parent_name}_id)"
            )
            if loads:
                lines.append("        statement = statement.options(*self._load())")
            lines.append(
                f"        count_statement = select(func.count()).select_from({name}).where(col({name}.{parent_name}_id) == {parent_name}_id)"
            )
            lines.append("        if not user.is_superuser:")
            lines.append(
                f"            statement = statement.where(col({name}.owner_id) == user.id)"
            )
            lines.append(
                f"            count_statement = count_statement.where(col({name}.owner_id) == user.id)"
            )
            lines.append("        count = self.session.exec(count_statement).one()")
            lines.append(
                f"        page = statement.order_by(col({name}.created_at).desc()).offset(skip).limit(limit)"
            )
            lines.append("        return list(self.session.exec(page).all()), count")
            lines.append("")
    lines.append("")
    return "\n".join(lines)
