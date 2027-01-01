from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request, Response, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.account.email import public_email_available
from app.auth import bank_mfa, service
from app.auth.cookies import (
    clear_refresh_cookie,
    public_token_pair,
    read_refresh_token,
    set_refresh_cookie,
)
from app.auth.models import SecurityEvent
from app.auth.passwords import encode_password, matches_password
from app.auth.schemas import (
    BankMfaRequest,
    GoogleIdentityRequest,
    LoginRequest,
    LogoutRequest,
    MfaActivateRequest,
    MfaActivateResponse,
    MfaChallengeResponse,
    MfaDisableRequest,
    MfaEnrollResponse,
    MfaRecoveryCodesResponse,
    MfaRecoveryProof,
    NativePairingRequest,
    NativePairingResponse,
    MfaResendRequest,
    MfaVerifyRequest,
    PasswordResetConfirmRequest,
    PasswordResetRequest,
    PasswordResetRequestResponse,
    RefreshRequest,
    RegisterRequest,
    TokenPair,
)
from app.auth.security_events import record_security_event
from app.core.config import get_settings
from app.core.database import get_db
from app.core.deps import get_current_user
from app.core.rate_limit import check_rate_limit
from app.core.security import assert_password_strength
from app.households.service import create_personal_household
from app.users.models import User
from app.users.schemas import UserResponse

router = APIRouter(prefix="/v1/auth", tags=["auth"])

DbDep = Annotated[AsyncSession, Depends(get_db)]
CurrentUser = Annotated[User, Depends(get_current_user)]

# Shared copy for expired MFA JWT / challenge handoff (web redirects to /login with this).
MFA_CHALLENGE_EXPIRED_DETAIL = (
    "Verification timed out. Sign in again to get a new code."
)


async def _issue_and_set_cookie(
    db: AsyncSession,
    response: Response,
    request: Request,
    user_id,
    *, mfa_verified_at: datetime | None = None,
) -> TokenPair:
    pair = await service.issue_token_pair(
        db, user_id, request.headers.get("user-agent"), mfa_verified_at=mfa_verified_at,
    )
    set_refresh_cookie(response, pair.refresh_token, request)
    return TokenPair(**public_token_pair(request, pair.access_token, pair.refresh_token))


def _signup_available() -> bool:
    settings = get_settings()
    if settings.public_beta and not settings.beta_signups_enabled:
        return False
    return (settings.env in {"development", "test"} and not settings.public_beta) or public_email_available()


def _require_signup_email() -> None:
    # New users rely on email until they can enroll a second factor.
    settings = get_settings()
    if settings.public_beta and not settings.beta_signups_enabled:
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "Woney is in private beta. Sign in with your existing account.",
        )
    if not _signup_available():
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "Sign-up is temporarily unavailable because verification email is offline. "
            "Please try again later.",
        )


@router.post("/register", response_model=UserResponse, status_code=status.HTTP_201_CREATED)
async def register(body: RegisterRequest, db: DbDep, request: Request) -> User:
    check_rate_limit(request, bucket="auth-register", limit=10, window_seconds=900)
    if get_settings().public_beta and not get_settings().beta_signups_enabled:
        # Do not disclose registered email addresses while sign-up is closed.
        _require_signup_email()
    assert_password_strength(body.password)
    existing = await db.execute(select(User).where(User.email == body.email.lower()))
    if existing.scalar_one_or_none() is not None:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            "An account with this email already exists. Sign in or reset your password.",
        )
    _require_signup_email()
    user = User(
        email=body.email.lower(),
        password_hash=await encode_password(body.password),
        display_name=body.display_name,
        mfa_enabled=True,
    )
    db.add(user)
    await db.flush()
    await create_personal_household(db, user)
    await db.commit()
    await db.refresh(user)
    return user


