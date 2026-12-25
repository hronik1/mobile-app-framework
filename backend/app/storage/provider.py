from app.core.config import settings
from app.core.once import Once
from app.storage.base import Storage
from app.storage.memory import MemoryStorage
from app.storage.obstore import s3_storage


def _build_storage() -> Storage:
    if settings.STORAGE_BACKEND == "s3" and settings.S3_BUCKET:
        return s3_storage(
            settings.S3_BUCKET,
            region=settings.S3_REGION,
            endpoint=settings.S3_ENDPOINT_URL,
            public_endpoint=settings.S3_PUBLIC_ENDPOINT_URL,
            access_key_id=settings.S3_ACCESS_KEY_ID,
            secret_access_key=settings.S3_SECRET_ACCESS_KEY,
        )
    return MemoryStorage()


get_storage = Once(_build_storage)
