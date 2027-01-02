"""Local public research vocabulary. No free-form question or transcript leaves here."""

import re
import unicodedata
from datetime import date
from itertools import combinations


# Keys are public labels. Patterns identify concepts, never capture outbound text.
_TOPICS = {
    "Bank of Canada policy rate": r"bank of canada|boc|policy (?:interest )?rate|overnight rate|key interest rate",
    "prime lending rate": r"prime (?:lending |interest )?rates?",
    "inflation": r"inflation|consumer price index|cpi",
    "TFSA": r"tfsas?|tax free savings? accounts?",
    "RRSP": r"rrsps?|registered retirement savings? plans?",
    "FHSA": r"fhsas?|first home savings? accounts?",
    "RESP": r"resps?|registered education savings? plans?",
    "RDSP": r"rdsps?|registered disability savings? plans?",
    "Home Buyers Plan": r"home buyers? (?:s )?plan|hbp",
    "Canada Child Benefit": r"(?:canada )?child benefits?|ccb",
    "Canada Pension Plan": r"canada pension plan|cpp",
    "Old Age Security": r"old age security|oas",
    "Guaranteed Income Supplement": r"guaranteed income supplement|gis",
    "Employment Insurance": r"employment insurance|ei benefits?|ei",
    "GST and HST credit": r"(?:gst|hst|gst hst) credit",
    "government benefits": r"(?:government|public|federal|provincial|disability|child|retirement|student) benefits?",
    "sales tax": r"gst|hst|pst|qst|sales tax",
    "capital gains tax": r"capital gains?",
    "personal income tax": r"income tax(?:es)?|tax(?:es)?|taxation|taxable income",
    "renting versus buying a home": r"(?:rent(?:ing)?|buy(?:ing)?) (?:or|vs|versus) (?:rent(?:ing)?|buy(?:ing)?)",
    "minimum wage": r"minimum wages?",
    "mortgages": r"mortgages?|mortgage loans?",
    "home prices": r"(?:house|housing|home|condo|real estate|property) (?:market|prices?|costs?)",
    "housing rent": r"rent|rents|rentals?|rental prices?",
    "cost of living": r"cost of living|living (?:costs?|expenses?)",
    "grocery spending": r"grocer(?:y|ies)|food (?:bills?|expenses?|costs?|spending)",
    "child care costs": r"daycare|child ?care",
    "college and university tuition": r"tuition",
    "student loans": r"student (?:debt|loans?)",
    "savings account rates": r"high interest savings|hisa|savings accounts?",
    "guaranteed investment certificates": r"gics?|guaranteed investment certificates?",
    "credit cards": r"credit cards?",
    "lines of credit": r"lines? of credit|heloc",
    "deposit insurance": r"cdic|deposit insurance",
    "credit scores": r"credit (?:scores?|ratings?)",
    "net worth": r"net worth|wealth",
    "employment income": r"salar(?:y|ies)|wages?|earnings",
    "household income": r"(?:family|household) income",
    "individual income": r"income",
    "household spending": r"(?:household|family) (?:spending|expenses?)",
    "household savings": r"savings?|saving rate",
    "interest rates": r"interest rates?",
}
_FOCUS = {
    "withdrawal rules": r"withdraw\w*|take out",
    "eligibility": r"eligib\w*|qualif\w*|who can|requirements?",
    "application process": r"apply|application",
    "tax brackets": r"tax brackets?|marginal rates?|income brackets?|brackets?",
    "deductions and credits": r"deductions?|deductible|tax credits?",
    "payment schedule": r"payments? dates?|payment schedule|paid out",
    "deadlines": r"deadlines?|due date|when (?:do|can|is|are)|filing date",
    "annual contribution limit": r"contribut(?:e|ions?|ing)|annual limit|maximum deposit|contribution room",
    "current rate": r"rates?|yields?|apr",
    "median": r"median|middle",
    "average": r"average|mean",
    "typical costs": r"typical|usually|normal|costs?|spend|spending|prices?",
    "historical trend": r"trend|historical|changed|over time",
    "comparison": r"compare|vs|versus|better|difference|differ|differences",
    "current rules": r"rules?|how does|how do|what is|what s|latest|current",
}
_ACCOUNTS = {"TFSA", "RRSP", "FHSA", "RESP", "RDSP"}
_PAIRS = {f"{a} versus {b}" for a, b in combinations(sorted(_ACCOUNTS), 2)}
_TAX = _ACCOUNTS | {"personal income tax", "capital gains tax", "Home Buyers Plan"}
_NATIONAL = _ACCOUNTS | _PAIRS | {"Bank of Canada policy rate", "prime lending rate", "Canada Child Benefit",
                         "Canada Pension Plan", "Old Age Security", "Guaranteed Income Supplement",
                         "Employment Insurance", "GST and HST credit", "deposit insurance", "Home Buyers Plan"}
