"""Keep personal bank history private, even after a provider is disconnected."""

import hmac
import json
import re
import uuid

from cryptography.fernet import InvalidToken
from fastapi import HTTPException
from sqlalchemy import and_, case, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.connections.models import BankConnection
from app.core.config import get_settings
from app.core.security import decrypt_secret
from app.households.models import Household, HouseholdMember


def bank_target(user_id: uuid.UUID, household_id: uuid.UUID) -> str:
    """Opaque binding for a user and household. Callers must still check ownership."""
    scope = b"woney:bank-target:v1\0" + user_id.bytes + household_id.bytes
    return hmac.digest(get_settings().jwt_secret.encode(), scope, "sha256").hex()


def personal_bank_history():
    """Trust persisted provider metadata only. Unclassified legacy links stay private."""
    return or_(
        BankConnection.bank_mode == "live",
        and_(
            BankConnection.provider == "plaid",
            or_(
                BankConnection.plaid_env.is_distinct_from("sandbox"),
                func.coalesce(BankConnection.bank_mode, "test") != "test",
            ),
        ),
        and_(
            BankConnection.provider == "flinks",
            BankConnection.bank_mode.is_distinct_from("test"),
        ),
    )


async def lock_household(db: AsyncSession, household_id: uuid.UUID) -> None:
    """Hold the same row through link creation, changes in membership and deletion."""
    found = await db.scalar(
        select(Household.id).where(Household.id == household_id).with_for_update()
    )
    if found is None:
        raise HTTPException(404, "Household not found")


async def require_personal_household(
    db: AsyncSession, household_id: uuid.UUID, user_id: uuid.UUID
) -> None:
    """Recheck inside the transaction that persists the provider connection."""
    await lock_household(db, household_id)
    members = await db.execute(
        select(HouseholdMember.user_id, HouseholdMember.role)
        .where(HouseholdMember.household_id == household_id)
        .limit(2)
    )
    if members.all() != [(user_id, "owner")]:
        raise HTTPException(409, "Choose a household where you are the only member and owner.")

    incompatible = await db.scalar(
        select(BankConnection.id).where(
            BankConnection.household_id == household_id,
            or_(
                BankConnection.provider.not_in(("plaid", "flinks")),
                BankConnection.bank_mode.is_distinct_from("live"),
                BankConnection.linked_by_user_id.is_distinct_from(user_id),
                and_(
                    BankConnection.provider == "plaid",
                    BankConnection.plaid_env.is_distinct_from("production"),
                ),
            ),
        ).limit(1)
    )
    if incompatible is not None:
        raise HTTPException(409, "Choose a separate personal household for your bank accounts.")


async def require_sample_household(db: AsyncSession, household_id: uuid.UUID) -> None:
    """Take the same lock as live links before importing sample or statement rows."""
    await lock_household(db, household_id)
    # Select only the old unclassified Flinks credentials for local inspection.
    # Any other private row returns NULL, which blocks the whole import.
    legacy = and_(
        BankConnection.provider == "flinks",
        BankConnection.bank_mode.is_(None),
        BankConnection.linked_by_user_id.is_(None),
        BankConnection.plaid_env.is_(None),
        BankConnection.plaid_item_id.is_(None),
        BankConnection.status != "disconnected",
    )
    candidates = await db.scalars(
        select(case((legacy, BankConnection.login_id_encrypted)))
        .where(BankConnection.household_id == household_id, personal_bank_history())
    )
    if not all(_legacy_toolbox(value) for value in candidates):
        raise HTTPException(409, "Use a separate household for sample data or statements.")


def _legacy_toolbox(ciphertext: str | None) -> bool:
    """Recognize the previous server's four-field Toolbox format for sample writes only."""
    if not ciphertext or len(ciphertext) > 4096:
        return False
    try:
        stored = decrypt_secret(ciphertext)
        if not stored.startswith("flinks:"):
            return False
        fields = json.loads(stored[7:])
        if not isinstance(fields, list) or len(fields) != 4:
            return False
        instance, login, job, started = fields
        return bool(
            re.fullmatch(
                r"https://toolbox-api\.private\.fin\.ag/v3/"
                r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/BankingServices",
                instance,
            )
            and str(uuid.UUID(login)) == login
            and type(started) is int
            and (
                (job is None and started == 0)
                or (started > 0 and re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", job))
            )
        )
    except (InvalidToken, TypeError, ValueError, AttributeError, RecursionError):
        return False


async def has_personal_bank_history(db: AsyncSession, household_id: uuid.UUID) -> bool:
    return await db.scalar(
        select(BankConnection.id)
        .where(BankConnection.household_id == household_id, personal_bank_history())
        .limit(1)
    ) is not None
