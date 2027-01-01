"""Exercise beta sign-in with disposable identities and no network calls."""

import time
from datetime import UTC, datetime, timedelta

import jwt
import pyotp
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi import HTTPException
from sqlalchemy import select, update

from app.account.email import public_email_available
from app.auth import google_identity
from app.auth.models import GoogleLoginNonce, MfaLoginChallenge
from app.core.config import get_settings
from app.core.database import get_db
from app.main import app
from app.users.models import User
from tests.conftest import disable_mfa, register_and_login

AUTH = "/v1/auth"
OAUTH = AUTH + "/oauth"
REDIRECT = "https://woneyai.vercel.app/login/oauth/callback"


def production_mail(monkeypatch, *, allow_signup=False):
    settings = get_settings()
    monkeypatch.setattr(settings, "env", "production")
    monkeypatch.setattr(settings, "beta_signups_enabled", allow_signup)
    monkeypatch.setattr(settings, "resend_api_key", "fixture-only")
    monkeypatch.setattr(settings, "email_from", "Woney <test@example.org>")
    sent = []

    async def send(_, code):
        sent.append(code)
        return True

    monkeypatch.setattr("app.account.email.send_login_mfa_code", send)
    return sent


def fake_profile(monkeypatch, register_payload):
    async def profile(*_):
        return {"email": register_payload["email"], "sub": "provider-subject"}

    monkeypatch.setattr("app.auth.oauth.exchange_google_code", profile)


async def oauth(client):
    return await client.post(
        OAUTH + "/google/callback", json={"code": "fixture", "redirect_uri": REDIRECT}
    )


async def verify(client, challenge, code):
    return await client.post(AUTH + "/mfa/verify", json={"challenge_token": challenge, "code": code})


@pytest.mark.parametrize("sender", [
    "onboarding@resend.dev", "Woney <Onboarding@RESEND.DEV>", "a@test.resend.dev", "invalid"
])
async def test_test_sender_rejects_new_email_and_oauth_accounts(
    client, register_payload, monkeypatch, sender
):
    fake_profile(monkeypatch, register_payload)
    sent = production_mail(monkeypatch, allow_signup=True)
    monkeypatch.setattr(get_settings(), "email_from", sender)
    assert not public_email_available()
    assert not (await client.get(OAUTH + "/providers")).json()["email_signup_available"]
    assert (await client.post(AUTH + "/register", json=register_payload)).status_code == 503
    assert (await oauth(client)).status_code == 503
    assert not sent


async def test_private_beta_existing_account_login_still_requires_verification(
    client, register_payload, monkeypatch
):
    tokens = await register_and_login(client, register_payload)
    await disable_mfa(client, tokens, register_payload["password"])
    sent = production_mail(monkeypatch)
    fake_profile(monkeypatch, {**register_payload, "email": "other@example.org"})
    assert public_email_available()
    assert not (await client.get(OAUTH + "/providers")).json()["email_signup_available"]
    assert (await client.post(AUTH + "/register", json=register_payload)).status_code == 503
    assert (await oauth(client)).status_code == 503
    monkeypatch.setattr(get_settings(), "email_from", "onboarding@resend.dev")
    challenge = (await client.post(AUTH + "/login", json=register_payload)).json()
    assert challenge["primary_method"] == "email" and challenge["dev_code"] is None
    assert len(sent) == 1 and "access_token" not in challenge
    browser = {"challenge_token": challenge["challenge_token"]}
    assert (await client.post(OAUTH + "/handoff", json=browser)).status_code == 401
    response = await verify(client, browser["challenge_token"], sent[0])
    assert response.status_code == 200
    auth = {"Authorization": "Bearer " + response.json()["access_token"]}
    result = await client.post(AUTH + "/mfa/disable", headers=auth, json=register_payload)
    assert result.status_code == 403