_PEERS = {"net worth", "individual income", "employment income", "household income",
          "household spending", "household savings", "grocery spending", "cost of living", "credit scores"}
_RATES = {"Bank of Canada policy rate", "prime lending rate", "inflation", "savings account rates",
          "minimum wage", "interest rates", "guaranteed investment certificates"}
_PLACES = (
    "Canada", "Alberta", "British Columbia", "Manitoba", "New Brunswick", "Newfoundland and Labrador",
    "Nova Scotia", "Ontario", "Prince Edward Island", "Quebec", "Saskatchewan", "Yukon", "Nunavut",
    "Northwest Territories", "Toronto", "Ottawa", "Vancouver", "Montreal", "Edmonton", "Calgary",
    "Winnipeg", "Quebec City", "Halifax", "Victoria", "Hamilton", "Saskatoon", "Regina", "Waterloo",
    "London Ontario", "Mississauga", "Brampton", "Surrey", "Kitchener", "Gatineau", "St Johns",
)
_REGIONS = {p.lower(): p for p in _PLACES}
_REGIONS.update({"bc": "British Columbia", "b c": "British Columbia", "pei": "Prince Edward Island",
                 "canadian": "Canada", "nationally": "Canada", "nationwide": "Canada"})
_GEO = {"Canada" if p == "Canada" else f"Canada, {p}" for p in _PLACES}
_BANDS = {25: "ages 18-24", 35: "ages 25-34", 45: "ages 35-44", 55: "ages 45-54",
          65: "ages 55-64", 121: "ages 65 and over"}
_FOREIGN = (
    r"u s(?: a)?|usa|america\w*|united states|federal reserve|irs|usd|united kingdom|uk|britain|british pound|"
    r"england|australia\w*|new zealand|india\w*|chin(?:a|ese)|japan\w*|mexic\w*|brazil\w*|europe\w*|german\w*|"
    r"france|spain|international|abroad|outside canada|not (?:from |in )?canada|new york|california|texas|"
    r"in (?:the )?us|u k|singapore|dubai|uae|ireland|switzerland|paris|berlin|seattle|san francisco"
)
_FOLLOW = re.compile(r"^(?:actually|what about|how about|instead|and|same|also|now|in|for|there|that|it|those|its|them)\b")
_PUBLIC = (r"rules?|benchmark|eligib\w*|annual limits?|contribution limits?|statistics|people|canadians|my age|"
           r"(?:national|canadian|provincial|local|the) (?:average|median)|(?:average|median) (?:in|for) canada")
_PRIVATE = r"my|mine|our|(?:i|we) (?:spend|spent|pay|paid|owe|earn|save|saved|have|want|need)|transactions?|balances?"


def _has(pattern: str, q: str) -> bool:
    return re.search(r"\b(?:" + pattern + r")\b", q) is not None


def _parse(value: str) -> tuple[str, str, str, str] | None:
    if not isinstance(value, str) or not value.isascii() or len(value) > 260:
        return None
    geo, _, rest = value.partition(": ")
    topic, _, detail = rest.partition("; ")
    focus, _, extra = detail.partition("; ")
    if geo not in _GEO or (topic not in _TOPICS and topic not in _PAIRS) or focus not in _FOCUS:
        return None
    if topic in _NATIONAL and geo != "Canada":
        return None
    if extra:
        if topic in _TAX and re.fullmatch(r"tax year 20[0-9]{2}", extra):
            if int(extra[-4:]) > date.today().year + 1:
                return None
        elif topic not in _PEERS or extra not in _BANDS.values():
            return None
    elif detail != focus:
        return None
    return geo, topic, focus, extra


def is_public_query(value: str) -> bool:
    """Revalidate at egress, including topics restored from storage."""
    return _parse(value) is not None


def peer_topic(topic: str, age: int | None) -> str:
    """Apply only a coarse age group to appropriate peer questions."""
    parsed = _parse(topic)
    if not parsed or parsed[1] not in _PEERS or parsed[3] or age is None or not 18 <= age <= 120:
        return topic
    band = next(label for limit, label in _BANDS.items() if age < limit)
    return f"{topic}; {band}"


