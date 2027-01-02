"""Resolve local comparison inputs from this chat's user messages only.

Only masked and signals may enter a model request. This module never selects a tool.
"""

import re
from dataclasses import dataclass
from decimal import Decimal

from app.assistant import wealth as benchmark
from app.assistant.chat_filter import _PRIVATE, filtered, normalize
from app.assistant.earnings import salary_amount
from app.assistant.privacy import redact_user_text


@dataclass(repr=False)
class LocalContext:
    wealth: benchmark.Comparison
    gross: Decimal | None
    masked: str
    signals: dict[str, bool]


_RESET = re.compile(r"\b(?:forget (?:that|my|everything)|start (?:over|again)|new topic|reset (?:chat|context))\b")
_OTHER = re.compile(
    r"\b(?:my (?:friend|son|daughter|partner|spouse|wife|husband|sister|brother|colleague|child|dad|mom)|"
    r"he is|she is|they are|his|her|their|someone else|if i(?:'?m| were| was| am)|pretend|hypothetical\w*|imagine)\b"
)
_CORRECTION = re.compile(r"^(?:(?:no|sorry|actually|correction|i meant|make that|use|it's|mine is)[,: ]+)+")
_AGE = re.compile(
    r"\b(?:i'?m|i am|my age(?: is)?|i (?:just )?turned|as a|i'm currently|i am currently)"
    r"[:, ]+([0-9]{1,3})\b(?![.,]\d| *(?:%|k\b|years? (?:into|from|away)|months?\b|weeks?\b|hours?\b|dollars?\b|cad\b))"
)
_STATED_AGE = re.compile(r"\b(?:aged?[: ]+([0-9]{1,3})\b|([0-9]{1,3})[ -]?(?:years?[ -]old|yo|y/o)\b)")
_AGE_REPLY = re.compile(
    r"(?:(?:individual|household|canad(?:a|ian))[, ]+(?:and )?)?(?:aged?(?: is)?[: ]+)?"
    r"([0-9]{1,3})(?:[ -]?(?:years?[ -]old|yo|y/o|yrs?(?: old)?))?"
    r"(?:[, ]+(?:(?:and )?(?:from |in |country[: ]+)?canad(?:a|ian)|individual|household|"
    r"(?:in |from )?(?:the )?(?:usa?|united states|uk|india|australia|france|germany)))*"
)
_CANADA = re.compile(
    r"\b(?:(?:i'?m|i am|i (?:live|reside)|living|based|located|from|my country is) "
    r"(?:(?:currently|now|based|living|from|in|a) ){0,3}canad(?:a|ian)|"
    r"(?:my|individual|household) (?:salary|pay|net worth|wealth)\b.{0,50}\b(?:in|for) canada)\b"
)
_FOREIGN = re.compile(
    r"\b(?:not (?:in |from )?canada|(?:i'?m|i am|i live|based|living|from|country) "
    r"(?:\d{1,3} )?(?:(?:now|in|from|the) )*(?:usa?|u\.s\.a?|united states|uk|britain|united kingdom|"
    r"india|australia|europe|france|germany|china|japan))\b"
)
_BAD_PAY = re.compile(
    r"\b(?:take[ -]?home|after[ -]?tax|net pay|payroll|deposits?|monthly|hourly|weekly|per (?:month|hour|week))\b"
)
_SALARY = re.compile(
    r"\b(?:my (?:gross |annual |yearly |base )*(?:salary|pay|wages|employment income)|"
    r"i (?:make|earn|gross|get paid|am paid)|i'm paid|(?:i'm|i am) \d{2,3}.{0,30} and (?:make|earn))\b"
)
_WORTH = re.compile(r"\b(?:net[ -]?worth|net assets|wealth)\b")
_TOTAL = re.compile(
    r"(?:(?:my |our )?(?:(?:individual|household|personal) )?(?:net[ -]?worth|net assets|wealth)"
    r"(?: is| of| equals| totals)?[ :=]+)?"
    r"(-? *(?:cad *\$?|c?\$)? *-? *(?:\d{1,3}(?:,\d{3}){1,2}|\d{1,8})(?:\.\d{1,2})? *(?:k|cad)?)"
)


