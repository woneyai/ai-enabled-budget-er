import hmac
import json
import secrets
import uuid
from datetime import UTC, datetime, timedelta

import pyotp
from cryptography.fernet import InvalidToken
from fastapi import HTTPException, status
from sqlalchemy import func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.models import AuthSession, MfaLoginChallenge
from app.auth.schemas import MfaChallengeResponse, NativePairingResponse, TokenPair
from app.core.config import get_settings
from app.core.security import (
    create_access_token,
    create_mfa_challenge_token,
    decode_mfa_challenge,
    decrypt_secret,
    encrypt_secret,
    generate_refresh_token,
    hash_refresh_token,
)
from app.users.models import User

RECOVERY_CODE_COUNT = 10
EMAIL_OTP_MAX_ATTEMPTS = 5
EMAIL_CODES_PER_WINDOW = 6
HANDOFF_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"


def authenticator_enabled(user: User) -> bool:
    """True once TOTP has been activated (recovery codes issued)."""
    return bool(user.mfa_secret and user.mfa_recovery_hashes)


def mfa_challenge_ttl_seconds() -> int:
    """Login MFA window for JWT challenge + email OTP (aligned)."""
    settings = get_settings()
    return max(60, int(settings.mfa_challenge_minutes) * 60)


def _generate_email_otp() -> str:
    return f"{secrets.randbelow(1_000_000):06d}"


def _code_digest(user_id: uuid.UUID, code: str) -> str:
    # Bind short codes to the account and keep their verification key out of the database.
    return hmac.digest(
        get_settings().jwt_secret.encode(), f"woney:login:{user_id}:{code}".encode(), "sha256"
    ).hex()


def _challenge_response(
    user: User, challenge: MfaLoginChallenge, dev_code: str | None = None
) -> MfaChallengeResponse:
    expires_at = challenge.expires_at
    if expires_at.tzinfo is None:
        expires_at = expires_at.replace(tzinfo=UTC)
    if challenge.provider_handoff:
        primary = "pair"
        message = "Pair your phone to finish signing in."
    elif authenticator_enabled(user):
        primary = "totp"
        message = "Enter the code from your authenticator app or a recovery code."
    elif dev_code is not None:
        primary = "inline"
        message = "Use this development code to finish signing in."
    else:
        primary = "email"
        message = "We sent a 6-digit code to your email."
    return MfaChallengeResponse(
        challenge_token=create_mfa_challenge_token(
            user.id, challenge_id=challenge.id, expires_at=expires_at
        ),
        primary_method=primary,
        totp_available=primary == "totp",
        can_link_google=bool(challenge.pending_google_link),
        message=message,
        expires_in_seconds=max(1, int((expires_at - datetime.now(UTC)).total_seconds() + 0.999)),
        dev_code=dev_code,
    )


async def invalidate_challenges(db: AsyncSession, user: User) -> None:
    await db.execute(
        update(MfaLoginChallenge).where(
            MfaLoginChallenge.user_id == user.id,
            MfaLoginChallenge.consumed_at.is_(None),
        ).values(consumed_at=datetime.now(UTC), handoff_hash=None, pending_google_link=None)
    )


def google_link_proof(user: User, subject: str) -> str:
    """Only after verifying the Google identity and matching a verified Woney email."""
    expiry = int((datetime.now(UTC) + timedelta(minutes=10)).timestamp())
    return encrypt_secret(json.dumps([str(user.id), user.email, subject, expiry]))


def _google_subject(user: User, proof: str | None) -> str | None:
    if not proof or not user.password_hash or user.oauth_provider or user.oauth_subject:
        return None
    try:
        owner, email, subject, expiry = json.loads(decrypt_secret(proof))
    except (InvalidToken, ValueError, TypeError):
        return None
    if (
        owner != str(user.id) or email != user.email
        or not isinstance(subject, str) or not 1 <= len(subject) <= 255
        or not isinstance(expiry, int) or expiry <= datetime.now(UTC).timestamp()
    ):
        return None
    return subject


