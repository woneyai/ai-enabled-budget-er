from decimal import Decimal

import pytest

from app.assistant.agent_context import build_context, mask_text


@pytest.mark.parametrize("tag", ["research_prompt", "conversation_prompt", None, "salary_prompt"])
def test_original_exchange_across_legacy_tags(tag):
    history = [
        ("compare my salary to someone my age", tag),
        ("age", "conversation_prompt"),
        ("answer my old question", "research_prompt"),
    ]
    ctx = build_context(history, "22 canada")
    assert ctx.wealth.age == 22 and ctx.wealth.canada is True and ctx.gross is None
    assert all(ctx.signals[k] for k in ("age", "country", "age_answer", "country_answer", "numeric_answer"))
    assert all(type(v) is bool for v in ctx.signals.values())
    assert not any(v in ctx.masked for v in ("22", "canada"))
    history.append(("22 canada", "salary_prompt"))
    for answer in ("85000", "$85,000", "85k", "I make 85k", "My salary is $85,000 a year"):
        ctx = build_context(history, answer)
        assert ctx.gross == Decimal("85000") and ctx.wealth.amount is None
        assert ctx.signals["numeric_answer"] and ctx.signals["gross_salary"]
        assert ctx.wealth.age == 22 and ctx.wealth.canada is True


@pytest.mark.parametrize("text", [
    "I'm 22 from Canada", "22, Canada", "22 y/o in Canada", "22yo Canadian", "Canada, 22", "Canada and 22",
    "age: 22, country: Canada", "I live in Canada and my age is 22", "I’m 22 and Canadian",
    "My individual net worth in Canada at age 22", "individual net worth, im 22 from canada",
    "I am currently 22 and I’m based in Canada", "I just turned 22. I live in Canada.",
])
def test_age_and_country_disclosures(text):
    ctx = build_context([], text)
    assert (ctx.wealth.age, ctx.wealth.canada) == (22, True)
    assert ctx.gross is ctx.wealth.amount is None


def test_correction_and_short_answers():
    history = [("My salary compared to my age", "salary_prompt"), ("22", "salary_prompt")]
    ctx = build_context(history, "Canada")
    assert ctx.wealth.age == 22 and ctx.wealth.canada is True
    history += [("Canada", "salary_prompt"), ("I make 65k", "salary_prompt")]
    ctx = build_context(history, "Actually I'm 29")
    assert ctx.wealth.age == 29 and ctx.gross == Decimal("65000")
    assert build_context(history, "No, 27").wealth.age == 27
    assert build_context(history, "I live in the United States").wealth.canada is False
    assert build_context(history, "22 UK").wealth.canada is False
    assert build_context(history, "I'm 27 in the UK").wealth.canada is False
    assert build_context(history, "What is inflation in Japan?").wealth.canada is True
    assert build_context(history, "What do 34 year olds make in Germany?").wealth.age == 22


@pytest.mark.parametrize("text", [
    "I'm 22k in debt", "I am 22% over budget", "I am 22 months behind", "22 months",
    "What if I'm 44 in Canada?", "I am 12 years into retirement",
    "I paid 22 on my card", "2025", "I get paid $2,500 monthly", "My salary is 70000 USD",
    "My take-home pay is $45000", "My partner is 23 in Canada", "if I were 35 in Canada",
    "I paid rent of $5000", "Compare $65000 and $70000", "22.50", "22%",
])
def test_unrelated_numbers_and_non_self_are_ignored(text):
    ctx = build_context([("compare my salary to peers", "salary_prompt")], text)
    assert ctx.gross is ctx.wealth.amount is ctx.wealth.age is None


def test_wealth_salary_and_scope_are_independent():
    history = [
        ("I’m 22 in Canada", "research_prompt"),
        ("My individual net worth is $47,000", "wealth_prompt"),
        ("compare my salary by age", "salary_prompt"),
        ("80000", "salary_prompt"),
    ]
    ctx = build_context(history, "what about my net worth?")
    assert ctx.wealth.individual and ctx.wealth.amount == 47000 and ctx.gross == 80000
    ctx = build_context(history, "household")
    assert ctx.wealth.individual is False and ctx.wealth.amount is None and ctx.gross == 80000
    ctx = build_context(history + [("my net worth", "wealth_prompt")], "-$5,000")
    assert ctx.wealth.amount == -5000 and ctx.gross == 80000
    assert build_context(history, "My salary is 79000 USD").gross is None
    ctx = build_context(history, "I'm 24 in Canada and make 72k")
    assert ctx.wealth.age == 24 and ctx.gross == 72000
    ctx = build_context(history + [("My net worth", "wealth_prompt")], "use my balances")
    assert ctx.wealth.amount is None and ctx.gross == 80000


def test_only_a_direct_numeric_reply_gets_bound():
    for tag in (None, "conversation_prompt", "research_prompt"):
        ctx = build_context([("Compare my salary", "salary_prompt"), ("Other question", tag)], "60000")
        assert ctx.wealth.amount is ctx.gross is None
    assert build_context([], "60000").gross is None


def test_reset_and_bound_history():
    history = [("I am 22 in Canada", "research_prompt"), ("I make 80k", "salary_prompt")]
    for extra in [[("start over", None)], [("hello", "conversation_prompt")] * 32]:
        ctx = build_context(history + extra, "my age?")
        assert ctx.wealth.age is ctx.wealth.canada is ctx.gross is None
    assert build_context(history + [("age", None)] * 30, "why?").wealth.age == 22


def test_masking_retains_safe_intent_only():
    for text in ("age", "compare my salary to someone my age", "answer my old question",
                 "individual", "country", "current inflation", "TFSA"):
        assert mask_text(text) == text.lower()
    assert "central bank policy rate" in mask_text("What is the Bank of Canada policy rate?")
    text = "My name is Rose Sunshine. I'm 22 and I live in Canada. I make $71,235.20. me@example.test"
    masked = mask_text(text)
    assert not any(c.isdigit() for c in masked)
    assert all(t not in masked for t in ("rose", "sunshine", "canada", "example", "$", "@"))
    assert "secret" not in mask_text('Call me Secret. "Age 45"')
    assert mask_text('"age country individual"') == "~"
