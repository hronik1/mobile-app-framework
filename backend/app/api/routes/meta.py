from fastapi import APIRouter
from openfeature.evaluation_context import EvaluationContext

from app.api.deps import OptionalUser
from app.core.config import settings
from app.flags import evaluate_public
from app.schemas import MetaPublic

router = APIRouter(prefix="/meta", tags=["meta"])


@router.get("")
def read_meta(user: OptionalUser) -> MetaPublic:
    """
    What a client needs at launch. Signing in is optional.
    """
    context = None
    if user:
        context = EvaluationContext(
            targeting_key=str(user.id),
            attributes={"user_id": str(user.id), "is_superuser": user.is_superuser},
        )
    return MetaPublic(
        api_version=settings.API_V1_STR.rsplit("/", 1)[-1],
        min_supported_app_version=settings.MIN_SUPPORTED_APP_VERSION,
        flags=evaluate_public(context),
    )
