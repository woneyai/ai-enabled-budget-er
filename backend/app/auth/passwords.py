"""Bound Argon2 memory use and keep CPU-heavy verification off the API loop."""

from collections.abc import Sequence

from anyio import CapacityLimiter, to_thread

from app.core.security import hash_password, verify_password

# Each default Argon2 hash needs 64 MiB. Share the limit across registration,
# login and resets rather than starting a thread for every prior password.
_password_workers = CapacityLimiter(2)


async def encode_password(password: str) -> str:
    return await to_thread.run_sync(hash_password, password, limiter=_password_workers)


async def matches_password(password: str, *hashes: str) -> bool:
    def check(stored: Sequence[str]) -> bool:
        return any(verify_password(password, encoded) for encoded in stored)

    return await to_thread.run_sync(check, hashes, limiter=_password_workers)
