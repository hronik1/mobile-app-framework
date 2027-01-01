from logging.config import fileConfig

from alembic import context
from sqlalchemy import engine_from_config, pool
from sqlmodel import SQLModel

import app.resources
from framework_core.outbox import models as outbox_models
from app.core.config import settings
from app.db.provision import MIGRATOR, ProvisionSettings, role_url

config = context.config

assert config.config_file_name is not None
fileConfig(config.config_file_name)


target_metadata = SQLModel.metadata


def get_url():
    migrator_password = ProvisionSettings().APP_MIGRATOR_PASSWORD
    if migrator_password:
        return role_url(
            str(settings.DATABASE_URL), MIGRATOR, migrator_password
        ).render_as_string(hide_password=False)
    return str(settings.DATABASE_URL)


def set_migration_timeouts() -> None:
    # external: SET LOCAL does not reach autocommit blocks such as CREATE INDEX CONCURRENTLY.
    context.execute("SET lock_timeout = '5s'")
    context.execute("SET statement_timeout = '60s'")


def run_migrations_offline():
    url = get_url()
    context.configure(
        url=url, target_metadata=target_metadata, literal_binds=True, compare_type=True
    )

    with context.begin_transaction():
        set_migration_timeouts()
        context.run_migrations()


def run_migrations_online():
    configuration = config.get_section(config.config_ini_section)
    assert configuration is not None
    configuration["sqlalchemy.url"] = get_url()
    connectable = engine_from_config(
        configuration,
        prefix="sqlalchemy.",
        poolclass=pool.NullPool,
    )

    with connectable.connect() as connection:
        context.configure(
            connection=connection, target_metadata=target_metadata, compare_type=True
        )

        with context.begin_transaction():
            set_migration_timeouts()
            context.run_migrations()


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
