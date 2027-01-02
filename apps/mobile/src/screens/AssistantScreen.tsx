import { useCallback, useRef, useState } from "react";
import { Keyboard, Linking, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import {
  chatError, aiProviderName, assistantReportPrompt, chatReportDefaults, splitReply,
  conversationDisclosure, conversationLengthError, conversationLimit, conversationPrompts,
  automaticChat, researchSources,
  type ConversationResponse, type TransactionResponse, type ViewSpec,
} from "@woney/api-client";
import { api } from "../api";
import { Link, Notice, Page, ui } from "../components/Ledger";
import { AssistantLibrary, ChatIcon } from "./AssistantLibrary";
import { cashReportRows } from "../mobile";
import { colors } from "../theme";
import { failure, outcomeUnknown, useAction, useData } from "./data";
import { useChatSettings, useSuggestionMode } from "./AccountScreen";
import { DocumentScreen } from "./DocumentScreen";
import { Analysis, currenciesFor, labelsFor } from "./InsightsScreen";

const examples = ["Where did I spend the most?", "Uber Eats vs other restaurants", "What are my balances?"];

export function AssistantScreen({ householdId, onAccount }: { householdId: string; onAccount: () => void }) {
  const [active, select] = useState<ConversationResponse>();
  const [mode, setMode] = useState<"chat" | "history" | "file">("chat");
  const [report, setReport] = useState<{ rows: TransactionResponse[]; view: ViewSpec }>();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [revision, setRevision] = useState(0);
  const [check, setCheck] = useState(false);
  const [project, setProject] = useState<string>();
  const library = useData(useCallback(() => api.chatLibrary(householdId), [householdId]), householdId);
  const selected = library.data?.projects.find(p => p.id === project);
  const action = useAction();
  const modeSettings = useSuggestionMode();
  const chatSettings = useChatSettings();
  const automatic = automaticChat(modeSettings);
  const sending = action.pending === "send";
  const history = useData(useCallback(() => api.listConversations(householdId), [householdId]), householdId);
  const id = active?.id;
  const messages = useData(useCallback(async () => id ? api.listChat(id) : [], [id, revision]), id ?? "");
  const visible = messages.data?.filter((m) => m.role === "user" || m.role === "assistant") ?? [];
  const scroll = useRef<ScrollView>(null);
  const input = useRef<TextInput>(null);
  const draftKey = id ?? (project ? "new-" + project : "new");
  const message = drafts[draftKey] ?? "";
  function draft(text: string) {
    setDrafts((prev) => ({ ...prev, [draftKey]: text }));
    if (!check) action.setError("");
  }
  function open(conversation?: ConversationResponse, nextProject?: string) {
    if (!conversation) {
      const key = nextProject ? "new-" + nextProject : "new";
      setDrafts(prev => ({ ...prev, [key]: "" }));
    }
    select(conversation);
    setProject(conversation?.project_id ?? nextProject);
    setMode("chat");
    action.setError("");
    setCheck(false);
  }
  function send() {
    const text = message.trim();
    if (action.busy || messages.busy || check || !text) return;
    Keyboard.dismiss();
    const prompt = assistantReportPrompt(text, automatic, visible.at(-1)?.tool_name);
    if (prompt) {
      void action.run("report", async () => {
        const rows = await cashReportRows(api, householdId);
        try {
          const view = await api.promptView(prompt, chatReportDefaults(library.data?.memory), labelsFor(rows), !library.data?.memory && !!modeSettings && !modeSettings.generated_chat);
          if (!currenciesFor(rows).includes(view.currency)) {
            action.setError("No activity in that currency. Try another currency.");
            return;
          }
          setReport({ rows, view });
          draft("");
        } catch (error) {
          action.setError(error instanceof Error && error.message.includes("dates only")
            ? "Bank records only have dates. Try a date range or weekends."
            : "Check the date and amount ranges, then try again.");
        }
      }, (error) => failure(error, "Couldn’t load your activity. Try again."));
      return;
    }
    if (!chatSettings) {
      action.setError("Can’t confirm your AI settings yet. Check Account or try a local report.");
      return;
    }
    if (chatSettings.generated_chat && !automatic) {
      action.setError(chatSettings.available ? "Turn on AI assistance in Account to get a generated reply." : "AI chat is unavailable. Try a chart or a report.");
      return;
    }
    if (automatic && Array.from(text).length > conversationLimit) {
      action.setError(conversationLengthError);
      return;
    }
    void action.run("send", async () => {
      const current = active ?? await api.createConversation(householdId, undefined, project);
      if (!active) {
        select(current);
        setDrafts((prev) => ({ ...prev, [draftKey]: "", [current.id]: text }));
      }
      await api.sendChat(current.id, text, automatic);
      setDrafts((prev) => ({ ...prev, [current.id]: "" }));
      setRevision((n) => n + 1);
      void history.refresh();
    }, (e) => {
      const detail = chatError(e);
      if (detail) { void history.refresh(); return detail; }
      setCheck(outcomeUnknown(e));
      setRevision((n) => n + 1);
      void history.refresh();
      return failure(e, "Woney couldn’t answer this question. Your draft is still here.", true);
    });
  }

  function changed(chat: ConversationResponse, removed: boolean) {
    if (removed) {
      setDrafts(prev => { const next = { ...prev }; delete next[chat.id]; return next; });
    }
    if (id !== chat.id) return;
    select(removed ? undefined : chat);
    if (!removed) setProject(chat.project_id ?? undefined);
    action.setError("");
    setCheck(false);
  }

  if (mode === "file") return <DocumentScreen readOnly householdId={householdId} onClose={() => setMode("chat")} />;

  if (report) return (
    <Page title="Spending & income">
      <View style={ui.between}>
        <Link label="Back to chat" onPress={() => setReport(undefined)} />
        <Text style={ui.caption}>This report isn’t saved.</Text>
      </View>
      <Analysis rows={report.rows} seed={report.view} />
      <Text style={ui.caption}>Includes transfers and excludes investments. Each currency is shown separately.</Text>
    </Page>
  );


  const current = history.data?.find(c => c.id === id) ?? active;
  const provider = modeSettings ? aiProviderName(modeSettings) : chatSettings?.generated_chat ? "AI settings" : "Local tools";
  return (
    <View style={ui.grow}>
      {mode === "history" && <AssistantLibrary
        household={householdId} current={id} project={project}
        history={history} library={library} open={open} close={() => setMode("chat")}
        changed={changed} removedProject={removed => { if (project === removed) setProject(undefined); }} />}
      <View style={styles.toolbar}>
        <ChatIcon name="history" label="History" press={() => {
          Keyboard.dismiss();
          setMode("history");
          void history.refresh();
          void library.refresh();
        }} disabled={action.busy} />
        <Text style={[ui.title, ui.grow]} accessibilityRole="header" numberOfLines={1}>
          {current?.title || selected?.name || "Assistant"}
        </Text>
        <Link label={provider} onPress={onAccount} />
        <ChatIcon name="write" label="New chat" press={() => open(undefined, project)} disabled={action.busy} />
      </View>
      <ScrollView ref={scroll} contentContainerStyle={[ui.sheet, styles.thread]} keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled" onContentSizeChange={() => {
          if (visible.length || action.busy) scroll.current?.scrollToEnd({ animated: false });
        }}>
        <Notice message={messages.error} retry={messages.refresh} />
        {messages.busy && <Text style={ui.detail}>Loading messages…</Text>}
        {!active && !action.busy && (
          <View style={styles.welcome}>
            <Text style={[ui.mast, styles.center]} accessibilityRole="header">Ask Woney</Text>
            {(automatic ? conversationPrompts : examples).map(prompt => <Pressable key={prompt} accessibilityRole="button" style={styles.example}
              onPress={() => { draft(prompt); input.current?.focus(); }}>
              <Text style={[ui.detail, ui.grow]}>{prompt}</Text><Text style={ui.detail}>↗</Text>
            </Pressable>)}
          </View>
        )}
        {visible.map((item) => {
          const { answer, tip, label } = splitReply(item);
          return (
            <View key={item.id} style={item.role === "user" ?
              styles.bubble : { gap: 5, marginRight: 10 }}>
              {item.role !== "user" && <Text style={[ui.title, { color: colors.positive }]}>Woney</Text>}
              <Text style={ui.body} selectable>{researchSources(item)?.map((part, index) => typeof part === "string" ? part :
                <Text key={index} accessibilityRole="link" accessibilityLabel={part.label} style={styles.source}
                  onPress={() => void Linking.openURL(part.href).catch(() => action.setError("Couldn’t open this source. Try again."))}>
                  {part.text}
                </Text>
              ) ?? answer}</Text>
              {!!tip && <>
                <Text style={ui.caption}>{label}</Text>
                <Text style={ui.body} selectable>{tip}</Text>
              </>}
            </View>
          );
        })}
        {sending && !!message && <View style={styles.bubble}><Text style={ui.body}>{message.trim()}</Text></View>}
        {action.busy && <Text accessibilityLiveRegion="polite" style={ui.detail}>
          {action.pending === "report" ? "Building your report…" : "Woney is thinking…"}
        </Text>}
        <Notice message={action.error} />
        {check && <Link label="I’ve checked chat history" disabled={messages.busy}
          onPress={() => { setCheck(false); action.setError(""); }} />}

      </ScrollView>
      <View style={styles.composer}>
        <Text style={[ui.caption, styles.disclosure]}>
          {automatic ? conversationDisclosure : "Chats are saved. Check important figures."}
        </Text>
        <View style={styles.tools}>
          <ChatIcon name="add" label="Explore a document" press={() => { Keyboard.dismiss(); setMode("file"); }} disabled={action.busy} />
          <TextInput ref={input} style={styles.input} value={sending ? "" : message} onChangeText={draft}
            multiline maxLength={4000} accessibilityLabel="Question for Woney" accessibilityHint={automatic ? conversationDisclosure : undefined}
            placeholder={automatic ? "Message Woney" : "Ask about your money"} placeholderTextColor={colors.muted} editable={!action.busy} />
          <ChatIcon name="arrow" label="Send" press={send} disabled={action.busy || !message.trim() || check || messages.busy} />
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  toolbar: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10 },
  thread: { flexGrow: 1, paddingBottom: 14 },
  welcome: { flexGrow: 1, justifyContent: "center", paddingVertical: 12 },
  center: { textAlign: "center", marginBottom: 16 },
  example: { flexDirection: "row", minHeight: 48, paddingVertical: 9, alignItems: "center", gap: 12 },
  bubble: { alignSelf: "flex-end", maxWidth: "88%", backgroundColor: colors.accentSoft, borderRadius: 20,
    borderBottomRightRadius: 4, paddingHorizontal: 16, paddingVertical: 12, gap: 6 },
  composer: { marginBottom: 12, marginTop: 4, backgroundColor: colors.card, borderWidth: 1, borderColor: colors.border,
    borderRadius: 24, padding: 8, width: "94%", maxWidth: 670, alignSelf: "center" },
  disclosure: { marginHorizontal: 10, paddingTop: 6, paddingBottom: 8, borderBottomColor: colors.border, borderBottomWidth: 1 },
  source: { color: colors.positive, fontWeight: "700", textDecorationLine: "underline" },
  input: { flex: 1, paddingVertical: 10, color: colors.text, maxHeight: 130, minHeight: 44, fontSize: 16 },
  tools: { flexDirection: "row", alignItems: "center", gap: 8 },
});
