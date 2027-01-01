"""Limit Link continuations to the same verified person, household and operation."""

import uuid
from datetime import UTC, datetime, timedelta

from fastapi import HTTPException
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.connections import ownership
from app.connections.models import PlaidAttempt
from app.core.config import get_settings
from app.core.security import decrypt_secret, encrypt_secret

LIFETIME = timedelta(minutes=25)


async def guard_household(db: AsyncSession, household_id: uuid.UUID, user_id: uuid.UUID):
    mode = get_settings().plaid_mode
    if mode == "live":
        await ownership.require_personal_household(db, household_id, user_id)
    elif mode == "test":
        await ownership.require_sample_household(db, household_id)
    else:
        raise HTTPException(503, "plaid_setup")


async def remember(
    db: AsyncSession, user_id: uuid.UUID, household_id: uuid.UUID,
    connection_id: uuid.UUID | None, token: str, *, started_at: datetime,
) -> uuid.UUID | None:
    settings = get_settings()
    if not settings.plaid_return_uri():
        return None
    await db.execute(delete(PlaidAttempt).where(PlaidAttempt.expires_at <= datetime.now(UTC)))
    attempt = PlaidAttempt(
        id=uuid.uuid4(), household_id=household_id, connection_id=connection_id,
        user_id=user_id, token_encrypted=encrypt_secret(token), environment=settings.plaid_env,
        # Include the provider request time in the interval reserved by the MFA gate.
        expires_at=started_at + LIFETIME,
    )
    db.add(attempt)
    return attempt.id


async def recover(
    db: AsyncSession, user_id: uuid.UUID, household_id: uuid.UUID,
    connection_id: uuid.UUID | None, attempt_id: uuid.UUID | None, *, consume: bool,
) -> str | None:
    settings = get_settings()
    if attempt_id is None and consume and settings.plaid_mode == "test":
        # Older synthetic clients have no redirect to resume.
        return None
    attempt = await db.scalar(select(PlaidAttempt).where(
        PlaidAttempt.id == attempt_id,
        PlaidAttempt.user_id == user_id,
        PlaidAttempt.household_id == household_id,
        PlaidAttempt.connection_id == connection_id,
        PlaidAttempt.environment == settings.plaid_env,
        PlaidAttempt.expires_at > datetime.now(UTC),
    ).with_for_update())
    if not attempt or not settings.plaid_return_uri():
        raise HTTPException(409, "plaid_expired")
    if consume:
        await db.delete(attempt)
        await db.flush()
        return None
    return decrypt_secret(attempt.token_encrypted)