@router.post("/login", response_model=TokenPair | MfaChallengeResponse)
async def login(body: LoginRequest, db: DbDep, request: Request, response: Response):
    check_rate_limit(request, bucket="auth-login", limit=20, window_seconds=900)
    result = await db.execute(select(User).where(User.email == body.email.lower()))
    user = result.scalar_one_or_none()
    if user is None or not user.password_hash or not await matches_password(body.password, user.password_hash):
        await record_security_event(
            db,
            event_type="login_failed",
            user_id=user.id if user else None,
            request=request,
            meta={"email_domain": body.email.split("@")[-1].lower() if "@" in body.email else None},
            commit=True,
        )
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Invalid credentials")
    if user.mfa_enabled or get_settings().env == "production" or get_settings().public_beta:
        return await service.issue_login_mfa_challenge(db, user)
    pair = await _issue_and_set_cookie(db, response, request, user.id)
    await record_security_event(
        db,
        event_type="login_success",
        user_id=user.id,
        request=request,
        meta={"method": "password"},
        commit=True,
    )
    return pair


@router.post("/mfa/verify", response_model=TokenPair)
async def mfa_verify(
    body: MfaVerifyRequest, db: DbDep, request: Request, response: Response
) -> TokenPair:
    check_rate_limit(request, bucket="auth-mfa", limit=15, window_seconds=900)
    pending = await service.open_login_challenge(db, body.challenge_token)
    if pending is None:
        await record_security_event(
            db, event_type="mfa_verify_failed", request=request, meta={"reason": "bad_challenge"}, commit=True
        )
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, MFA_CHALLENGE_EXPIRED_DETAIL)
    user, challenge = pending
    prior_totp_step = user.last_totp_step
    if not await service.verify_login_mfa(db, user, challenge, body.code, link_google=body.link_google):
        await record_security_event(
            db, event_type="mfa_verify_failed", user_id=user.id, request=request,
            meta={"reason": "bad_code"}, commit=True,
        )
        if challenge.attempt_count >= service.EMAIL_OTP_MAX_ATTEMPTS:
            raise HTTPException(
                status.HTTP_401_UNAUTHORIZED, "Too many attempts. Request a new code."
            )
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Invalid code")
    # Keep the challenge and account locked through session issuance. Commit
    # consent, verification, the audit event and the new session together.
    await record_security_event(
        db, event_type="mfa_verify_success", user_id=user.id, request=request,
        meta={"linked_provider": "google"} if body.link_google else None,
    )
    # Only a successful TOTP check advances the one-use step. An email or
    # recovery code may complete sign-in but cannot authorize bank linking.
    verified_at = challenge.consumed_at if user.last_totp_step != prior_totp_step else None
    return await _issue_and_set_cookie(db, response, request, user.id, mfa_verified_at=verified_at)


@router.post("/mfa/bank", status_code=status.HTTP_204_NO_CONTENT)
async def verify_bank_mfa(
    body: BankMfaRequest, user: CurrentUser, db: DbDep, request: Request, response: Response,
) -> None:
    response.headers["Cache-Control"] = "private, no-store"
    if not get_settings().plaid_configured:
        raise HTTPException(403, "Bank linking is paused.")
    check_rate_limit(request, bucket=f"bank-mfa:{user.id}", limit=5, window_seconds=300, per_ip=False)
    await bank_mfa.verify(db, user, request, body.code)


@router.post("/mfa/resend", response_model=MfaChallengeResponse)
async def mfa_resend(body: MfaResendRequest, db: DbDep, request: Request) -> MfaChallengeResponse:
    check_rate_limit(request, bucket="auth-mfa-resend", limit=8, window_seconds=900)
    pending = await service.open_login_challenge(db, body.challenge_token)
    if pending is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, MFA_CHALLENGE_EXPIRED_DETAIL)
    if service.authenticator_enabled(pending[0]):
        raise HTTPException(409, "Use your authenticator app or a recovery code.")
    return await service.issue_login_mfa_challenge(
        db, pending[0], google_link=pending[1].pending_google_link
    )


