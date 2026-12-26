from fastapi import APIRouter

from app.api.routes import login, meta, private, utils
from app.core.config import settings
from app.resources.item import routes as items
from app.resources.note import routes as notes
from app.resources.notebook import routes as notebooks
from app.resources.tag import routes as tags
from app.resources.user import routes as users

api_router = APIRouter()
api_router.include_router(login.router)
api_router.include_router(meta.router)
api_router.include_router(users.router)
api_router.include_router(utils.router)
api_router.include_router(items.router)


api_router.include_router(notebooks.router)
api_router.include_router(tags.router)
api_router.include_router(notes.router)
if settings.FASTAPI_ENV == "development":
    api_router.include_router(private.router)
