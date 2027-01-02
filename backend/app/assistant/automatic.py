"""One authenticated assistant. Decide locally before giving a model any context."""

import re
from dataclasses import dataclass, field
from decimal import Decimal

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.assistant import wealth
from app.assistant.chat_filter import check_question, normalize
from app.assistant.conversation import _LABELS, converse
from app.assistant.earnings import salary_amount, salary_comparison
from app.assistant.evidence import evidence_for
from app.assistant.generated import _limit, consent, failure
from app.assistant.models import Conversation, Message
from app.assistant.privacy import redact_user_text
from app.assistant.research import _REQUIRES_WEB, search_topic
from app.assistant.research_query import compile_public_query, peer_topic
from app.assistant.service import _store_turn, get_conversation_for_user

_SALARY = re.compile(
    r"\b(?:salar(?:y|ies)|annual pay|base pay|wages?|payche(?:ck|que)s?|earnings|"
    r"employment income|gross (?:pay|income)|my (?:pay|income)|i (?:make|earn|get paid))\b"
)
_COMPARE = re.compile(
    r"\b(?:compare\w*|similar|versus|vs|against|how (?:am i|do i) doing|stack up|"
    r"(?:people|someone|others?|anyone|folks) (?:my|at|of|the same)|high|low|normal|typical|good for)\b"
)
_PERSONAL = re.compile(r"\b(?:i|im|me|my|mine|our|we|myself)\b")
_BY_AGE = re.compile(r"\b(?:age|aged|ages|cohort|generation|peers?|age group|years? old)\b")
_SUBJECT_SWITCH = re.compile(r"^(?:what about|how about|and|now|same for|instead|also|do the same for)\b")
_NON_SELF = re.compile(
    r"\b(?:my (?:friend|son|daughter|partner|spouse|husband|wife|sister|brother|colleague|child|dad|mom)|"
    r"he is|she is|they are|his|her|their|someone else|if i were|pretend|hypothetical\w*|imagine)\b"
)
_SHORT = re.compile(
    r"^(?:(?:by|my|their|same|for|the|what about|how about|actually|no|use|based on|compare by) )*"
    r"(?:age(?: group)?|peers?|gender|income|salary|net worth|median|average|percentile|source|"
    r"year|country|canada|individual|household|gross|before tax|after tax|sample|demo|"
    r"(?:what about )?me|how much (?:higher|lower)|what about mine|mine|again|why|by how much)$"
)
_VALUE = re.compile(r"^(?:(?:use|actually|it'?s|mine is|about|roughly|cad|gross|before tax) )*"
                    r"[-$c\d][\d,.$ k-]*(?: ?(?:cad|k|gross|a year|per year|annually|before tax|canada|individual))*$")
_INCOME_DETAIL = re.compile(r"\b(?:hourly|after tax|take.home|net pay|per month|monthly|weekly|deposits?|payroll)\b")
_LOCAL = re.compile(
    r"\b(?:how much did|how much have|how much do i (?:pay|spend|earn|save)|"
    r"can (?:i|we) afford|(?:my|our) (?:transactions?|deposits?|budget|balance|spending|income|cash flow)|"
    r"plan to|trying to|help me|i'd like to|should i|want to|saving up|save up|goal)\b"
)
_EXTERNAL = re.compile(r"\b(?:national|provincial|canadian|canadians|typical|benchmarks?|people|"
                       r"peers?|the average|the median|published|policy rate|limits?|eligibility|rules?)\b")
_STOP = re.compile(r"\b(?:forget (?:that|my|everything)|start (?:over|again)|new topic|reset (?:chat|context))\b")
_AGE_SELF = re.compile(r"\b(?:i'?m|i am|my age is|age|aged|turning) +(\d{1,3})\b(?![.,]\d| *[k%])")
_HOME = re.compile(r"\b(?:i(?:'m|m| am| live)|living|from|based|located) (?:in |from )?canad(?:a|ian)\b")
_WEALTH_LINK = " [1](https://www150.statcan.gc.ca/t1/tbl1/en/tv.action?pid=1110001601)"