async def test_oauth_handoff_is_one_use_and_requires_second_factor(
    client, register_payload, monkeypatch
):
    sent = production_mail(monkeypatch, allow_signup=True)
    fake_profile(monkeypatch, register_payload)
    result = await oauth(client)
    assert result.status_code == 200 and len(sent) == 1
    original = result.json()["challenge_token"]
    handoff = await client.post(OAUTH + "/handoff", json={"challenge_token": original})
    assert handoff.status_code == 200 and handoff.headers["cache-control"] == "no-store"
    pair = handoff.json()["pairing_code"]
    assert len(pair) == 12 and pair.isalnum()
    assert (await verify(client, original, sent[0])).status_code == 401
    assert (await client.post(OAUTH + "/claim", json={"pairing_code": "0" * 12})).status_code == 401
    grouped = "-".join(pair[i:i + 4] for i in range(0, 12, 4)).lower()
    claimed = await client.post(OAUTH + "/claim", json={"pairing_code": grouped})
    assert claimed.status_code == 200 and claimed.headers["cache-control"] == "no-store"
    assert claimed.json()["primary_method"] == "email" and claimed.json()["dev_code"] is None
    assert "access_token" not in claimed.json() and len(sent) == 1
    assert (await client.post(OAUTH + "/claim", json={"pairing_code": pair})).status_code == 401
    mobile = claimed.json()["challenge_token"]
    assert (await client.post(OAUTH + "/handoff", json={"challenge_token": mobile})).status_code == 401
    assert (await verify(client, original, sent[0])).status_code == 401
    assert (await verify(client, mobile, sent[0])).status_code == 200
    assert (await verify(client, mobile, sent[0])).status_code == 401


async def test_pairing_expires_with_mfa_window(client, register_payload, monkeypatch):
    production_mail(monkeypatch, allow_signup=True)
    fake_profile(monkeypatch, register_payload)
    original = (await oauth(client)).json()["challenge_token"]
    handoff = await client.post(OAUTH + "/handoff", json={"challenge_token": original})
    db_gen = app.dependency_overrides[get_db]()
    session = await db_gen.__anext__()
    try:
        await session.execute(
            update(MfaLoginChallenge).values(expires_at=datetime.now(UTC) - timedelta(seconds=1))
        )
        await session.commit()
    finally:
        await db_gen.aclose()
    pair = handoff.json()["pairing_code"]
    assert (await client.post(OAUTH + "/claim", json={"pairing_code": pair})).status_code == 401


async def test_authenticator_enrollment_prevents_email_downgrade_and_replay(
    client, register_payload, monkeypatch
):
    tokens = await register_and_login(client, register_payload)
    auth = {"Authorization": "Bearer " + tokens["access_token"]}
    sent = production_mail(monkeypatch)
    pending = (await client.post(AUTH + "/login", json=register_payload)).json()["challenge_token"]
    enrollment = await client.post(AUTH + "/mfa/enroll", headers=auth)
    assert enrollment.headers["cache-control"] == "no-store"
    totp = pyotp.TOTP(enrollment.json()["secret"])
    before = datetime.now(UTC) - timedelta(seconds=30)
    activated = await client.post(AUTH + "/mfa/activate", headers=auth, json={"code": totp.at(before)})
    assert activated.status_code == 200
    assert (await verify(client, pending, sent[0])).status_code == 401
    login = (await client.post(AUTH + "/login", json=register_payload)).json()
    assert login["primary_method"] == "totp" and login["totp_available"]
    assert len(sent) == 1 and login["dev_code"] is None
    resend = await client.post(AUTH + "/mfa/resend", json={"challenge_token": login["challenge_token"]})
    assert resend.status_code == 409 and len(sent) == 1
    now = totp.now()
    assert (await verify(client, login["challenge_token"], now)).status_code == 200
    again = (await client.post(AUTH + "/login", json=register_payload)).json()["challenge_token"]
    assert (await verify(client, again, now)).status_code == 401
    old_codes = activated.json()["recovery_codes"]
    assert (await client.post(AUTH + "/mfa/recovery-codes", headers=auth)).status_code == 422
    renewed = await client.post(AUTH + "/mfa/recovery-codes", headers=auth, json={"code": old_codes[0]})
    assert renewed.status_code == 200 and renewed.headers["cache-control"] == "no-store"
    assert (await verify(client, again, old_codes[1])).status_code == 401
    assert (await verify(client, again, renewed.json()["recovery_codes"][0])).status_code == 200


