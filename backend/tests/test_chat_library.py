"""Projects and report preferences stay scoped to a person and household."""

import json

from app.assistant.evidence import _resolve
from app.assistant.models import ChatMemory
from tests.test_assistant_integrations import _chat
from tests.test_beta_chat import OPT_IN, SETTINGS, _setup


async def test_chat_projects_and_memory(client, register_payload):
    headers, household, messages = await _chat(client, register_payload)
    other, other_household, other_messages = await _chat(client, {**register_payload, "email": "second@example.com"})
    chat = messages.removesuffix("/messages")
    library = f"/v1/assistant/library/{household}"
    empty = {"projects": [], "memory": None}
    assert (await client.get(library, headers=headers)).json() == empty
    assert (await client.get(library, headers=other)).status_code == 404

    created = await client.post(library + "/projects", headers=headers, json={"name": "Plan a@example.com"})
    assert created.status_code == 201
    project = created.json()
    assert "a@example.com" not in project["name"]
    pid = project["id"]
    path = library + "/projects/" + pid
    assert (await client.patch(path, headers=headers, json={"name": "Travel"})).json()["name"] == "Travel"
    other_path = path.replace(household, other_household)
    assert (await client.delete(other_path, headers=other)).status_code == 404
    assert (await client.patch(other_messages.removesuffix("/messages"), headers=other,
                               json={"project_id": pid})).status_code == 404
    assert (await client.post("/v1/assistant/conversations", headers=other,
                              json={"household_id": other_household, "project_id": pid})).status_code == 404
    updated = await client.patch(chat, headers=headers, json={"project_id": pid, "pinned": True})
    assert updated.json()["pinned"] and updated.json()["project_id"] == pid
    assert (await client.post(messages, headers=headers, json={"message": "What are my balances?"})).is_success

    memory = {"currency": "USD", "days": 7, "chart": "pie"}
    assert (await client.put(library + "/memory", headers=headers, json={**memory, "secret": "no"})).status_code == 422
    assert (await client.put(library + "/memory", headers=headers, json=memory)).json() == memory
    assert (await client.get(library, headers=headers)).json()["memory"] == memory
    assert (await client.delete(library + "/memory", headers=other)).status_code == 404
    assert (await client.put(library + "/memory", headers=headers, json={**memory, "days": 90})).json()["days"] == 90
    assert (await client.delete(library + "/memory", headers=headers)).status_code == 204
    assert (await client.delete(path, headers=headers)).status_code == 204
    assert (await client.get(library, headers=headers)).json() == empty
    history = (await client.get(f"/v1/assistant/conversations?household_id={household}", headers=headers)).json()
    assert history[0]["project_id"] is None and history[0]["pinned"]
    assert len((await client.get(messages, headers=headers)).json()) == 2


def test_explicit_and_followup_filters_take_priority_over_memory():
    memory = ChatMemory(currency="USD", days=90, chart="line")
    question = "how much did i spend?"
    args = _resolve(question, [], memory)[1]
    assert (args["currency"], args["days"]) == ("USD", 90)
    explicit = "what was my spending in cad in the last 7 days?"
    for q, history in [(explicit, []), ("what about groceries?", [explicit])]:
        args = _resolve(q, history, memory)[1]
        assert (args["currency"], args["days"]) == ("CAD", 7)


async def test_memory_changes_calculation_without_model_permission_or_raw_context(client, register_payload, monkeypatch):
    responses = ["For [PERIOD], [SUBJECT] spending averaged [DAILY] a day, totaling [SPENT]."] * 2
    headers, household, chat, captured = await _setup(client, register_payload, monkeypatch, responses)
    path = f"/v1/assistant/library/{household}"
    # The synthetic purchase is dated the 15th or today, whichever is earlier.
    preferences = {"currency": "CAD", "days": 90, "chart": "sankey"}
    assert (await client.put(path + "/memory", headers=headers, json=preferences)).status_code == 200
    project = await client.post(path + "/projects", headers=headers, json={"name": "Secret project"})
    await client.patch(chat.removesuffix("/messages"), headers=headers, json={"project_id": project.json()["id"]})
    question = {"message": "What is my daily average spending at Tim Hortons?"}
    denied = await client.post(chat, headers=headers, json=question)
    assert denied.status_code == 409 and not captured
    await client.patch(SETTINGS, headers=headers, json=OPT_IN)
    for expected in ("0.13", "0.40"):
        result = await client.post(chat, headers=headers, json=question)
        assert result.status_code == 200, result.text
        assert expected in result.json()["content"]
        await client.delete(path + "/memory", headers=headers)
    assert len(captured) == 2
    outbound = json.dumps(captured).lower()
    for private in ("tim hortons", "secret project", household, project.json()["id"], "sankey", "cad", "0.40"):
        assert private not in outbound
