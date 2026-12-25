import logging

from openfeature import api
from openfeature.contrib.provider.flagd import FlagdProvider
from openfeature.contrib.provider.flagd.config import ResolverType
from openfeature.exception import OpenFeatureError

from app.core.config import settings

logger = logging.getLogger(__name__)

SYNC_DEADLINE_MS = 2000


def init_flags() -> None:
    if settings.FLAGS_PROVIDER == "none":
        return
    provider = FlagdProvider(
        host=settings.FLAGD_HOST,
        port=settings.FLAGD_PORT,
        resolver_type=ResolverType.IN_PROCESS,
        deadline_ms=SYNC_DEADLINE_MS,
    )
    try:
        api.set_provider_and_wait(provider)
    except OpenFeatureError:
        logger.warning("flagd is not ready. Flags have their defaults until it is.")


def shutdown_flags() -> None:
    if settings.FLAGS_PROVIDER != "none":
        api.clear_providers()
