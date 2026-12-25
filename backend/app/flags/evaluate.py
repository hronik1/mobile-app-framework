from collections.abc import Iterable, Mapping
from copy import deepcopy
from typing import Any, cast

from openfeature import api
from openfeature.evaluation_context import EvaluationContext

from app.flags.registry import FLAGS, Flag, FlagValue


def evaluate[T: FlagValue](
    flag: Flag[T], context: EvaluationContext | None = None
) -> T:
    """The provider's value for `flag`, or its default.

    The default covers a missing flag, a value of the wrong type, and a provider
    that fails or is not ready.
    """
    client = api.get_client()
    value: object
    # bool before int: every bool is also an int.
    match flag.default:
        case bool(default):
            value = client.get_boolean_value(flag.key, default, context)
        case int(default):
            value = client.get_integer_value(flag.key, default, context)
        case float(default):
            value = client.get_float_value(flag.key, default, context)
        case str(default):
            value = client.get_string_value(flag.key, default, context)
        case default:
            declared = cast("dict[str, Any]", default)
            result = client.get_object_value(flag.key, declared, context)
            # OpenFeature also accepts a list as an object. The copy stops a
            # caller from changing the declared default.
            value = deepcopy(result if isinstance(result, Mapping) else declared)
    return cast(T, value)


def evaluate_public(
    context: EvaluationContext | None = None, flags: Iterable[Flag[Any]] = FLAGS
) -> dict[str, FlagValue]:
    """The values a client can see. Private flags are not evaluated."""
    return {flag.key: evaluate(flag, context) for flag in flags if flag.public}
