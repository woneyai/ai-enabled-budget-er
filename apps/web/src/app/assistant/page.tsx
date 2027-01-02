"use client";

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  aiProviderName,
  chatError,
  chatReportDefaults,
  type ChatLibrary,
  type ChatMode,
  conversationDisclosure,
  conversationLengthError,
  conversationLimit,
  conversationPrompts,
  researchPrompts,
  researchSources,
  analyzeView,
  assistantReportPrompt,
  defaultView,
  merchantLabel,
  documentTransactions,
  splitReply,
  type ConversationResponse,
  type MessageResponse,
  type DocumentPreview,
  type TransactionResponse,
  type ViewSpec,
} from "@woney/api-client";
import { useAssistantMode } from "@/components/AIOption";
import { ViewControls, ReportBody, reportRows } from "@/components/Explore";
import { validateFile, statementError } from "@/components/DocumentUpload";
import { AssistantSkeleton } from "@/components/Skeleton";
import { AppShell } from "@/components/ui";
import { api } from "@/lib/api";
import { getApiStatus, isUnauthorized, userFacingError } from "@/lib/errors";
import { Glyph, Library } from "./Library";
import styles from "./assistant.module.css";

const prompts = ["Compare Uber Eats vs other restaurants last month as a bar chart",
  "What’s my net worth by currency?", "What did I spend on groceries this month?"];

type Chat = {
  household: string;
  key: string;
  id?: string;
  messages: MessageResponse[];
};

