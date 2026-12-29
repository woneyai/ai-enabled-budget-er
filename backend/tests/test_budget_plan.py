"""Monthly budget branches, shared targets and stale draft protection."""

from datetime import date, timedelta
from decimal import Decimal
from uuid import uuid4

from fastapi import HTTPException

from app.budgets import service
from app.connections.provider import ProviderTransaction
from app.planner import service as planner
from tests import test_budgets_goals_assistant as fixture_source
from tests.test_budgets_goals_assistant import _setup


PLAN = "/v1/budgets/plan"


def branch(category, label, amount):
    return {"category_id": category, "label": label, "amount": amount}


async def fixture_plan(client, payload):
    headers, hid = await _setup(client, payload)
    rows = (await client.get("/v1/categories/", headers=headers)).json()
    ids = {row["slug"]: row["id"] for row in rows}
    return headers, ids, {
        "household_id": hid,
        "currency": "CAD",
        "budget_id": None,
        "revision": None,
        "planned_amount": "150.00",
        "allocations": [
            branch(ids["dining"], "Coffee", "3.33"),
            branch(ids["dining"], "Lunch", "11.68"),
            branch(ids["groceries"], "Market", "100.00"),
        ],
    }


def edit(plan, detail):
    return {**plan, "budget_id": detail["id"], "revision": detail["revision"]}


async def save(client, headers, plan):
    response = await client.post(PLAN, headers=headers, json=plan)
    assert response.status_code == 200, response.text
    return response.json()


async def test_budget_alternatives_keep_names_and_use_net_activity(client, register_payload, monkeypatch):
    snapshot = fixture_source._snapshot()
    for ref, description, amount in (
        ("credit", "TIM HORTONS #1", "4.50"),
        ("net-credit", "LOBLAWS", "8.50"),
        ("transfer", "TRANSFER TO SAVINGS", "-1000"),
        ("card", "CREDIT CARD PAYMENT", "-350"),
        ("income reversal", "PAYROLL DEPOSIT", "-45"),
    ):
        snapshot.accounts[0].transactions.append(
            ProviderTransaction(ref, date.today(), description, Decimal(amount), "CAD")
        )
    monkeypatch.setattr(fixture_source, "_snapshot", lambda: snapshot)
    headers, ids, plan = await fixture_plan(client, register_payload)
    a = await save(client, headers, {**plan, "name": "  Weekdays "})
    b = await save(client, headers, {
        **plan, "name": "Travel", "allocations": [branch(ids["dining"], "Meals", "5.00")],
    })
    assert a["id"] != b["id"] and a["name"] == "Weekdays" and b["name"] == "Travel"
    groceries = next(row for row in a["categories"] if row["category_id"] == ids["groceries"])
    assert Decimal(groceries["actual"]) == Decimal("-8.50")
    assert Decimal(groceries["remaining"]) == Decimal("108.50")
    assert Decimal(b["categories"][0]["actual"]) == Decimal("7.50")
    assert Decimal(b["categories"][0]["remaining"]) == Decimal("-2.50")
    renamed = await save(client, headers, {**edit(plan, a), "name": "Home"})
    assert renamed["name"] == "Home"
    assert renamed["allocations"] == a["allocations"]
    assert (await client.post(PLAN, headers=headers, json={
        **edit(plan, a), "name": "Stale rename",
    })).status_code == 409
    # Older Sankey clients don't send the name. They must preserve a rename
    # made via the bucket editor, even when replacing all allocations.
    older_client = await save(client, headers, edit(plan, renamed))
    assert older_client["name"] == "Home" and older_client["allocations"] == renamed["allocations"]
    assert (await client.get("/v1/budgets/" + b["id"], headers=headers)).json() == b
    assert (await client.post(PLAN, headers=headers, json={**plan, "name": "   "})).status_code == 422
    suggested = await client.post("/v1/budgets/", headers=headers, json={
        "household_id": plan["household_id"], "propose_from_history": True,
    })
    detail = await client.get("/v1/budgets/" + suggested.json()["id"], headers=headers)
    bucket, = detail.json()["categories"]
    assert bucket["category_id"] == ids["dining"] and Decimal(bucket["target"]) == Decimal("2.50")


