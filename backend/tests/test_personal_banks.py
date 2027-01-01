"""Synthetic membership and account lifecycle tests. No provider calls."""

import json
from contextlib import asynccontextmanager
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import select

from app.connections.models import BankConnection
from app.connections.ownership import (
    _legacy_toolbox,
    bank_target,
    require_personal_household,
    require_sample_household,
)
from app.core.database import get_db
from app.core.security import encrypt_secret
from app.households.models import HouseholdMember
from app.main import app
from tests.conftest import register_and_login

REQUEST = "/v1/account/delete/request"
CONFIRM = "/v1/account/delete/confirm"
TOOLBOX = f"https://toolbox-api.private.fin.ag/v3/{uuid4()}/BankingServices"


def test_target_is_bound_to_both_user_and_household():
    user, household = uuid4(), uuid4()
    digest = bank_target(user, household)
    assert len(digest) == 64
    assert digest == bank_target(user, household)
    assert digest != bank_target(uuid4(), household)
    assert digest != bank_target(user, uuid4())
    assert digest != bank_target(household, user)


def test_legacy_toolbox_requires_authenticated_exact_instance_and_record_shape():
    login = str(uuid4())
    for fields in (
        [TOOLBOX, login, None, 0],
        [TOOLBOX, login, "pending-request", 100],
    ):
        payload = "flinks:" + json.dumps(fields)
        assert _legacy_toolbox(encrypt_secret(payload))
        assert not _legacy_toolbox(payload)
    for fields in (
        [TOOLBOX.replace("toolbox-", "private-"), login, None, 0],
        [TOOLBOX.replace("fin.ag/", "fin.ag.example/"), login, None, 0],
        [TOOLBOX + "/extra", login, None, 0],
        [TOOLBOX, "invalid", None, 0],
        [TOOLBOX, login, None, 0, ["extra"]],
        [TOOLBOX, login, "pending-request", 0],
        [TOOLBOX, login, None, True],
        [TOOLBOX, login, None],
    ):
        assert not _legacy_toolbox(encrypt_secret("flinks:" + json.dumps(fields)))
    for payload in ("", login, "flinks:{", "demo-seed:scotia:180"):
        assert not _legacy_toolbox(encrypt_secret(payload))


@pytest.fixture
async def personal(client, register_payload):
    tokens = await register_and_login(client, register_payload)
    client.headers["Authorization"] = f"Bearer {tokens['access_token']}"
    household = (await client.get("/v1/households/")).json()[0]
    return UUID(household["id"])


async def add_bank(household_id, provider, mode, env=None, status="active"):
    async with asynccontextmanager(app.dependency_overrides[get_db])() as db:
        owner = await db.scalar(select(HouseholdMember.user_id).where(
            HouseholdMember.household_id == household_id, HouseholdMember.role == "owner",
        ))
        bank = BankConnection(
            household_id=household_id, provider=provider, bank_mode=mode, plaid_env=env,
            linked_by_user_id=owner if mode else None, status=status,
            login_id_encrypted=encrypt_secret("" if status == "disconnected" else "fixture"),
        )
        db.add(bank)
        await db.commit()
        return bank.id


async def invite(client, household_id, register_payload):
    guest = {**register_payload, "email": "guest@example.org"}
    await register_and_login(client, guest)
    return await client.post(
        f"/v1/households/{household_id}/invite", json={"email": guest["email"]}
    )


async def test_bank_target_requires_membership_and_is_private_per_user(
    client, personal, register_payload
):
    path = f"/v1/connections/bank-target?household_id={personal}"
    owner = await client.get(path)
    assert owner.status_code == 200
    assert owner.headers["cache-control"] == "private, no-store"
    assert set(owner.json()) == {"target"}
    assert (await client.get(path)).json() == owner.json()

    guest = {**register_payload, "email": "guest@example.org"}
    tokens = await register_and_login(client, guest)
    guest_auth = {"Authorization": f"Bearer {tokens['access_token']}"}
    assert (await client.get(path, headers=guest_auth)).status_code == 404
    invited = await client.post(
        f"/v1/households/{personal}/invite", json={"email": guest["email"]}
    )
    assert invited.status_code == 201
    member = await client.get(path, headers=guest_auth)
    assert member.status_code == 200
    assert member.json()["target"] != owner.json()["target"]


@pytest.mark.parametrize("provider,mode,env,bank_status", [
    ("plaid", "live", "production", "active"),
    ("flinks", "live", None, "pending"),
    ("plaid", None, "production", "error"),
    ("plaid", None, None, "active"),
    ("flinks", None, None, "active"),
    ("plaid", "test", "production", "active"),
])
async def test_personal_or_unknown_links_block_sharing_and_delete(
    client, personal, register_payload, provider, mode, env, bank_status
):
    await add_bank(personal, provider, mode, env, bank_status)
    assert (await invite(client, personal, register_payload)).status_code == 409
    result = await client.post(REQUEST)
    assert result.status_code == 409
    assert "Disconnect" in result.json()["detail"]
    members = (await client.get(f"/v1/households/{personal}")).json()["members"]
    assert len(members) == 1


@pytest.mark.parametrize("provider,mode,env", [
    ("plaid", "test", "sandbox"),
    ("plaid", None, "sandbox"),
    ("flinks", "test", None),
    ("demo", None, None),
])
async def test_known_samples_can_still_be_shared_and_deleted(
    client, personal, register_payload, provider, mode, env
):
    await add_bank(personal, provider, mode, env)
    assert (await invite(client, personal, register_payload)).status_code == 201
    assert (await client.post(REQUEST)).status_code == 200