function remembered(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function remember(key: string, id?: string) {
  // Only the conversation pointer survives a refresh, never the transcript.
  try {
    if (id) sessionStorage.setItem(key, id);
    else sessionStorage.removeItem(key);
  } catch {
    /* Chat still works without storage. */
  }
}

async function transcript(id: string) {
  return (await api.listChat(id)).filter((m) => m.role === "user" || m.role === "assistant");
}

export default function AssistantPage() {
  const router = useRouter();
  const mode = useAssistantMode();
  const [chat, setChat] = useState<Chat | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");

  useEffect(() => {
    let current = true;
    setChat(null);
    setError("");
    (async () => {
      try {
        const [user, households] = await Promise.all([api.me(), api.listHouseholds()]);
        if (!current) return;
        const household = households[0]?.id;
        if (!household) {
          setError("No household is available for this account.");
          return;
        }
        const key = "woney.chat." + user.id + "." + household;
        const id = remembered(key);
        if (id) {
          try {
            const messages = await transcript(id);
            if (current) setChat({ household, key, id, messages });
            return;
          } catch (err) {
            if (!current) return;
            if (getApiStatus(err) !== 404) throw err;
            remember(key);
          }
        }
        setChat({ household, key, messages: [] });
      } catch (err) {
        if (!current) return;
        if (isUnauthorized(err)) router.replace("/login");
        else setError(userFacingError(err, "Couldn’t open your conversation."));
      }
    })();
    return () => {
      current = false;
    };
  }, [attempt, router]);

  return (
    <AppShell householdId={chat?.household}>
      {error ? (
        <div className={styles.wrap}>
          <h1>Assistant</h1>
          <p role="alert">{error}</p>
          <button className="btn btn-ghost" onClick={() => setAttempt((n) => n + 1)}>
            Try again
          </button>
        </div>
      ) : chat ? (
        <Conversation key={chat.key} initial={chat} mode={mode} />
      ) : (
        <AssistantSkeleton />
      )}
    </AppShell>
  );
}

function Conversation({ initial, mode }: { initial: Chat; mode: ReturnType<typeof useAssistantMode> }) {
  const router = useRouter();
  const [id, setId] = useState(initial.id);
  const { settings, error: settingsError } = mode;
  const [sampleOnly, setSampleOnly] = useState<boolean>();
  useEffect(() => {
    let active = true;
    api.getBankStatus().then(s => { if (active) setSampleOnly(s.statements_enabled === false); })
      .catch(() => { if (active) setSampleOnly(true); });
    return () => { active = false; };
  }, []);
  const ai = !!(settings?.enabled && settings?.available);
  const [history, setHistory] = useState<ConversationResponse[]>([]);
  const [historyFailed, historyError] = useState(false);
  const [library, setLibrary] = useState<ChatLibrary>();
  const [libraryFailed, setLibraryFailed] = useState(false);
  const [project, setProject] = useState<string | null>();
  const [hidden, setHidden] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const libraryRequest = useRef(0);
  async function loadLibrary() {
    const request = ++libraryRequest.current;
    try {
      const next = await api.chatLibrary(initial.household);
      if (request === libraryRequest.current) {
        setLibrary(next);
        setLibraryFailed(false);
      }
    } catch {
      if (request === libraryRequest.current) setLibraryFailed(true);
    }
  }
  function closeSidebar() {
    if (window.matchMedia("(max-width: 1100px)").matches) setDrawer(false);
    else setHidden(true);
    requestAnimationFrame(() => opener.current?.focus());
  }
  const [fallback, setFallback] = useState("CAD");
  const [file, attach] = useState<DocumentPreview>();
  const [chatMode, setChatMode] = useState<ChatMode>("choose");
  const canChoose = !file && ai && settings?.generated_chat && settings.provider === "openai";
  const research = !!canChoose && chatMode === "research";
  const conversational = research || (!!canChoose && chatMode === "conversation");
  const choosing = canChoose && chatMode === "choose";
  const [sending, setSending] = useState(false);
  const [analysis, show] = useState<{ view: ViewSpec; rows: TransactionResponse[]; prompt: string }>();
  const figures = useMemo(() => analysis && analyzeView(analysis.rows, analysis.view), [analysis]);

  const loadId = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  async function loadHistory() {
    const seq = ++loadId.current;
    try {
      const rows = await api.listConversations(initial.household);
      if (seq === loadId.current) {
        setHistory(rows);
        historyError(false);
      }
    } catch {
      if (seq === loadId.current) historyError(true);
    }
  }
  useEffect(() => {
    void loadHistory();
    void loadLibrary();
    return () => {
      libraryRequest.current++;
      loadId.current++;
    };
  }, [initial.household]);
  async function chooseChat(conversation: string) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      const messages = await transcript(conversation);
      setId(conversation);
      setMessages(messages);
      setError("");
      setUncertain(false);
      remember(initial.key, conversation);
      setDrawer(false);
      setProject(undefined);
      setDraft("");
      attach(undefined);
      show(undefined);
      requestAnimationFrame(() => input.current?.focus({ preventScroll: true }));
    } catch {
      setDrawer(false);
      setError("Couldn’t open this conversation. Try again.");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function preview(file?: File) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      if (file) validateFile(file);
      const result = !file ? await api.previewSample(initial.household, "assistant") : await api.previewDocument({
        household_id: initial.household,
        purpose: "assistant",
        file,
        currency: fallback,
      });
      const rows = documentTransactions(result);
      if (!rows.length) throw new Error("No transactions");
      attach(result);
      setDraft("");
      show({
        rows,
        view: { ...defaultView(rows[0].currency, 0), group: "merchant" },
        prompt: "Statement preview",
      });
    } catch (err) {
      setError(statementError(err));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function explore(question: string) {
    const rows = file ? documentTransactions(file) : await reportRows(initial.household);
    const labels = Array.from(
      new Set(rows.flatMap((r) => [merchantLabel(r), r.category_name || ""]).filter(Boolean)),
    );
    const view = await api.promptView(question, analysis?.view ?? chatReportDefaults(library?.memory), labels, !file && !library?.memory && ai && !settings?.generated_chat);
    show({ view, rows, prompt: question });
    setDraft("");
  }
  const [messages, setMessages] = useState(initial.messages);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const issue = useRef<HTMLDivElement>(null);
  const lock = useRef(false);
  const active = useRef(false);

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  useEffect(() => {
    if (!log.current || (busy && !sending)) return;
    const report = log.current.querySelector<HTMLElement>(".attachment-view");
    log.current.scrollTop = report
      ? report.getBoundingClientRect().top - log.current.getBoundingClientRect().top + log.current.scrollTop
      : messages.length || sending ? log.current.scrollHeight : 0;
  }, [messages, busy, sending, analysis?.prompt]);

  useEffect(() => {
    if (error && !busy) issue.current?.scrollIntoView({ block: "nearest" });
  }, [error, busy]);

  function startNew(nextProject?: string | null, keepDrawer = false) {
    if (lock.current) return;
    remember(initial.key);
    setDraft("");
    show(undefined);
    attach(undefined);
    setProject(nextProject ?? null);
    if (!keepDrawer) setDrawer(false);
    setId(undefined);
    setMessages([]);
    setError("");
    setUncertain(false);
    if (!keepDrawer) requestAnimationFrame(() => input.current?.focus({ preventScroll: true }));
  }

  async function recover(conversation: string) {
    // A timeout may have happened after the server saved the turn. Read once
    // and let the user choose whether to resend if no new answer is present.
    try {
      const history = await transcript(conversation);
      if (!active.current) return;
      const last = history.at(-1);
      if (last?.role === "assistant" && history.length > messages.length) {
        setMessages(history);
        setDraft("");
        setError("");
        setUncertain(false);
      } else {
        setError("No new reply yet. Check again or resend your question.");
        setUncertain(true);
      }
    } catch (err) {
      if (!active.current) return;
      if (isUnauthorized(err)) return router.replace("/login");
      setError("We couldn’t confirm delivery. Check for a reply before sending again.");
      setUncertain(true);
    }
  }

  const currentChat = history.find(c => c.id === id);
  const projectId = project === undefined ? currentChat?.project_id : project;
  const selected = library?.projects.find(p => p.id === projectId);

  function chooseMode(next: ChatMode) {
    if (lock.current || uncertain) return;
    setChatMode(next);
    setError("");
    requestAnimationFrame(() => {
      if (next === "choose") document.getElementById("use-conversation")?.focus();
      else input.current?.focus({ preventScroll: true });
    });
  }

  async function submit(checkOnly = false) {
    const question = draft.trim();
    if (lock.current || (!checkOnly && !question)) return;
    lock.current = true;
    setBusy(true);
    setError("");
    let conversation = id;
    try {
      if (checkOnly && conversation) return await recover(conversation);
      if (file || assistantReportPrompt(question, conversational, research)) {
        try {
          await explore(question);
        } catch {
          setError("Couldn’t build this view. Try a date range, merchant and chart type.");
        }
        return;
      }
      if (conversational && Array.from(question).length > conversationLimit) {
        setError(conversationLengthError);
        return;
      }
      // A fast Enter can beat the consent request. Await that same request once
      // before sending, stop on failure and never retry a message automatically.
      const consent = settings ?? (settingsError ? null : await api.getAISettings().catch(() => null));
      if (!active.current) return;
      if (!consent) {
        setError("Couldn’t check your AI settings. Reload or use a local report.");
        return;
      }
      if (consent.generated_chat && !(consent.enabled && consent.available)) {
        setError(consent.available ? "Turn on AI assistance in Account to get a generated reply." : "AI chat is unavailable. Try a chart or a report.");
        return;
      }
      show(undefined);
      setSending(true);
      if (!conversation) {
        conversation = (await api.createConversation(initial.household, undefined, projectId)).id;
        if (!active.current) return;
        remember(initial.key, conversation);
        setId(conversation);
      }
      const reply = await api.sendChat(conversation, question, conversational, research);
      void loadHistory();
      if (!active.current) return;
      setMessages((before) => [
        ...before,
        { id: "q-" + reply.id, role: "user", content: question, tool_name: null },
        reply,
      ]);
      setDraft("");
      setUncertain(false);
    } catch (err) {
      if (!active.current) return;
      if (isUnauthorized(err)) return router.replace("/login");
      if (!id && conversation) void loadHistory();
      const detail = chatError(err);
      if (detail) return setError(detail);
      const status = getApiStatus(err);
      if (conversation && (!status || status === 408 || status >= 500)) {
        await recover(conversation);
      } else {
        setError(userFacingError(err, "Couldn’t send your question. Please try again."));
      }
    } finally {
      lock.current = false;
      if (active.current) {
        setSending(false);
        setBusy(false);
        input.current?.focus({ preventScroll: true });
      }
    }
  }

  const empty = !messages.length && !analysis && !sending;
  const provider = ai && !file ? aiProviderName(settings) : settings?.generated_chat && !file ? "AI settings" : "Local tools";
  const attachment = sampleOnly ? "Sample statement" : "Attach statement";
  return (
    <div className={styles.workspace} data-drawer={drawer} data-hidden={hidden}
      onKeyDown={e => {
        if (e.key === "Escape" && drawer && !(e.target as Element).closest("dialog")) closeSidebar();
      }}>
      <Library household={initial.household} library={library} failed={libraryFailed} reload={loadLibrary}
        history={history} failedHistory={historyFailed} reloadHistory={loadHistory}
        current={id} project={projectId} start={startNew} close={closeSidebar}
        busy={busy} choose={chooseChat} move={setProject} />
      <div className={styles.wrap}>
        <header className={styles.heading}>
          <button ref={opener} className={styles.icon + " " + styles.opener} aria-label="History"
            onClick={() => {
              if (window.matchMedia("(max-width: 1100px)").matches) setDrawer(true);
              else setHidden(false);
              requestAnimationFrame(() => document.querySelector<HTMLInputElement>('[aria-label="Search chat titles"]')?.focus());
            }}><Glyph name="panel" /></button>
          <h1 title={currentChat?.title || selected?.name}>
            {currentChat?.title || selected?.name || "Assistant"}
          </h1>
          <Link className={styles.provider} href="/account#ai">{provider}</Link>
          <button className={styles.icon + " " + styles.opener} disabled={busy} aria-label="New chat"
            onClick={() => startNew(projectId)}><Glyph name="write" /></button>
        </header>
        <div className={styles.thread} ref={log} tabIndex={0} aria-label="Conversation and reports">
          {empty && (
            <section className={styles.welcome}>
              {selected && <p className={styles.project}><Glyph name="folder" />{selected.name}</p>}
              <h2>Ask Woney</h2>
              <div className={styles.prompts}>
                {(research ? researchPrompts : conversational ? conversationPrompts : prompts).map(question => (
                  <button key={question} disabled={busy} onClick={() => {
                    setDraft(question); setError(""); input.current?.focus();
                  }}>
                    {question}<Glyph name="fill" />
                  </button>
                ))}
              </div>
            </section>
          )}
          {(!!messages.length || sending) && !file && (
            <div role="log" aria-label="Conversation">
              {messages.map((m) => {
                const { answer, tip, label } = splitReply(m);
                return (
                  <div key={m.id} className={m.role === "user" ? styles.question : styles.answer}>
                    <strong>{m.role === "user" ? "You" : "Woney"}</strong>
                    <p>{researchSources(m)?.map((part, index) => typeof part === "string" ? part :
                      <a key={index} className={styles.source} href={part.href} aria-label={part.label}
                        title={part.label} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{part.text}</a>
                    ) ?? answer}</p>
                    {tip && <p><strong>{label}</strong><br />{tip}</p>}
                  </div>
                );
              })}
              {sending && <>
                <div className={styles.question}><strong>You</strong><p>{draft.trim()}</p></div>
                <div className={styles.answer} role="status"><strong>{research ? "Woney is checking sources…" : "Woney is thinking…"}</strong></div>
              </>}
            </div>
          )}
        {analysis && figures && (
          <section className="attachment-view" aria-label="Interactive report">
            <div className="choice-row">
              <b>{analysis.prompt}</b>
              <button
                type="button"
                className="text-action"
                onClick={() => {
                  show(undefined);
                  attach(undefined);
                  setDraft("");
                }}
              >
                {file ? "Remove statement" : "Close report"}
              </button>
            </div>
            {file && (
              <p className="muted">
                Temporary preview · {file.rows.length} rows · {file.skipped} skipped · Balance{" "}
                {file.reconciliation}. Check the currency and signs. No import or chat history.
              </p>
            )}
            {file?.issues.map((issue, i) => (
              <p key={i} className={file?.reconciliation === "mismatch" ? "error" : "statement-note"}>
                {issue}
              </p>
            ))}
            <ViewControls
              localOnly={!!file}
              view={analysis.view}
              rows={analysis.rows}
              change={(v) => show({ ...analysis, view: v })}
              reset={() => show({ ...analysis, view: file ? defaultView(analysis.view.currency, 0) : chatReportDefaults(library?.memory) })}
            />
            <ReportBody data={figures} view={analysis.view} />
          </section>
        )}

        </div>
        <div className={styles.bottom}>
          {error && (
            <div className={styles.issue} role="alert" id="assistant-issue" ref={issue}>
              <span>{error}</span>
              {uncertain && <button type="button" className="btn btn-ghost" disabled={busy}
                onClick={() => void submit(true)}>Check for reply</button>}
            </div>
          )}
          <form className={styles.composer} aria-busy={busy}
            onSubmit={event => { event.preventDefault(); void submit(); }}>
            {choosing && <div className={styles.chatChoice}>
              <p id="chat-disclosure">{conversationDisclosure}</p>
              <div>
                <button type="button" id="use-conversation" aria-label="Use conversational chat" aria-describedby="chat-disclosure"
                  disabled={busy || uncertain} onClick={() => chooseMode("conversation")}>Use <span>conversational </span>chat</button>
                <button type="button" aria-describedby="chat-disclosure"
                  disabled={busy || uncertain} onClick={() => chooseMode("research")}>Use web research</button>
                <button type="button" disabled={busy || uncertain}
                  onClick={() => chooseMode("summary")}>Summaries only</button>
              </div>
            </div>}
            <textarea
              ref={input} aria-label="Your question" aria-describedby={error ? "assistant-issue assistant-note" : "assistant-note"}
              placeholder={file ? "Ask about this statement" : conversational ? "Message Woney" : "Ask about your money"}
              rows={1} maxLength={4000} value={sending ? "" : draft} readOnly={busy}
              onChange={event => { setDraft(event.target.value); setError(""); setUncertain(false); }}
              onKeyDown={event => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  if (!event.repeat) event.currentTarget.form?.requestSubmit();
                }
              }}
            />
            <div className={styles.actions}>
              {sampleOnly === false && <input ref={fileInput} type="file" aria-label="Attach statement" hidden
                accept=".pdf,.csv,application/pdf,text/csv"
                onChange={e => {
                  const chosen = e.target.files?.[0];
                  e.target.value = "";
                  if (chosen) void preview(chosen);
                }} />}
              {sampleOnly !== undefined && !file && <button type="button" className={sampleOnly ? styles.sample : styles.icon} disabled={busy}
                aria-label={sampleOnly ? attachment : "Add PDF or CSV"} title={attachment}
                onClick={() => sampleOnly ? void preview() : fileInput.current?.click()}>
                <Glyph name="add" />{sampleOnly && !busy && attachment}
              </button>}
              {sampleOnly === false && !file && <select aria-label="Fallback statement currency" title="Currency for files without a currency"
                value={fallback} disabled={busy} onChange={e => setFallback(e.target.value)}>
                {["CAD", "USD", "GBP", "EUR", "AUD", "INR", "JPY", "CHF", "NZD"].map(c => <option key={c} value={c}>{c} file</option>)}
              </select>}
              <span role="status">{busy && !sending ? "Checking…" : file ? "Temporary preview" : ""}</span>
              <button className={styles.send} type="submit" aria-label={uncertain ? "Resend" : "Ask Woney"} disabled={!draft.trim() || busy}>
                {uncertain ? "Resend" : <Glyph name="arrow" />}
              </button>
            </div>
          </form>
          <div className={styles.note} id="assistant-note">
            {canChoose && !choosing && <button type="button" aria-expanded="false"
              disabled={busy || uncertain} onClick={() => chooseMode("choose")}>
              {research ? "Web research" : conversational ? "Conversational chat" : "Summaries only"}
            </button>}
            <span>{file ? "Statement questions use filters on this device. Leaving this chat clears the preview."
              : choosing ? "Until you opt in, only summaries go to OpenAI. Woney saves chats."
              : settings?.generated_chat ? "Chats are saved. Check important figures."
              : "Chats are saved. Reports and attachments are temporary."}</span>
          </div>
        </div>
      </div>
    </div>
  );
}