async def test_virtual_savings_checked_adjustments_and_shared_query(client, register_payload, monkeypatch):
    headers, hid = await _setup(client, register_payload)
    body = {"household_id": hid, "name": "Moving", "current_amount": "25", "target_amount": "100"}
    url = "/v1/goals/"
    result = await client.post(url, headers=headers, json=body)
    assert result.status_code == 201 and result.json()["progress_pct"] == 25
    first = url + result.json()["id"]
    for changes in ({"target_amount": "0.001"}, {"current_amount": "105"}):
        assert (await client.post(url, headers=headers, json={**body, **changes})).status_code == 422
    add = {"amount": "75", "expected_amount": "25.00"}
    completed = await client.post(first + "/contribute", headers=headers, json=add)
    assert completed.json()["status"] == "completed" and completed.json()["progress_pct"] == 100
    assert (await client.post(first + "/contribute", headers=headers, json=add)).status_code == 409
    assert (await client.post(first + "/release", headers=headers, json={"amount": "110"})).status_code == 400
    released = await client.post(first + "/release", headers=headers, json={"amount": "26.50"})
    assert released.json()["status"] == "active" and released.json()["progress_pct"] == 73.5
    assert (await client.post(first + "/contribute", headers=headers, json={"amount": "27"})).status_code == 400
    await client.post(url, headers=headers, json={**body, "name": "Travel"})
    await client.post(url, headers=headers, json={**body, "name": "Other", "currency": "USD"})
    calls = []
    previous = planner.monthly_surplus

    async def count(db, household, currency):
        calls.append(currency)
        return await previous(db, household, currency)

    monkeypatch.setattr(planner, "monthly_surplus", count)
    listed = await client.get(url, headers=headers, params={"household_id": hid})
    assert len(listed.json()) == 3 and sorted(calls) == ["CAD", "USD"]
    assert [g["progress_pct"] for g in listed.json()] == [73.5, 25, 25]


async def test_split_plan_round_trip_actuals_and_replacement(client, register_payload):
    headers, ids, plan = await fixture_plan(client, register_payload)
    result = await save(client, headers, plan)
    url = "/v1/budgets/" + result["id"]
    assert (await client.get(url, headers=headers)).json() == result
    assert result["planned_amount"] == "150.00"
    assert result["allocations"] == plan["allocations"]
    assert result["revision"]
    rows = {r["category_id"]: r for r in result["categories"]}
    assert set(rows) == {ids["dining"], ids["groceries"]}
    dining = rows[ids["dining"]]
    assert dining["target"] == "15.01"
    assert Decimal(dining["actual"]) == 12
    assert Decimal(dining["remaining"]) == Decimal("3.01")

    draft = edit(plan, result)
    draft["allocations"] = [branch(ids["dining"], "  Weekend  ", "1E+2")]
    changed = await save(client, headers, draft)
    assert changed["id"] == result["id"]
    assert changed["revision"] != result["revision"]
    assert changed["allocations"] == [branch(ids["dining"], "Weekend", "100.00")]
    assert len(changed["categories"]) == 1
    assert changed["categories"][0]["target"] == "100.00"
    assert Decimal(changed["categories"][0]["actual"]) == 12
    assert (await client.post(PLAN, headers=headers, json=draft)).status_code == 409
    assert (await client.get(url, headers=headers)).json() == changed


async def test_regular_target_updates_respect_branches_and_rollover(client, register_payload):
    headers, ids, plan = await fixture_plan(client, register_payload)
    res = await client.post(
        "/v1/budgets/", headers=headers, json={"household_id": plan["household_id"]}
    )
    url = "/v1/budgets/" + res.json()["id"]
    original = (await client.get(url, headers=headers)).json()
    assert original["allocations"] is None and original["planned_amount"] is None

    async def target(slug, amount):
        res = await client.put(
            url + "/categories", headers=headers,
            json={"category_id": ids[slug], "target": amount, "rollover": False},
        )
        return res.status_code

    assert await target("dining", "22.00") == 200
    stale = edit(plan, original)
    assert (await client.post(PLAN, headers=headers, json=stale)).status_code == 409
    current = (await client.get(url, headers=headers)).json()
    split = await save(client, headers, edit(plan, current))
    dining = next(c for c in split["categories"] if c["category_id"] == ids["dining"])
    assert not dining["rollover"]
    assert await target("dining", "58") == 409
    assert await target("groceries", "0") == 409
    assert (await client.get(url, headers=headers)).json() == split
    assert await target("groceries", "200") == 200
    assert await target("other", "0.01") == 200
    changed = (await client.get(url, headers=headers)).json()
    assert changed["allocations"] == [
        *plan["allocations"][:2],
        branch(ids["groceries"], "Market", "200.00"),
        branch(ids["other"], "Other", "0.01"),
    ]
    assert changed["planned_amount"] == "215.02"
    assert changed["revision"] != split["revision"]


