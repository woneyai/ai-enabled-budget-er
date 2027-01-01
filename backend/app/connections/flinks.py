"""Flinks banking API client (Canadian aggregator, covers banks and fintechs
like Neo Financial and EQ Bank).

Private logins must first be attested by a signed Connect webhook. Exchange
the approved login for a requestId via /Authorize and retrieve only the
approved accounts. Toolbox is isolated and never supports DeleteCard.
"""

import asyncio
import hashlib
import json
import logging
import re
import time
import uuid
from dataclasses import dataclass, field, replace
from datetime import UTC, date, datetime
from typing import Any
from urllib.parse import quote, urlencode

import httpx

from app.connections.provider import (
    ProviderAccount,
    ProviderError,
    ProviderSnapshot,
    ProviderTransaction,
    currency_code,
    decimal_or_none,
)
from app.core.config import get_settings

_POLL_INTERVAL_SECONDS = 10
_MAX_POLLS = 3
_PENDING_LIFETIME = 30 * 60
logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class FlinksLogin:
    """Instance binding and short-lived work state inside the encrypted bank field."""

    instance: str
    login_id: str = field(repr=False)
    job: str | None = field(default=None, repr=False)
    started: int = 0
    accounts: tuple[str, ...] = field(default=(), repr=False)
    # Direct refresh can authorize without a challenge. That requestId is
    # ready for the initial POST, unlike a previously submitted async job.
    authorized: bool = False

    @property
    def toolbox(self) -> bool:
        return self.instance.startswith("https://toolbox-api.private.fin.ag/v3/")

    def encode(self) -> str:
        return "flinks:" + json.dumps([
            self.instance, self.login_id, self.job, self.started, self.accounts, self.authorized,
        ])

    def clear_job(self) -> "FlinksLogin":
        return replace(self, job=None, started=0, authorized=False)

    @classmethod
    def unpack(cls, stored: str) -> "FlinksLogin":
        # Also decode old four-field Toolbox credentials for local disconnect
        # after a configuration change. Never use the stored URL for networking.
        if stored.startswith("flinks:"):
            try:
                login = cls(*json.loads(stored[7:]))
                if isinstance(login.instance, str) and str(uuid.UUID(login.login_id)) == login.login_id:
                    return replace(login, accounts=tuple(login.accounts))
            except (TypeError, ValueError, AttributeError):
                pass
        raise ProviderError("This connection belongs to a different Flinks setup.")


class FlinksPending(ProviderError):
    def __init__(self, login: FlinksLogin):
        super().__init__("Flinks is preparing your transactions.", code="FLINKS_PENDING")
        self.login = login


def _safe_id(value: object) -> str:
    key = str(value)
    return key if len(key) <= 64 else hashlib.sha256(key.encode()).hexdigest()


def _account_type(raw: dict) -> str:
    # Flinks uses LoanPersonal as well as human-readable product names.
    # Prefer provider classifications and never infer debt from a nickname suffix.
    for key in ("Type", "AccountType", "Category", "Title"):
        normalized = re.sub(r"[^a-z]", "", str(raw.get(key) or "").lower())
        if normalized in {"credit", "creditcard", "creditline", "lineofcredit", "heloc"} or (
            key != "Title" and normalized.endswith(("creditcard", "lineofcredit"))
        ):
            return "credit"
        if normalized in {"loan", "loans", "mortgage", "mortgages", "personalloan"} or (
            key != "Title" and (
                normalized.startswith(("loan", "mortgage"))
                or normalized.endswith(("loan", "mortgage"))
            )
        ):
            return "loan"
        if normalized in {"checking", "chequing"}:
            return "chequing"
        if normalized in {"saving", "savings"}:
            return "savings"
        if normalized in {"investment", "investments", "brokerage"}:
            return "investment"
    for value in (raw.get("Type"), raw.get("Category")):
        if isinstance(value, str) and value.strip().lower() not in {"", "unknown", "operations"}:
            return value.strip()[:40]
    if str(raw.get("Title") or "").strip().lower() == "business account":
        return "business"
    return "other"



