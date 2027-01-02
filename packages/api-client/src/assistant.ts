import type { ViewSpec } from "./explore";
import type { AISettings, ChatMemory, ConversationResponse, MessageResponse } from "./types";

export const chatCurrencies = ["CAD", "USD", "EUR", "GBP", "JPY", "INR", "CNY", "AUD", "NZD", "CHF", "HKD"];
export const chatPeriods = [7, 30, 90, 365] as const;
export const chatCharts = { bar: "Bar", pie: "Pie", line: "Timeline", sankey: "Sankey", list: "List" };
export const initialChatMemory: ChatMemory = { currency: "CAD", days: 30, chart: "bar" };

// Opt-in is held by the current Assistant screen, never in device storage.
export type ChatMode = "choose" | "conversation" | "research" | "summary";
export const conversationDisclosure = "Chat shares filtered messages and up to four recent exchanges with OpenAI. Context can identify you. Web research adds searches from a fixed list of public topics, never your wording or records. Verify sources. Shared AI limit $25.";
export const conversationLimit = 1200;
export const conversationLengthError = "Shorten your message to 1,200 characters or send it in parts.";
export const conversationPrompts = [
  "I’m thinking about moving out. Where should I start?",
  "Walk me through my spending one step at a time.",
  "Show me a Sankey diagram of my cash flow this month.",
];
export const researchPrompts = [
  "What is the current Bank of Canada policy rate?",
  "What is the annual TFSA contribution limit in Canada?",
  conversationPrompts[2],
];

const researchDomains = [
  "canada.ca", "statcan.gc.ca", "bankofcanada.ca", "cmhc-schl.gc.ca",
  "ontario.ca", "gov.bc.ca", "alberta.ca", "quebec.ca", "gov.mb.ca", "saskatchewan.ca",
  "novascotia.ca", "gnb.ca", "gov.nl.ca", "princeedwardisland.ca", "getsmarteraboutmoney.ca",
];

