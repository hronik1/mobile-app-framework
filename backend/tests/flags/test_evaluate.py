from typing import Any

import pytest
from openfeature import api
from openfeature.evaluation_context import EvaluationContext
from openfeature.flag_evaluation import FlagResolutionDetails
from openfeature.provider.in_memory_provider import InMemoryFlag, InMemoryProvider

from app.flags import (
    INTERNAL_EXAMPLE,
    WELCOME_BANNER,
    Flag,
    evaluate,
    evaluate_public,
)
from tests.utils.flags import SetFlags

TYPED: list[tuple[Flag[Any], object]] = [
    (Flag("a_bool", default=False), True),
    (Flag("an_int", default=1), 7),
    (Flag("a_float", default=0.5), 2.5),
    (Flag("a_str", default="x"), "y"),
    (Flag("a_dict", default={"limit": 1}), {"limit": 9}),
]


class BrokenProvider(InMemoryProvider):
    def resolve_string_details(
        self,
        flag_key: str,
        default_value: str,
        evaluation_context: EvaluationContext | None = None,
    ) -> FlagResolutionDetails[str]:
        raise RuntimeError("provider is broken")


def test_without_a_provider_every_flag_has_its_default() -> None:
    for flag, _ in TYPED:
        assert evaluate(flag) == flag.default


@pytest.mark.parametrize(("flag", "value"), TYPED)
def test_a_provider_value_of_the_declared_type_wins(
    flag: Flag[Any], value: object
) -> None:
    api.set_provider_and_wait(
        InMemoryProvider({flag.key: InMemoryFlag("on", {"on": value})})
    )
    try:
        assert evaluate(flag) == value
    finally:
        api.clear_providers()


@pytest.mark.parametrize("flag", [flag for flag, _ in TYPED])
def test_a_provider_value_of_another_type_gives_the_default(flag: Flag[Any]) -> None:
    wrong: object = [1] if not isinstance(flag.default, str) else 3
    api.set_provider_and_wait(
        InMemoryProvider({flag.key: InMemoryFlag("on", {"on": wrong})})
    )
    try:
        assert evaluate(flag) == flag.default
    finally:
        api.clear_providers()


def test_a_provider_that_raises_gives_the_default() -> None:
    api.set_provider_and_wait(BrokenProvider({}))
    try:
        assert evaluate(WELCOME_BANNER) == WELCOME_BANNER.default
    finally:
        api.clear_providers()


def test_a_caller_cannot_change_a_declared_dict_default() -> None:
    flag = Flag("limits", default={"nested": {"max": 1}})
    evaluate(flag)["nested"]["max"] = 100
    assert evaluate(flag) == {"nested": {"max": 1}}


def test_clients_never_see_private_flags(flags: SetFlags) -> None:
    flags({WELCOME_BANNER.key: "Hi", INTERNAL_EXAMPLE.key: True})
    assert evaluate(INTERNAL_EXAMPLE) is True
    assert evaluate_public() == {WELCOME_BANNER.key: "Hi"}


def test_targeting_reads_the_evaluation_context(flags: SetFlags) -> None:
    def by_user(
        flag: InMemoryFlag[str], context: EvaluationContext
    ) -> FlagResolutionDetails[str]:
        variant = "signed_in" if context.targeting_key else flag.default_variant
        return FlagResolutionDetails(value=flag.variants[variant])

    flags(
        {
            WELCOME_BANNER.key: InMemoryFlag(
                "anonymous",
                {"anonymous": "Hello", "signed_in": "Welcome back"},
                context_evaluator=by_user,
            )
        }
    )
    assert evaluate(WELCOME_BANNER) == "Hello"
    assert evaluate(WELCOME_BANNER, EvaluationContext("u1")) == "Welcome back"