async def issue_login_mfa_challenge(
    db: AsyncSession, user: User, *, oauth: bool = False, google_link: str | None = None,
) -> MfaChallengeResponse:
    """Require email until authenticator activation. Never bypass TOTP with an email."""
    from app.account.email import email_configured, send_login_mfa_code

    # Serialize sign-ins for this user, including OAuth callbacks and resends.
    await db.refresh(user, with_for_update=True)
    settings = get_settings()
    now = datetime.now(UTC)
    use_totp = authenticator_enabled(user)
    if not use_totp and settings.env == "production":
        recent = await db.scalar(
            select(func.count()).select_from(MfaLoginChallenge).where(
                MfaLoginChallenge.user_id == user.id,
                MfaLoginChallenge.created_at >= now - timedelta(minutes=15),
            )
        )
        if recent and recent >= EMAIL_CODES_PER_WINDOW:
            raise HTTPException(429, "Too many codes requested. Try again in 15 minutes.")

    plain = _generate_email_otp() if not use_totp else None
    dev_code = None
    if plain:
        if email_configured():
            delivered = await send_login_mfa_code(user.email, plain)
        elif settings.env in {"development", "test"} and not settings.public_beta:
            dev_code = plain
            delivered = True
        else:
            delivered = False
        if not delivered:
            # No new challenge or OAuth account is committed on delivery failure.
            # A previously delivered code remains usable until it expires.
            raise HTTPException(
                status.HTTP_503_SERVICE_UNAVAILABLE,
                "We couldn't send a sign-in code. Try signing in again in a few minutes.",
            )

    await invalidate_challenges(db, user)
    user.mfa_enabled = True
    challenge = MfaLoginChallenge(
        user_id=user.id, handoff_eligible=oauth,
        pending_google_link=google_link if _google_subject(user, google_link) else None,
        code_hash=_code_digest(user.id, plain) if plain else "",
        expires_at=datetime.now(UTC) + timedelta(seconds=mfa_challenge_ttl_seconds()),
    )
    db.add(challenge)
    await db.commit()
    return _challenge_response(user, challenge, dev_code)


def _provider_binding(user: User) -> str:
    return hash_refresh_token(f"{user.id}:{user.oauth_provider}:{user.oauth_subject}")


async def issue_provider_handoff(db: AsyncSession, user: User) -> MfaChallengeResponse:
    """Only after a verified, previously linked sign-in. No browser session."""
    await invalidate_challenges(db, user)
    challenge = MfaLoginChallenge(
        user_id=user.id, handoff_eligible=True, provider_handoff=_provider_binding(user),
        code_hash="", expires_at=datetime.now(UTC) + timedelta(seconds=120),
    )
    db.add(challenge)
    await db.commit()
    return _challenge_response(user, challenge)


async def open_login_challenge(
    db: AsyncSession, token: str, *, for_pairing: bool = False
) -> tuple[User, MfaLoginChallenge] | None:
    """Lock the matching challenge until verification or resend completes."""
    ids = decode_mfa_challenge(token)
    if ids is None:
        return None
    user_id, challenge_id = ids
    result = await db.execute(
        select(User, MfaLoginChallenge)
        .join(MfaLoginChallenge, MfaLoginChallenge.user_id == User.id)
        .where(
            User.id == user_id,
            User.mfa_enabled.is_(True),
            MfaLoginChallenge.id == challenge_id,
            MfaLoginChallenge.handoff_hash.is_(None),
            MfaLoginChallenge.consumed_at.is_(None),
            MfaLoginChallenge.expires_at > datetime.now(UTC),
        )
        .with_for_update()
    )
    row = result.one_or_none()
    if row and row[1].provider_handoff and not for_pairing:
        return None
    return (row[0], row[1]) if row else None