// Only numbered source markers in verified research responses become links.
// Validate the literal authority before any browser or native URL normalization.
export function researchSources(message: MessageResponse) {
  if (message.role !== "assistant" || message.tool_name !== "web_research") return;
  const parts: (string | { text: string; href: string; label: string })[] = [];
  let start = 0;
  for (const match of message.content.matchAll(/\[([1-9]\d?)\]\((https:\/\/[^\s()]+)\)/g)) {
    const [marker, number, href] = match;
    const host = /^https:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?:[/?#][a-z0-9./_~?#&=%+-]*)?$/i.exec(href)?.[1].toLowerCase();
    if (!host || !researchDomains.some(domain => host === domain || host.endsWith("." + domain))) continue;
    if (/\/\/|%(?:2f|5c|25|3a)|\b(?:redirect\w*|url|return|next|out|goto|forward|destination)\b/i.test(href.slice(8))) continue;
    if (match.index > start) parts.push(message.content.slice(start, match.index));
    parts.push({ text: "[" + number + "]", href, label: "Source " + number + " on " + host });
    start = match.index + marker.length;
  }
  if (start === 0) return;
  if (start < message.content.length) parts.push(message.content.slice(start));
  return parts;
}

export function chatGroups(history: ConversationResponse[], search: string, project?: string | null) {
  const query = search.trim().toLowerCase();
  const chats = history.filter(c => (!project || c.project_id === project) && c.title.toLowerCase().includes(query));
  return [
    { name: "Pinned", chats: chats.filter(c => c.pinned) },
    { name: "Recent", chats: chats.filter(c => !c.pinned) },
  ].filter(group => group.chats.length);
}

export function aiProviderName(settings?: AISettings) {
  if (settings?.provider === "presets") return "Saved GPT suggestions";
  if (settings?.provider === "openai") return "OpenAI";
  if (settings?.provider === "anthropic") return "Anthropic";
  return "Cloud AI";
}

export function aiDisclosure(settings?: AISettings) {
  if (settings?.generated_chat) return settings.available
    ? "OpenAI writes replies from summaries and placeholders. Conversational chat and web research also share filtered messages and replies. Context may identify you. Searches use only fixed public topics. Keep secrets out of chat."
    : "AI chat is unavailable. You can still use charts, filters and reports.";
  if (settings?.provider === "presets")
    return "Woney uses saved GPT suggestions for charts, categories and next steps. No data goes to an external model.";
  if (!settings?.available) return "AI suggestions are currently unavailable.";
  return aiProviderName(settings) + " can suggest charts, categories and next steps from preset labels and broad patterns. Your questions, statements, merchant names and exact amounts stay with Woney.";
}

export type SuggestionSource = "rule" | "model" | "preset" | "local";
export function suggestionLabel(source: SuggestionSource) {
  if (source === "model") return "AI suggestion";
  if (source === "preset") return "Saved suggestion";
  if (source === "rule") return "Based on past corrections";
  return "Local suggestion";
}

// Only the final paragraph can be a suggested next step. Woney calculates the figures.
export function splitReply(message: MessageResponse) {
  const boundary = message.content.lastIndexOf("\n\n");
  const source = message.tool_name === "preset_suggestion" ? "preset"
    : message.tool_name === "ai_suggestion" ? "model" : null;
  if (message.role !== "assistant" || !source || boundary < 1) return { answer: message.content };
  return {
    answer: message.content.slice(0, boundary),
    label: suggestionLabel(source),
    tip: message.content.slice(boundary + 2),
  };
}

// Keep attribution on the exact prompt result, outside serialized filters.
// Editing or resetting creates a new view, so it cannot inherit an old label.
type Source = "chart" | "group" | "local" | "fallback";
const sources = new WeakMap<Partial<ViewSpec>, { source: Source; saved: boolean }>();

export function recordViewSource(view: ViewSpec, source: Source, saved = false) {
  sources.set(view, { source, saved });
  return view;
}

// Screens that normalize a prompt before display may discard unsupported suggestions.
export function normalizePrompt(original: Partial<ViewSpec>, applied: ViewSpec, supportsGrouping = true) {
  const attribution = sources.get(original);
  if (!attribution) return applied;
  const { source, saved } = attribution;
  const discarded =
    (source === "chart" && original.chart !== applied.chart) ||
    (source === "group" && (!supportsGrouping || original.group !== applied.group));
  return recordViewSource(applied, discarded ? "local" : source, saved);
}

export function viewSourceText(view: ViewSpec) {
  const attribution = sources.get(view);
  if (!attribution) return;
  const { source, saved } = attribution;
  if (source === "fallback") return "Suggestion unavailable. View set locally.";
  if (source === "chart") {
    const target = view.chart === "list" ? "list view" : "chart";
    return saved ? "Saved GPT suggestion for this " + target + "." : "AI chose the " + target + ".";
  }
  if (source === "group" && view.chart !== "line" && view.chart !== "list" && !view.compare)
    return saved ? "Saved GPT suggestion for this grouping." : "AI chose the grouping.";
  return "View set locally.";
}

export function chatError(error: unknown): string | undefined {
  const code = (error as { data?: { detail?: { code?: unknown } } } | null)?.data?.detail?.code;
  switch (code) {
    case "AI_UNSAFE_REQUEST": return "Keep passwords and private details out of chat. Ask about your finances without requesting access or actions.";
    case "AI_MESSAGE_TOO_LONG": return conversationLengthError;
    case "AI_CONSENT_REQUIRED": return "Turn on AI assistance in Account to get a generated reply. Charts and filters work without it.";
    case "AI_BUDGET_EXHAUSTED": return "Woney’s shared AI allowance is used up. You can still explore reports and filters.";
    case "AI_LIMIT_REACHED": return "The assistant has reached its request limit. Try again later.";
    case "AI_DAILY_LIMIT": return "You’ve reached your daily AI limit across all chats. Try again after midnight UTC or use a report.";
    case "AI_RESEARCH_LIMIT": return "You’ve reached the daily web research limit. Try again after midnight UTC or switch to conversational chat.";
    case "AI_RESEARCH_UNAVAILABLE": return "Woney couldn’t find verified sources. Try again later or switch to conversational chat.";
    case "AI_RESEARCH_NEEDS_DETAIL": return "Ask about one public topic, such as Canadian interest rates. Leave out personal details.";
    case "AI_UNAVAILABLE": return "Woney couldn’t get a verified reply from OpenAI. Try again later or use a report.";
    case "AI_NO_DATA": return "No matching records were found. Try another date range or load sample activity.";
    case "AI_NEEDS_DETAIL": return "Try a more specific question or choose conversational chat for a follow-up.";
    default: return undefined;
  }
}
