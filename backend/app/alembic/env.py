import os
from logging.config import fileConfig

from alembic import context
from sqlalchemy import engine_from_config, pool

from app.db.provision import MIGRATOR, ProvisionSettings, role_url

# this is the Alembic Config object, which provides
# access to the values within the .ini file in use.
config = context.config

# Interpret the config file for Python logging.
# This line sets up loggers basically.
assert config.config_file_name is not None
fileConfig(config.config_file_name)

# add your model's MetaData object here
# for 'autogenerate' support
# from myapp import mymodel
# target_metadata = mymodel.Base.metadata
# target_metadata = None

import app.resources  # noqa: F401
from sqlmodel import SQLModel  # noqa
from app.core.config import settings # noqa

target_metadata = SQLModel.metadata

# other values from the config, defined by the needs of env.py,
# can be acquired:
# my_important_option = config.get_main_option("my_important_option")
# ... etc.


def get_url():
    # Migrations run as app_migrator, which owns the schema. The app itself
    # connects as app_runtime. Fall back to DATABASE_URL when no migrator
    # password is configured.
    migrator_password = ProvisionSettings().APP_MIGRATOR_PASSWORD
    if migrator_password:
        return role_url(
            str(settings.DATABASE_URL), MIGRATOR, migrator_password
        ).render_as_string(hide_password=False)
    return str(settings.DATABASE_URL)


def set_migration_timeouts() -> None:
    # A migration that waits behind a long transaction fails instead of
    # queueing a lock that blocks all traffic. Session-level SET, not SET
    # LOCAL, so the timeouts also hold inside autocommit blocks such as
    # CREATE INDEX CONCURRENTLY. Each Alembic run uses its own NullPool
    # connection, which is closed afterwards. See
    # docs/rfcs/0001/a-backend-and-data.md#postgres-locks
    context.execute("SET lock_timeout = '5s'")
    context.execute("SET statement_timeout = '60s'")


def run_migrations_offline():
    """Run migrations in 'offline' mode.

    This configures the context with just a URL
    and not an Engine, though an Engine is acceptable
    here as well.  By skipping the Engine creation
    we don't even need a DBAPI to be available.

    Calls to context.execute() here emit the given string to the
    script output.

    """
    url = get_url()
    context.configure(
        url=url, target_metadata=target_metadata, literal_binds=True, compare_type=True
    )

    with context.begin_transaction():
        set_migration_timeouts()
        context.run_migrations()


def run_migrations_online():
    """Run migrations in 'online' mode.

    In this scenario we need to create an Engine
    and associate a connection with the context.

    """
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
