"""Select local numbers for a conversation. Lack of evidence is a valid outcome."""

import json
import re
import uuid
from decimal import ROUND_CEILING, Decimal

from fastapi import HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.assistant.evidence import _CURRENCY, _MONTH, _PERIOD, _result, _window, evidence_for
from app.assistant.generated import Evidence, Fact
from app.assistant.models import ChatMemory
from app.assistant.offline import _money, offline_request
from app.assistant.tools import run_tool


# Never substitute a time window from an earlier, unrelated topic. A request to
# rephrase the last answer can be skipped when recovering the original question.
_REPHRASE = re.compile(
    r"^(?:(?:can|could|would) you |please )?(?:explain (?:it|that|this)|"
    r"simplify\b|say (?:that|it) again|walk me through (?:it|that)|"
    r"(?:that|this|it) (?:feels|sounds|seems) (?:overwhelming|confusing)|"
    r"(?:i do not|i don't) (?:get|understand) (?:it|that)|in simpler terms)\b"
)
_CORRECTION = re.compile(
    r"^(?:actually|make (?:that|it)|change (?:that|it) to|instead|i meant|"
    r"can we (?:try|do)|let['’]?s (?:try|do|change)|how about|what about|what if|and)\b"
)
_NUMBERS = "one two three four five six seven eight nine ten eleven twelve".split()
_DURATION = re.compile(r"\b(\d{1,3}|" + "|".join(_NUMBERS) + r")[ -]months?\b")
_AMOUNT = re.compile(
    r"(?<![\w.,+\-])(?:\$\s*)?(\d{1,3}(?:,\d{3}){1,2}|\d{1,7})(?:\.(\d{1,2}))?(k)?"
    r"(?!\w|[,.]\d|[\s-]*(?:%|months?|years?|weeks?|days?))"
)
_SAVING = re.compile(r"\b(?:save(?: up)?|saving(?:s)?(?: goal)?|put aside|set aside|put away|target)\b")
_RENT = re.compile(r"\brent\b")
_MOVE = re.compile(r"\b(?:moving out|move out|live (?:alone|on my own))\b")
_HYPOTHETICAL = re.compile(r"\b(?:if|suppose|imagine|instead|could|would|afford|proposed|future|new)\b")
_PAID = re.compile(r"\b(?:i paid|we paid|my rent was|our rent was)\b")
_NOT_MONTHLY = re.compile(
    r"\b(?:(?:per|each|every|a) (?:week|year|day|fortnight)|weekly|annual\w*|yearly|daily)\b|/(?:wk|yr|week|year|day)"
)
_NOT_TOTAL = re.compile(r"\b(?:already|interest|apr|apy|invest\w*|return|remaining|saved)\b|/mo|%")
_INSTALLMENT = re.compile(r"\dk?\s*(?:(?:[a-z]{3}|dollars?)\s+)?(?:per|each|every|a) month\b|\dk?\s*monthly\b")
_GREETING = re.compile(r"(?:(?:hi|hello|hey)[,! ]+)?how (?:are you|is it) (?:doing|going)[?.! ]*")


def _amount(text: str) -> Decimal | None:
    matches = list(_AMOUNT.finditer(text))
    if len(matches) != 1:
        return None
    number, fraction, suffix = matches[0].groups()
    value = Decimal(number.replace(",", "") + "." + (fraction or "0"))
    return value * (1000 if suffix else 1) if value else None


def _currency(text: str, memory: ChatMemory | None) -> str | None:
    currencies = set(_CURRENCY.findall(text))
    if len(currencies) > 1 or re.search(r"[€£¥₹]|(?:\bus|\bca)\$", text):
        return None
    return next(iter(currencies)).upper() if currencies else (memory.currency if memory else "CAD")


def _saving_plan(question: str, recent: list[str], memory: ChatMemory | None) -> Evidence | None:
    # Only split an explicit lump sum. A duration-only correction may refer
    # back through other duration changes, never across a standalone question.
    target_turn = question
    if not _SAVING.search(question):
        if not _CORRECTION.match(question) and not _DURATION.fullmatch(question.strip(" ?.!,")):
            return None
        for old in recent:
            if _SAVING.search(old):
                target_turn = old
                break
            if not _DURATION.search(old) or not _CORRECTION.match(old):
                return None
    if not _SAVING.search(target_turn):
        return None
    context = f"{question} {target_turn}"
    currency = _currency(context, memory)
    spans = list(_DURATION.finditer(question))
    if (not currency or len(spans) != 1 or _NOT_TOTAL.search(context)
            or _NOT_MONTHLY.search(context) or _INSTALLMENT.search(context)):
        return None
    if target_turn != question and _amount(question) is not None:
        return None
    target = _amount(target_turn)
    length = spans[0][1]
    months = int(length) if length.isdigit() else _NUMBERS.index(length) + 1
    if not target or not 1 <= months <= 120:
        return None
    # Round up to the cent so equal monthly payments can actually meet the goal.
    monthly = (target / months).quantize(Decimal("0.01"), rounding=ROUND_CEILING)
    facts: dict[Fact, str] = {
        "TARGET": _money(target, currency),
        "MONTHS": f"{months} month{'s' if months != 1 else ''}",
        "MONTHLY_SAVING": _money(monthly, currency),
    }
    return _result("savings", "what_if", facts, list(facts), [])