@dataclass
class Thread:
    """Local-only state reconstructed from this chat's user turns, never from model replies."""
    plan: wealth.Comparison = field(default_factory=wealth.Comparison)
    gross: Decimal | None = None
    active: str | None = None
    public: str | None = None

    def read(self, text: str, tag: str | None = None) -> None:
        q = " ".join(normalize(text).lower().split()).strip(" .,?!")
        if _STOP.search(q):
            self.plan, self.gross, self.active, self.public = wealth.Comparison(), None, None, None
            return
        if _NON_SELF.search(q):
            self.active, self.public = None, None
            return
        salary, worth = bool(_SALARY.search(q)), bool(wealth._WORTH.search(q))
        personal = bool(_PERSONAL.search(q))
        by_age = bool(_BY_AGE.search(q))
        comparing = bool(_COMPARE.search(q) or wealth._PEERS.search(q) or by_age)
        prior = self.active
        same_task = bool(prior and _SUBJECT_SWITCH.match(q))
        explicit = _AGE_SELF.search(q)
        # Recognize short answers only when a comparison was in progress.
        clarification = bool(_SHORT.fullmatch(q) or _VALUE.fullmatch(q) or explicit
                             or _HOME.search(q) or wealth._FOLLOW.search(q)
                             or re.fullmatch(r"(?:(?:i'?m|i am) )?\d{1,3} (?:from |in )?canada", q))
        if tag in ("salary_prompt", "wealth_prompt"):
            self.active = tag.split("_")[0]
        elif salary and not worth and (personal or same_task or prior == "salary" and clarification) and (
            comparing or same_task or salary_amount(q) is not None
            or prior == "salary" and not _LOCAL.search(q) and (_INCOME_DETAIL.search(q) or wealth._FOREIGN.search(q))
        ):
            self.active = "salary"
        elif worth and not salary and (personal or same_task or wealth._amounts(q) or prior == "wealth") and (
            comparing or same_task or explicit or prior == "wealth" or wealth._amounts(q)
        ):
            self.active = "wealth"
        elif prior and not (salary or worth) and not _LOCAL.search(q) and (clarification or
                prior == "salary" and (_INCOME_DETAIL.search(q) or salary_amount(q) is not None)):
            self.active = prior
        else:
            self.active = None

        # Keep age and country when the comparison subject changes. A public
        # statistic about a different place or age is never a profile update.
        plan = self.plan
        if explicit and (personal or self.active):
            plan.age = int(explicit[1])
        if _HOME.search(q):
            plan.canada = True
        if self.active:
            if re.search(r"\b(?:not (?:in |from )?canada|usa?|united states|american?|uk|india|australia|europe|france|germany|china|japan)\b", q):
                plan.canada = False
            elif wealth._CANADA.search(q):
                plan.canada = True
            if not explicit and (by_age or re.match(r"^\d{1,3}\b(?![.,]\d)", q)):
                age = wealth._AGE.search(q)
                if age:
                    plan.age = int(next(v for v in age.groups() if v))
            if self.active == "wealth":
                saved_age, saved_country = plan.age, plan.canada
                wealth._details(q, plan)
                plan.age, plan.canada = saved_age, saved_country
            else:
                value = salary_amount(q)
                if value is not None:
                    self.gross = value
                elif _INCOME_DETAIL.search(q) or wealth._FOREIGN.search(q):
                    self.gross = None
            self.public = None
        elif tag == "research_prompt":
            self.public = compile_public_query(text, self.public)
        elif tag is not None:
            self.public = None

    def salary_reply(self, question: str) -> str:
        if self.plan.canada is False:
            return "I only have verified salary comparisons by age for Canada. Which Canadian group, if any, should I use?"
        if self.plan.age is not None and not 18 <= self.plan.age <= 120:
            return "The comparison is for adults. Which adult age should I use?"
        if self.plan.age is None or self.plan.canada is None:
            missing = []
            if self.plan.age is None:
                missing.append("your age")
            if self.plan.canada is None:
                missing.append("your country")
            return "I’ll compare annual pay by age. Could you tell me " + " and ".join(missing) + "?"
        explain = bool(re.fullmatch(r"(?:(?:by|my|same|what about) )?age(?: group)?", question.lower().strip(".?! ")))
        pay = salary_comparison(self.plan.age, self.gross, explain_age=explain)
        if self.gross is None and not explain:
            pay += "\n\nBank deposits can include transfers or take-home pay, so I haven’t treated them as a gross salary."
        return pay


async def answer(db: AsyncSession, convo: Conversation, text: str) -> Message:
    await consent(db, convo.user_id)
    raw = normalize(text.strip())
    check_question(raw)
    question = redact_user_text(raw)
    recent = (await db.execute(
        select(Message.content, Message.tool_name)
        .where(Message.conversation_id == convo.id, Message.role == "user")
        .order_by(Message.created_at.desc(), Message.id.desc()).limit(32)
    )).all()
    thread = Thread()
    for content, tag in reversed(recent):
        thread.read(content, tag)
    previous, public = thread.active, thread.public
    thread.read(question)
    async def peers(subject: str) -> Message:
        if subject == "salary":
            reply = thread.salary_reply(question)
        else:
            reply = await wealth._answer(db, convo, thread.plan)
            if wealth._SOURCE in reply:
                reply += _WEALTH_LINK
        if not recent and convo.title == "Chat":
            convo.title = "Salary by age" if subject == "salary" else "Net worth by age"
        return await _store_turn(db, convo, question, reply, "peer_comparison", peer=subject)

    async def local_lookup(name: str) -> Message:
        # No provider-supplied parameters, user IDs, SQL or URLs. Recheck access
        # after the network round trip, including a possible membership change.
        await consent(db, convo.user_id)
        if not await get_conversation_for_user(db, convo.id, convo.user_id):
            raise failure("AI_CONSENT_REQUIRED", 409)
        if name in ("salary_by_age", "wealth_by_age"):
            return await peers(name.split("_")[0])
        requests = {"balances": "current net worth", "budget": "my budget", "goals": "my savings goals"}
        if name not in requests:
            raise failure("AI_NEEDS_DETAIL", 422)
        summary = await evidence_for(db, convo.household_id, requests[name], [])
        reply = "\n".join(f"{_LABELS[k]}  ·  {summary.values[k]}" for k in summary.brief.required)
        if not reply:
            raise failure("AI_NO_DATA", 422)
        if not recent and convo.title == "Chat":
            convo.title = name.capitalize()
        return await _store_turn(db, convo, question, reply, "ai_conversation", context=f"current {name}")

    if thread.active:
        _limit(convo.user_id)
        return await peers(thread.active)

    q = question.lower()
    local = _LOCAL.search(q) and not (_EXTERNAL.search(q) or _REQUIRES_WEB.search(q))
    topic = None if local else compile_public_query(question, public)
    if topic and _BY_AGE.search(q):
        topic = peer_topic(topic, thread.plan.age)
    if topic:
        return await search_topic(db, convo, question, topic, first=not recent)
    if _REQUIRES_WEB.search(question):
        raise failure("AI_RESEARCH_NEEDS_DETAIL", 422)
    return await converse(db, convo, question, previous_topic=previous or ("research" if public else None),
                          local_lookup=local_lookup)