class FlinksProvider:
    def __init__(self) -> None:
        settings = get_settings()
        self._iframe = settings.flinks_connect_url
        self._test = settings.flinks_mode == "test"
        self._base = (
            f"{settings.flinks_base_url.strip().lower().rstrip('/')}/v3/"
            f"{settings.flinks_customer_id.strip().lower()}/BankingServices"
        )
        self._auth_key = settings.flinks_auth_key
        self._api_key = settings.flinks_api_key
        self._days = settings.flinks_days_of_transactions

    @property
    def instance(self) -> str:
        return self._base

    def bind(self, login_id: str, accounts: tuple[str, ...] = ()) -> FlinksLogin:
        if not self._iframe:
            raise ProviderError("Flinks is unavailable. Import a statement instead.")
        if not self._test and not accounts:
            raise ProviderError("Confirm your selected accounts with Flinks first.")
        return FlinksLogin(self._base, str(uuid.UUID(login_id)), accounts=accounts)

    def decode(self, stored: str) -> FlinksLogin:
        # Untagged, pre-integration rows have no provable issuing instance.
        # Never send a real bank login to a public test instance or vice versa.
        login = FlinksLogin.unpack(stored)
        if self._iframe and login.instance == self._base and (self._test or login.accounts):
            return login
        raise ProviderError("This connection belongs to a different Flinks setup.")

    async def delete_card(self, login: FlinksLogin) -> None:
        # Allow revocation when *new* linking is paused. Never delete a public
        # test login or trust a host/customer supplied in the stored credential.
        if (login.toolbox or self._test or not login.accounts or login.instance != self._base
                or not self._api_key or not re.fullmatch(
                    r"https://[a-z0-9-]+-api\.private\.fin\.ag/v3/[a-f0-9-]{36}/BankingServices", self._base
                )):
            raise ProviderError("This connection needs its original private Flinks setup to disconnect.")
        try:
            async with httpx.AsyncClient(timeout=20, trust_env=False) as client:
                response = await client.delete(
                    f"{self._base}/DeleteCard/{uuid.UUID(login.login_id)}",
                    headers={"x-api-key": self._api_key, "Content-Type": "application/json"},
                )
                if response.status_code == 200 and response.json().get("StatusCode") == 200:
                    return
        except (httpx.HTTPError, ValueError, AttributeError):
            pass
        raise ProviderError("Flinks hasn’t confirmed the disconnect. Please try again later.")

    async def _call(self, client: httpx.AsyncClient, path: str, *, token=None, body=None, poll=False):
        if not self._iframe:
            raise ProviderError("Flinks is unavailable. Import a statement instead.")
        headers = {"Accept": "application/json", "Content-Type": "application/json"}
        if token:
            headers["flinks-auth-key"] = token
        else:
            headers["x-api-key"] = self._api_key
        try:
            response = await client.request("GET" if poll else "POST", self._base + path,
                                            json=body, headers=headers)
            data = response.json() if response.content else {}
        except (httpx.HTTPError, ValueError):
            logger.warning("Flinks %s transport or format error", path.split("/")[1])
            raise ProviderError("Flinks could not be reached. Try again later.") from None
        if not isinstance(data, dict):
            raise ProviderError("Flinks returned an incomplete response.")
        code = data.get("FlinksCode")
        # A 203 may include a challenge and RequestId used to reopen Connect.
        if response.status_code != 203 and code in (
            "INVALID_LOGIN", "MFA_REQUIRED", "QUESTION_REQUIRED", "INVALID_PASSWORD",
            "INVALID_SECURITY_RESPONSE", "LOGIN_NOT_FOUND", "LOGIN_DISABLED",
        ):
            raise ProviderError("Reconnect your bank with Flinks.", code="FLINKS_LOGIN_REQUIRED")
        if response.status_code not in (200, 202, 203):
            reason = code if code in ("INVALID_TOKEN", "INVALID_REQUEST", "UNAUTHORIZED",
                                      "SESSION_EXPIRED", "INVALID_REQUEST_ID") else "rejected"
            logger.warning("Flinks %s HTTP %d %s", path.split("/")[1], response.status_code, reason)
            raise ProviderError("Flinks could not complete the request. Try connecting again.")
        return response.status_code, data

    async def _token(self, client):
        _, payload = await self._call(client, "/GenerateAuthorizeToken", token=self._auth_key)
        token = payload.get("Token")
        if not token or not isinstance(token, str):
            raise ProviderError("Flinks could not start a session. Please try again.")
        return token

    async def _authorize(self, client, login_id: str, *, reconnect=False):
        body = {"LoginId": login_id, "MostRecentCached": not reconnect}
        if reconnect:
            body.update(Save=True, directRefresh=True)
        status, payload = await self._call(
            client, "/Authorize", token=await self._token(client), body=body,
        )
        request_id = payload.get("RequestId")
        if (status not in (200, 203) or not isinstance(request_id, str)
                or not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", request_id)):
            raise ProviderError("Flinks could not authorize this account.")
        return status, request_id

    async def portal(
        self, login: FlinksLogin | None = None, *, tag: str | None = None,
    ) -> str | FlinksLogin:
        async with httpx.AsyncClient(timeout=25, trust_env=False) as client:
            params = {"closeEnable": "true", "jsRedirect": "true"}
            if self._test:
                params["demo"] = "true"
            else:
                if not ((login and login.accounts) or (not login and tag)):
                    raise ProviderError("Open a new Flinks session to continue.")
                params.update(
                    consentEnable="true", accountSelectorEnable="true", accountSelectorMultiple="true",
                    showAllAccounts="true", fetchAllAccounts="false", scheduleRefresh="false",
                    daysOfTransactions=self._days, withTransactions="true", detailsAndStatementEnable="false",
                )
                if tag:
                    params["tag"] = tag
                if login:
                    params["resumeSelectedAccounts"] = ",".join(login.accounts)
            if login:
                status, request_id = await self._authorize(client, login.login_id, reconnect=True)
                if status == 200:
                    return replace(login, job=request_id, started=int(time.time()), authorized=True)
                params["requestId"] = request_id
            params["authorizeToken"] = await self._token(client)
            return f"{self._iframe}?{urlencode(params)}"

    async def fetch_snapshot(self, stored: str) -> ProviderSnapshot:
        login = self.decode(stored)
        age = time.time() - login.started
        polling = bool(login.job and not login.authorized and 0 <= age < _PENDING_LIFETIME)
        try:
            async with asyncio.timeout(70), httpx.AsyncClient(timeout=22, trust_env=False) as client:
                if polling:
                    status, payload = 202, {}
                else:
                    if login.authorized and login.job and 0 <= age < 8 * 60:
                        request_id = login.job
                    else:
                        status, request_id = await self._authorize(client, login.login_id)
                        if status == 203:
                            raise ProviderError("Reconnect with Flinks.", code="FLINKS_LOGIN_REQUIRED")
                    login = replace(login, job=request_id, started=int(time.time()), authorized=False)
                    status, payload = await self._call(
                        client, "/GetAccountsDetail", body={
                            "RequestId": request_id,
                            "WithAccountIdentity": False,
                            "WithKYC": False,
                            "WithTransactions": True,
                            "DaysOfTransactions": self._days,
                            **({"AccountsFilter": list(login.accounts)} if login.accounts else {}),
                        },
                    )
                for attempt in range(_MAX_POLLS):
                    if status != 202:
                        break
                    if attempt or not polling:
                        await asyncio.sleep(_POLL_INTERVAL_SECONDS)
                    status, payload = await self._call(
                        client, f"/GetAccountsDetailAsync/{quote(login.job, safe='')}", poll=True
                    )
        except TimeoutError:
            if login.job:
                raise FlinksPending(login) from None
            raise ProviderError("Flinks is taking too long. Try again shortly.") from None
        if status == 202:
            raise FlinksPending(login)
        if status != 200:
            raise ProviderError("Reconnect your bank with Flinks.", code="FLINKS_LOGIN_REQUIRED")
        if not self._test:
            # Require the echoed authorization and exact signed selection on
            # every pull, including resumed async jobs, before parsing any data.
            try:
                returned = tuple(sorted(str(uuid.UUID(a["Id"])) for a in payload["Accounts"]))
                matches = (str(uuid.UUID(payload["Login"]["Id"])) == login.login_id
                           and payload["RequestId"] == login.job and returned == login.accounts)
            except (KeyError, TypeError, ValueError, AttributeError):
                matches = False
            if not matches:
                raise ProviderError("Flinks couldn’t confirm the selected accounts. Reconnect your bank.",
                                    code="FLINKS_LOGIN_REQUIRED")
        snapshot = _parse_snapshot(login.job or "", payload)
        if not snapshot.accounts:
            raise ProviderError("Flinks returned no accounts. Try syncing again.")
        if self._test:
            name = str(snapshot.institution_name or "").lower().replace(" ", "")
            if name != "flinkscapital":
                raise ProviderError("Only Flinks Capital is supported in Toolbox.")
            snapshot.institution_name = "Flinks Capital"
        return snapshot


def _parse_transaction(raw: dict[str, Any], currency: str) -> ProviderTransaction | None:
    external_id = raw.get("Id")
    raw_date = raw.get("Date")
    if not external_id or not raw_date or raw.get("Pending") or raw.get("IsPending"):
        return None
    credit = decimal_or_none(raw.get("Credit"))
    debit = decimal_or_none(raw.get("Debit"))
    if credit and debit:
        return None
    try:
        when = date.fromisoformat(str(raw_date)[:10])
    except ValueError:
        return None
    if credit is not None and (credit or not debit):
        amount = credit
    elif debit is not None:
        amount = -abs(debit)
    else:
        return None
    return ProviderTransaction(
        external_id=_safe_id(external_id),
        date=when,
        description=str(raw.get("Description") or "Transaction")[:500],
        amount=amount,
        currency=currency,
        balance=decimal_or_none(raw.get("Balance")),
    )


def _parse_snapshot(request_id: str, payload: dict[str, Any]) -> ProviderSnapshot:
    accounts: list[ProviderAccount] = []
    for raw in payload.get("Accounts") or []:
        external_id = raw.get("Id")
        if not external_id:
            continue
        currency = currency_code(raw.get("Currency"))
        balance = decimal_or_none((raw.get("Balance") or {}).get("Current"))
        transactions = [
            parsed
            for t in raw.get("Transactions") or []
            if (parsed := _parse_transaction(t, currency)) is not None
        ]
        category = _account_type(raw)
        if category in {"credit", "loan"} and balance is not None:
            balance = -abs(balance)
        accounts.append(
            ProviderAccount(
                external_id=_safe_id(external_id),
                name=str(raw.get("Title") or raw.get("Type") or raw.get("Category") or "Account")[:120],
                type=category[:40],
                currency=currency,
                balance=balance,
                masked_number=str(raw.get("AccountNumber") or "")[-4:] or None,
                transactions=transactions,
            )
        )
    as_of = None
    raw_login = payload.get("Login")
    if isinstance(raw_login, dict) and isinstance(raw_login.get("LastRefresh"), str):
        try:
            observed = datetime.fromisoformat(raw_login["LastRefresh"])
            if observed.tzinfo is not None and observed <= datetime.now(UTC):
                as_of = observed.astimezone(UTC)
        except (ValueError, OverflowError):
            pass
    return ProviderSnapshot(
        request_id=request_id,
        institution_name=str(payload.get("Institution") or payload.get("InstitutionName") or "")[:120] or None,
        accounts=accounts,
        as_of=as_of,
    )