@router.post("/refresh", response_model=TokenPair)
async def refresh(
    request: Request,
    response: Response,
    db: DbDep,
    body: RefreshRequest = RefreshRequest(),
) -> TokenPair:
    check_rate_limit(request, bucket="auth-refresh", limit=60, window_seconds=900)
    token = read_refresh_token(request, body.refresh_token)
    if not token:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Invalid refresh token")
    pair = await service.rotate_refresh_token(db, token, request.headers.get("user-agent"))
    if pair is None:
        clear_refresh_cookie(response, request)
        await record_security_event(
            db, event_type="refresh_failed", request=request, meta={"reason": "invalid"}, commit=True
        )
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Invalid refresh token")
    set_refresh_cookie(response, pair.refresh_token, request)
    return TokenPair(**public_token_pair(request, pair.access_token, pair.refresh_token))


@router.post("/logout", status_code=status.HTTP_204_NO_CONTENT)
async def logout(
    request: Request,
    response: Response,
    db: DbDep,
    body: LogoutRequest = LogoutRequest(),
) -> None:
    token = read_refresh_token(request, body.refresh_token)
    if not token:
        clear_refresh_cookie(response, request)
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Invalid refresh token")
    user_id = await service.active_session_user_id(db, token)
    if not await service.revoke_session(db, token):
        clear_refresh_cookie(response, request)
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Invalid refresh token")
    clear_refresh_cookie(response, request)
    await record_security_event(
        db, event_type="logout", user_id=user_id, request=request, commit=True
    )


@router.post("/logout-all", status_code=status.HTTP_204_NO_CONTENT)
async def logout_all(user: CurrentUser, db: DbDep, request: Request, response: Response) -> None:
    await service.revoke_all_sessions(db, user.id)
    clear_refresh_cookie(response, request)
    await record_security_event(
        db, event_type="logout_all", user_id=user.id, request=request, commit=True
    )


@router.post("/mfa/enroll", response_model=MfaEnrollResponse)
async def mfa_enroll(user: CurrentUser, db: DbDep, request: Request, response: Response) -> MfaEnrollResponse:
    """Start authenticator enrollment (QR). Allowed while email MFA is already on."""
    response.headers["Cache-Control"] = "no-store"
    check_rate_limit(request, bucket="auth-mfa-enroll", limit=6, window_seconds=900)
    await db.refresh(user, with_for_update=True)
    if service.authenticator_enabled(user):
        raise HTTPException(status.HTTP_409_CONFLICT, "Authenticator already enabled")
    secret, encrypted, uri = service.build_mfa_enrollment(user)
    user.mfa_secret = encrypted
    # Clear prior recovery hashes until activate completes.
    user.mfa_recovery_hashes = None
    await db.commit()
    return MfaEnrollResponse(secret=secret, otpauth_uri=uri)


@router.post("/mfa/activate", response_model=MfaActivateResponse)
async def mfa_activate(
    body: MfaActivateRequest, user: CurrentUser, db: DbDep, request: Request, response: Response
) -> MfaActivateResponse:
    response.headers["Cache-Control"] = "no-store"
    check_rate_limit(request, bucket="auth-mfa-activate", limit=10, window_seconds=900)
    await db.refresh(user, with_for_update=True)
    if service.authenticator_enabled(user):
        raise HTTPException(status.HTTP_409_CONFLICT, "Authenticator already enabled")
    if not user.mfa_secret:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Start enrollment first")
    if not service.verify_totp(user, body.code):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Invalid code")
    codes, hashes = service.generate_recovery_codes()
    user.mfa_enabled = True
    user.mfa_recovery_hashes = hashes
    await service.invalidate_challenges(db, user)
    await db.commit()
    return MfaActivateResponse(recovery_codes=codes)


