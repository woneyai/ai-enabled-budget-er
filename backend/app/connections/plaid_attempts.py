"""Limit Link continuations to the same verified person, household and operation."""

import uuid
from datetime import UTC, datetime, timedelta

from fastapi import HTTPException
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.models import SecurityEvent
from app.connections import ownership
from app.connections.models import PlaidAttempt
from app.core.config import get_settings
from app.core.security import decrypt_secret, encrypt_secret
from app.users.models import User

LIFETIME = timedelta(minutes=25)
_LIVE_SLOT = "plaid_live_slot"


async def guard_household(db: AsyncSession, household_id: uuid.UUID, user_id: uuid.UUID):
    mode = get_settings().plaid_mode
    if mode == "live":
        if str(user_id) != get_settings().plaid_live_user_id:
            raise HTTPException(403, "plaid_incompatible")
        await ownership.require_personal_household(db, household_id, user_id)
    elif mode == "test":
        await ownership.require_sample_household(db, household_id)
    else:
        raise HTTPException(503, "plaid_setup")


async def check_capacity(db: AsyncSession, user_id: uuid.UUID) -> None:
    """Serialize new Link launches across the pilot owner's households.

    The user lock stays held through token creation and the audit commit. A slot
    is charged locally only for an issued session. No monthly reset or automatic
    refunds on cancellation, expiry or unlinking. This cannot cap Plaid invoices.
    """
    settings = get_settings()
    if settings.plaid_mode != "live":
        return
    if str(user_id) != settings.plaid_live_user_id or not await db.scalar(
        select(User.id).where(User.id == user_id).with_for_update()
    ):
        raise HTTPException(403, "plaid_incompatible")
    used = await db.scalar(select(func.count()).select_from(SecurityEvent).where(
        SecurityEvent.event_type == _LIVE_SLOT,
    ))
    if used >= settings.plaid_live_item_limit:
        raise HTTPException(409, "plaid_limit")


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
    if settings.plaid_mode == "live" and connection_id is None:
        # Persist the grant with the continuation, before Link can be opened.
        db.add(SecurityEvent(id=attempt.id, user_id=user_id, event_type=_LIVE_SLOT))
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
    if settings.plaid_mode == "live" and connection_id is None:
        slot = await db.scalar(select(SecurityEvent.id).where(
            SecurityEvent.id == attempt.id, SecurityEvent.event_type == _LIVE_SLOT,
            SecurityEvent.user_id == user_id,
        ))
        if not slot:
            raise HTTPException(409, "plaid_expired")
    if consume:
        await db.delete(attempt)
        await db.flush()
        return None
    return decrypt_secret(attempt.token_encrypted)
