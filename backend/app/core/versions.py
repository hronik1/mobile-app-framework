import re

# MAJOR.MINOR.PATCH, then an optional pre-release or build suffix. The length
# limit keeps a huge header from reaching int().
_APP_VERSION = re.compile(
    r"([0-9]{1,9})\.([0-9]{1,9})\.([0-9]{1,9})([-+][0-9A-Za-z.+-]*)?"
)


def parse_version(value: str) -> tuple[int, int, int] | None:
    """The (major, minor, patch) of an app version, or None if it is not one.

    A suffix is ignored, so the build `1.2.0-beta.1` counts as `1.2.0`.
    """
    match = _APP_VERSION.fullmatch(value)
    if match is None:
        return None
    return int(match[1]), int(match[2]), int(match[3])
