import threading
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

import sentry_sdk
from fastapi import FastAPI
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from starlette.middleware.cors import CORSMiddleware

from app.api.main import api_router
from app.core.config import settings
from app.core.db import engine
from app.flags import init_flags, shutdown_flags
from app.lifecycle import drain_on_sigterm, readiness
from app.min_version import MinAppVersionMiddleware
from app.observability import (
    RequestContextMiddleware,
    configure_logging,
    flush,
    instrument_app,
    instrument_engine,
    setup,
)
from app.workflows import close_temporal_client

FRONTEND_DIR = Path(__file__).parent / "frontend"


def custom_generate_unique_id(route: APIRoute) -> str:
    return f"{route.tags[0]}-{route.name}"


configure_logging()
setup("backend")
instrument_engine(engine)

if settings.SENTRY_DSN and settings.FASTAPI_ENV != "development":
    sentry_sdk.init(dsn=str(settings.SENTRY_DSN), enable_tracing=True)


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    readiness.reset_draining()
    restore_sigterm = (
        drain_on_sigterm(readiness)
        if threading.current_thread() is threading.main_thread()
        else None
    )
    init_flags()
    yield
    readiness.mark_draining()
    if restore_sigterm is not None:
        restore_sigterm()
    # external: uvicorn re-raises SIGTERM after shutdown, so atexit handlers never run.
    close_temporal_client()
    shutdown_flags()
    flush()


app = FastAPI(
    lifespan=lifespan,
    title=settings.PROJECT_NAME,
    openapi_url=f"{settings.API_V1_STR}/openapi.json",
    generate_unique_id_function=custom_generate_unique_id,
)

# external: Starlette runs the last-added middleware first; the 426 needs CORS, request id and log.
app.add_middleware(MinAppVersionMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[settings.FRONTEND_HOST],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.add_middleware(RequestContextMiddleware)

app.include_router(api_router, prefix=settings.API_V1_STR)


@app.get("/healthz", include_in_schema=False, operation_id="healthz")
def healthz() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/readyz", include_in_schema=False, operation_id="readyz")
def readyz() -> JSONResponse:
    if readiness.is_draining():
        return JSONResponse({"status": "draining"}, status_code=503)
    try:
        with engine.connect() as connection:
            connection.execute(text("SELECT 1"))
    except SQLAlchemyError, OSError:
        return JSONResponse({"status": "unavailable"}, status_code=503)
    return JSONResponse({"status": "ok"})


app.frontend("/", directory=FRONTEND_DIR)
instrument_app(app)
