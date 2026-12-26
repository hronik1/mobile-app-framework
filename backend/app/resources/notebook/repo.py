from sqlmodel import col

from app.db.owned_repository import OwnedRepository
from app.resources.notebook.models import Notebook
from app.resources.notebook.schemas import NotebookCreate, NotebookUpdate


class NotebookRepository(OwnedRepository[Notebook, NotebookCreate, NotebookUpdate]):
    model = Notebook
    not_found_detail = "Notebook not found"
    newest_first = col(Notebook.created_at).desc()