async def test_delivery_failure_preserves_old_challenge_and_blocks_inline_deletion(
    client, register_payload, monkeypatch
):
    tokens = await register_and_login(client, register_payload)
    auth = {"Authorization": "Bearer " + tokens["access_token"]}
    sent = production_mail(monkeypatch)
    pending = (await client.post(AUTH + "/login", json=register_payload)).json()["challenge_token"]

    async def unavailable(*_):
        return False

    monkeypatch.setattr("app.account.email.send_login_mfa_code", unavailable)
    monkeypatch.setattr("app.account.service.send_deletion_code", unavailable)
    resend = await client.post(AUTH + "/mfa/resend", json={"challenge_token": pending})
    assert resend.status_code == 503 and "dev_code" not in resend.json()
    assert (await verify(client, pending, sent[0])).status_code == 200
    delete = await client.post("/v1/account/delete/request", headers=auth)
    assert delete.status_code == 503 and "code" not in delete.json()

ORIGIN = {"Origin": "https://woneyai.vercel.app"}
GOOGLE = OAUTH + "/google"


@pytest.fixture
def sign_google(monkeypatch, register_payload):
    settings = get_settings()
    monkeypatch.setattr(settings, "google_oauth_client_id", "google-web-fixture")
    monkeypatch.setattr(settings, "google_oauth_client_secret", None)
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key(), as_dict=True)
    # Each test signs with a new fixture key. Isolate PyJWT's client cache too.
    monkeypatch.setattr(google_identity, "_google_keys", jwt.PyJWKClient("https://fixture.invalid/keys"))
    monkeypatch.setattr(
        google_identity._google_keys, "fetch_data", lambda: {"keys": [{**jwk, "kid": "fixture"}]}
    )

    def sign(nonce, **overrides):
        now = int(time.time())
        claims = {
            "sub": "google-user", "email": register_payload["email"],
            "email_verified": True, "iat": now, "exp": now + 600,
            "iss": "https://accounts.google.com", "aud": settings.google_oauth_client_id,
            "nonce": nonce, **overrides,
        }
        return jwt.encode(claims, key, algorithm="RS256", headers={"kid": "fixture"})

    return sign


async def nonce(client):
    response = await client.post(GOOGLE + "/nonce", headers=ORIGIN, json={})
    assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
    return response.json()["nonce"]


async def submit(client, token):
    return await client.post(GOOGLE + "/id-token", headers=ORIGIN, json={"credential": token})


