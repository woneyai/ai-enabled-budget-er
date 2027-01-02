"""Synthetic lifecycle tests exercise the public Woney API with a local Plaid double."""

from contextlib import aclosing
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from uuid import uuid4

import jwt
import pyotp
import pytest
from sqlalchemy import update

from app.auth import bank_mfa
from app.auth.models import AuthSession
from app.connections.plaid import PlaidProvider
from app.connections.provider import ProviderError
from app.core.config import get_settings
from app.core.database import get_db
from app.main import app
from tests.conftest import disable_mfa, enable_mfa, register_and_login

BASE = "/v1/connections"
LINK = f"{BASE}/plaid"
STEP_UP = "/v1/auth/mfa/bank"


async def owner(client, payload):
    login = await register_and_login(client, payload)
    headers = {"Authorization": "Bearer " + login["access_token"]}
    household = (await client.get("/v1/households/", headers=headers)).json()[0]["id"]
    return login, headers, {"household_id": household}


def next_totp(secret):
    # Activation consumed the current time step. Use the next allowed step.
    return pyotp.TOTP(secret).at(datetime.now(UTC) + timedelta(seconds=30))


async def bank_step_up(client, login, headers):
    code = next_totp(await enable_mfa(client, login))
    response = await client.post(STEP_UP, headers=headers, json={"code": code})
    assert response.status_code == 204 and not response.content
    assert "no-store" in response.headers["cache-control"]


async def age_proof(minutes):
    async with aclosing(app.dependency_overrides[get_db]()) as sessions:
        db = await anext(sessions)
        await db.execute(
            update(AuthSession).where(
                AuthSession.revoked_at.is_(None), AuthSession.mfa_verified_at.is_not(None),
            ).values(mfa_verified_at=datetime.now(UTC) - timedelta(minutes=minutes))
        )
        await db.commit()


@pytest.fixture
def bank(monkeypatch):
    settings = get_settings()
    monkeypatch.setattr(settings, "plaid_client_id", "fixture")
    monkeypatch.setattr(settings, "plaid_secret", "fixture")
    state = dict(fail="", removed=[], sample=0, amount=19.95, name="Cafe", item="one")

    async def post(self, path, body):
        if path == state["fail"]:
            raise ProviderError("untrusted upstream", code=state["code"])
        if path == "/sandbox/public_token/create":
            state["sample"] += 1
            return {"public_token": "public-sample"}
        if path == "/link/token/create":
            state["redirect"] = body.get("redirect_uri")
            state["update"] = "access_token" in body
            return {"link_token": "link-fixture"}
        if path == "/item/public_token/exchange":
            return {"access_token": "simulated-" + state["item"], "item_id": state["item"]}
        if path == "/item/remove":
            state["removed"].append(body["access_token"])
            return {}
        item = {"institution_id": "ins_43", "item_id": state["item"]}
        if path == "/item/get":
            return {"item": item}
        if path == "/accounts/get":
            return {"item": item, "accounts": [{
                "account_id": "chequing", "name": "CA account", "subtype": "checking",
                "balances": {"current": 300, "iso_currency_code": "CAD"},
            }]}
        assert path == "/transactions/sync"
        return {
            "added": [] if body.get("cursor") else [{
                "account_id": "chequing", "transaction_id": "order", "date": "2026-11-01",
                "amount": state["amount"], "name": state["name"], "iso_currency_code": "CAD",
            }],
            "modified": [], "removed": [], "has_more": False, "next_cursor": "saved",
            "transactions_update_status": "HISTORICAL_UPDATE_COMPLETE",
        }

    monkeypatch.setattr(PlaidProvider, "_post", post)
    return state