@router.post("/mfa/recovery-codes", response_model=MfaRecoveryCodesResponse)
async def regenerate_recovery_codes(
    body: MfaRecoveryProof, user: CurrentUser, db: DbDep, request: Request, response: Response
) -> MfaRecoveryCodesResponse:
    response.headers["Cache-Control"] = "no-store"
    check_rate_limit(request, bucket="auth-recovery", limit=6, window_seconds=900)
    await db.refresh(user, with_for_update=True)
    if not service.authenticator_enabled(user):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Authenticator is not enabled")
    if not service.verify_mfa_code(user, body.code):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Use a fresh authenticator or recovery code.")
    codes, hashes = service.generate_recovery_codes()
    user.mfa_recovery_hashes = hashes
    await db.commit()
    return MfaRecoveryCodesResponse(recovery_codes=codes)


@router.post("/mfa/disable", status_code=status.HTTP_204_NO_CONTENT)
async def mfa_disable(body: MfaDisableRequest, user: CurrentUser, db: DbDep, request: Request) -> None:
    """Optional only for local testing of the bank-link MFA requirement."""
    if get_settings().env not in {"development", "test"} or get_settings().public_beta:
        raise HTTPException(403, "Two-step verification is required.")
    if not user.mfa_enabled:
        return
    if user.password_hash:
        if not body.password or not await matches_password(body.password, user.password_hash):
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Password required to disable MFA")
    user.mfa_enabled = False
    await service.invalidate_challenges(db, user)
    await db.commit()
    await record_security_event(
        db, event_type="mfa_disabled", user_id=user.id, request=request, commit=True
    )


@router.post("/mfa/enable", status_code=status.HTTP_204_NO_CONTENT)
async def mfa_enable(user: CurrentUser, db: DbDep, request: Request) -> None:
    """Turn on email MFA for sign-in (default for new accounts)."""
    if user.mfa_enabled:
        return
    user.mfa_enabled = True
    await db.commit()
    await record_security_event(
        db, event_type="mfa_enabled", user_id=user.id, request=request, commit=True
    )


@router.post("/password-reset/request", response_model=PasswordResetRequestResponse)
async def password_reset_request(
    body: PasswordResetRequest, db: DbDep, request: Request, background: BackgroundTasks
) -> PasswordResetRequestResponse:
    check_rate_limit(request, bucket="auth-reset-request", limit=8, window_seconds=900)
    from app.auth.password_reset import request_password_reset

    return await request_password_reset(db, body.email, request, background)


@router.post("/password-reset/confirm", status_code=status.HTTP_204_NO_CONTENT)
async def password_reset_confirm(
    body: PasswordResetConfirmRequest, db: DbDep, request: Request
) -> None:
    check_rate_limit(request, bucket="auth-reset-confirm", limit=15, window_seconds=900)
    from app.auth.password_reset import confirm_password_reset

    await confirm_password_reset(db, body)


@router.get("/oauth/providers")
async def oauth_providers(request: Request, response: Response):
    response.headers["Cache-Control"] = "no-store"
    from app.auth.oauth import configured_providers, resolve_oauth_redirect_uri

    settings = get_settings()
    redirect_uri = resolve_oauth_redirect_uri(settings, request)
    popup_id = settings.google_identity_client_id if not settings.google_oauth_configured else None
    return {
        "email_signup_available": _signup_available(),
        "providers": [
            {
                "id": p.id,
                "name": p.name,
                "enabled": p.enabled or (p.id == "google" and bool(popup_id)),
                **({"client_id": popup_id} if p.id == "google" and popup_id else {}),
                "auth_url": p.auth_url,
            }
            for p in configured_providers(settings, redirect_uri)
        ]
    }


