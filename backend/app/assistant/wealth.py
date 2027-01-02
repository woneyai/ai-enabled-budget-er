"""Canadian peer comparisons. All matching and arithmetic stay inside Woney."""

import re
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from decimal import Decimal

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.assistant.chat_filter import check_question, normalize
from app.assistant.generated import _limit, consent
from app.assistant.models import Conversation, Message
from app.assistant.privacy import redact_user_text
from app.assistant.service import _store_turn
from app.connections.models import Account, BankConnection
from app.connections.service import reported_balance
from app.households.models import HouseholdMember

# Statistics Canada SFS, 2023. https://www150.statcan.gc.ca/n1/tbl/csv/11100016-eng.zip
# Canada, net worth, estimate, 2023 dollars. Median and mean respectively.
# Individual = persons not in an economic family (v80529431/432, then +18 per band).
# Combined = economic families and unattached people (v80529419/420, then +18).
# The age of a family is the major income earner's age. No single-age percentiles.
_BANDS = (
    (35, "under 35", (70_000, 211_200), (159_100, 459_800)),
    (45, "aged 35 to 44", (168_800, 389_900), (409_300, 753_500)),
    (55, "aged 45 to 54", (310_000, 612_900), (675_800, 1_150_800)),
    (65, "aged 55 to 64", (395_000, 758_100), (873_400, 1_347_300)),
    (121, "aged 65 or older", (475_900, 849_800), (738_900, 1_204_500)),
)
_SOURCE = "Statistics Canada, table 11-10-0016-01 (2023 dollars)."
_WORTH = re.compile(r"\b(?:net[ -]?worth|wealth|net assets)\b")
_PEERS = re.compile(
    r"\b(?:my age|same age|age group|peers?|others? (?:my|at|of)|other people|people like me|"
    r"average|typical|median|benchmark|percentile|rank|canadians|stack up|age bracket|for my age)\b"
)
_AGE = re.compile(
    r"\b(?:i[' ]?m|i am|i (?:was|were)|my age is|aged?|at|turning|as a)\s+(\d{1,3})\b(?![.,]\d)"
    r"|\b(\d{1,3})[ -]?(?:years?[ -]old|yo|y/o)\b"
    r"|(?:^|, |what about |how about |canada |individual )(\d{1,3})"
    r"(?= *(?:[?.!](?!\d)|$|, |from\b|in\b|canad|individual|household))"
)
_CANADA = re.compile(r"\bcanad(?:a|ians?)\b")
_OTHER = re.compile(r"\b(?:usa?|u\.s\.a?|united states|american?|uk|britain|united kingdom|india|australia|europe|france|germany|china|japan)\b")
_PERSON = re.compile(r"\b(?:individual|personally|personal|single|just me|unattached|living alone|myself)\b")
_HOUSE = re.compile(r"\b(?:households?|famil(?:y|ies)|combined|as a couple)\b")
_MONEY = re.compile(
    r"(?<![\w.,])(-?) *((?:c(?:ad)? *)?\$|cad\b)? *(-?) *"
    r"(\d{1,3}(?:,\d{3}){1,2}|\d{1,8})(?:\.(\d{1,2}))? *(k|cad)?(?!\w|[,.]\d| *%)"
)
_FOREIGN = re.compile(r"\b(?:usd|eur|gbp|aud|nzd|jpy|cny|inr|chf|hkd)\b|us\$|[€£¥₹]")
_FOLLOW = re.compile(
    r"\b(?:gap|difference|how far|how much (?:above|below|more|less)|how do i compare|"
    r"above|below|ahead|behind|where do i stand|source|where did that|how did you|"
    r"explain (?:that|this|it)|sample|demo|use my balances)\b"
)
_OTHER_TOPIC = re.compile(
    r"\b(?:rent|salary|spend|spending|spent|costs?|transactions?|budgets?|income|expenses?|save|savings|"
    r"invest\w*|stocks?|mortgage|paycheque|debts?|loans?|card|annual|monthly|per month|earn\w*|bills?)\b"
)


@dataclass
class Comparison:
    age: int | None = None
    canada: bool | None = None
    individual: bool | None = None
    mean: bool = False
    amount: Decimal | None = None
    invalid_amount: bool = False


def _amounts(q: str) -> list[Decimal]:
    # Do not mistake age, dates, a list of balances or a salary for net worth.
    amounts = []
    for before, prefix, after, whole, fraction, suffix in _MONEY.findall(q):
        if not (prefix or suffix or re.fullmatch(r"(?:(?:use|my net worth is) )?-?[\d,.]+", q)
                and len(whole) >= 4):
            continue
        value = Decimal(whole.replace(",", "") + "." + (fraction or "0"))
        amounts.append(value * (1000 if suffix == "k" else 1) * (-1 if before or after else 1))
    return amounts