async def test_link_resume_repair_disconnect(client, register_payload, bank):
    _, headers, data = await owner(client, register_payload)
    link = await client.post(LINK + "/link-token", headers=headers, json=data)
    assert link.status_code == 200 and not link.json()["update_mode"] and not bank["update"]
    assert "no-store" in link.headers["cache-control"]
    bank.update(fail="/transactions/sync", code="PRODUCT_NOT_READY")
    exchange = dict(**data, public_token="public-sample", link_session_id="fixture")
    created = await client.post(LINK, headers=headers, json=exchange)
    assert created.status_code == 201 and created.json()["status"] == "pending"
    assert "simulated-" not in created.text and "plaid_item_id" not in created.text
    cid = created.json()["id"]
    sync = f"{BASE}/{cid}/sync"
    bank.update(code="ITEM_LOGIN_REQUIRED")
    assert (await client.post(sync, headers=headers)).status_code == 409
    link = await client.post(LINK + "/link-token", headers=headers, json=dict(**data, connection_id=cid))
    assert link.json()["update_mode"] and bank["update"]
    bank.update(fail="")
    repair = await client.post(f"{LINK}/{cid}/reauth-complete", headers=headers)
    assert repair.json()["id"] == cid and repair.json()["status"] == "active"
    for _ in range(2):
        assert (await client.post(sync, headers=headers)).status_code == 200
    history = f"{BASE}/transactions"
    result = (await client.get(history, headers=headers, params=data)).json()
    assert result["total"] == 1 and Decimal(result["items"][0]["amount"]) == Decimal("-19.95")
    # Re-delivery of the same Item must not revoke it. A redundant new Item is removed.
    assert (await client.post(LINK, headers=headers, json=exchange)).json()["id"] == cid
    assert not bank["removed"]
    bank.update(item="two")
    assert (await client.post(LINK, headers=headers, json=exchange)).status_code == 409
    assert bank["removed"] == ["simulated-two"]
    remove = f"{LINK}/{cid}/disconnect"
    bank.update(fail="/item/remove", code="INTERNAL_SERVER_ERROR")
    failed = await client.post(remove, headers=headers)
    assert failed.status_code == 502 and "untrusted" not in failed.text
    bank.update(fail="")
    for _ in range(2):
        assert (await client.post(remove, headers=headers)).json()["status"] == "disconnected"
    assert bank["removed"] == ["simulated-two", "simulated-one"]
    assert (await client.post(sync, headers=headers)).status_code == 409
    assert (await client.get(history, headers=headers, params=data)).json()["total"] == 1
    assert (await client.get(BASE + "/accounts", headers=headers, params=data)).json()[0]["balance"] is None


async def test_canadian_fixture_permissions_and_income(client, register_payload, monkeypatch, bank):
    login, headers, data = await owner(client, register_payload)
    _, other, _ = await owner(client, dict(register_payload, email="second@example.org"))
    path = LINK + "/sandbox"
    assert (await client.post(path, headers=other, json=data)).status_code == 404
    assert (await client.post(path, headers=headers, json=dict(**data, env="live"))).status_code == 422
    monkeypatch.setattr(get_settings(), "plaid_env", "production")
    assert (await client.post(path, headers=headers, json=data)).status_code == 404
    monkeypatch.setattr(get_settings(), "plaid_env", "sandbox")
    bank.update(name="Payroll", amount=-850.50, item="payroll")
    response = await client.post(path, headers=headers, json=data)
    assert response.status_code == 201 and response.json()["status"] == "active"
    assert "Tartan-Dominion" in response.json()["institution_name"]
    cid = response.json()["id"]
    assert (await client.post(path, headers=headers, json=data)).status_code == 409
    assert bank["sample"] == 1
    rows = (await client.get(BASE + "/transactions", headers=headers, params=data)).json()
    assert rows["total"] == 1 and Decimal(rows["items"][0]["amount"]) == Decimal("850.50")
    assert rows["items"][0]["currency"] == "CAD"
    assert (await client.post(f"{LINK}/{cid}/disconnect", headers=other)).status_code == 404
    await disable_mfa(client, login, register_payload["password"])
    assert (await client.post(path, headers=headers, json=data)).status_code == 403
    assert (await client.post(f"{LINK}/{cid}/disconnect", headers=headers)).status_code == 403
    assert not bank["removed"]


