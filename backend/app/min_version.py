from starlette.datastructures import Headers
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from app.core.config import settings
from app.core.versions import parse_version

APP_VERSION_HEADER = "X-App-Version"

# An old app must still learn the minimum version, and probes and docs must
# answer whatever the header says.
EXEMPT_PATHS = frozenset(
    {
        f"{settings.API_V1_STR}/meta",
        f"{settings.API_V1_STR}/openapi.json",
        f"{settings.API_V1_STR}/utils/health-check",
        "/healthz",
        "/readyz",
        "/docs",
        "/redoc",
        "/openapi.json",
    }
)


class MinAppVersionMiddleware:
    """Return 426 to an app older than `MIN_SUPPORTED_APP_VERSION`.

    This asks an old client to update. It is not a security control: a request
    with no version, or with one that does not parse, passes through, so the web
    client, scripts, and a client with a broken header keep working.
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and self._too_old(scope):
            # No Upgrade header: it names a protocol, not an app version, and
            # HTTP/2 does not allow it.
            response = JSONResponse(
                {
                    "detail": "App version is no longer supported. Please update.",
                    "min_supported_app_version": settings.MIN_SUPPORTED_APP_VERSION,
                },
                status_code=426,
            )
            await response(scope, receive, send)
            return
        await self.app(scope, receive, send)

    def _too_old(self, scope: Scope) -> bool:
        if scope["path"].rstrip("/") in EXEMPT_PATHS:
            return False
        version = parse_version(Headers(scope=scope).get(APP_VERSION_HEADER, ""))
        minimum = parse_version(settings.MIN_SUPPORTED_APP_VERSION)
        return version is not None and minimum is not None and version < minimum
