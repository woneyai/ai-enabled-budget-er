"""Bind new private logins to the signed result of a single Connect session.

Flinks Connect returns a browser-controlled loginId. Use it only if it and
the selected accounts match the signed GetAccountsDetail webhook for this
user, household, private instance and unexpired random tag. Toolbox is a
shared dummy institution, has no private webhook, and never uses DeleteCard.
"""

import base64
import hashlib
import hmac
import json
import logging
import uuid
from datetime import timedelta

from cryptography.fernet import InvalidToken
from fastapi import HTTPException, Request
from sqlalchemy import delete, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.connections.flinks import FlinksLogin, FlinksProvider
from app.connections.flinks_model import FlinksPortal
from app.connections.models import Account, BankConnection
from app.connections.provider import ProviderError
from app.connections.schemas import FlinksPortalResponse
from app.core.config import get_settings
from app.core.security import decrypt_secret, encrypt_secret
from app.users.models import utcnow

logger = logging.getLogger(__name__)
_MAX_BYTES = 8 * 1024 * 1024


def _key(*parts: str) -> str:
    return hashlib.sha256(json.dumps(parts).encode()).hexdigest()


def _proof(login: FlinksLogin) -> str:
    return _key(login.instance, login.login_id, *login.accounts)


def _credential(connection: BankConnection) -> str:
    try:
        return decrypt_secret(connection.login_id_encrypted)
    except InvalidToken:
        raise ProviderError("This bank connection needs its original encryption key.") from None


async def issue_portal(
    db: AsyncSession, user_id: uuid.UUID, household_id: uuid.UUID, connection: BankConnection | None = None,
) -> FlinksPortalResponse:
    provider = FlinksProvider()
    settings = get_settings()
    if connection:
        await db.refresh(connection, with_for_update=True)
        if connection.status == "disconnected":
            raise ProviderError("This bank is disconnected.")
        try:
            login = provider.decode(_credential(connection))
        except ProviderError:
            raise HTTPException(409, "This connection needs its original Flinks setup.") from None
        await require_link(db, household_id, login)
        result = await provider.portal(login)
        if isinstance(result, FlinksLogin):
            # Keep the fresh RequestId server-side for the immediate sync call.
            connection.login_id_encrypted = encrypt_secret(result.encode())
            await db.commit()
            return FlinksPortalResponse(portal_url=None)
        return FlinksPortalResponse(portal_url=result)
    if settings.flinks_mode == "test":
        return FlinksPortalResponse(portal_url=await provider.portal())
    if settings.flinks_mode != "live" or not settings.flinks_webhook_secret:
        raise ProviderError("Flinks is unavailable.")
    now = utcnow()
    await db.execute(delete(FlinksPortal).where(
        FlinksPortal.login_key.is_(None), FlinksPortal.expires_at <= now,
    ))
    portal = FlinksPortal(
        id=uuid.uuid4(), user_id=user_id, household_id=household_id,
        instance_key=_key(provider.instance), expires_at=now + timedelta(minutes=30),
    )
    url = await provider.portal(tag=str(portal.id))
    db.add(portal)
    await db.commit()
    return FlinksPortalResponse(portal_url=url, portal_id=portal.id)


async def verify_webhook(db: AsyncSession, request: Request) -> None:
    """Authenticate the exact body before decoding. Only handle successful, tagged account details."""
    settings = get_settings()
    secret = settings.flinks_webhook_secret
    if settings.flinks_mode != "live" or not secret:
        raise HTTPException(404, "Flinks webhooks are unavailable.")
    signatures = request.headers.getlist("flinks-authenticity-key")
    if len(signatures) != 1 or len(signatures[0]) != 44:
        raise HTTPException(403, "Invalid Flinks signature.")
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw) + len(chunk) > _MAX_BYTES:
            raise HTTPException(413, "Flinks payload is too large.")
        raw.extend(chunk)
    expected = base64.b64encode(hmac.digest(secret.encode(), raw, "sha256"))
    if not hmac.compare_digest(expected, signatures[0].encode()):
        logger.warning("Rejected invalid Flinks webhook signature")
        raise HTTPException(403, "Invalid Flinks signature.")
    try:
        payload = json.loads(raw)
    except (ValueError, RecursionError):
        raise HTTPException(400, "Invalid Flinks webhook.") from None
    if (not isinstance(payload, dict) or payload.get("ResponseType") != "GetAccountsDetail"
            or payload.get("HttpStatusCode") != 200 or not payload.get("Tag")):
        return
    try:
        portal_id = uuid.UUID(payload["Tag"])
        accounts = payload["Accounts"]
        if not isinstance(accounts, list) or not 1 <= len(accounts) <= 100:
            raise ValueError
        scope = tuple(sorted(str(uuid.UUID(account["Id"])) for account in accounts))
        if len(set(scope)) != len(scope):
            raise ValueError
        login = FlinksProvider().bind(payload["Login"]["Id"], scope)
    except (AttributeError, KeyError, TypeError, ValueError):
        raise HTTPException(400, "Incomplete Flinks confirmation.") from None
    # First valid notification wins. A delayed delivery, duplicate, or an
    # unrelated refresh cannot replace the original user's selection.
    await db.execute(update(FlinksPortal).where(
        FlinksPortal.id == portal_id, FlinksPortal.instance_key == _key(login.instance),
        FlinksPortal.expires_at > utcnow(), FlinksPortal.proof.is_(None),
    ).values(proof=_proof(login)))
    await db.commit()


