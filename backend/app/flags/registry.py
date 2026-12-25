"""Every flag the code reads. Declare a flag here before you evaluate it."""

from dataclasses import dataclass
from typing import Any

type FlagValue = bool | str | int | float | dict[str, Any]


@dataclass(frozen=True)
class Flag[T: FlagValue]:
    """A flag's key, its value when the provider has none, and who can see it.

    The type of `default` is the type of the flag. Clients receive only
    `public` flags, so a flag is private unless you say otherwise.
    """

    key: str
    default: T
    public: bool = False


WELCOME_BANNER = Flag("welcome_banner", default="Welcome", public=True)
INTERNAL_EXAMPLE = Flag("internal_example", default=False)

FLAGS: tuple[Flag[Any], ...] = (WELCOME_BANNER, INTERNAL_EXAMPLE)
