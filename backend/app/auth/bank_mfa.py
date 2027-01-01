"""Recent authenticator proof for the current Woney session only."""

from datetime import UTC, datetime, timedelta

from fastapi import HTTPException, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth import service
from app.auth.models import AuthSession
from app.users.models import User

PROOF_LIFETIME = timedelta(minutes=45)


async def _session(
    db: AsyncSession, user: User, request: Request, *, lock: bool = False,
) -> AuthSession:
    # Only the verified access JWT can identify a session. A legacy access
    # token must first be refreshed, even if another device passed a check.
    stmt = select(AuthSession).where(
        AuthSession.id == getattr(request.state, "auth_session_id", None),
        AuthSession.user_id == user.id,
        AuthSession.revoked_at.is_(None),
        AuthSession.expires_at > datetime.now(UTC),
    )
    session = await db.scalar(stmt.with_for_update() if lock else stmt)
    if session is None:
        raise HTTPException(401, "Invalid or expired session")
    if not user.mfa_enabled or not service.authenticator_enabled(user):
        raise HTTPException(403, "bank_totp_required")
    return session


async def verify(db: AsyncSession, user: User, request: Request, code: str) -> None:
    # Serialize the one-use TOTP step with sign-in checks and lock the session
    # against simultaneous refresh or logout until both changes are committed.
    await db.refresh(user, with_for_update=True)
    session = await _session(db, user, request, lock=True)
    if not service.verify_totp(user, code):
        raise HTTPException(400, "bank_code_invalid")
    session.mfa_verified_at = datetime.now(UTC)
    await db.commit()


async def require_recent(
    db: AsyncSession, user: User, request: Request, *, reserve: timedelta = timedelta(0),
) -> None:
    verified = (await _session(db, user, request)).mfa_verified_at
    if verified is not None:
        if verified.tzinfo is None:  # SQLite stores UTC timestamps without a zone.
            verified = verified.replace(tzinfo=UTC)
        age = datetime.now(UTC) - verified
        if timedelta(0) <= age < PROOF_LIFETIME - reserve:
            return
    raise HTTPException(403, "bank_mfa_required")