async def test_beta_consent_callback_and_kill_switch(client, register_payload, monkeypatch, bank):
    """Production contract with a local provider double. No real account or API key."""
    login, headers, data = await owner(client, register_payload)
    other_login, other, second = await owner(client, dict(register_payload, email="maple@example.org"))
    settings = get_settings()
    redirect = "https://woneyai.vercel.app/connect/plaid/return"
    for key, value in dict(
        beta_mode=True, plaid_env="production", public_app_url="https://woneyai.vercel.app",
        plaid_live_user_id=(await client.get("/v1/users/me", headers=headers)).json()["id"],
        plaid_live_item_limit=3,
        plaid_webhook_url="https://api.example.org/v1/connections/plaid/webhook",
        plaid_redirect_uri=redirect,
    ).items():
        monkeypatch.setattr(settings, key, value)
    start, resume = LINK + "/link-token", LINK + "/link-resume"
    assert (await client.post(start, headers=headers, json=data)).status_code == 403
    monkeypatch.setattr(settings, "plaid_rollout", "personal")
    status = (await client.get("/healthz")).json()
    assert status["private_beta"] and not status["email_signup_available"]
    assert status["bank_linking_enabled"] and status["plaid_mode"] == "live"
    assert status["flinks_mode"] == "disabled"
    assert (await client.post(BASE + "/flinks/portal", headers=headers, json=data)).status_code == 403
    assert (await client.post(BASE + "/", headers=headers, json=dict(**data, login_id="unverified"))).status_code == 403
    blocked = await client.post(start, headers=headers, json=data)
    assert blocked.status_code == 403 and blocked.json()["detail"] == "bank_totp_required"
    await bank_step_up(client, login, headers)
    await bank_step_up(client, other_login, other)
    assert (await client.post(LINK + "/sandbox", headers=headers, json=data)).status_code == 404
    target = await client.get(BASE + "/bank-target", headers=headers, params=data)
    assert len(target.json()["target"]) == 64 and "no-store" in target.headers["cache-control"]
    assert (await client.get(BASE + "/bank-target", headers=other, params=data)).status_code == 404
    link = (await client.post(start, headers=headers, json=data)).json()
    assert bank["redirect"] == redirect and link["attempt_id"]
    attempt = dict(**data, attempt_id=link["attempt_id"])
    returning = await client.post(resume, headers=headers, json=attempt)
    assert "no-store" in returning.headers["cache-control"] and returning.json() == link
    different = dict(**second, attempt_id=link["attempt_id"])
    assert (await client.post(resume, headers=other, json=different)).status_code == 403
    assert (await client.post(LINK, headers=other, json=dict(**different, public_token="fixture-link"))).status_code == 403
    assert (await client.post(LINK, headers=headers, json=dict(**data, public_token="fixture-link"))).status_code == 409
    invalid = await client.post(LINK, headers=headers, json=dict(**attempt, public_token="short"))
    assert invalid.status_code == 422 and "short" not in invalid.text
    created = await client.post(LINK, headers=headers, json=dict(**attempt, public_token="fixture-link"))
    assert created.status_code == 201 and created.json()["bank_mode"] == "live"
    assert created.json()["status"] == "active"
    assert (await client.post(resume, headers=headers, json=attempt)).status_code == 409
    cid = created.json()["id"]
    reconnect = dict(**data, connection_id=cid)
    update = (await client.post(start, headers=headers, json=reconnect)).json()
    assert bank["update"] and bank["redirect"] == redirect and update["attempt_id"]
    repair = dict(**reconnect, attempt_id=update["attempt_id"])
    assert (await client.post(resume, headers=headers, json=repair)).json() == update
    assert (await client.post(resume, headers=headers, json=dict(**data, attempt_id=update["attempt_id"]))).status_code == 409
    complete = LINK + "/" + cid + "/reauth-complete"
    assert (await client.post(complete, headers=headers)).status_code == 409
    assert (await client.post(complete, headers=headers, json={"attempt_id": update["attempt_id"]})).status_code == 200
    assert (await client.post(resume, headers=headers, json=repair)).status_code == 409
    monkeypatch.setattr(settings, "plaid_rollout", "disabled")
    # No additional proof may be required to revoke bank access.
    monkeypatch.setattr(bank_mfa, "PROOF_LIFETIME", timedelta(0))
    assert (await client.post(f"{BASE}/{cid}/sync", headers=headers)).status_code == 403
    assert (await client.post(f"{LINK}/{cid}/disconnect", headers=headers)).json()["status"] == "disconnected"
    assert len(bank["removed"]) == 1