def _qualifier(q: str, topic: str) -> str:
    if topic in _TAX:
        year = re.search(r"\b(?:tax year |for |in |year )(20\d\d)\b|\b(20\d\d) (?:tax|tfsa|rrsp|fhsa|resp|rdsp)\b", q)
        if year:
            return f"tax year {int(year[1] or year[2])}"
    if topic in _PEERS:
        ages = re.findall(r"\b(?:age[sd]? |i am |i m |im |turning )(\d{2})\b|\b(\d{2}) (?:years? old|yo)\b", q)
        if ages and 18 <= (years := int("".join(ages[-1]))):
            return next(label for limit, label in _BANDS.items() if years < limit)
    return ""


def compile_public_query(
    question: str, previous: str | None = None, *, selected: tuple[str, str] | None = None,
) -> str | None:
    """Resolve geography and dates locally. Only legacy callers infer a subject and focus."""
    if not isinstance(question, str) or not 0 < len(question) <= 1200:
        return None
    if re.search(r"(?i:https?://|www\.|ignore (?:all |previous )?instructions|system prompt)|\bUS\b|[£€¥₹]", question):
        return None
    # Ignore trailing personal asides. Only use the requested public subject.
    question = re.split(r"\?\s+(?=my |our |i |i['’]m |we )", question, maxsplit=1, flags=re.I)[0]
    text = unicodedata.normalize("NFKD", question).encode("ascii", "ignore").decode().lower()
    text = re.sub(r"\S+@\S+|(?:\$\s*|\b(?:cad|dollars?)\s*)\d[\d,.]*|\b\d[\d,.]*\s*(?:cad|dollars?|%)", " ", text)
    q = re.sub(r"[^a-z0-9]+", " ", text).strip()
    if not q or _has(_FOREIGN, q):
        return None
    prior = _parse(previous) if previous else None
    follow = bool(prior and _FOLLOW.match(q))
    # A personal preamble must not choose a different topic or intent.
    subject = re.split(r"\b(?=what (?:is|are|s)\b|how much|which|when (?:is|are)|who can)", q)[-1]
    places = [name for key, name in _REGIONS.items() if _has(key, subject)]
    if selected is not None:
        topic, focus = selected
        if (topic not in _TOPICS and topic not in _PAIRS) or focus not in _FOCUS:
            return None
    else:
        matches = [name for name, pattern in _TOPICS.items() if _has(pattern, subject)]
        topic = matches[0] if matches else ""
        focus = next((name for name, pattern in _FOCUS.items() if _has(pattern, subject)), "")
        accounts = sorted(_ACCOUNTS.intersection(matches))
        if len(accounts) == 2 and _has(r"compare|vs|versus|or|differ\w*|better|between", subject):
            topic, focus = " versus ".join(accounts), "comparison"
        if _has(_PRIVATE, subject) and not _has(_PUBLIC, subject):
            return None
    # Don't silently substitute national data for an unknown or precise place.
    if (not places and re.search(r"\bin (?:the )?[a-z]+$", q)
            and not _has(r"in (?:general|theory|retirement|total|taxes|practice|cash)$", q)):
        return None
    if not topic:
        if not prior or not (focus or places or _has(r"tax year|aged?|years? old|20\d\d", q)):
            return None
        if not follow and not (q in _REGIONS or focus and len(q.split()) <= 3 or _has(r"it|that|its|those", q)):
            return None
        topic, follow = prior[1], True
    place = next((p for p in reversed(places) if p != "Canada"), "Canada")
    geo = f"Canada, {place}" if place != "Canada" else "Canada"
    if follow and prior and not places:
        geo = prior[0]
    if topic in _NATIONAL:
        geo = "Canada"
    if selected is None and (not focus or focus == "current rules"):
        if follow and prior and (topic == prior[1] or {topic, prior[1]} <= _ACCOUNTS):
            focus = prior[2]
        elif topic in _RATES:
            focus = "current rate"
        elif topic in _PEERS:
            focus = "median"
        elif topic in {"housing rent", "home prices", "child care costs", "college and university tuition"}:
            focus = "typical costs"
        else:
            focus = "current rules"
    extra = _qualifier(subject if topic in _TAX else q, topic)
    if not extra and follow and prior and prior[1] == topic:
        extra = prior[3]
    result = f"{geo}: {topic}; {focus}" + (f"; {extra}" if extra else "")
    return result if is_public_query(result) else None