async def test_verified_linked_google_skips_only_email(client, monkeypatch, sign_google):
    sent = production_mail(monkeypatch, allow_signup=True)

    async def login(*, mobile=False):
        result = await client.post(
            GOOGLE + "/id-token", headers=ORIGIN,
            json={"credential": sign_google(await nonce(client)), "mobile": mobile},
        )
        assert result.status_code == 200
        return result.json()

    assert (await login())["primary_method"] == "email"
    # An uncompleted signup cannot be used to skip the first email challenge.
    retry = await login()
    assert retry["primary_method"] == "email" and len(sent) == 2
    assert (await verify(client, retry["challenge_token"], sent[-1])).status_code == 200
    monkeypatch.setattr(get_settings(), "beta_signups_enabled", False)
    token = (await login())["access_token"]
    assert len(sent) == 2
    browser = await login(mobile=True)
    assert browser["primary_method"] == "pair" and "access_token" not in browser
    handoff = {"challenge_token": browser["challenge_token"]}
    assert (await client.post(AUTH + "/mfa/resend", json=handoff)).status_code == 401
    assert (await verify(client, browser["challenge_token"], sent[-1])).status_code == 401
    code = (await client.post(OAUTH + "/handoff", json=handoff)).json()["pairing_code"]
    assert (await client.post(OAUTH + "/handoff", json=handoff)).status_code == 401
    claim = await client.post(OAUTH + "/claim", json={"pairing_code": code, "accepts_session": True})
    assert claim.json()["access_token"] and claim.json()["refresh_token"]
    assert (await client.post(OAUTH + "/claim", json={"pairing_code": code})).status_code == 401

    another = {"challenge_token": (await login(mobile=True))["challenge_token"]}
    code = (await client.post(OAUTH + "/handoff", json=another)).json()["pairing_code"]
    headers = {"Authorization": "Bearer " + token}
    secret = (await client.post(AUTH + "/mfa/enroll", headers=headers)).json()["secret"]
    activated = await client.post(
        AUTH + "/mfa/activate", headers=headers, json={"code": pyotp.TOTP(secret).now()}
    )
    assert activated.status_code == 200
    assert (await client.post(OAUTH + "/claim", json={"pairing_code": code})).status_code == 401
    for mobile in (False, True):
        challenge = await login(mobile=mobile)
        assert challenge["primary_method"] == "totp" and "access_token" not in challenge
    assert len(sent) == 2


async def test_older_mobile_clients_still_receive_an_email_challenge(client, monkeypatch, sign_google):
    sent = production_mail(monkeypatch, allow_signup=True)
    signup = await submit(client, sign_google(await nonce(client)))
    assert (await verify(client, signup.json()["challenge_token"], sent[0])).status_code == 200
    browser = await client.post(
        GOOGLE + "/id-token", headers=ORIGIN,
        json={"credential": sign_google(await nonce(client)), "mobile": True},
    )
    handoff = {"challenge_token": browser.json()["challenge_token"]}
    code = (await client.post(OAUTH + "/handoff", json=handoff)).json()["pairing_code"]
    assert len(sent) == 1
    result = (await client.post(OAUTH + "/claim", json={"pairing_code": code})).json()
    assert result["primary_method"] == "email" and len(sent) == 2
    assert "access_token" not in result
    assert (await verify(client, result["challenge_token"], sent[-1])).status_code == 200
    assert (await client.post(OAUTH + "/claim", json={"pairing_code": code})).status_code == 401


async def test_google_popup_existing_verified_password_user_still_requires_mfa(
    client, monkeypatch, sign_google, register_payload
):
    await register_and_login(client, register_payload)
    sent = production_mail(monkeypatch)
    auth = await client.get(OAUTH + "/providers", headers=ORIGIN)
    google = next(p for p in auth.json()["providers"] if p["id"] == "google")
    assert google["enabled"] and google["auth_url"] is None
    assert google["client_id"] == "google-web-fixture"
    assert not auth.json()["email_signup_available"]
    identity = sign_google(await nonce(client))
    response = await submit(client, identity)
    assert response.status_code == 200 and response.json()["mfa_required"]
    assert response.json()["can_link_google"] is True
    assert "access_token" not in response.json() and len(sent) == 1
    assert (await submit(client, identity)).status_code == 401
    assert len(sent) == 1
    verified = await verify(client, response.json()["challenge_token"], sent[0])
    assert verified.status_code == 200
    db_gen = app.dependency_overrides[get_db]()
    session = await db_gen.__anext__()
    try:
        user = (await session.scalars(select(User))).one()
        assert user.oauth_provider is None and user.oauth_subject is None
        assert user.password_hash is not None
    finally:
        await db_gen.aclose()