async def _oauth_upsert_and_issue(
    *,
    db: AsyncSession,
    request: Request,
    response: Response,
    provider: str,
    email: str,
    subject: str,
    display_name: str,
    intent: str = "login",
    google_email_verified: bool = False,
    mobile: bool = False,
):
    # A provider subject persists across email changes. Keep the original
    # verified delivery address for an existing account.
    result = await db.execute(
        select(User).where(User.oauth_provider == provider, User.oauth_subject == subject).with_for_update()
    )
    user = result.scalar_one_or_none()
    linked = user is not None
    if user is None:
        if not email:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "Share an email to finish sign-up.")
        user = await db.scalar(select(User).where(User.email == email))
    if user is not None:
        if intent == "signup":
            raise HTTPException(
                status.HTTP_409_CONFLICT,
                "An account with this email already exists. Sign in instead.",
            )
        if not linked:
            # A previously verified password-only account may use Google
            # as the first step. Offer linking only with explicit consent
            # and fresh Woney verification. Never switch an existing provider.
            if (
                provider == "google" and google_email_verified and user.email == email
                and user.password_hash and not user.oauth_provider and not user.oauth_subject
                and await db.scalar(select(SecurityEvent.id).where(
                    SecurityEvent.user_id == user.id,
                    SecurityEvent.event_type == "mfa_verify_success",
                ).limit(1))
            ):
                return await service.issue_login_mfa_challenge(
                    db, user, oauth=True, google_link=service.google_link_proof(user, subject),
                )
            raise HTTPException(
                status.HTTP_409_CONFLICT,
                "Use the original sign-in method for this account.",
            )
        # First sign-in creates the account before its email challenge completes.
        # A matching subject alone cannot prove that the challenge was completed.
        # Neither a matching address nor a previous password sign-in links a subject.
        trusted = (google_email_verified and provider == "google") or provider == "apple"
        if trusted and user.mfa_enabled and not service.authenticator_enabled(user):
            verified_before = await db.scalar(select(SecurityEvent.id).where(
                SecurityEvent.user_id == user.id,
                SecurityEvent.event_type == "mfa_verify_success",
            ).limit(1))
            if verified_before:
                if mobile:
                    return await service.issue_provider_handoff(db, user)
                await service.invalidate_challenges(db, user)
                await record_security_event(
                    db, event_type="oauth_login", user_id=user.id, request=request,
                    meta={"provider": provider},
                )
                return await _issue_and_set_cookie(db, response, request, user.id)
    else:
        _require_signup_email()
        user = User(
            email=email,
            password_hash=None,
            display_name=display_name[:120],
            oauth_provider=provider,
            oauth_subject=subject,
            mfa_enabled=True,
        )
        db.add(user)
        await db.flush()
        await create_personal_household(db, user)
    if (user.mfa_enabled or service.authenticator_enabled(user) or get_settings().public_beta
            or provider in {"google", "apple"} or mobile):
        return await service.issue_login_mfa_challenge(db, user, oauth=True)
    pair = await _issue_and_set_cookie(db, response, request, user.id)
    await record_security_event(
        db,
        event_type="oauth_login",
        user_id=user.id,
        request=request,
        meta={"provider": provider},
        commit=True,
    )
    return pair


@router.post("/oauth/google/nonce")
async def google_nonce(request: Request, response: Response, db: DbDep):
    from app.auth.google_identity import issue_nonce

    response.headers["Cache-Control"] = "no-store"
    check_rate_limit(request, bucket="auth-google-nonce", limit=30, window_seconds=900)
    return {
        "nonce": await issue_nonce(request, db),
        "client_id": get_settings().google_identity_client_id,
        "email_signup_available": _signup_available(),
    }


@router.post("/oauth/google/id-token", response_model=TokenPair | MfaChallengeResponse)
async def google_id_token(
    body: GoogleIdentityRequest, request: Request, response: Response, db: DbDep
):
    from app.auth.google_identity import verify_credential

    response.headers["Cache-Control"] = "no-store"
    check_rate_limit(request, bucket="auth-google-popup", limit=20, window_seconds=900)
    claims = await verify_credential(request, db, body.credential)
    email = claims["email"].lower()
    return await _oauth_upsert_and_issue(
        db=db, request=request, response=response, provider="google",
        subject=claims["sub"], email=email, display_name=claims.get("name") or email.split("@")[0],
        intent=body.intent, google_email_verified=True, mobile=body.mobile,
    )


