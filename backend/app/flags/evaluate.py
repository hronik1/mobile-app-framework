from collections.abc import Iterable, Mapping
from copy import deepcopy
from typing import Any, cast

from openfeature import api
from openfeature.evaluation_context import EvaluationContext

from app.flags.registry import FLAGS, Flag, FlagValue


def evaluate[T: FlagValue](
    flag: Flag[T], context: EvaluationContext | None = None
) -> T:
    client = api.get_client()
    value: object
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
            value = deepcopy(result if isinstance(result, Mapping) else declared)
    return cast(T, value)


def evaluate_public(
    context: EvaluationContext | None = None, flags: Iterable[Flag[Any]] = FLAGS
) -> dict[str, FlagValue]:
    return {flag.key: evaluate(flag, context) for flag in flags if flag.public}