async def verify_login_mfa(
    db: AsyncSession, user: User, challenge: MfaLoginChallenge, code: str, *, link_google: bool = False
) -> bool:
    """Stage verification. The caller commits with the session or failure event."""
    cleaned = code.strip()
    if challenge.attempt_count >= EMAIL_OTP_MAX_ATTEMPTS:
        return False
    challenge.attempt_count += 1
    if authenticator_enabled(user):
        verified = verify_mfa_code(user, cleaned)
    else:
        verified = (
            len(cleaned) == 6 and cleaned.isascii() and cleaned.isdigit()
            and secrets.compare_digest(challenge.code_hash, _code_digest(user.id, cleaned))
        )
    if verified:
        proof = challenge.pending_google_link
        challenge.consumed_at = datetime.now(UTC)
        challenge.pending_google_link = None
        if link_google:
            subject = _google_subject(user, proof)
            if subject:
                try:
                    # The user and challenge are locked. A unique provider/subject
                    # index also prevents two accounts from claiming one identity.
                    async with db.begin_nested():
                        user.oauth_provider = "google"
                        user.oauth_subject = subject
                        await db.flush()
                except IntegrityError:
                    subject = None
            if not subject:
                # Consume the successful verification even on a linking conflict.
                await db.commit()
                raise HTTPException(409, "Could not link Google. Start sign-in again.")
    return verified


async def pair_native_sign_in(db: AsyncSession, token: str) -> NativePairingResponse:
    pending = await open_login_challenge(db, token, for_pairing=True)
    if not pending or not pending[1].handoff_eligible or pending[1].attempt_count:
        raise HTTPException(401, "Start social sign-in again.")
    _, challenge = pending
    code = "".join(secrets.choice(HANDOFF_ALPHABET) for _ in range(12))
    # Replace the JWT's identifier. The original browser challenge can no
    # longer be redeemed or used to resend a code, even after mobile claims it.
    challenge.id = uuid.uuid4()
    challenge.handoff_eligible = False
    challenge.handoff_hash = hash_refresh_token(code)
    expiry = challenge.expires_at
    if expiry.tzinfo is None:
        expiry = expiry.replace(tzinfo=UTC)
    await db.commit()
    return NativePairingResponse(
        pairing_code=code, expires_in_seconds=max(1, int((expiry - datetime.now(UTC)).total_seconds()))
    )


async def claim_native_sign_in(
    db: AsyncSession, code: str, user_agent: str | None = None, *, accepts_session: bool = False
) -> MfaChallengeResponse | TokenPair:
    normalized = code.strip().replace("-", "").replace(" ", "").upper()
    pending = (await db.execute(
        select(User, MfaLoginChallenge)
        .join(MfaLoginChallenge, MfaLoginChallenge.user_id == User.id)
        .where(
            User.mfa_enabled.is_(True),
            MfaLoginChallenge.handoff_hash == hash_refresh_token(normalized),
            MfaLoginChallenge.consumed_at.is_(None),
            MfaLoginChallenge.expires_at > datetime.now(UTC),
        )
        .with_for_update()
    )).one_or_none()
    if not pending:
        raise HTTPException(401, "Pairing code invalid or expired. Start social sign-in again.")
    user, challenge = pending
    challenge.handoff_hash = None
    if challenge.provider_handoff:
        if authenticator_enabled(user) or challenge.provider_handoff != _provider_binding(user):
            raise HTTPException(401, "Start social sign-in again.")
        if not accepts_session:
            # Keep old mobile clients on their original two-step sign-in.
            return await issue_login_mfa_challenge(db, user)
        challenge.consumed_at = datetime.now(UTC)
        # The one-use pairing grant and the native session commit atomically.
        return await issue_token_pair(db, user.id, user_agent)
    await db.commit()
    return _challenge_response(user, challenge)


async def issue_token_pair(
    db: AsyncSession, user_id: uuid.UUID, user_agent: str | None = None,
    *, mfa_verified_at: datetime | None = None,
) -> TokenPair:
    settings = get_settings()
    refresh_token = generate_refresh_token()
    session = AuthSession(
        user_id=user_id,
        refresh_token_hash=hash_refresh_token(refresh_token),
        user_agent=user_agent[:255] if user_agent else None,
        mfa_verified_at=mfa_verified_at,
        expires_at=datetime.now(UTC) + timedelta(days=settings.refresh_token_days),
    )
    db.add(session)
    await db.commit()
    return TokenPair(
        access_token=create_access_token(user_id, session_id=session.id), refresh_token=refresh_token
    )


