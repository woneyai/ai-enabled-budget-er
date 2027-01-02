"""Deterministic local evidence selection with synthetic reports. No external model."""

import json
import uuid
from datetime import date, timedelta
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from app.assistant import conversation_facts as facts
from app.assistant.models import ChatMemory
from app.core.database import get_db
from app.main import app
from tests.test_budgets_goals_assistant import _setup


async def test_open_conversation_and_an_explanation_do_not_need_accounts():
    assert await facts.conversational_evidence(None, uuid.uuid4(), "Hi, can we talk about money?", [], None) is None
    assert await facts.conversational_evidence(None, uuid.uuid4(), "Hey, how are you doing?", [], None) is None
    result = await facts.conversational_evidence(
        None, uuid.uuid4(), "Can you explain that more simply?", ["How do I start saving?"], None,
    )
    assert result.brief.topic == "saving" and result.brief.aim == "learn"
    assert result.values == {}


async def test_scoped_merchant_category_and_time_followups(client, register_payload):
    _, household_id = await _setup(client, register_payload)
    household = uuid.UUID(household_id)
    async for db in app.dependency_overrides[get_db]():
        for label in ["dining", "Tim Hortons"]:
            history = ["Can you simplify that?", f"How much did I spend on {label} last month?"]
            result = await facts.conversational_evidence(db, household, "Actually, this month", history, None)
            assert result.values["SPENT"] == "$12.00 CAD"
            assert result.values["SUBJECT"] == label
            assert str(date.today().replace(day=1)) in result.values["PERIOD"]
            assert label not in result.brief.model_dump_json()
            assert "12.00" not in result.brief.model_dump_json()
            assert await facts.conversational_evidence(db, uuid.uuid4(), "Actually, this month", history, None) is None
            assert await facts.conversational_evidence(db, household, "What about USD?", history, None) is None
            assert await facts.conversational_evidence(db, household, "Compare CAD and USD spending", [], None) is None


async def test_plan_with_a_new_time_horizon_keeps_original_target_and_local_values():
    goal = "I want to save USD 5,000 for moving out in six months."
    query = "Actually make that nine months"
    household = uuid.uuid4()
    initial = await facts.conversational_evidence(None, household, goal, [], None)
    assert initial.values["MONTHLY_SAVING"] == "$833.34 USD"
    revised = await facts.conversational_evidence(None, household, query, [goal], None)
    assert revised.values == {"TARGET": "$5,000.00 USD", "MONTHS": "9 months", "MONTHLY_SAVING": "$555.56 USD"}
    assert set(revised.brief.required) == set(revised.values)
    assert not any(word in revised.brief.model_dump_json() for word in ("USD", "5000", "moving", "nine", "555"))
    assert await facts.conversational_evidence(None, household, query, ["Tell me about credit", goal], None) is None
    result = await facts.conversational_evidence(None, household, "Explain that", [query, goal], None)
    assert result == revised
    plan = await facts.conversational_evidence(
        None, household, "How much per month should I save for a $3k six-month plan?", [], None,
    )
    assert plan.values["MONTHLY_SAVING"] == "$500.00 CAD"


@pytest.mark.parametrize("text", [
    "I want to save $500 per month for six months",
    "I plan to save 50 dollars a month for 6 months",
    "Save $1000 CAD or $500 USD over six months",
    "Save $4,000 over 0 months",
    "Save $300 over 122 months",
    "Save $1000 starting with $200 in six months",
    "Can I save enough in 6 months?",
    "What if my rent was $400 a week?",
    "What if my rent was $400 less?",
    "What if my rent was $500 and utilities $200?",
])
async def test_ambiguous_scenarios_provide_no_misleading_savings_or_rent(text):
    assert await facts.conversational_evidence(None, uuid.uuid4(), text, [], None) is None


@pytest.mark.parametrize("label", ["Rent", "Housing & Rent"])
async def test_rent_scenario_never_replaces_unrelated_costs(monkeypatch, label):
    mock = AsyncMock(side_effect=[
        json.dumps({"income": "3200", "spending": "2700"}),
        json.dumps([{"currency": "CAD", "amount": "1250", "name": label}]),
    ])
    monkeypatch.setattr(facts, "run_tool", mock)
    household = uuid.uuid4()
    result = await facts.conversational_evidence(
        None, household, "What if my rent was $2,000 instead?", [], ChatMemory(currency="CAD"),
    )
    for call in mock.await_args_list:
        assert call.args[1] == household
        assert call.args[3]["end"] == date.today().replace(day=1) - timedelta(days=1)
    assert result.values["RENT"] == "$2,000.00 CAD"
    assert "2,000" not in result.brief.model_dump_json()
    if label == "Rent":
        assert result.values["NET"] == "$500.00 CAD"
        assert result.values["REVISED_NET"] == "-$250.00 CAD"
        assert "deficit" in result.brief.observations
    else:
        assert result.values == {"RENT": "$2,000.00 CAD"}
        assert "partial" in result.brief.observations


@pytest.mark.parametrize("paid,expected", [("1,250", "-$250.00 CAD"), ("1,901", None)])
async def test_user_can_clarify_the_rent_portion_of_a_mixed_housing_total(monkeypatch, paid, expected):
    reports = AsyncMock(side_effect=[
        json.dumps({"income": "3200", "spending": "2700"}),
        json.dumps([{"currency": "CAD", "amount": "1900", "name": "Housing & Rent"}]),
    ])
    monkeypatch.setattr(facts, "run_tool", reports)
    result = await facts.conversational_evidence(
        None, uuid.uuid4(), "I paid $" + paid + " in rent last month", ["What if my rent was $2000 instead?"], None,
    )
    assert result.values.get("REVISED_NET") == expected
    assert paid not in result.brief.model_dump_json()


async def test_access_errors_are_not_suppressed(monkeypatch):
    monkeypatch.setattr(facts, "evidence_for", AsyncMock(side_effect=HTTPException(403, "Access denied")))
    with pytest.raises(HTTPException) as error:
        await facts.conversational_evidence(None, uuid.uuid4(), "What did I spend?", [], None)
    assert error.value.status_code == 403


async def test_move_out_question_uses_a_complete_recorded_month(monkeypatch):
    local = AsyncMock(return_value=json.dumps({"income": "3400", "spending": "2450"}))
    monkeypatch.setattr("app.assistant.evidence.run_tool", local)
    result = await facts.conversational_evidence(
        None, uuid.uuid4(), "I'm thinking of moving out in six months. Can I afford it?", [], ChatMemory(currency="USD"),
    )
    assert result.brief.topic == "cash_flow" and result.brief.aim == "estimate_room"
    assert result.values["NET"] == "$950.00 USD"
    assert result.values["PERIOD"].endswith(str(date.today().replace(day=1) - timedelta(days=1)))
