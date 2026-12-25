from dataclasses import dataclass
from typing import Any

type FlagValue = bool | str | int | float | dict[str, Any]


@dataclass(frozen=True)
class Flag[T: FlagValue]:
    key: str
    default: T
    public: bool = False


WELCOME_BANNER = Flag("welcome_banner", default="Welcome", public=True)
INTERNAL_EXAMPLE = Flag("internal_example", default=False)

FLAGS: tuple[Flag[Any], ...] = (WELCOME_BANNER, INTERNAL_EXAMPLE)