async def test_deletion_rechecks_after_code_and_keeps_bank_until_disconnected(
    client, personal, register_payload
):
    response = await client.post(REQUEST)
    body = {"code": response.json()["code"], "confirm": "DELETE", "password": register_payload["password"]}
    bank_id = await add_bank(personal, "plaid", "live", "production")
    assert (await client.post(CONFIRM, json=body)).status_code == 409
    async with asynccontextmanager(app.dependency_overrides[get_db])() as db:
        bank = await db.get(BankConnection, bank_id)
        assert bank.status == "active"
        # Model the persisted state after a successful provider disconnect.
        bank.status = "disconnected"
        bank.login_id_encrypted = encrypt_secret("")
        await db.commit()
    assert (await invite(client, personal, register_payload)).status_code == 409
    body["code"] = (await client.post(REQUEST)).json()["code"]
    assert (await client.post(CONFIRM, json=body)).status_code == 200


async def test_only_sole_owner_may_link_and_private_history_never_transfers(
    client, personal, register_payload
):
    session = asynccontextmanager(app.dependency_overrides[get_db])
    async with session() as db:
        owner = await db.scalar(
            select(HouseholdMember.user_id).where(HouseholdMember.household_id == personal)
        )
        await require_personal_household(db, personal, owner)
        with pytest.raises(HTTPException) as error:
            await require_personal_household(db, personal, uuid4())
        assert error.value.status_code == 409

    assert (await invite(client, personal, register_payload)).status_code == 201
    async with session() as db:
        with pytest.raises(HTTPException) as error:
            await require_personal_household(db, personal, owner)
        assert error.value.status_code == 409
    # Simulate pre-existing shared history. Deletion must not transfer it.
    await add_bank(personal, "flinks", None, status="disconnected")
    assert (await client.post(REQUEST)).status_code == 409


@pytest.mark.parametrize("provider,mode,env", [
    ("plaid", "test", "sandbox"),
    ("flinks", None, None),
    ("csv", None, None),
    ("demo", None, None),
])
async def test_live_link_requires_household_free_of_test_or_unclassified_history(
    client, personal, provider, mode, env
):
    await add_bank(personal, provider, mode, env, "disconnected")
    async with asynccontextmanager(app.dependency_overrides[get_db])() as db:
        owner = await db.scalar(
            select(HouseholdMember.user_id).where(HouseholdMember.household_id == personal)
        )
        with pytest.raises(HTTPException) as error:
            await require_personal_household(db, personal, owner)
        assert error.value.status_code == 409


async def test_private_household_accepts_same_owner_live_banks_only(client, personal):
    await add_bank(personal, "plaid", "live", "production")
    bank_id = await add_bank(personal, "flinks", "live", status="disconnected")
    async with asynccontextmanager(app.dependency_overrides[get_db])() as db:
        bank = await db.get(BankConnection, bank_id)
        owner = bank.linked_by_user_id
        await require_personal_household(db, personal, owner)
        with pytest.raises(HTTPException) as error:
            await require_sample_household(db, personal)
        assert error.value.status_code == 409
        bank.linked_by_user_id = None
        with pytest.raises(HTTPException) as error:
            await require_personal_household(db, personal, owner)
        assert error.value.status_code == 409


async def test_old_toolbox_exception_allows_only_sample_writes(client, personal, register_payload):
    bank_id = await add_bank(personal, "flinks", None)
    session = asynccontextmanager(app.dependency_overrides[get_db])
    async with session() as db:
        bank = await db.get(BankConnection, bank_id)
        original = encrypt_secret("flinks:" + json.dumps([TOOLBOX, str(uuid4()), None, 0]))
        bank.login_id_encrypted = original
        await db.commit()
        await require_sample_household(db, personal)
        owner = await db.scalar(
            select(HouseholdMember.user_id).where(HouseholdMember.household_id == personal)
        )
        with pytest.raises(HTTPException):
            await require_personal_household(db, personal, owner)
        await db.refresh(bank)
        assert bank.login_id_encrypted == original and bank.bank_mode is None
    assert (await invite(client, personal, register_payload)).status_code == 409
    assert (await client.post(REQUEST)).status_code == 409
    await add_bank(personal, "plaid", "live", "production")
    async with session() as db:
        with pytest.raises(HTTPException) as error:
            await require_sample_household(db, personal)
        assert error.value.status_code == 409


async def test_ops_demo_cannot_overwrite_real_history(client, personal, register_payload):
    path = "/v1/ops/seed-demo-history"
    request = {"json": {"email": register_payload["email"], "days": 5},
               "headers": {"X-Ops-Token": "test-ops-token"}}
    bank_id = await add_bank(personal, "flinks", "live")
    async with asynccontextmanager(app.dependency_overrides[get_db])() as db:
        bank = await db.get(BankConnection, bank_id)
        bank.institution_name = "Example Demo Bank"
        await db.commit()
    assert (await client.post(path, **request)).status_code == 409
    async with asynccontextmanager(app.dependency_overrides[get_db])() as db:
        assert await db.get(BankConnection, bank_id) is not None


async def test_ops_seed_is_labeled_as_demo(client, personal, register_payload):
    response = await client.post(
        "/v1/ops/seed-demo-history", json={"email": register_payload["email"], "days": 5},
        headers={"X-Ops-Token": "test-ops-token"},
    )
    assert response.status_code == 200
    async with asynccontextmanager(app.dependency_overrides[get_db])() as db:
        bank = await db.get(BankConnection, UUID(response.json()["connection_id"]))
        assert bank.provider == "demo"