def _details(q: str, plan: Comparison) -> None:
    match = _AGE.search(q)
    if match:
        plan.age = int(next(s for s in match.groups() if s))
    if _OTHER.search(q) or re.search(r"\bnot (?:in |from )?canada\b", q):
        plan.canada = False
    elif _CANADA.search(q):
        plan.canada = True
    person, house = bool(_PERSON.search(q)), bool(_HOUSE.search(q))
    if person != house:
        if plan.individual is not None and plan.individual != person:
            plan.amount, plan.invalid_amount = None, False
        plan.individual = person
    if re.search(r"\b(?:mean|average)\b", q) and "median" not in q:
        plan.mean = True
    elif "median" in q:
        plan.mean = False
    values = _amounts(q)
    if values or _FOREIGN.search(q):
        plan.invalid_amount = len(values) != 1 or bool(_FOREIGN.search(q) or _OTHER_TOPIC.search(q))
        plan.amount = None if plan.invalid_amount else values[0]
    elif re.search(r"\b(?:sample|demo|use my balances)\b", q):
        plan.amount, plan.invalid_amount = None, False


def _starts(q: str) -> bool:
    return bool(_WORTH.search(q) and (_PEERS.search(q) or _AGE.search(q)
                or _CANADA.search(q) and re.search(r"\b(?:compare|compared|vs|versus)\b", q)))


def _related(q: str) -> bool:
    if _OTHER_TOPIC.search(q) and not _WORTH.search(q):
        return False
    return bool(any(p.search(q) for p in (
        _PEERS, _AGE, _CANADA, _OTHER, _PERSON, _HOUSE, _FOLLOW, _FOREIGN,
    )) or _amounts(q))


def _cad(value: Decimal | int) -> str:
    digits = f"{abs(value):,.2f}".removesuffix(".00")
    return ("−" if value < 0 else "") + "C$" + digits


def _gap(amount: Decimal, reference: int, statistic: str) -> str:
    delta = amount - reference
    if not delta:
        return f"matches the {statistic}"
    return f"is {_cad(abs(delta))} {'above' if delta > 0 else 'below'} the {statistic}"


def _sample(bank: BankConnection) -> bool:
    return (bank.provider == "demo"
            or bank.provider == "flinks" and bank.bank_mode == "test"
            or bank.provider == "plaid" and bank.plaid_env == "sandbox" and bank.bank_mode != "live")


async def _snapshot(db: AsyncSession, convo: Conversation, reference: int, statistic: str) -> str:
    rows = (await db.execute(
        select(Account, BankConnection).join(BankConnection, BankConnection.id == Account.connection_id)
        .where(BankConnection.household_id == convo.household_id, BankConnection.status != "disconnected",
               Account.hidden.is_(False))
    )).all()
    if not rows:
        return "There are no visible account balances to compare yet."
    # Imported transactions carry no verified closing balance. A statement
    # must neither contribute to the total nor hide the accounts we can show.
    statements = sum(b.provider == "csv" for _, b in rows)
    rows = [(a, b) for a, b in rows if b.provider != "csv"]
    if not rows:
        return "Your statements contain transactions without verified balances, so I left them out."
    note = " I excluded statements without verified balances." if statements else ""
    samples = all(_sample(bank) for _, bank in rows)
    if not samples and any(_sample(bank) for _, bank in rows):
        rows = [(a, b) for a, b in rows if not _sample(b)]
        note += " I excluded demo and test accounts."
    if not samples:
        # A household or statement total cannot establish an individual's wealth.
        members = (await db.execute(select(HouseholdMember.user_id, HouseholdMember.role)
                   .where(HouseholdMember.household_id == convo.household_id).limit(2))).all()
        if members != [(convo.user_id, "owner")] or not all(
            b.bank_mode == "live" and b.linked_by_user_id == convo.user_id
            and (b.provider == "flinks" or (b.provider == "plaid" and b.plaid_env == "production"))
            for _, b in rows
        ):
            return ("I can’t tell which balances belong to you alone, so I left shared or unverified "
                    "accounts out of the personal comparison." + note)
        now = datetime.now(UTC)
        if any(b.status != "active" or not b.last_synced_at or not timedelta(0) <=
               now - b.last_synced_at.replace(tzinfo=UTC) <= timedelta(days=1) for _, b in rows):
            return "Refresh your accounts before comparing. Some balances may be out of date."
    foreign = sorted({a.currency for a, _ in rows if a.currency != "CAD"})
    other = note + (f" I left {', '.join(foreign)} out because there’s no currency conversion." if foreign else "")
    cad = [reported_balance(a, b) for a, b in rows if a.currency == "CAD"]
    if not cad or None in cad:
        known = [v for v in cad if v is not None]
        subtotal = f" The available CAD balances total {_cad(sum(known, Decimal(0)))}." if known else ""
        kind = "sample " if samples else ""
        return f"I don’t have a complete {kind}CAD balance for this comparison." + subtotal + other
    amount = sum(cad, Decimal(0))
    if samples:
        return (f"The sample balance of {_cad(amount)} {_gap(amount, reference, statistic)}. "
                "That comparison uses test data only." + other)
    return (f"Your tracked CAD balance of {_cad(amount)} {_gap(amount, reference, statistic)}. "
            "That covers visible accounts only." + other)