@pytest.mark.parametrize("production", [True, False])
async def test_beta_test_bank_also_requires_a_recent_code(
    client, register_payload, monkeypatch, bank, production,
):
    login, headers, data = await owner(client, register_payload)
    monkeypatch.setattr(get_settings(), "beta_mode", not production)
    if production:
        monkeypatch.setattr(get_settings(), "env", "production")
    monkeypatch.setattr(get_settings(), "plaid_rollout", "test")
    assert (await client.get(BASE + "/bank-target", headers=headers, params=data)).status_code == 200
    sandbox = LINK + "/sandbox"
    denied = await client.post(sandbox, headers=headers, json=data)
    assert denied.status_code == 403 and denied.json()["detail"] == "bank_totp_required"
    secret = await enable_mfa(client, login)
    # An email-only session gains no proof just by enrolling an authenticator.
    cid = str(uuid4())
    protected = (
        (sandbox, data),
        (LINK + "/link-token", data),
        (LINK + "/link-token", dict(**data, connection_id=cid)),
        (LINK + "/link-resume", dict(**data, attempt_id=str(uuid4()))),
        (LINK, dict(**data, public_token="fixture-link")),
        (f"{LINK}/{cid}/reauth-complete", {}),
    )
    for path, body in protected:
        result = await client.post(path, headers=headers, json=body)
        assert result.status_code == 403 and result.json()["detail"] == "bank_mfa_required"
    assert "redirect" not in bank and bank["sample"] == 0
    code = next_totp(secret)
    assert (await client.post(STEP_UP, headers=headers, json={"code": code})).status_code == 204
    replay = await client.post(STEP_UP, headers=headers, json={"code": code})
    assert replay.status_code == 400 and replay.json() == {"detail": "bank_code_invalid"}
    assert (await client.post(sandbox, headers=headers, json=data)).status_code == 201
    assert bank["sample"] == 1


async def test_authenticator_login_is_session_bound_through_refresh(
    client, register_payload, monkeypatch, bank,
):
    login, original, data = await owner(client, register_payload)
    secret = await enable_mfa(client, login)
    settings = get_settings()
    # Live mode requires the same protection outside the private beta.
    for key, value in dict(
        plaid_env="production", plaid_rollout="personal", public_app_url="https://woneyai.vercel.app",
        plaid_live_user_id=(await client.get("/v1/users/me", headers=original)).json()["id"],
        plaid_live_item_limit=3,
        plaid_webhook_url="https://api.example.org/v1/connections/plaid/webhook",
        plaid_redirect_uri="https://woneyai.vercel.app/connect/plaid/return",
    ).items():
        monkeypatch.setattr(settings, key, value)
    assert settings.plaid_mode == "live" and not settings.public_beta
    challenge = (await client.post("/v1/auth/login", json=register_payload)).json()
    assert challenge["primary_method"] == "totp"
    login = (await client.post("/v1/auth/mfa/verify", json={
        "challenge_token": challenge["challenge_token"], "code": next_totp(secret),
    })).json()
    verified = {"Authorization": "Bearer " + login["access_token"]}
    start = LINK + "/link-token"
    assert (await client.post(start, headers=original, json=data)).status_code == 403
    attempt = (await client.post(start, headers=verified, json=data)).json()
    returning = dict(**data, attempt_id=attempt["attempt_id"])
    assert (await client.post(LINK + "/link-resume", headers=original, json=returning)).status_code == 403
    # A refresh must preserve the original timestamp. At 21 minutes there
    # is enough time left to resume a Link, but not to begin a new one.
    await age_proof(21)
    rotated = (await client.post("/v1/auth/refresh", json={"refresh_token": login["refresh_token"]})).json()
    active = {"Authorization": "Bearer " + rotated["access_token"]}
    assert (await client.post(start, headers=verified, json=data)).status_code == 401
    assert (await client.post(start, headers=active, json=data)).status_code == 403
    assert (await client.post(LINK + "/link-resume", headers=active, json=returning)).json() == attempt
    await age_proof(45)
    for path, payload in (
        (LINK + "/link-resume", returning), (LINK, dict(**returning, public_token="fixture-link")),
    ):
        expired = await client.post(path, headers=active, json=payload)
        assert expired.status_code == 403 and expired.json()["detail"] == "bank_mfa_required"
    logout = await client.post("/v1/auth/logout", json={"refresh_token": rotated["refresh_token"]})
    assert logout.status_code == 204
    denied = await client.post(STEP_UP, headers=active, json={"code": "123456"})
    assert denied.status_code == 401