async def _rent_scenario(
    db: AsyncSession, household_id: uuid.UUID, question: str, memory: ChatMemory | None, paid: str = "",
) -> Evidence | None:
    proposed = _amount(question)
    currency = _currency(f"{question} {paid}", memory)
    if (not currency or not proposed or _NOT_MONTHLY.search(question + " " + paid)
            or re.search(r"%|\b(?:by|less|more|cheaper|extra|higher|lower|increase|cut)\b", question)):
        return None
    facts: dict[Fact, str] = {"RENT": _money(proposed, currency)}
    _, args, _ = offline_request("cash flow last month")
    args["currency"] = currency
    totals = json.loads(await run_tool(db, household_id, "get_cash_summary", args))
    income, spent = Decimal(totals["income"]), Decimal(totals["spending"])
    if not income:
        return _result("cash_flow", "what_if", facts, ["RENT"], ["no_income"])
    categories = json.loads(await run_tool(db, household_id, "get_spending_summary", args))
    # Housing & Rent can include mortgages or other costs. Never assume it
    # all goes away when rent changes. Ask for clarification if uncertain.
    rent = [Decimal(c["amount"]) for c in categories
            if c["currency"] == currency and c["name"].strip().casefold() == "rent"]
    if paid:
        # A user may specify how much of last month's housing was rent. Reject
        # contradictory figures instead of subtracting unrecorded expenses.
        actual = _amount(paid)
        housing = sum(Decimal(c["amount"]) for c in categories if c["currency"] == currency
                      and c["name"].strip().casefold() in {"housing", "housing & rent"})
        if not actual or (rent and rent != [actual]) or (not rent and actual > housing):
            return _result("cash_flow", "what_if", facts, ["RENT"], ["partial"])
        rent = [actual]
    if len(rent) != 1 or not 0 < rent[0] <= spent:
        return _result("cash_flow", "what_if", facts, ["RENT"], ["partial"])
    revised = income - spent + rent[0] - proposed
    facts.update(
        PERIOD=_window(args), CURRENT_RENT=_money(rent[0], currency),
        NET=_money(income - spent, currency), REVISED_NET=_money(revised, currency),
    )
    signal = "surplus" if revised > 0 else "deficit" if revised < 0 else "even"
    return _result("cash_flow", "what_if", facts, list(facts), [signal])


async def conversational_evidence(
    db: AsyncSession, household_id: uuid.UUID, question: str, history: list[str], memory: ChatMemory | None,
) -> Evidence | None:
    """Use the caller's authenticated household and newest-first scoped history only."""
    q = question.strip().lower()
    recent = [t.strip().lower() for t in history[:5] if not _REPHRASE.match(t.strip().lower())]
    if _REPHRASE.match(q) and not (_PERIOD.search(q) or _DURATION.search(q) or _CURRENCY.search(q)):
        if not recent:
            return None
        q, recent = recent[0], recent[1:]
    if _GREETING.fullmatch(q):
        return None
    if _RENT.search(q) and _HYPOTHETICAL.search(q) and re.search(r"\d", q):
        return await _rent_scenario(db, household_id, q, memory)
    if (recent and _RENT.search(q) and _PAID.search(q) and "last month" in q and "?" not in q
            and _RENT.search(recent[0]) and _HYPOTHETICAL.search(recent[0])):
        return await _rent_scenario(db, household_id, recent[0], memory, paid=q)
    if _DURATION.search(q) and not _PERIOD.search(q) and (not _MOVE.search(q) or _SAVING.search(q)):
        return _saving_plan(q, recent, memory)
    if _CORRECTION.match(q) and (_PERIOD.search(q) or _MONTH.search(q) or _CURRENCY.search(q)):
        q = "what about " + q
    if _MOVE.search(q):
        currency = _currency(q, memory)
        if not currency:
            return None
        # Use a completed month as a reference, never an implied forecast.
        q = f"cash flow available last month {currency}"
    # The legacy category matcher treats words beginning with “fee” as charges.
    q = re.sub(r"\bfeel(?:s|ings?)?\b", "", q)
    try:
        return await evidence_for(db, household_id, q, recent, memory)
    except HTTPException as exc:
        if (exc.status_code == 422 and isinstance(exc.detail, dict)
                and exc.detail.get("code") in {"AI_NO_DATA", "AI_NEEDS_DETAIL"}):
            return None
        raise
