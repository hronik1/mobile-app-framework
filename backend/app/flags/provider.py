import logging

from openfeature import api
from openfeature.contrib.provider.flagd import FlagdProvider
from openfeature.contrib.provider.flagd.config import ResolverType
from openfeature.exception import OpenFeatureError

from app.core.config import settings

logger = logging.getLogger(__name__)

# How long startup waits for the first sync from flagd.
SYNC_DEADLINE_MS = 2000


def init_flags() -> None:
    """Connect the configured provider. Call this once in each server process.

    With `FLAGS_PROVIDER=none` there is nothing to connect, and every flag has
    its default. An unreachable flagd does not stop startup: flags have their
    defaults until the provider syncs, which it keeps trying to do.
    """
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
