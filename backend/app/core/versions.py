import re

_APP_VERSION = re.compile(
    r"([0-9]{1,9})\.([0-9]{1,9})\.([0-9]{1,9})([-+][0-9A-Za-z.+-]*)?"
)


def parse_version(value: str) -> tuple[int, int, int] | None:
    match = _APP_VERSION.fullmatch(value)
    if match is None:
        return None
    return int(match[1]), int(match[2]), int(match[3])
