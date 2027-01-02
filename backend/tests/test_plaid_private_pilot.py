"""Private Plaid rollout. The app and database are local, every provider call is a fixture."""

from collections import Counter
from contextlib import aclosing
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from sqlalchemy import update

from app.connections.models import PlaidAttempt
from app.connections.plaid import PlaidProvider
from app.core.config import get_settings
from app.core.database import get_db
from app.main import app
from tests.test_plaid_link import LINK, bank as bank, bank_step_up, owner

START = LINK + "/link-token"
RESUME = LINK + "/link-resume"


@pytest.fixture
def calls(bank, monkeypatch):
    """Count paths only. No credentials or request payloads are retained."""
    paths = Counter()
    fixture_post = PlaidProvider._post

    async def counted(self, path, body):
        paths[path] += 1
        return await fixture_post(self, path, body)

    monkeypatch.setattr(PlaidProvider, "_post", counted)
    return paths


def pilot(monkeypatch, user_id, limit=1):
    settings = get_settings()
    site = "https://woney.example.test"
    for key, value in dict(
        beta_mode=True, beta_signups_enabled=False, plaid_env="production", plaid_rollout="personal",
        plaid_country_codes="CA", plaid_products="transactions", public_app_url=site, cors_origins=site,
        plaid_redirect_uri=site + "/connect/plaid/return",
        plaid_webhook_url="https://api.example.test/v1/connections/plaid/webhook",
        plaid_live_user_id=user_id, plaid_live_item_limit=limit,
    ).items():
        monkeypatch.setattr(settings, key, value)
    return settings


async def user_id(client, headers):
    me = await client.get("/v1/users/me", headers=headers)
    assert me.status_code == 200
    return me.json()["id"]


async def at_limit(client, headers, data):
    denied = await client.post(START, headers=headers, json=data)
    assert denied.status_code == 409 and denied.json() == {"detail": "plaid_limit"}


@pytest.mark.parametrize("bad_id", [
    "", "not-a-uuid", "tester@example.test",
    "cbae3c0c-a1cd-4f58-9c30-146e19b9b32f,89f8fc09-c137-4b38-b28c-9c65416ed201",
])
def test_live_requires_one_valid_tester(monkeypatch, bank, bad_id):
    settings = pilot(monkeypatch, bad_id)
    assert settings.plaid_mode == "disabled" and not settings.plaid_configured


@pytest.mark.parametrize("limit", [-1, 0, 4, 100])
def test_live_requires_a_small_positive_cap(monkeypatch, bank, limit):
    settings = pilot(monkeypatch, str(uuid4()), limit)
    assert settings.plaid_mode == "disabled" and not settings.plaid_configured


async def test_sandbox_does_not_require_or_consume_live_slots(client, register_payload, monkeypatch, calls):
    login, headers, data = await owner(client, register_payload)
    uid = await user_id(client, headers)
    settings = pilot(monkeypatch, "", 0)
    monkeypatch.setattr(settings, "plaid_env", "sandbox")
    monkeypatch.setattr(settings, "plaid_rollout", "test")
    assert settings.plaid_mode == "test"
    await bank_step_up(client, login, headers)
    for _ in range(2):
        assert (await client.post(START, headers=headers, json=data)).status_code == 200
    pilot(monkeypatch, uid)
    assert (await client.post(START, headers=headers, json=data)).status_code == 200
    await at_limit(client, headers, data)
    assert calls == {"/link/token/create": 3}


async def test_only_pilot_user_can_start_resume_or_exchange(client, register_payload, monkeypatch, calls):
    login, headers, data = await owner(client, register_payload)
    second, outsider, other = await owner(client, dict(register_payload, email="other@example.org"))
    uid = await user_id(client, headers)
    settings = pilot(monkeypatch, uid, 2)
    assert settings.plaid_mode == "live"
    assert (await client.get("/v1/users/me", headers=headers)).json()["plaid_live_allowed"] is True
    assert (await client.get("/v1/users/me", headers=outsider)).json()["plaid_live_allowed"] is False
    health = await client.get("/healthz")
    assert health.json()["private_beta"] and not health.json()["email_signup_available"]
    assert uid not in health.text
    assert (await client.get("/v1/users/me", headers=headers)).json()["plaid_live_allowed"] is True
    assert (await client.get("/v1/users/me", headers=outsider)).json()["plaid_live_allowed"] is False
    await bank_step_up(client, second, outsider)
    denied = await client.post(START, headers=outsider, json=other)
    assert denied.status_code == 403 and denied.json() == {"detail": "plaid_incompatible"}
    # Even the designated account must satisfy the existing bank MFA checks.
    challenge = await client.post(START, headers=headers, json=data)
    assert challenge.status_code == 403 and challenge.json()["detail"] == "bank_totp_required"
    assert not calls
    await bank_step_up(client, login, headers)
    result = await client.post(START, headers=headers, json=data)
    assert result.status_code == 200 and result.json()["attempt_id"]
    attempt = dict(data, attempt_id=result.json()["attempt_id"])
    # A previously issued, valid attempt must stop working if the tester changes.
    monkeypatch.setattr(settings, "plaid_live_user_id", await user_id(client, outsider))
    for path, body in ((RESUME, attempt), (LINK, dict(attempt, public_token="fixture-link"))):
        blocked = await client.post(path, headers=headers, json=body)
        assert blocked.status_code == 403 and blocked.json() == {"detail": "plaid_incompatible"}
    assert calls == {"/link/token/create": 1}


