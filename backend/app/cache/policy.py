import random
from datetime import timedelta

JITTER = 0.1
EARLY_REFRESH_WINDOW = 0.1


def ttl_seconds(ttl: timedelta) -> float:
    seconds = ttl.total_seconds()
    if seconds <= 0:
        raise ValueError("ttl must be positive")
    return seconds


def jittered(seconds: float, rng: random.Random) -> float:
    return seconds * rng.uniform(1 - JITTER, 1 + JITTER)


def refresh_due(remaining: float, seconds: float, rng: random.Random) -> bool:
    window = seconds * EARLY_REFRESH_WINDOW
    return remaining < window and rng.random() < 1 - remaining / window
