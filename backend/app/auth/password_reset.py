"""Forgot-password request + confirm (hashed single-use tokens)."""

from __future__ import annotations

import logging
import secrets
import uuid
from datetime import UTC, datetime, timedelta

from fastapi import BackgroundTasks, HTTPException, Request, status
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.account.email import email_configured, send_password_reset_link
from app.auth.models import MfaLoginChallenge, PasswordHistory, PasswordResetToken
from app.auth.oauth import origin_from_request
from app.auth.passwords import encode_password, matches_password
from app.auth.schemas import PasswordResetConfirmRequest, PasswordResetRequestResponse
from app.auth.security_events import record_security_event
from app.auth.service import revoke_all_sessions
from app.core.config import get_settings
from app.core.security import assert_password_strength, hash_refresh_token
from app.users.models import User

logger = logging.getLogger(__name__)

RESET_TTL = timedelta(hours=1)
REQUEST_WINDOW = timedelta(minutes=15)
REQUEST_MAX_PER_EMAIL = 5
GENERIC_MESSAGE = (
    "If this address has a Woney password, we’ll send a reset link shortly."
)


def _utcnow() -> datetime:
    return datetime.now(UTC)


def _public_base_url(request: Request | None) -> str:
    settings = get_settings()
    if request is not None:
        origin = origin_from_request(request)
        if origin and origin in settings.cors_origin_list():
            return origin
    return settings.resolved_public_app_url()


async def _recent_request_count(db: AsyncSession, user_id: uuid.UUID) -> int:
    since = _utcnow() - REQUEST_WINDOW
    result = await db.execute(
        select(func.count())
        .select_from(PasswordResetToken)
        .where(
            PasswordResetToken.user_id == user_id,
            PasswordResetToken.created_at >= since,
        )
    )
    return int(result.scalar_one())


async def request_password_reset(
    db: AsyncSession,
    email: str,
    request: Request,
    background: BackgroundTasks,
) -> PasswordResetRequestResponse:
    """Respond before account lookup and email work, including per-account limits."""
    settings = get_settings()
    if settings.env in {"development", "test"} and not settings.public_beta and not email_configured():
        return await _process_reset(db, email, request)

    factory = async_sessionmaker(db.bind, expire_on_commit=False)

    async def deliver() -> None:
        # Do not reuse the request-scoped session after sending the response.
        try:
            async with factory() as session:
                await _process_reset(session, email, request)
        except Exception:
            logger.error("Password reset processing failed")

    background.add_task(deliver)
    return PasswordResetRequestResponse(message=GENERIC_MESSAGE)


async def _process_reset(
    db: AsyncSession, email: str, request: Request
) -> PasswordResetRequestResponse:
    normalized = email.strip().lower()
    result = await db.execute(select(User).where(User.email == normalized).with_for_update())
    user = result.scalar_one_or_none()

    # Unknown email / OAuth-only accounts: still succeed silently.
    if user is None or not user.password_hash:
        await record_security_event(
            db,
            event_type="password_reset_request",
            request=request,
            meta={"outcome": "no_account"},
            commit=True,
        )
        return PasswordResetRequestResponse(message=GENERIC_MESSAGE, delivery="none")

    if await _recent_request_count(db, user.id) >= REQUEST_MAX_PER_EMAIL:
        return PasswordResetRequestResponse(message=GENERIC_MESSAGE)

    now = _utcnow()
    existing = await db.execute(
        select(PasswordResetToken).where(
            PasswordResetToken.user_id == user.id,
            PasswordResetToken.consumed_at.is_(None),
        )
    )
    for row in existing.scalars().all():
        row.consumed_at = now

    plain = secrets.token_urlsafe(32)
    db.add(
        PasswordResetToken(
            user_id=user.id,
            token_hash=hash_refresh_token(plain),
            expires_at=now + RESET_TTL,
        )
    )
    await record_security_event(
        db,
        event_type="password_reset_request",
        user_id=user.id,
        request=request,
        meta={"outcome": "token_created"},
        commit=True,
    )

    base = _public_base_url(request)
    # Fragments stay in the browser and out of the web host's request logs.
    reset_url = f"{base}/reset-password#token={plain}"
    settings = get_settings()

    if email_configured():
        sent = await send_password_reset_link(user.email, reset_url)
        if not sent:
            logger.warning("Password reset email failed to send")
        return PasswordResetRequestResponse(message=GENERIC_MESSAGE)

    if settings.env in {"development", "test"} and not settings.public_beta:
        return PasswordResetRequestResponse(
            message=GENERIC_MESSAGE,
            delivery="dev_log",
            dev_reset_url=reset_url,
        )

    logger.error("Password reset requested but email is not configured")
    return PasswordResetRequestResponse(message=GENERIC_MESSAGE, delivery="none")


async def confirm_password_reset(
    db: AsyncSession,
    body: PasswordResetConfirmRequest,
) -> None:
    assert_password_strength(body.password)
    token_hash = hash_refresh_token(body.token.strip())
    # Lock the user first, just as for a reset request. Check the token again
    # under that lock to serialize resends, concurrent resets and history writes.
    user = await db.scalar(
        select(User).where(User.id == select(PasswordResetToken.user_id).where(
            PasswordResetToken.token_hash == token_hash
        ).scalar_subquery()).with_for_update()
    )
    if user is None or not user.password_hash:
        raise HTTPException(400, "This reset link is invalid or has already been used.")
    row = await db.scalar(
        select(PasswordResetToken).where(
            PasswordResetToken.token_hash == token_hash, PasswordResetToken.user_id == user.id
        ).with_for_update()
    )
    if row is None or row.consumed_at is not None:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            "This reset link is invalid or has already been used.",
        )
    expires = row.expires_at
    if expires.tzinfo is None:
        expires = expires.replace(tzinfo=UTC)
    if expires < _utcnow():
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            "This reset link has expired. Request a new one from the sign-in page.",
        )

    history = await db.scalars(
        select(PasswordHistory.password_hash).where(PasswordHistory.user_id == user.id)
    )
    if await matches_password(body.password, user.password_hash, *history):
        raise HTTPException(status.HTTP_409_CONFLICT, "Choose a password you haven’t used before.")
    db.add(PasswordHistory(user_id=user.id, password_hash=user.password_hash))
    user.password_hash = await encode_password(body.password)
    row.consumed_at = _utcnow()
    await db.execute(
        update(MfaLoginChallenge)
        .where(MfaLoginChallenge.user_id == user.id, MfaLoginChallenge.consumed_at.is_(None))
        .values(consumed_at=row.consumed_at, pending_google_link=None, handoff_hash=None)
    )
    await db.flush()
    await revoke_all_sessions(db, user.id)
