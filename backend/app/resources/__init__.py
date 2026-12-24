"""Resource packages. Importing this module registers every resource's tables."""

from app.resources.item import models as item_models
from app.resources.user import models as user_models

__all__ = ["item_models", "user_models"]