@pytest.mark.parametrize("mobile", [False, True])
async def test_google_link_needs_fresh_verification_and_explicit_choice(
    client, monkeypatch, sign_google, register_payload, mobile
):
    await register_and_login(client, register_payload)
    sent = production_mail(monkeypatch)
    identity = sign_google(await nonce(client))
    challenge = (await submit(client, identity)).json()
    assert challenge["can_link_google"] and "google-user" not in str(challenge)
    if mobile:
        browser = {"challenge_token": challenge["challenge_token"]}
        handoff = (await client.post(OAUTH + "/handoff", json=browser)).json()
        challenge = (await client.post(OAUTH + "/claim", json={
            "pairing_code": handoff["pairing_code"], "accepts_session": True,
        })).json()
        assert challenge["can_link_google"] and "access_token" not in challenge
    previous = challenge["challenge_token"]
    challenge = (await client.post(AUTH + "/mfa/resend", json={"challenge_token": previous})).json()
    assert challenge["can_link_google"] and len(sent) == 2
    assert (await verify(client, previous, sent[0])).status_code == 401
    payload = {"challenge_token": challenge["challenge_token"], "code": sent[-1], "link_google": True}
    bad = {**payload, "code": "000001" if sent[-1] != "000001" else "000002"}
    assert (await client.post(AUTH + "/mfa/verify", json=bad)).status_code == 401
    db_gen = app.dependency_overrides[get_db]()
    db = await db_gen.__anext__()
    try:
        assert (await db.scalar(select(User))).oauth_subject is None
        assert (await client.post(AUTH + "/mfa/verify", json=payload)).status_code == 200
        assert (await client.post(AUTH + "/mfa/verify", json=payload)).status_code == 401
        assert (await submit(client, identity)).status_code == 401
        db.expire_all()
        linked = await db.scalar(select(User))
        assert linked.oauth_provider == "google" and linked.oauth_subject == "google-user"
        assert linked.password_hash
        assert (await db.scalar(select(MfaLoginChallenge.pending_google_link).where(
            MfaLoginChallenge.pending_google_link.is_not(None)
        ))) is None
    finally:
        await db_gen.aclose()
    direct = (await submit(client, sign_google(await nonce(client)))).json()
    assert direct["access_token"] and len(sent) == 2
    alternate = sign_google(await nonce(client), sub="other-user")
    assert (await submit(client, alternate)).status_code == 409
    password = (await client.post(AUTH + "/login", json=register_payload)).json()
    assert password["primary_method"] == "email" and not password["can_link_google"]


async def test_google_link_cannot_be_forged_by_password_login(client, register_payload):
    await register_and_login(client, register_payload)
    challenge = (await client.post(AUTH + "/login", json=register_payload)).json()
    assert not challenge["can_link_google"]
    forged = {"challenge_token": challenge["challenge_token"], "code": challenge["dev_code"],
              "link_google": True, "subject": "not-from-google"}
    assert (await client.post(AUTH + "/mfa/verify", json=forged)).status_code == 409
    assert (await client.post(AUTH + "/mfa/verify", json=forged)).status_code == 401


async def test_google_link_rolls_back_if_session_cannot_be_created(
    client, monkeypatch, sign_google, register_payload
):
    await register_and_login(client, register_payload)
    sent = production_mail(monkeypatch)
    pending = (await submit(client, sign_google(await nonce(client)))).json()

    async def unavailable(*_, **_kwargs):
        raise HTTPException(503, "Unavailable")

    monkeypatch.setattr("app.auth.service.issue_token_pair", unavailable)
    result = await client.post(AUTH + "/mfa/verify", json={
        "challenge_token": pending["challenge_token"], "code": sent[0], "link_google": True,
    })
    assert result.status_code == 503
    db_gen = app.dependency_overrides[get_db]()
    db = await db_gen.__anext__()
    try:
        user = await db.scalar(select(User))
        assert user.oauth_subject is None and user.oauth_provider is None
    finally:
        await db_gen.aclose()


