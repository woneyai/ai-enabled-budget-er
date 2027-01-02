import { test } from "node:test";
import assert from "node:assert/strict";
import { assistantReportPrompt, defaultView, parseViewPrompt } from "../../../packages/api-client/src/explore.ts";
import {
  aiDisclosure, chatError, conversationDisclosure, conversationLimit, conversationPrompts,
  automaticChat, researchSources, splitReply,
} from "../../../packages/api-client/src/assistant.ts";

test("wealth, salary and peer benchmarks stay out of transaction reports", () => {
  for (const chat of [false, true]) {
    for (const question of [
      "How does my net worth compare to other people my age?",
      "Net-worth vs peers", "My networth compared with Canadians",
      "Where do I stand for my age?", "How do I compare with my peers?",
      "Compare that to people my age", "How does that compare to the median?",
      "What about vs the typical Canadian?", "How does mine compare to the national average?",
      "Show a chart of median net worth by age group",
      "Compare my salary to the median in Vancouver",
      "Show me a table of wages by month", "Show a chart of my percentile",
      "What about salaries?", "My salary vs last year",
    ]) assert.equal(assistantReportPrompt(question, chat), undefined, question);
    for (const question of [
      "Show Uber Eats vs other restaurants as a bar chart",
      "Show a chart of average spending by month",
      "Show a graph of “Net Worth” vs groceries last month",
    ]) assert.equal(assistantReportPrompt(question, chat), question);
  }
  assert.equal(assistantReportPrompt("Show that as a chart", true, "peer_comparison"), undefined);
  assert.equal(assistantReportPrompt("Show my spending as a chart", true, "peer_comparison"), "Show my spending as a chart");
  for (const question of ["Compare January with February", "Groceries vs dining",
    "Compare my average spending by month", "Compare Amazon to average grocery costs last month"]) {
    assert.equal(assistantReportPrompt(question), question);
  }
});

test("conversational follow-ups stay in the chat unless a visual is requested", () => {
  for (const question of [
    "How does that compare to last month?",
    "Can you explain that more simply?",
    "What's the trend over time?",
    "What does a Sankey diagram mean?",
    "Explain it without creating a chart.",
    "How do I budget for a place called “Pie Chart”?",
    "Can you see my spending by category?",
    "Can you show me why my spending by month went up?",
    "What should I make of that report?",
    "Show me a report on buying a home",
    "Show how to read the chart",
    "Give me five suggestions as a list",
    "List my expenses and explain how I can save",
    "Show my monthly savings by category",
  ]) {
    assert.equal(assistantReportPrompt(question, true), undefined, question);
  }
  for (const tool of ["web_research", "peer_comparison", "ai_conversation"]) {
    assert.equal(assistantReportPrompt("Show that as a pie chart", true, tool), undefined);
    const explicit = "Could you please show my spending as a pie chart?";
    assert.equal(assistantReportPrompt(explicit, true, tool), explicit);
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

test("automatic chat requires active generated chat consent and discloses how replies work", () => {
  const mode = { enabled: true, available: true, provider: "openai", generated_chat: true };
  assert.equal(automaticChat(mode), true);
  for (const override of [{ enabled: false }, { available: false }, { generated_chat: false }, { provider: "presets" }]) {
    assert.equal(automaticChat({ ...mode, ...override }), false);
  }
  assert.equal(automaticChat(undefined), false);
  assert.match(aiDisclosure(mode), /four recent filtered questions from this chat/i);
  assert.match(aiDisclosure(mode), /task labels/i);
  assert.match(aiDisclosure(mode), /approved public topics/i);
  assert.match(aiDisclosure(mode), /never your wording or records/i);
  assert.match(conversationDisclosure, /calculates privately/i);
  assert.match(conversationDisclosure, /OpenAI/);
  assert.match(conversationDisclosure, /filtered/i);
  assert.match(conversationDisclosure, /searches the web using only public topics/i);
  assert.equal(conversationLimit, 1200);
  const error = code => chatError({ data: { detail: { code, message: "hidden" } } });
  assert.match(error("AI_UNSAFE_REQUEST"), /private details|passwords/i);
  assert.match(error("AI_MESSAGE_TOO_LONG"), /1,200/);
  assert.match(error("AI_BUDGET_EXHAUSTED"), /allowance/i);
  assert.match(error("AI_LIMIT_REACHED"), /limit/i);
  assert.match(error("AI_DAILY_LIMIT"), /midnight UTC/i);
  assert.match(error("AI_RESEARCH_LIMIT"), /research limit/i);
  assert.match(error("AI_RESEARCH_UNAVAILABLE"), /verified sources/i);
  assert.match(error("AI_RESEARCH_NEEDS_DETAIL"), /public topic/i);
  const content = "Let's start with rent.\n\nWhat are your fixed expenses?";
  assert.deepEqual(splitReply({ role: "assistant", tool_name: "ai_conversation", content }), { answer: content });
});

test("web research keeps public comparisons in chat and deliberate activity charts local", () => {
  for (const question of [
    conversationPrompts[1], "How does that compare to my peers?",
    "Show me the latest Bank of Canada report", "Show a table of official rates by month",
    "Search for a report on rent in Toronto", "Compare TFSA vs RRSP",
  ]) assert.equal(assistantReportPrompt(question, true), undefined, question);
  for (const question of [
    conversationPrompts[2], "Show my spending as a pie chart", "List my transactions",
    "Show a chart of my spending on public transit",
  ]) assert.equal(assistantReportPrompt(question, true), question);
});

test("only numbered HTTPS citations in assistant research can open approved sources", () => {
  const href = "https://www150.statcan.gc.ca/t1/tbl1/en/tv.action?pid=1110001601";
  const marker = "[1](" + href + ")";
  const content = "This is public " + marker + ".\n\nSources\n" + marker + " Statistics Canada";
  const reply = { role: "assistant", tool_name: "web_research", content };
  const source = { href, text: "[1]", label: "Source 1 on www150.statcan.gc.ca" };
  assert.deepEqual(researchSources(reply), ["This is public ", source, ".\n\nSources\n", source, " Statistics Canada"]);
  assert.deepEqual(researchSources({ ...reply, tool_name: "peer_comparison" }), researchSources(reply));
  assert.equal(researchSources({ ...reply, role: "user", tool_name: "peer_comparison" }), undefined);
  assert.equal(researchSources({ ...reply, role: "user" }), undefined);
  assert.equal(researchSources({ ...reply, tool_name: "ai_conversation" }), undefined);
  assert.equal(researchSources({ ...reply, content: "[Visit](" + href + ")" }), undefined);
  for (const bad of [
    "javascript:confirm", "http://canada.ca", "https://badcanada.ca", "https://canada.ca.example.org",
    "https://name@canada.ca/", "https://canada.ca@other.test/", "https://canada.ca:443/",
    "https://evil.test\\@canada.ca/", "https://%63anada.ca/", "https://canada.ca/%2f%2fevil.test",
    "https://canada.ca/redirect?url=https%3A%2F%2Fevil.test", "https://canada.ca/?next=//evil.test",
  ]) assert.equal(researchSources({ ...reply, content: "[1](" + bad + ")" }), undefined, bad);
  const safe = "https://bankofcanada.ca/rates/";
  const mixed = "See [1](https://other.test/) or [2](" + safe + ")";
  assert.deepEqual(researchSources({ ...reply, content: mixed }), [
    "See [1](https://other.test/) or ", { text: "[2]", href: safe, label: "Source 2 on bankofcanada.ca" },
  ]);
});
