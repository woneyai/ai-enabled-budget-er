"""Synthetic private-instance contracts. All upstream HTTP is intercepted locally."""

import base64
import hmac
import json
import uuid
from datetime import timedelta
from urllib.parse import parse_qs, urlparse

import httpx
import pytest

from app.connections import flinks, flinks_sessions
from app.core.config import get_settings
from app.users.models import utcnow
from tests.test_flinks_lifecycle import BASE, PORTAL, household

CALLBACK = BASE + "/flinks/webhook"
LOGIN = str(uuid.uuid4())
ACCOUNT = str(uuid.uuid4())
REQUEST = str(uuid.uuid4())
KEY = "mock-private-signing-key"


@pytest.fixture
def private(client, monkeypatch):
    settings = get_settings()
    for name, value in {
        "flinks_base_url": "https://fixture-ca-api.private.fin.ag",
        "flinks_customer_id": str(uuid.uuid4()), "flinks_api_key": "fixture-private",
        "flinks_auth_key": "fixture-authorization", "flinks_rollout": "live",
        "flinks_webhook_secret": KEY,
    }.items():
        monkeypatch.setattr(settings, name, value)
    monkeypatch.setattr(flinks, "_POLL_INTERVAL_SECONDS", 0)
    monkeypatch.setattr(flinks, "_MAX_POLLS", 1)
    assert settings.flinks_mode == "live"
    state = {
        "paths": [], "account": ACCOUNT, "login": LOGIN, "request": REQUEST,
        "wait": False, "delete": 200, "refresh": "2025-03-01T06:00:00Z", "direct": 203,
    }

    def respond(request):
        assert request.url.host == "fixture-ca-api.private.fin.ag"
        path = request.url.path.split("/BankingServices/")[1]
        state["paths"].append(path)
        if path == "GenerateAuthorizeToken":
            assert request.headers["flinks-auth-key"] == "fixture-authorization"
            return httpx.Response(200, json={"Token": "one-use-token"})
        if path == "Authorize":
            assert request.headers["flinks-auth-key"] == "one-use-token"
            body = json.loads(request.content)
            assert body["LoginId"] == LOGIN
            return httpx.Response(200 if body["MostRecentCached"] else state["direct"], json={"RequestId": REQUEST})
        assert request.headers["x-api-key"] == "fixture-private"
        if path == "DeleteCard/" + LOGIN:
            assert request.method == "DELETE"
            return httpx.Response(state["delete"], json={"StatusCode": state["delete"]})
        if path == "GetAccountsDetail":
            assert json.loads(request.content) == {
                "RequestId": REQUEST, "AccountsFilter": [ACCOUNT], "WithAccountIdentity": False,
                "WithKYC": False, "WithTransactions": True, "DaysOfTransactions": "Days365",
            }
            return httpx.Response(202, json={})
        assert path == "GetAccountsDetailAsync/" + REQUEST
        if state["wait"]:
            return httpx.Response(202, json={})
        return httpx.Response(200, json={
            "Login": {"Id": state["login"], "LastRefresh": state["refresh"]}, "RequestId": state["request"],
            "InstitutionName": "Fixture Canada",
            "Accounts": [{
                "Id": state["account"], "Currency": "CAD", "Type": "Chequing", "Balance": {"Current": 300},
                "Transactions": [{"Id": "synthetic", "Date": "2025-02-13", "Description": "Coffee", "Debit": 4}],
            }],
        })

    cls = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: cls(transport=httpx.MockTransport(respond), **kw))
    return state


async def open_portal(client, headers, home):
    portal = await client.post(PORTAL, headers=headers, json=home)
    assert portal.status_code == 200 and "no-store" in portal.headers["cache-control"]
    tag = portal.json()["portal_id"]
    query = parse_qs(urlparse(portal.json()["portal_url"]).query)
    assert query["tag"] == [tag] and "demo" not in query
    assert query["consentEnable"] == query["accountSelectorEnable"] == query["accountSelectorMultiple"] == ["true"]
    assert query["fetchAllAccounts"] == query["scheduleRefresh"] == ["false"]
    return {**home, "login_id": LOGIN, "flinks_account_ids": [ACCOUNT], "flinks_portal_id": tag}


async def webhook(client, data, *, key=KEY, **overrides):
    raw = json.dumps({
        "ResponseType": "GetAccountsDetail", "HttpStatusCode": 200,
        "Tag": data["flinks_portal_id"], "Login": {"Id": LOGIN}, "Accounts": [{"Id": ACCOUNT}],
        **overrides,
    }, indent=2).encode()
    signature = base64.b64encode(hmac.digest(key.encode(), raw, "sha256")).decode()
    return await client.post(CALLBACK, headers={"flinks-authenticity-key": signature}, content=raw)


