import assert from "node:assert/strict";
import { test } from "node:test";
import { chatGroups } from "../src/assistant.ts";
import { chatReportDefaults, parseViewPrompt } from "../src/explore.ts";

test("sidebar search filters within the project and lists pinned chats once", () => {
  const history = [
    { id: "one", title: "Travel goals", project_id: "trip" },
    { id: "two", title: "Travel costs", project_id: "trip", pinned: true },
    { id: "three", title: "Travel insurance", project_id: "fees", pinned: true },
  ];
  assert.deepEqual(chatGroups(history, " TRAVEL ", "trip"), [
    { name: "Pinned", chats: [history[1]] },
    { name: "Recent", chats: [history[0]] },
  ]);
  assert.deepEqual(chatGroups(history, "insurance", "trip"), []);
  assert.deepEqual(chatGroups(history, "insurance", null), [{ name: "Pinned", chats: [history[2]] }]);
});

test("report preferences apply only until the user asks for a different view", () => {
  const saved = { currency: "USD", days: 90, chart: "pie" };
  const report = chatReportDefaults(saved);
  assert.equal(report.currency, "USD");
  assert.equal(report.chart, "pie");
  assert.equal(Date.parse(report.to) - Date.parse(report.from), 89 * 86400000);
  const asked = parseViewPrompt("Show my CAD spending as a bar chart for the last 7 days", report);
  assert.equal(asked.chart, "bar");
  assert.equal(asked.currency, "CAD");
  assert.equal(Date.parse(asked.to) - Date.parse(asked.from), 6 * 86400000);
  assert.equal(chatReportDefaults(null).currency, "CAD");
  assert.equal(chatReportDefaults(null).chart, "bar");
});
