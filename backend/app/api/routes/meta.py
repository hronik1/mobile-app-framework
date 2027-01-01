from fastapi import APIRouter
from openfeature.evaluation_context import EvaluationContext

from app.api.deps import OptionalUser
from app.core.config import settings
from app.flags import evaluate_public
from app.schemas import MetaPublic

router = APIRouter(prefix="/meta", tags=["meta"])


@router.get("", response_model_exclude_none=True)
def read_meta(user: OptionalUser) -> MetaPublic:
    context = None
    if user:
        context = EvaluationContext(
            targeting_key=str(user.id),
            attributes={"user_id": str(user.id), "is_superuser": user.is_superuser},
        )
    return MetaPublic(
        api_version=settings.API_V1_STR.rsplit("/", 1)[-1],
        min_supported_app_version=settings.MIN_SUPPORTED_APP_VERSION,
        image_digest=settings.IMAGE_DIGEST,
        flags=evaluate_public(context),
    )