async def authorize_login(
    db: AsyncSession, user_id: uuid.UUID, household_id: uuid.UUID, login_id: str,
    portal_id: uuid.UUID | None, account_ids: list[uuid.UUID] | None,
) -> FlinksLogin:
    provider = FlinksProvider()
    if get_settings().flinks_mode == "test":
        if portal_id or account_ids:
            raise HTTPException(409, "This Flinks session belongs to a different setup.")
        return provider.bind(login_id)
    if not portal_id or not account_ids or len(set(account_ids)) != len(account_ids):
        raise HTTPException(400, "Complete account selection in Flinks first.")
    login = provider.bind(login_id, tuple(sorted(map(str, account_ids))))
    portal = await db.scalar(select(FlinksPortal).where(
        FlinksPortal.id == portal_id, FlinksPortal.user_id == user_id,
        FlinksPortal.household_id == household_id, FlinksPortal.instance_key == _key(login.instance),
        FlinksPortal.expires_at > utcnow(), FlinksPortal.login_key.is_(None),
    ).with_for_update())
    if portal is None:
        raise HTTPException(409, "This Flinks session ended. Open a new session.")
    if not portal.proof:
        raise HTTPException(409, "flinks_verification_pending")
    if not hmac.compare_digest(portal.proof, _proof(login)):
        raise HTTPException(409, "Flinks couldn’t verify this selection. Open a new session.")
    # Flush the unique private login reservation in the same transaction
    # that will persist the encrypted BankConnection in service.link_flinks.
    portal.login_key = _key(login.instance, login.login_id)
    try:
        await db.flush()
    except IntegrityError:
        await db.rollback()
        raise HTTPException(409, "flinks_duplicate") from None
    return login


async def require_link(
    db: AsyncSession, household_id: uuid.UUID, login: FlinksLogin, *, for_removal: bool = False,
) -> FlinksPortal | None:
    if login.toolbox:
        return
    active = await db.scalar(select(FlinksPortal).where(
        FlinksPortal.household_id == household_id,
        FlinksPortal.login_key == _key(login.instance, login.login_id),
        FlinksPortal.proof == _proof(login),
    ))
    if active is None:
        raise ProviderError("This Flinks login has no verified approval for this household.")
    if active.revoking_at and not for_removal:
        raise ProviderError("Sync is paused. Finish disconnecting this bank in Account.")
    return active


async def revoke(db: AsyncSession, connection: BankConnection) -> None:
    """Serialize with sync and retain the grant if Flinks cannot confirm removal."""
    await db.refresh(connection, with_for_update=True)
    if connection.status == "disconnected":
        return
    login = FlinksLogin.unpack(_credential(connection))
    if login.toolbox:
        return
    if connection.bank_mode != "live":
        raise ProviderError("Confirm the original Flinks setup before disconnecting this bank.")
    grant = await require_link(db, connection.household_id, login, for_removal=True)
    # Stop subsequent reads before any ambiguous upstream timeout, or a
    # process restart after remote success but before local confirmation.
    if not grant.revoking_at:
        grant.revoking_at = utcnow()
        connection.status = "error"
        await db.execute(update(Account).where(Account.connection_id == connection.id)
                         .values(balance_verified=False))
        await db.commit()
        await db.refresh(connection, with_for_update=True)
        if connection.status == "disconnected":
            return
        if login.clear_job() != FlinksLogin.unpack(_credential(connection)).clear_job():
            raise ProviderError("The bank connection has changed.")
    await FlinksProvider().delete_card(login)
    await db.execute(delete(FlinksPortal).where(
        FlinksPortal.login_key == _key(login.instance, login.login_id),
        FlinksPortal.household_id == connection.household_id,
    ))
