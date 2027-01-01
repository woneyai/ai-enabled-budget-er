"""Synthetic lifecycle tests exercise the public Woney API with a local Plaid double."""

from decimal import Decimal

import pytest

from app.connections.plaid import PlaidProvider
from app.connections.provider import ProviderError
from app.core.config import get_settings
from tests.conftest import disable_mfa, register_and_login

BASE = "/v1/connections"
LINK = f"{BASE}/plaid"


async def owner(client, payload):
    login = await register_and_login(client, payload)
    headers = {"Authorization": "Bearer " + login["access_token"]}
    household = (await client.get("/v1/households/", headers=headers)).json()[0]["id"]
    return login, headers, {"household_id": household}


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
    _, headers, data = await owner(client, register_payload)
    _, other, second = await owner(client, dict(register_payload, email="maple@example.org"))
    settings = get_settings()
    redirect = "https://woneyai.vercel.app/connect/plaid/return"
    for key, value in dict(
        beta_mode=True, plaid_env="production", public_app_url="https://woneyai.vercel.app",
        plaid_webhook_url="https://api.example.org/v1/connections/plaid/webhook",
        plaid_redirect_uri=redirect,
    ).items():
        monkeypatch.setattr(settings, key, value)
    start, resume = LINK + "/link-token", LINK + "/link-resume"
    assert (await client.post(start, headers=headers, json=data)).status_code == 403
    monkeypatch.setattr(settings, "plaid_rollout", "live")
    status = (await client.get("/healthz")).json()
    assert status["private_beta"] and not status["email_signup_available"]
    assert status["bank_linking_enabled"] and status["plaid_mode"] == "live"
    assert status["flinks_mode"] == "disabled"
    assert (await client.post(BASE + "/flinks/portal", headers=headers, json=data)).status_code == 403
    assert (await client.post(BASE + "/", headers=headers, json=dict(**data, login_id="unverified"))).status_code == 403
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
    assert (await client.post(resume, headers=other, json=different)).status_code == 409
    assert (await client.post(LINK, headers=other, json=dict(**different, public_token="fixture-link"))).status_code == 409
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
    assert (await client.post(f"{BASE}/{cid}/sync", headers=headers)).status_code == 403
    assert (await client.post(f"{LINK}/{cid}/disconnect", headers=headers)).json()["status"] == "disconnected"
    assert len(bank["removed"]) == 1