async def test_plan_ownership_private_categories_and_currency(client, register_payload):
    headers, ids, plan = await fixture_plan(client, register_payload)
    other, _, foreign = await fixture_plan(client, {**register_payload, "email": "other@example.com"})
    created = await client.post(
        "/v1/categories/", headers=other,
        json={"household_id": foreign["household_id"], "name": "Backpacking"},
    )
    custom = branch(created.json()["id"], "Trip", "5")
    assert (await save(client, other, {**foreign, "allocations": [custom]}))["allocations"]
    result = await save(client, headers, plan)
    draft = edit(plan, result)
    url = "/v1/budgets/" + result["id"]
    for auth, body, expected in [
        (other, plan, 404),
        (other, draft, 404),
        (other, edit(foreign, result), 404),
        (headers, edit(foreign, result), 404),
        (headers, {**draft, "currency": "USD"}, 400),
        (headers, {**draft, "allocations": [custom]}, 400),
        (headers, {**plan, "allocations": [custom]}, 400),
        (headers, {**draft, "allocations": [branch(str(uuid4()), "Unknown", "1")]}, 400),
    ]:
        assert (await client.post(PLAN, headers=auth, json=body)).status_code == expected
    assert (await client.get(url, headers=other)).status_code == 404
    assert (await client.get(url, headers=headers)).json() == result
    listing = await client.get(
        "/v1/budgets/", headers=headers, params={"household_id": plan["household_id"]}
    )
    assert len(listing.json()) == 1


async def test_plan_allocation_limits_and_exact_cents(client, register_payload):
    headers, ids, plan = await fixture_plan(client, register_payload)
    first = plan["allocations"][0]
    many = [branch(ids["other"], str(i), "0.01") for i in range(61)]
    cases = [
        {"budget_id": str(uuid4())},
        {"revision": "stale"},
        {"planned_amount": "115.00"},
        {"planned_amount": "1000000000000.00"},
        {"planned_amount": "150.001"},
        {"allocations": []},
        {"allocations": many},
        {"allocations": [first, branch(ids["other"], " COFFEE ", "1")]},
        *[{"allocations": [{**first, "label": name}]} for name in ("   ", "a" * 61, "A\x00B")],
        *[{"allocations": [{**first, "amount": value}]}
          for value in ("0", "-1", ".001", "0.011", "NaN", "Infinity", "1e-1000000000")],
    ]
    for case in cases:
        res = await client.post(PLAN, headers=headers, json={**plan, **case})
        assert res.status_code == 422, case
    exact = await save(client, headers, {**plan, "allocations": many[:60], "planned_amount": "0.60"})
    assert exact["categories"][0]["target"] == "0.60"
    assert exact["allocations"] == many[:60]


async def test_switching_month_invalidates_old_revision_without_erasing_history(
    client, register_payload, monkeypatch
):
    headers, ids, plan = await fixture_plan(client, register_payload)
    original = await save(client, headers, plan)
    url = "/v1/budgets/" + original["id"]
    next_month = date.fromisoformat(original["period_end"]) + timedelta(days=1)

    class NextMonth(date):
        @classmethod
        def today(cls):
            return next_month

    with monkeypatch.context() as patch:
        patch.setattr(service, "date", NextMonth)
        blank = (await client.get(url, headers=headers)).json()
        assert blank["revision"] != original["revision"]
        assert blank["categories"] == [] and blank["allocations"] is None
        stale = await client.post(PLAN, headers=headers, json=edit(plan, original))
        assert stale.status_code == 409
        draft = edit(plan, blank)
        draft["allocations"] = [branch(ids["other"], "New month", "15")]
        result = await save(client, headers, draft)
        assert result["period_start"] == next_month.isoformat()
        assert result["revision"] != blank["revision"]
    assert (await client.get(url, headers=headers)).json() == original


async def test_failed_response_rolls_back_whole_plan(client, register_payload, monkeypatch):
    headers, ids, plan = await fixture_plan(client, register_payload)
    original = await save(client, headers, plan)
    draft = edit(plan, original)
    draft["allocations"] = [branch(ids["other"], "Replacement", "22")]

    async def fail(*args):
        raise HTTPException(503, "Simulated failure after flushing")

    with monkeypatch.context() as patch:
        patch.setattr(service, "budget_detail", fail)
        for request in (draft, plan):
            assert (await client.post(PLAN, headers=headers, json=request)).status_code == 503
    url = "/v1/budgets/" + original["id"]
    assert (await client.get(url, headers=headers)).json() == original
    listing = await client.get(
        "/v1/budgets/", headers=headers, params={"household_id": plan["household_id"]}
    )
    assert len(listing.json()) == 1