async def test_recovery_login_has_no_bank_proof_and_rate_limit_is_per_account(
    client, register_payload, monkeypatch, bank,
):
    _, headers, data = await owner(client, register_payload)
    secret = (await client.post("/v1/auth/mfa/enroll", headers=headers)).json()["secret"]
    code = pyotp.TOTP(secret).now()
    activation = (await client.post("/v1/auth/mfa/activate", headers=headers, json={"code": code})).json()
    challenge = (await client.post("/v1/auth/login", json=register_payload)).json()
    recovered = (await client.post("/v1/auth/mfa/verify", json={
        "challenge_token": challenge["challenge_token"], "code": activation["recovery_codes"][0],
    })).json()
    second = {"Authorization": "Bearer " + recovered["access_token"]}
    monkeypatch.setattr(get_settings(), "beta_mode", True)
    monkeypatch.setattr(get_settings(), "plaid_rollout", "test")
    denied = await client.post(LINK + "/link-token", headers=second, json=data)
    assert denied.status_code == 403 and denied.json()["detail"] == "bank_mfa_required"
    recovery_code = activation["recovery_codes"][1]
    invalid = await client.post(STEP_UP, headers=second, json={"code": recovery_code})
    assert invalid.status_code == 422 and recovery_code not in invalid.text
    for attempt in range(5):
        # Rotate the source address and session. Neither resets the account limit.
        source = headers if attempt % 2 else second
        failed = await client.post(
            STEP_UP, headers={**source, "X-Forwarded-For": f"192.0.2.{attempt}"}, json={"code": code},
        )
        assert failed.status_code == 400 and code not in failed.text
    blocked = await client.post(STEP_UP, headers=second, json={"code": next_totp(secret)})
    assert blocked.status_code == 429


async def test_legacy_session_needs_refresh_and_cannot_inherit_proof(
    client, register_payload, monkeypatch, bank,
):
    login, headers, data = await owner(client, register_payload)
    settings = get_settings()
    monkeypatch.setattr(settings, "beta_mode", True)
    monkeypatch.setattr(settings, "plaid_rollout", "test")
    await bank_step_up(client, login, headers)
    # Simulate an access token created before session IDs were included.
    claims = jwt.decode(login["access_token"], settings.jwt_secret, algorithms=[settings.jwt_algorithm])
    del claims["sid"]
    legacy = {"Authorization": "Bearer " + jwt.encode(claims, settings.jwt_secret, algorithm=settings.jwt_algorithm)}
    assert (await client.get(BASE + "/bank-target", headers=legacy, params=data)).status_code == 200
    assert (await client.post(LINK + "/link-token", headers=legacy, json=data)).status_code == 401
    assert (await client.post(STEP_UP, headers=legacy, json={"code": "123456"})).status_code == 401
    assert "redirect" not in bank
