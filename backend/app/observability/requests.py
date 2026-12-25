import logging
import re
import time
import uuid

from opentelemetry import trace
from starlette.datastructures import Headers, MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.observability.logs import request_id_var

logger = logging.getLogger(__name__)

REQUEST_ID_HEADER = "X-Request-ID"
_VALID_REQUEST_ID = re.compile(r"[A-Za-z0-9._-]{1,128}")
_URL_ATTRIBUTES = ("http.target", "http.url", "url.path", "url.query", "url.full")


def _route(scope: Scope) -> str:
    context = scope.get("fastapi", {}).get("effective_route_context")
    template = getattr(context, "path", None) or getattr(
        scope.get("route"), "path", None
    )
    return str(template or "unmatched")


def _hide_raw_url(scope: Scope) -> str:
    route = _route(scope)
    span = trace.get_current_span()
    for key in _URL_ATTRIBUTES:
        span.set_attribute(key, route)
    return route


class RequestContextMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        supplied = Headers(scope=scope).get(REQUEST_ID_HEADER, "")
        request_id = (
            supplied if _VALID_REQUEST_ID.fullmatch(supplied) else uuid.uuid4().hex
        )
        token = request_id_var.set(request_id)
        status = 500
        route: str | None = None
        started = time.perf_counter()

        async def send_with_id(message: Message) -> None:
            nonlocal status, route
            if message["type"] == "http.response.start":
                status = message["status"]
                # external: the OTel ASGI server span ends with the response, so hide URLs before sending it.
                route = _hide_raw_url(scope)
                MutableHeaders(scope=message)[REQUEST_ID_HEADER] = request_id
            await send(message)

        try:
            await self.app(scope, receive, send_with_id)
        except Exception:
            logger.exception("request failed")
            raise
        finally:
            # external: a cancelled request starts no response, so the OTel server span is still open here.
            if route is None:
                route = _hide_raw_url(scope)
            logger.info(
                "request",
                extra={
                    "method": scope["method"],
                    "route": route,
                    "status_code": status,
                    "duration_ms": round((time.perf_counter() - started) * 1000, 2),
                },
            )
            request_id_var.reset(token)
