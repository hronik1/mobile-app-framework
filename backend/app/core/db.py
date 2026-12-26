from sqlmodel import Session, create_engine, select

from app.core.config import settings
from app.resources.user import repo as user_repo
from app.resources.user.models import User
from app.resources.user.schemas import UserCreate

engine = create_engine(
    str(settings.DATABASE_URL),
    pool_pre_ping=True,
    hide_parameters=True,
    pool_size=settings.DB_POOL_SIZE,
    max_overflow=settings.DB_MAX_OVERFLOW,
)


def init_db(session: Session) -> None:
    user = session.exec(
        select(User).where(User.email == settings.FIRST_SUPERUSER)
    ).first()
    if not user:
        user_in = UserCreate(
            email=settings.FIRST_SUPERUSER,
            password=settings.FIRST_SUPERUSER_PASSWORD,
            is_superuser=True,
        )
        user = user_repo.create_user(session=session, user_create=user_in)