def mask_text(text: str) -> str:
    """Retain safe clarification words even if the conversation vocabulary omits them."""
    q = redact_user_text(normalize(text))
    q = re.sub(r"\bbank of canada\b", "central bank", q, flags=re.I)
    q = re.sub(r"\b(?:tfsa|rrsp|fhsa|resp)\b", lambda m: m[0].lower(), q, flags=re.I)
    q = _PRIVATE.sub(" ~ ", q)
    q = re.sub(r"\b(?:us|canada|canadians?|usa|u\.s\.a?)\b", "~", q, flags=re.I)
    # Split only after masking quoted text, identifiers, names and contact details.
    parts = re.split(
        r"\b(age|country|individual|central|policy|median|peers?|benchmark|web|tfsa|rrsp|fhsa|resp)\b",
        q, flags=re.I,
    )
    safe = " ".join(p.lower() if i % 2 else filtered(p) for i, p in enumerate(parts))
    return re.sub(r"(?:~\s+)+~", "~", safe).strip() or "~"


def _profile(q: str, plan: benchmark.Comparison, reply: bool) -> tuple[bool, bool]:
    short = _AGE_REPLY.fullmatch(q)
    age = _AGE.search(q) or (short if reply or not q.isdigit() else None)
    if not age and re.search(r"\b(?:i|my|me|im|individual|household)\b", q):
        age = _STATED_AGE.search(q)
    if age:
        plan.age = int(next(v for v in age.groups() if v))
    country = None
    if _FOREIGN.search(q) or benchmark._OTHER.fullmatch(q) or short and benchmark._OTHER.search(q):
        country = False
    elif (_CANADA.search(q) or re.fullmatch(r"(?:(?:country(?: is)?|in)[: ]+)?canad(?:a|ian)", q)
          or (age or short) and benchmark._CANADA.search(q)):
        country = True
    if country is not None:
        plan.canada = country
    return bool(age), country is not None


def _worth(q: str, plan: benchmark.Comparison, reply: bool) -> bool:
    """Bind only an explicit net worth or a single direct reply to that field."""
    worth = bool(_WORTH.search(q))
    scope = re.fullmatch(r"(?:individual|household|personal|just me|myself|living alone|family|single)", q)
    if worth or scope or _AGE_REPLY.fullmatch(q):
        person, family = bool(benchmark._PERSON.search(q)), bool(benchmark._HOUSE.search(q))
        if person != family:
            if plan.individual is not None and person != plan.individual:
                plan.amount, plan.invalid_amount = None, False
            plan.individual = person
    if worth or reply and q in ("median", "average", "mean"):
        if "median" in q:
            plan.mean = False
        elif re.search(r"\b(?:mean|average)\b", q):
            plan.mean = True
    if reply and q in ("my balances", "sample", "demo"):
        plan.amount, plan.invalid_amount = None, False
    if not (worth or reply) or _SALARY.search(q):
        return False
    # A request for a price or a salary must not become a personal balance.
    total = _TOTAL.fullmatch(q)
    if total and not re.fullmatch(r"\d{1,3}|(?:19|20)\d{2}", total[1].strip()):
        values = benchmark._amounts(total[1].strip())
        if len(values) == 1:
            plan.amount, plan.invalid_amount = values[0], False
            return True
    if (worth or reply and re.match(r"[-$\d]", q)) and (
        benchmark._FOREIGN.search(q) or benchmark._amounts(q)
    ):
        plan.amount, plan.invalid_amount = None, True
    return False


def build_context(turns: list[tuple[str, str | None]], question: str) -> LocalContext:
    plan, gross = benchmark.Comparison(), None
    prior = None
    for text, tag in [*turns[-32:], (question, None)]:
        q = " ".join(redact_user_text(normalize(text)).lower().split()).strip(" .,?!")
        age = country = numeric = False
        if _RESET.search(q):
            plan, gross, prior = benchmark.Comparison(), None, None
            continue
        if _OTHER.search(q):
            prior = None
            continue
        corrected = bool(_CORRECTION.match(q))
        q = _CORRECTION.sub("", q)
        bound = tag if tag in ("salary_prompt", "wealth_prompt") else prior
        salary_reply, wealth_reply = bound == "salary_prompt", bound == "wealth_prompt"
        age, country = _profile(q, plan, salary_reply or wealth_reply or corrected and plan.age is not None)
        explicit = bool(_SALARY.search(q))
        if explicit or salary_reply and not _WORTH.search(q):
            amount = salary_amount(q)
            if amount is not None:
                gross, numeric = amount, True
            elif (_BAD_PAY.search(q) or benchmark._FOREIGN.search(q)
                  or explicit and benchmark._amounts(q)):
                gross = None
        if not numeric and _worth(q, plan, wealth_reply):
            numeric = True
        prior = tag
    signals = {
        "age": plan.age is not None, "country": plan.canada is not None,
        "gross_salary": gross is not None, "net_worth": plan.amount is not None,
        "individual_scope": plan.individual is not None, "age_answer": age,
        "country_answer": country, "numeric_answer": numeric or age,
    }
    return LocalContext(plan, gross, mask_text(question), signals)
