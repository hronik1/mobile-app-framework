from sqlmodel import col

from app.db.owned_repository import OwnedRepository
from app.resources.tag.models import Tag
from app.resources.tag.schemas import TagCreate, TagUpdate


class TagRepository(OwnedRepository[Tag, TagCreate, TagUpdate]):
    model = Tag
    not_found_detail = "Tag not found"
    newest_first = col(Tag.created_at).desc()