@router.post("/oauth/handoff", response_model=NativePairingResponse)
async def oauth_handoff(
    body: MfaResendRequest, db: DbDep, request: Request, response: Response
) -> NativePairingResponse:
    response.headers["Cache-Control"] = "no-store"
    check_rate_limit(request, bucket="auth-handoff", limit=10, window_seconds=900)
    return await service.pair_native_sign_in(db, body.challenge_token)


@router.post("/oauth/claim", response_model=TokenPair | MfaChallengeResponse)
async def oauth_claim(
    body: NativePairingRequest, db: DbDep, request: Request, response: Response
) -> TokenPair | MfaChallengeResponse:
    response.headers["Cache-Control"] = "no-store"
    check_rate_limit(request, bucket="auth-claim", limit=10, window_seconds=900)
    return await service.claim_native_sign_in(
        db, body.pairing_code, request.headers.get("user-agent"), accepts_session=body.accepts_session
    )


@router.post("/oauth/{provider}/callback", response_model=TokenPair | MfaChallengeResponse)
async def oauth_provider_callback(
    provider: str,
    body: dict,
    db: DbDep,
    request: Request,
    response: Response,
):
    """Exchange an authorization code for a Woney session (google | apple | microsoft)."""
    response.headers["Cache-Control"] = "no-store"
    check_rate_limit(request, bucket="auth-oauth", limit=30, window_seconds=900)
    from app.auth.oauth import exchange_apple_code, exchange_google_code, exchange_microsoft_code

    provider = provider.strip().lower()
    exchangers = {
        "google": exchange_google_code,
        "apple": exchange_apple_code,
        "microsoft": exchange_microsoft_code,
    }
    if provider not in exchangers:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"Unknown OAuth provider: {provider}")

    code = body.get("code")
    if not code or not isinstance(code, str):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Missing code")
    settings = get_settings()
    from app.auth.oauth import (
        is_allowed_oauth_redirect,
        redirect_uri_from_state,
        resolve_oauth_redirect_uri,
    )

    # Prefer redirect_uri embedded in OAuth state (exact match with authorize request).
    state = body.get("state") if isinstance(body.get("state"), str) else None
    redirect_uri = redirect_uri_from_state(state)
    if state and (
        not state.startswith(provider + ":") or not redirect_uri
        or (body.get("redirect_uri") and body.get("redirect_uri") != redirect_uri)
    ):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Start sign-in again.")
    if not redirect_uri:
        redirect_uri = body.get("redirect_uri") or resolve_oauth_redirect_uri(settings, request)
    if not isinstance(redirect_uri, str) or not is_allowed_oauth_redirect(settings, redirect_uri):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Invalid redirect_uri")
    try:
        profile = await exchangers[provider](settings, code, redirect_uri)
    except Exception as exc:
        raise HTTPException(
            status.HTTP_502_BAD_GATEWAY,
            f"Could not verify your {provider.title()} sign-in. Start again.",
        ) from exc

    email = (profile.get("email") or "").lower()
    subject = profile.get("sub")
    if not subject or not isinstance(subject, str) or len(subject) > 255 or len(email) > 320:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"{provider.title()} profile incomplete")

    raw_intent = body.get("intent")
    intent = raw_intent.strip().lower() if isinstance(raw_intent, str) else "login"
    if intent not in ("login", "signup"):
        intent = "login"

    return await _oauth_upsert_and_issue(
        db=db,
        request=request,
        response=response,
        provider=provider,
        email=email,
        subject=str(subject),
        display_name=profile.get("name") or email.split("@")[0],
        intent=intent,
        google_email_verified=provider == "google" and profile.get("email_verified") is True,
        mobile=body.get("mobile") is True,
    )
