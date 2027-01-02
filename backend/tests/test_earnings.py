from decimal import Decimal

import pytest

from app.assistant.earnings import salary_amount, salary_comparison


@pytest.mark.parametrize(("text", "value"), [
    ("I make 65k", "65000"),
    ("85000", "85000"),
    ("my salary is $65,000 per year", "65000"),
    ("I’m 22 in Canada and I earn CAD 74.5K before taxes. How do I compare?", "74500"),
    ("My gross annual salary is C$95,250.45", "95250.45"),
    ("I gross $89k a year in Canada", "89000"),
    ("$64,000 CAD annually", "64000"),
    ("I'm paid 88k/yr", "88000"),
    ("My yearly wages are 42,300 Canadian dollars.", "42300"),
    ("I'm 22 in Canada and make $65K. Is that above or below the median?", "65000"),
])
def test_personal_pay_or_direct_reply(text, value):
    assert salary_amount(text) == Decimal(value)


@pytest.mark.parametrize("text", [
    "22", "2024", "I’m 22 in Canada", "$0", "I make -65k", "I earn 70,00",
    "my partner makes 65k", "my spouse’s salary is 65k", "we make 85k",
    "my household salary is 65k", "I make $65,000 combined", "my balance is 65000",
    "I earn $45/hr", "I make $4200 monthly", "I make $5,000 biweekly",
    "I make $65k net", "my take-home pay is 65k", "I make $65000 after tax",
    "I make $65,000 in deposits", "I earn 65k from investments", "my salary is $65k plus bonus",
    "I make US$65,000", "I make $65,000 USD", "my salary is €85,000", "65k GBP",
    "if I make $65k", "I earn 50k to 60k", "I make 65k, my partner earns 50k",
    "I make $80k and I earn $85k", "I make 85k from my rental", "I make 12.345k",
    "My account number is 85000", "I don't earn 65k", "I make 65% more",
    "My friend says I make 65k", "I make $65k in Canada as a freelancer",
])
def test_unsuitable_basis_or_ambiguous_amount_is_not_used(text):
    assert salary_amount(text) is None


@pytest.mark.parametrize(("start", "end", "band", "median"), [
    (18, 24, "15 to 24", "16,200"),
    (25, 34, "25 to 34", "48,600"),
    (35, 44, "35 to 44", "63,770"),
    (45, 54, "45 to 54", "67,800"),
    (55, 64, "55 to 64", "54,020"),
    (65, 74, "65 to 74", "20,960"),
    (75, 120, "75 or older", "630"),
])
def test_tax_filer_age_bands(start, end, band, median):
    for age in (start, end):
        reply = salary_comparison(age, None)
        assert f"aged {band}" in reply
        assert f"median annual earnings of C${median}" in reply
        assert "gross annual pay" in reply
        assert "Your stated" not in reply
        assert "2023" in reply and "part-time" in reply and "part-year" in reply
        assert "[1](https://www150.statcan.gc.ca/t1/tbl1/en/tv.action?pid=1110007201)" in reply


def test_gap_uses_exact_arithmetic_and_discloses_scope():
    reply = salary_comparison(22, Decimal("65000.25"))
    assert "C$48,800.25 above" in reply
    assert "C$7,660 to C$31,550" in reply
    assert "exact percentile" in reply and "inflation" in reply
    assert "matches the 2023 median" in salary_comparison(25, Decimal("48600"))
    assert "C$300 below" in salary_comparison(25, Decimal("48300"))


def test_invalid_inputs_do_not_generate_a_comparison():
    for age in (17, 121):
        assert "median" not in salary_comparison(age, Decimal("85000"))
    for amount in ("-200", "0", "NaN", "Infinity"):
        assert "Your stated" not in salary_comparison(22, Decimal(amount))
