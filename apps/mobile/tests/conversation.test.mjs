import { test } from "node:test";
import assert from "node:assert/strict";
import { assistantReportPrompt, defaultView, parseViewPrompt } from "../../../packages/api-client/src/explore.ts";
import {
  aiDisclosure, chatError, conversationDisclosure, conversationLimit, conversationPrompts, splitReply,
} from "../../../packages/api-client/src/assistant.ts";

test("conversational follow-ups stay in the chat unless a visual is requested", () => {
  for (const question of [
    "How does that compare to last month?",
    "Can you explain that more simply?",
    "What's the trend over time?",
    "What does a Sankey diagram mean?",
    "Explain it without creating a chart.",
    "How do I budget for a place called “Pie Chart”?",
  ]) {
    assert.equal(assistantReportPrompt(question, true), undefined, question);
  }
  for (const [question, chart] of [
    ["Show that as a pie chart", "pie"],
    ["Make a bar graph by merchant", "bar"],
    ["Cash flow as a Sankey", "sankey"],
    ["List my transactions", "list"],
    ["Line graph over time", "line"],
  ]) {
    assert.equal(assistantReportPrompt(question, true), question);
    assert.equal(parseViewPrompt(question, defaultView()).chart, chart);
  }
  assert.ok(conversationPrompts.some(q => assistantReportPrompt(q, true)));
  assert.ok(conversationPrompts.some(q => !assistantReportPrompt(q, true)));
  assert.equal(assistantReportPrompt("Uber Eats vs other restaurants"), "Uber Eats vs other restaurants");
});

test("the optional mode has its own disclosure, error recovery and multi-paragraph replies", () => {
  const mode = { enabled: true, available: true, provider: "openai", generated_chat: true };
  assert.match(aiDisclosure(mode), /conversational chat/i);
  assert.match(conversationDisclosure, /OpenAI/);
  assert.match(conversationDisclosure, /filtered/i);
  assert.match(conversationDisclosure, /recent/i);
  assert.equal(conversationLimit, 1200);
  const error = code => chatError({ data: { detail: { code, message: "hidden" } } });
  assert.match(error("AI_UNSAFE_REQUEST"), /private details|passwords/i);
  assert.match(error("AI_MESSAGE_TOO_LONG"), /1,200/);
  assert.match(error("AI_BUDGET_EXHAUSTED"), /allowance/i);
  assert.match(error("AI_LIMIT_REACHED"), /limit/i);
  assert.match(error("AI_DAILY_LIMIT"), /midnight UTC/i);
  const content = "Let's start with rent.\n\nWhat are your fixed expenses?";
  assert.deepEqual(splitReply({ role: "assistant", tool_name: "ai_conversation", content }), { answer: content });
});