async def test_private_authorization_is_scoped_and_single_use(client, register_payload, private, monkeypatch):
    _, headers, home = await household(client, register_payload)
    _, stranger, other = await household(client, dict(register_payload, email="different@example.org"))
    monkeypatch.setattr(get_settings(), "beta_mode", True)
    data = await open_portal(client, headers, home)
    assert (await client.post(BASE + "/", headers=headers, json={**home, "login_id": LOGIN})).status_code == 400
    assert (await webhook(client, data, key="wrong")).status_code == 403
    assert (await webhook(client, data, ResponseType="KYC")).status_code == 200
    assert (await webhook(client, data, HttpStatusCode=202)).status_code == 200
    assert (await webhook(client, data, Accounts=[])).status_code == 400
    pending = await client.post(BASE + "/", headers=headers, json=data)
    assert pending.status_code == 409 and pending.json()["detail"] == "flinks_verification_pending"
    assert (await webhook(client, data)).status_code == 200
    # Attempts to overwrite the proof, attach another login or widen the account set fail closed.
    changed = str(uuid.uuid4())
    assert (await webhook(client, data, Login={"Id": changed})).status_code == 200
    for changes in ({"login_id": changed}, {"flinks_account_ids": [ACCOUNT, changed]}):
        assert (await client.post(BASE + "/", headers=headers, json={**data, **changes})).status_code == 409
    assert (await client.post(BASE + "/", headers=stranger, json={**data, **other})).status_code == 409
    assert private["paths"] == ["GenerateAuthorizeToken"]
    private["wait"] = True
    result = await client.post(BASE + "/", headers=headers, json=data)
    assert result.status_code == 201 and result.json()["status"] == "pending"
    assert result.json()["bank_mode"] == "live" and LOGIN not in result.text and REQUEST not in result.text
    assert (await client.post(BASE + "/", headers=headers, json=data)).status_code == 409
    private["wait"] = False
    cid = result.json()["id"]
    result = await client.post(f"{BASE}/{cid}/sync", headers=headers)
    assert result.json()["status"] == "active" and result.json()["last_synced_at"].startswith("2025-03-01")
    assert private["paths"].count("Authorize") == 1
    repair = await client.post(PORTAL, headers=headers, json={**home, "connection_id": cid})
    query = parse_qs(urlparse(repair.json()["portal_url"]).query)
    assert query["resumeSelectedAccounts"] == [ACCOUNT] and query["requestId"] == [REQUEST]
    private.update(direct=200, paths=[])
    repair = await client.post(PORTAL, headers=headers, json={**home, "connection_id": cid})
    assert repair.json()["portal_url"] is None and REQUEST not in repair.text
    assert (await client.post(f"{BASE}/{cid}/sync", headers=headers)).json()["status"] == "active"
    assert private["paths"] == [
        "GenerateAuthorizeToken", "Authorize", "GetAccountsDetail", "GetAccountsDetailAsync/" + REQUEST,
    ]
    duplicate = await open_portal(client, stranger, other)
    await webhook(client, duplicate)
    conflict = await client.post(BASE + "/", headers=stranger, json=duplicate)
    assert conflict.status_code == 409 and conflict.json()["detail"] == "flinks_duplicate"


async def test_live_revoke_halts_reads_and_retries_when_paused(client, register_payload, private, monkeypatch):
    _, headers, home = await household(client, register_payload)
    data = await open_portal(client, headers, home)
    await webhook(client, data)
    cid = (await client.post(BASE + "/", headers=headers, json=data)).json()["id"]
    revoke = f"{BASE}/flinks/{cid}/disconnect"
    private.update(delete=400, paths=[])
    assert (await client.post(revoke, headers=headers)).status_code == 503
    assert (await client.post(f"{BASE}/{cid}/sync", headers=headers)).status_code == 502
    assert (await client.post(PORTAL, headers=headers, json={**home, "connection_id": cid})).status_code == 503
    assert private["paths"] == ["DeleteCard/" + LOGIN]
    monkeypatch.setattr(get_settings(), "flinks_rollout", "disabled")
    private.update(delete=200)
    for _ in range(2):
        assert (await client.post(revoke, headers=headers)).json()["status"] == "disconnected"
    assert private["paths"] == ["DeleteCard/" + LOGIN] * 2
    history = await client.get(BASE + "/transactions", headers=headers, params=home)
    assert history.json()["total"] == 1


@pytest.mark.parametrize("field", ["login", "request", "account"])
async def test_unexpected_response_cannot_cross_grant(client, register_payload, private, field):
    _, headers, home = await household(client, register_payload)
    data = await open_portal(client, headers, home)
    await webhook(client, data)
    private[field] = str(uuid.uuid4())
    result = await client.post(BASE + "/", headers=headers, json=data)
    assert result.json()["status"] == "reauth"
    assert (await client.get(BASE + "/accounts", headers=headers, params=home)).json() == []


async def test_expired_or_different_instance_portal_fails_closed(client, register_payload, private, monkeypatch):
    _, headers, home = await household(client, register_payload)
    data = await open_portal(client, headers, home)
    await webhook(client, data)
    with monkeypatch.context() as m:
        m.setattr(get_settings(), "flinks_customer_id", str(uuid.uuid4()))
        assert (await client.post(BASE + "/", headers=headers, json=data)).status_code == 409
    with monkeypatch.context() as m:
        m.setattr(get_settings(), "flinks_base_url", "https://toolbox-api.private.fin.ag")
        m.setattr(get_settings(), "flinks_rollout", "test")
        assert (await client.post(BASE + "/", headers=headers, json=data)).status_code == 409
    monkeypatch.setattr(flinks_sessions, "utcnow", lambda: utcnow() + timedelta(hours=1))
    assert (await client.post(BASE + "/", headers=headers, json=data)).status_code == 409
    assert private["paths"] == ["GenerateAuthorizeToken"]