async def _find_active_session(db: AsyncSession, refresh_token: str) -> AuthSession | None:
    result = await db.execute(
        select(AuthSession).where(
            AuthSession.refresh_token_hash == hash_refresh_token(refresh_token)
        ).with_for_update()
    )
    session = result.scalar_one_or_none()
    if session is None or session.revoked_at is not None:
        return None
    expires_at = session.expires_at
    if expires_at.tzinfo is None:
        expires_at = expires_at.replace(tzinfo=UTC)
    if expires_at < datetime.now(UTC):
        return None
    return session


async def rotate_refresh_token(
    db: AsyncSession, refresh_token: str, user_agent: str | None = None
) -> TokenPair | None:
    session = await _find_active_session(db, refresh_token)
    if session is None:
        return None
    session.revoked_at = datetime.now(UTC)
    await db.flush()
    return await issue_token_pair(
        db, session.user_id, user_agent, mfa_verified_at=session.mfa_verified_at
    )


async def active_session_user_id(
    db: AsyncSession, refresh_token: str
) -> uuid.UUID | None:
    session = await _find_active_session(db, refresh_token)
    return session.user_id if session else None


async def revoke_session(db: AsyncSession, refresh_token: str) -> bool:
    session = await _find_active_session(db, refresh_token)
    if session is None:
        return False
    session.revoked_at = datetime.now(UTC)
    await db.commit()
    return True


async def revoke_all_sessions(db: AsyncSession, user_id: uuid.UUID) -> int:
    result = await db.execute(
        update(AuthSession)
        .where(AuthSession.user_id == user_id, AuthSession.revoked_at.is_(None))
        .values(revoked_at=datetime.now(UTC))
    )
    await db.commit()
    return result.rowcount or 0


def build_mfa_enrollment(user: User) -> tuple[str, str, str]:
    """Returns (plain_secret, encrypted_secret, otpauth_uri)."""
    secret = pyotp.random_base32()
    uri = pyotp.totp.TOTP(secret).provisioning_uri(name=user.email, issuer_name="Woney")
    return secret, encrypt_secret(secret), uri


def verify_totp(user: User, code: str) -> bool:
    if not user.mfa_secret or not code.isascii() or not code.isdigit() or len(code) != 6:
        return False
    totp = pyotp.TOTP(decrypt_secret(user.mfa_secret))
    now = datetime.now(UTC)
    for offset in (0, -1, 1):
        at = now + timedelta(seconds=offset * totp.interval)
        step = totp.timecode(at)
        if user.last_totp_step is not None and step <= user.last_totp_step:
            continue
        if totp.verify(code, for_time=at):
            user.last_totp_step = step
            return True
    return False


def _normalize_recovery_code(code: str) -> str:
    return code.strip().upper().replace("-", "").replace(" ", "")


def generate_recovery_codes() -> tuple[list[str], str]:
    """Returns (plain codes shown once, JSON list of sha256 hashes)."""
    codes = [
        f"{secrets.token_hex(4).upper()}-{secrets.token_hex(4).upper()}"
        for _ in range(RECOVERY_CODE_COUNT)
    ]
    hashes = [hash_refresh_token(_normalize_recovery_code(c)) for c in codes]
    return codes, json.dumps(hashes)


def consume_recovery_code(user: User, code: str) -> bool:
    """Validate a one-time recovery code and remove its hash. Mutates user."""
    if not user.mfa_recovery_hashes:
        return False
    try:
        hashes: list[str] = json.loads(user.mfa_recovery_hashes)
    except json.JSONDecodeError:
        return False
    digest = hash_refresh_token(_normalize_recovery_code(code))
    if digest not in hashes:
        return False
    hashes.remove(digest)
    user.mfa_recovery_hashes = json.dumps(hashes)
    return True


def verify_mfa_code(user: User, code: str) -> bool:
    """Accept TOTP or a one-time recovery code (recovery mutates user)."""
    cleaned = code.strip()
    if len(cleaned) <= 8 and cleaned.isdigit():
        return verify_totp(user, cleaned)
    return consume_recovery_code(user, cleaned)