async def test_live_exchange_failure_cannot_reuse_a_grant(client, register_payload, monkeypatch, bank, calls):
    login, headers, data = await owner(client, register_payload)
    pilot(monkeypatch, await user_id(client, headers))
    await bank_step_up(client, login, headers)
    issued = await client.post(START, headers=headers, json=data)
    exchange = dict(data, attempt_id=issued.json()["attempt_id"], public_token="fixture-link")
    bank.update(fail="/item/public_token/exchange", code="INTERNAL_SERVER_ERROR")
    assert (await client.post(LINK, headers=headers, json=exchange)).status_code == 502
    bank.update(fail="")
    replay = await client.post(LINK, headers=headers, json=exchange)
    assert replay.status_code == 409 and replay.json()["detail"] == "plaid_expired"
    assert calls["/item/public_token/exchange"] == 1
    await at_limit(client, headers, data)


async def test_lifetime_cap_spans_households_and_cancelled_attempts(
    client, register_payload, monkeypatch, bank, calls,
):
    login, headers, first = await owner(client, register_payload)
    second = await client.post("/v1/households/", headers=headers, json={"name": "Another household"})
    assert second.status_code == 201
    other = {"household_id": second.json()["id"]}
    settings = pilot(monkeypatch, await user_id(client, headers), 3)
    assert settings.plaid_mode == "live"
    await bank_step_up(client, login, headers)
    bank.update(fail="/link/token/create", code="INVALID_CONFIGURATION")
    assert (await client.post(START, headers=headers, json=first)).status_code == 503
    bank.update(fail="")
    # A failed issuance used no slot. A successful but abandoned one did.
    for data in (first, other, first):
        issued = await client.post(START, headers=headers, json=data)
        assert issued.status_code == 200 and issued.json()["attempt_id"]
        # Expire the resumable record so normal attempt cleanup runs on the next issue.
        async with aclosing(app.dependency_overrides[get_db]()) as sessions:
            db = await anext(sessions)
            await db.execute(update(PlaidAttempt).values(expires_at=datetime.now(UTC) - timedelta(minutes=1)))
            await db.commit()
    for data in (other, first, other):
        await at_limit(client, headers, data)
    assert calls == {"/link/token/create": 4}


@pytest.mark.parametrize("limit", [1, 2])
async def test_repair_is_free_and_disconnect_does_not_refund_a_slot(
    client, register_payload, monkeypatch, bank, calls, limit,
):
    login, headers, data = await owner(client, register_payload)
    pilot(monkeypatch, await user_id(client, headers), limit)
    await bank_step_up(client, login, headers)
    issued = await client.post(START, headers=headers, json=data)
    assert issued.status_code == 200 and not issued.json()["update_mode"]
    if limit == 1:
        await at_limit(client, headers, data)
    attempt = dict(data, attempt_id=issued.json()["attempt_id"])
    resumed = await client.post(RESUME, headers=headers, json=attempt)
    assert resumed.status_code == 200 and resumed.json() == issued.json()
    exchange = dict(attempt, public_token="fixture-link")
    created = await client.post(LINK, headers=headers, json=exchange)
    assert created.status_code == 201 and created.json()["bank_mode"] == "live"
    assert (await client.post(LINK, headers=headers, json=exchange)).status_code == 409
    assert calls["/item/public_token/exchange"] == 1
    cid = created.json()["id"]
    repair = await client.post(START, headers=headers, json=dict(data, connection_id=cid))
    assert repair.status_code == 200 and repair.json()["update_mode"] and bank["update"]
    # An update-mode attempt cannot be used to create a new Item.
    invalid = dict(exchange, attempt_id=repair.json()["attempt_id"])
    assert (await client.post(LINK, headers=headers, json=invalid)).status_code == 409
    assert calls["/item/public_token/exchange"] == 1
    completed = await client.post(
        f"{LINK}/{cid}/reauth-complete", headers=headers, json={"attempt_id": repair.json()["attempt_id"]},
    )
    assert completed.status_code == 200
    removed = await client.post(f"{LINK}/{cid}/disconnect", headers=headers)
    assert removed.status_code == 200 and removed.json()["status"] == "disconnected"
    if limit == 2:
        # The repair didn't spend the second slot.
        assert (await client.post(START, headers=headers, json=data)).status_code == 200
    await at_limit(client, headers, data)
    assert calls["/link/token/create"] == limit + 1 and calls["/item/remove"] == 1
