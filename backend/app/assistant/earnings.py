"""Local Canadian pay comparisons. The caller establishes country and salary context."""

import re
from decimal import Decimal

# Statistics Canada, preliminary T1 Family File 2023, released 2025-04-01.
# https://www150.statcan.gc.ca/n1/tbl/csv/11100072-eng.zip
# Canada, Both sexes, wages/salaries/commissions in dollars, age at year-end.
# Inclusive upper age, label, 25th percentile, median and 75th percentile.
# Vectors v1121086847–849 for ages 15–24, then +6 per row.
_BANDS = (
    (24, "15 to 24", 7_660, 16_200, 31_550),
    (34, "25 to 34", 25_510, 48_600, 75_430),
    (44, "35 to 44", 36_310, 63_770, 98_140),
    (54, "45 to 54", 40_940, 67_800, 103_670),
    (64, "55 to 64", 28_610, 54_020, 88_180),
    (74, "65 to 74", 2_330, 20_960, 51_720),
    (120, "75 or older", 110, 630, 10_680),
)
_SOURCE = (
    "Statistics Canada, table 11-10-0072-01 "
    "[1](https://www150.statcan.gc.ca/t1/tbl1/en/tv.action?pid=1110007201)"
)

_OTHER_BASIS = re.compile(
    r"\b(?:net|take[ -]?home|after[ -]?tax(?:es)?|post[ -]?tax|deductions?|deposits?|"
    r"pay[ -]?(?:checks?|cheques?)|household|combined|joint|family|revenue|self[ -]?employed|"
    r"rental|rent|investments?|interest|dividends?|bonus(?:es)?|profit|freelanc(?:e|er)|business|"
    r"(?:bi[ -]?|semi[ -]?)?(?:monthly|months?|weekly|weeks?|hourly|hours?|daily|days?|"
    r"fortnightly|fortnights?|quarterly|quarters?|hr|mo|wk)|ytd|year to date|"
    r"if|would|could|suppose|pretend|hypothetical(?:ly)?|wish|hope|want|expect|might|"
    r"not|don't|didn't|used to|less than|more than|between)\b"
    r"|[€£¥₹%]|\b(?:usd|eur|gbp|aud|nzd|jpy|cny|inr|chf|hkd|us|usa|american|euros?|rupees?|pounds?)\b"
)
_DISCLOSURE = re.compile(
    r"\b(?:i (?:make|earn|am paid|gross)|i'm paid|"
    r"(?:i'm|i am) [0-9]{2,3}(?: years? old)?(?: in canada)? and (?:make|earn)|"
    r"my (?:(?:annual|yearly|gross|base) ){0,3}(?:salary|pay|wages|employment income)"
    r"(?: is| are|'s|:| =)) (?:about |around )?"
)
_AMOUNT = re.compile(
    r"(?:(?:gross|annual|yearly) ){0,2}(?:cad *\$?|\$|c\$)? *"
    r"([1-9][0-9]{0,2}(?:,[0-9]{3}){1,2}|[1-9][0-9]{0,7})(\.[0-9]{1,2})?"
    r"(?: *(k))?(?: (?:cad|canadian dollars?|dollars?))?"
    r"(?: (?:gross|before taxes?|pre[ -]?tax|annually|yearly|a year|per year|per annum)| */ *(?:yr|year)){0,3}"
)


def salary_amount(text: str) -> Decimal | None:
    """Parse first-person pay or a standalone answer to a gross annual CAD prompt."""
    q = " ".join(text.lower().replace("’", "'").split()).rstrip(".!?")
    if _OTHER_BASIS.search(q):
        return None
    # Never pick an arbitrary number out of a question, transaction or past chat.
    statements = _DISCLOSURE.split(q)
    if len(statements) > 2 or (len(statements) == 2 and re.search(
        r"\b(?:says?|said|told|thinks?|friend|partner|spouse|wife|husband|boss)\b", statements[0]
    )):
        return None
    tail = statements[-1]
    match = _AMOUNT.match(tail)
    if not match:
        return None
    rest = tail[match.end():]
    if rest and (len(statements) == 1 or not re.match(
        r"^(?:[,.?!] | (?:in canada|at \d{2}|and i(?:'m| am) \d{2}|how do i|as a)\b)", rest
    )):
        return None
    if re.search(r"\$|\d{4}|\d *k\b|\d,\d", rest):
        return None
    whole, fraction, thousands = match.groups()
    digits = whole.replace(",", "")
    # Ages and calendar years are common answers in the same conversation.
    if not thousands and (len(digits) < 4 or 1900 <= int(digits) <= 2100):
        return None
    value = Decimal(digits + (fraction or "")) * (1000 if thousands else 1)
    return value if value < 100_000_000 else None


def _cad(value: int | Decimal) -> str:
    return "C$" + f"{value:,.2f}".removesuffix(".00")


def salary_comparison(age: int, annual_cad: Decimal | None, *, explain_age: bool = False) -> str:
    """Compare a voluntary disclosure with published earnings, never bank deposits."""
    if not 18 <= age <= 120:
        return "Please provide an age from 18 to 120 for a Canadian salary comparison."
    _, band, low, median, high = next(row for row in _BANDS if age <= row[0])
    benchmark = (
        f"In 2023, Canadian tax filers aged {band} who reported wages, salaries or commissions "
        f"had median annual earnings of {_cad(median)}. The middle half earned "
        f"{_cad(low)} to {_cad(high)}. {_SOURCE}"
    )
    if annual_cad is None or not annual_cad.is_finite() or annual_cad <= 0:
        comparison = "What’s your gross annual pay in Canadian dollars, before tax?"
    else:
        gap = annual_cad - median
        relation = "matches" if not gap else f"is {_cad(abs(gap))} {'above' if gap > 0 else 'below'}"
        comparison = f"Your stated annual pay of {_cad(annual_cad)} {relation} the 2023 median."
    if explain_age:
        return (
            f"At {age}, you fall in the {band} group. Statistics Canada combines those ages, "
            f"so I can’t isolate just {age}-year-olds. The 2023 median for that group was "
            f"{_cad(median)} in annual wages, salaries and commissions, including part-time and "
            f"part-year work. {_SOURCE}\n\n{comparison}"
        )
    return (
        f"{benchmark}\n\n{comparison}\n\n"
        "This group includes part-time and part-year workers. Earnings can include tips and commissions. "
        "These figures are in 2023 dollars, with no inflation adjustment. They can’t establish "
        "an exact percentile or a full-time salary for your specific age."
    )
