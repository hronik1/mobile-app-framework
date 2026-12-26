from sqlmodel import col

from app.db.owned_repository import OwnedRepository
from app.resources.note.models import Note
from app.resources.note.schemas import NoteCreate, NoteUpdate


class NoteRepository(OwnedRepository[Note, NoteCreate, NoteUpdate]):
    model = Note
    not_found_detail = "Note not found"
    newest_first = col(Note.created_at).desc()
