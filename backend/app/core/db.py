from sqlmodel import Session, create_engine, select

from app.core.config import settings
from app.resources.user import repo as user_repo
from app.resources.user.models import User
from app.resources.user.schemas import UserCreate

# Parameters stay out of error messages and logs.
engine = create_engine(
    str(settings.DATABASE_URL), pool_pre_ping=True, hide_parameters=True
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
