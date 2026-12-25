from collections.abc import Callable, Generator, Mapping
from typing import Any

import pytest
from openfeature import api
from openfeature.provider.in_memory_provider import InMemoryFlag, InMemoryProvider

from app.flags import FLAGS

SetFlags = Callable[[Mapping[str, Any]], None]


@pytest.fixture
def flags() -> Generator[SetFlags]:
    """Set flag values for one test: `flags({"welcome_banner": "Hi"})`.

    Pass an `InMemoryFlag` as a value to control targeting.
    """

    def set_flags(values: Mapping[str, Any]) -> None:
        unknown = values.keys() - {flag.key for flag in FLAGS}
        assert not unknown, f"flags that the registry does not declare: {unknown}"
        api.set_provider_and_wait(
            InMemoryProvider(
                {
                    key: value
                    if isinstance(value, InMemoryFlag)
                    else InMemoryFlag("set", {"set": value})
                    for key, value in values.items()
                }
            )
        )

    yield set_flags
    api.clear_providers()
