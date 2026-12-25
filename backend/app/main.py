from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

import sentry_sdk
from fastapi import FastAPI
from fastapi.routing import APIRoute
from starlette.middleware.cors import CORSMiddleware

from app.api.main import api_router
from app.core.config import settings
from app.core.db import engine
from app.flags import init_flags, shutdown_flags
from app.min_version import MinAppVersionMiddleware
from app.observability import (
    RequestContextMiddleware,
    configure_logging,
    flush,
    instrument_app,
    instrument_engine,
    setup,
)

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
    # Here, not at import, so each worker process opens its own gRPC stream.
    init_flags()
    yield
    shutdown_flags()
    # uvicorn re-raises SIGTERM after this, so atexit handlers never run.
    flush()


app = FastAPI(
    lifespan=lifespan,
    title=settings.PROJECT_NAME,
    openapi_url=f"{settings.API_V1_STR}/openapi.json",
    generate_unique_id_function=custom_generate_unique_id,
)

# The last middleware added runs first. The version check is added first, so its
# 426 still gets CORS headers, a request id, and a log line.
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
app.frontend("/", directory=FRONTEND_DIR)
instrument_app(app)
