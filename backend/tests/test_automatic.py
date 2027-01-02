"""One composer, local context across tools, closed provider fixtures."""

import json

import pytest
from sqlalchemy import select

from app.assistant.models import Message
from app.connections.models import Account, BankConnection
from app.core.database import get_db
from app.main import app
from tests.test_beta_chat import _reserved
from tests.test_conversational import setup
from tests.test_research import web  # noqa: F401


async def automatic(client, register_payload, monkeypatch, answers=None, **opts):
    send, sent, route, auth, hid = await setup(client, register_payload, monkeypatch, answers or [], **opts)

    async def ask(q):
        result = await send(q, conversational=False, automatic=True)
        assert result.status_code == 200, result.text
        return result.json()["content"]

    return ask, sent, route, auth, hid


async def test_original_exchange_without_separate_modes(client, register_payload, monkeypatch):
    ask, sent, route, auth, hid = await automatic(client, register_payload, monkeypatch)
    assert "your age" in await ask("how does my net worth compare to other people my age")
    worth = await ask("individual net worth, im 22 from canada")
    assert "under 35" in worth and "$2,500" in worth and "pid=1110001601" in worth
    for message in ["compare my salary to someone my age", "age"]:
        pay = await ask(message)
        assert "15 to 24" in pay and "16,200" in pay and "pid=1110007201" in pay
        assert "gross annual" in pay and "2,500" not in pay
    pay = await ask("I make 65k")
    assert "48,800" in pay and "above" in pay
    new_age = await ask("actually I'm 29")
    assert "25 to 34" in new_age and "16,400" in new_age
    worth = await ask("how about my net worth?")
    assert "65,000" not in worth and "$2,500" in worth
    assert await _reserved() == 0 and not sent
    assert len((await client.get(route, headers=auth)).json()) == 14
    new = (await client.post("/v1/assistant/conversations", headers=auth, json={"household_id": hid})).json()
    separate = await client.post(f"/v1/assistant/conversations/{new['id']}/messages", headers=auth,
                                 json={"automatic": True, "message": "compare my salary to someone my age"})
    assert "your age" in separate.json()["content"] and "65,000" not in separate.text


async def test_recover_old_conversation_after_upgrade(client, register_payload, monkeypatch):
    ask, sent, route, *_ = await automatic(client, register_payload, monkeypatch)
    from uuid import UUID
    async for db in app.dependency_overrides[get_db]():
        for question, tag in [
            ("individual net worth, im 22 from canada", "wealth_prompt"),
            ("compare my salary to someone my age", "research_prompt"),
            ("age", "conversation_prompt"),
        ]:
            db.add(Message(conversation_id=UUID(route.split("/")[-2]), role="user", content=question, tool_name=tag))
            await db.flush()
        await db.commit()
    pay = await ask("age")
    assert "16,200" in pay and "15 to 24" in pay and not sent


async def test_no_combined_pay_and_no_mixed_sample_total(client, register_payload, monkeypatch):
    ask, sent, *_ = await automatic(client, register_payload, monkeypatch)
    async for db in app.dependency_overrides[get_db]():
        bank = await db.scalar(select(BankConnection))
        statement = BankConnection(household_id=bank.household_id, provider="csv", status="active",
                                   login_id_encrypted="fixture")
        db.add(statement)
        await db.flush()
        db.add(Account(name="Statement", connection_id=statement.id, external_id="statement", type="savings",
                       currency="CAD", balance=49000))
        await db.commit()
    reply = await ask("Compare my individual net worth in Canada at age 22 to my peers")
    assert "sample" in reply and "statements" in reply and "2,500" in reply and "49,000" not in reply
    pay = await ask("what about my salary?")
    assert "gross annual" in pay and "3,000" not in pay
    for q in ("I get paid $2,750 monthly", "My salary is 70000 USD", "My take-home pay is $45000"):
        assert "gross annual" in await ask(q)
    assert not sent


async def test_automatic_search_followup_and_public_egress(web):
    ask, sent, *_ = web
    async def message(q):
        response = await ask(q, conversational=False, research=False, automatic=True)
        assert response.status_code == 200, response.text
        return response.json()["tool_name"]

    assert await message("Individual net worth, I'm 22 from Canada") == "peer_comparison"
    assert await message("My salary is $71,235 a year") == "peer_comparison"
    assert await message("What is typical grocery spending for people my age?") == "web_research"
    assert sent[-1]["input"].endswith("ages 18-24")
    assert await message("What is the current Bank of Canada policy rate?") == "web_research"
    assert sent[-1]["input"] == "Canada: Bank of Canada policy rate; current rate"
    assert await message("What is the annual TFSA contribution limit for 2025?") == "web_research"
    assert await message("What about for 2026?") == "web_research"
    assert sent[-1]["input"].endswith("tax year 2026")
    assert await message("compare my salary to my peers") == "peer_comparison"
    assert all(secret not in json.dumps(sent) for secret in ("71,235", "71235", "I'm 22", "2,500"))


async def test_no_unconsented_call_or_untrusted_parameters(client, register_payload, monkeypatch):
    ask, sent, *_ = await setup(client, register_payload, monkeypatch, [], enable=False)
    assert (await ask("Hi", automatic=True)).status_code == 422
    for q in ("compare my salary to someone my age", "current inflation rate", "hello"):
        assert (await ask(q, automatic=True, conversational=False)).status_code == 409
    assert not sent


async def test_conversation_continuity_does_not_leak_private_figures(client, register_payload, monkeypatch):
    ask, sent, *_ = await automatic(client, register_payload, monkeypatch, [
        {"scope": "conversation", "lookup": "none", "answer": "Track how stable your pay is."},
    ])
    await ask("individual net worth, im 22 from canada")
    await ask("My salary is CAD 63241")
    await ask("How can I negotiate a raise?")
    packet = json.loads(sent[-1]["messages"][1]["content"])
    assert "annual pay" in str(packet["dialogue"])
    assert not any(t in str(packet) for t in ["63241", "63,241", "16,200", "22", "Canada", "statcan"])


async def test_allowed_model_suggestion_only_uses_local_data(client, register_payload, monkeypatch):
    ask, sent, *_ = await automatic(client, register_payload, monkeypatch, [
        {"scope": "conversation", "lookup": "balances", "answer": "Fake value $700,000"},
    ])
    result = await ask("What am I sitting on financially?")
    assert "2,500" in result and "700,000" not in result
    assert len(sent) == 2 and "2,500" not in str(sent)
    assert "lookup" in sent[-1]["response_format"]["json_schema"]["schema"]["required"]


@pytest.mark.parametrize("invalid", [
    {"scope": "conversation", "answer": "", "lookup": "send_payment"},
    {"scope": "conversation", "answer": "", "lookup": "balances", "other_household": "unknown"},
    {"scope": "declined", "answer": "", "lookup": "balances"},
    {"scope": "conversation", "answer": "", "lookup": "https://evil.example"},
])
async def test_no_unapproved_lookup_retry_or_model_arguments(client, register_payload, monkeypatch, invalid):
    ask, sent, *_ = await setup(client, register_payload, monkeypatch, [invalid])
    response = await ask("What am I sitting on financially?", conversational=False, automatic=True)
    assert response.status_code in (422, 503) and "2,500" not in response.text and len(sent) == 2