async def test_google_link_keeps_totp_required(client, monkeypatch, sign_google, register_payload):
    tokens = await register_and_login(client, register_payload)
    headers = {"Authorization": "Bearer " + tokens["access_token"]}
    secret = (await client.post(AUTH + "/mfa/enroll", headers=headers)).json()["secret"]
    activation = await client.post(
        AUTH + "/mfa/activate", headers=headers, json={"code": pyotp.TOTP(secret).now()}
    )
    sent = production_mail(monkeypatch)
    challenge = (await submit(client, sign_google(await nonce(client)))).json()
    assert challenge["can_link_google"] and challenge["primary_method"] == "totp"
    verified = await client.post(AUTH + "/mfa/verify", json={
        "challenge_token": challenge["challenge_token"],
        "code": activation.json()["recovery_codes"][0], "link_google": True,
    })
    assert verified.status_code == 200
    subsequent = (await submit(client, sign_google(await nonce(client)))).json()
    assert not subsequent["can_link_google"] and subsequent["primary_method"] == "totp"
    assert "access_token" not in subsequent and not sent


@pytest.mark.parametrize("change", ["other_owner", "email_changed", "already_linked"])
async def test_google_link_rechecks_ownership_after_challenge(
    client, monkeypatch, sign_google, register_payload, change
):
    await register_and_login(client, register_payload)
    sent = production_mail(monkeypatch)
    pending = (await submit(client, sign_google(await nonce(client)))).json()
    db_gen = app.dependency_overrides[get_db]()
    db = await db_gen.__anext__()
    try:
        if change == "other_owner":
            db.add(User(email="different@example.org", display_name="Demo",
                        oauth_provider="google", oauth_subject="google-user"))
        elif change == "already_linked":
            await db.execute(update(User).values(oauth_provider="apple", oauth_subject="apple-user"))
        else:
            await db.execute(update(User).values(email="different@example.org"))
        await db.commit()
    finally:
        await db_gen.aclose()
    body = {"challenge_token": pending["challenge_token"], "code": sent[0], "link_google": True}
    assert (await client.post(AUTH + "/mfa/verify", json=body)).status_code == 409
    assert (await client.post(AUTH + "/mfa/verify", json=body)).status_code == 401


async def test_google_popup_checks_origin_signer_claims_expiry_and_signup(
    client, monkeypatch, sign_google, register_payload
):
    sent = production_mail(monkeypatch)
    assert (await client.post(GOOGLE + "/nonce", json={})).status_code == 403
    n = await nonce(client)
    valid = sign_google(n)
    wrong_origin = {"Origin": "https://example.org"}
    assert (await client.post(GOOGLE + "/id-token", headers=wrong_origin, json={"credential": valid})).status_code == 403
    for invalid in [
        sign_google(n, aud="other"), sign_google(n, azp="other"), sign_google(n, exp=1),
        sign_google(n, email_verified=False), sign_google(n, iss="other"),
        sign_google("x" * 43), "malformed",
    ]:
        assert (await submit(client, invalid)).status_code == 401
    assert (await submit(client, valid)).status_code == 503
    assert not sent
    monkeypatch.setattr(get_settings(), "beta_signups_enabled", True)
    # A password address reserved without having completed MFA cannot be claimed by Google.
    assert (await client.post(AUTH + "/register", json=register_payload)).status_code == 201
    assert (await submit(client, sign_google(await nonce(client)))).status_code == 409
    assert not sent
    signed = sign_google(await nonce(client), email="new@example.org")
    db_gen = app.dependency_overrides[get_db]()
    session = await db_gen.__anext__()
    try:
        await session.execute(
            update(GoogleLoginNonce).values(expires_at=datetime.now(UTC) - timedelta(seconds=1))
        )
        await session.commit()
    finally:
        await db_gen.aclose()
    assert (await submit(client, signed)).status_code == 401
    new_account = await submit(client, sign_google(await nonce(client), email="new@example.org"))
    assert new_account.status_code == 200 and len(sent) == 1
    assert (await verify(client, new_account.json()["challenge_token"], sent[0])).status_code == 200
    # Different subjects never take over a bound identity, even with a verified matching email.
    different = sign_google(await nonce(client), email="new@example.org", sub="different")
    assert (await submit(client, different)).status_code == 409
    assert len(sent) == 1