async def _answer(db: AsyncSession, convo: Conversation, plan: Comparison) -> str:
    if plan.canada is False:
        return "I have verified age benchmarks for Canada only. I can’t use them to rank someone in another country."
    if plan.age is not None and not 18 <= plan.age <= 120:
        return "I can compare adult age groups only. Which adult age should I use?"
    missing = []
    if plan.age is None:
        missing.append("your age")
    if plan.canada is None:
        missing.append("your country")
    if plan.individual is None:
        missing.append("whether you mean individual or household net worth")
    if missing:
        needs = " and ".join([", ".join(missing[:-1]), missing[-1]]) if len(missing) > 1 else missing[0]
        return f"To find a comparable group, could you tell me {needs}? I don’t need your date of birth."
    _, band, people, combined = next(row for row in _BANDS if plan.age < row[0])
    statistic = "average" if plan.mean else "median"
    reference = (people if plan.individual else combined)[int(plan.mean)]
    if plan.individual:
        group = f"people {band} in Canada living alone or only with unrelated people"
    else:
        group = f"Canadian families and unattached people with a main income earner {band}"
    lead = f"At age {plan.age}, your closest comparison is {group}. Their {statistic} net worth was {_cad(reference)} in 2023."
    if plan.invalid_amount:
        comparison = "I need a single net worth total in CAD to measure the gap."
    elif plan.amount is not None:
        comparison = f"The {_cad(plan.amount)} you gave me {_gap(plan.amount, reference, statistic)}."
    else:
        comparison = await _snapshot(db, convo, reference, statistic)
    note = "The table groups ages together, so it can’t give an exact percentile."
    if plan.mean:
        note += " A few large fortunes can pull the average up."
    if plan.amount is None and not plan.invalid_amount:
        note += " If you give me your total assets minus debts in CAD, I can compare that amount directly."
    return "\n\n".join((lead, comparison, note, _SOURCE))


async def compare_if_requested(
    db: AsyncSession, convo: Conversation, text: str, *, research: bool = False,
) -> Message | None:
    """Resolve contiguous clarifications only in this authenticated chat, across both modes."""
    text = normalize(text)
    if len(text) > 1200:
        return None  # The conversational route still enforces its length limit.
    question = redact_user_text(text)
    q = " ".join(question.lower().split())
    # Keep personal comparisons on the local table. In research mode, let
    # general statistics questions and their follow-ups reach public sources.
    if research and _WORTH.search(q) and not re.search(r"\b(?:my|mine|me|our|i|im|we)\b", q) and not _amounts(q):
        return None
    if not (_starts(q) or _related(q)):
        return None
    recent = (await db.execute(
        select(Message.content, Message.tool_name)
        .where(Message.conversation_id == convo.id, Message.role == "user")
        .order_by(Message.created_at.desc(), Message.id.desc()).limit(8)
    )).all()
    prior = []
    for content, tag in recent:
        if tag == "research_prompt":
            break
        old = " ".join(normalize(content).lower().split())
        if tag != "wealth_prompt" and not _starts(old):
            # A plain balance request can establish the subject for a new
            # "how does that compare with people my age?" follow-up.
            if not prior and _WORTH.search(old) and _PEERS.search(q):
                prior.append(old)
            break
        prior.append(old)
    if not _starts(q) and not prior:
        return None
    await consent(db, convo.user_id)
    _limit(convo.user_id)
    check_question(text)
    plan = Comparison()
    for turn in [*reversed(prior), q]:
        _details(turn, plan)
    reply = await _answer(db, convo, plan)
    if not recent and convo.title == "Chat":
        convo.title = "Net worth by age"
    return await _store_turn(db, convo, question, reply, "wealth_comparison")
