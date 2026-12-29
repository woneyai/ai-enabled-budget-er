import { useState } from "react";
import { KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import Svg, { Path } from "react-native-svg";
import {
  chatCharts, chatCurrencies, chatGroups, chatPeriods, initialChatMemory,
  type ChatLibrary, type ChatMemory, type ChatProject, type ConversationResponse,
} from "@woney/api-client";
import { api } from "../api";
import { Action, Choice, Field, Link, Notice, ui } from "../components/Ledger";
import { colors } from "../theme";
import { failure, useAction } from "./data";

const icons = {
  history: "M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM9 4v16",
  write: "M19 13v5a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V8a3 3 0 0 1 3-3h5m7-2 3 3-10 10H8v-3Z",
  folder: "M3 6q0-2 2-2h5l3 3h6q2 0 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z",
  more: "M5 12h.3m6.5 0h.3m6.5 0h.3",
  add: "M5 12h14M12 5v14",
  arrow: "M12 20V4m-7 7 7-7 7 7",
  memory: "M6 4h12v17l-6-4-6 4Z",
  close: "m6 6 12 12M18 6 6 18",
};
type Icon = keyof typeof icons;

export function ChatIcon({ name, label, press, disabled }: {
  name: Icon; label: string; press: () => void; disabled?: boolean;
}) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }}
    disabled={disabled} onPress={press}
    style={({ pressed }) => [ui.touch, name === "arrow" && styles.send, { opacity: disabled ? .45 : pressed ? .65 : 1 }]}>
    <Glyph name={name} />
  </Pressable>;
}

function Glyph({ name }: { name: Icon }) {
  return <Svg accessible={false} width={22} height={22} viewBox="0 0 24 24">
    <Path d={icons[name]} strokeWidth={name === "more" ? 3 : 1.7} stroke={name === "arrow" ? colors.card : colors.text}
      strokeLinecap="round" strokeLinejoin="round" fill="none" />
  </Svg>;
}

type Resource<T> = { data?: T; busy: boolean; error?: string; refresh: () => Promise<void> };
type Edit = { kind: "memory" } | { kind: "project"; item?: ChatProject } | { kind: "chat"; item: ConversationResponse };
type Props = {
  household: string; current?: string; project?: string;
  library: Resource<ChatLibrary>; history: Resource<ConversationResponse[]>;
  open: (chat?: ConversationResponse, project?: string) => void;
  close: () => void;
  changed: (chat: ConversationResponse, deleted: boolean) => void;
  removedProject: (id: string) => void;
};

export function AssistantLibrary({ library, history, household, open, close, current, project, changed, removedProject }: Props) {
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState(project);
  const [edit, setEdit] = useState<Edit>();
  const [name, setName] = useState("");
  const [memory, setMemory] = useState(initialChatMemory);
  const [target, setTarget] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const action = useAction();
  const projects = library.data?.projects ?? [];
  const groups = chatGroups(history.data ?? [], search, filter);
  const saved = library.data?.memory;
  function manage(item?: Edit) {
    setEdit(item);
    setConfirm(false);
    action.setError("");
    setName(item?.kind === "chat" ? item.item.title : item?.kind === "project" ? item.item?.name ?? "" : "");
    setMemory(saved ?? initialChatMemory);
    setTarget(item?.kind === "chat" ? item.item.project_id ?? null : null);
  }
  function back() {
    if (action.busy) return;
    if (confirm) setConfirm(false);
    else if (edit) manage();
    else close();
  }
  function save(task: "delete" | "save" | "pin") {
    if (!edit || action.busy) return;
    const remove = task === "delete";
    void action.run(task, async () => {
      if (edit.kind === "memory") {
        await api.saveChatMemory(household, remove ? null : memory);
        await library.refresh();
      } else if (edit.kind === "project") {
        if (remove && edit.item) {
          await api.deleteChatProject(household, edit.item.id);
          removedProject(edit.item.id);
          setFilter(undefined);
          await Promise.all([library.refresh(), history.refresh()]);
        } else {
          const p = await api.saveChatProject(household, name.trim(), edit.item?.id);
          await library.refresh();
          if (!edit.item) { setSearch(""); setFilter(p.id); }
        }
      } else {
        const item = edit.item;
        if (remove) {
          await api.deleteConversation(item.id);
          changed(item, true);
        } else {
          const updated = await api.organizeChat(item.id, task === "pin"
            ? { pinned: !item.pinned }
            : { title: name.trim(), project_id: target });
          changed(updated, false);
        }
        await history.refresh();
      }
      manage();
    }, e => failure(e, "Couldn’t save the change. Check your connection and try again.", true));
  }

  const heading = !edit ? "Chats" : edit.kind === "memory" ? "Memory" : edit.kind === "chat" ? "Manage chat"
    : edit.item ? "Edit project" : "New project";
  const deleteLabel = edit?.kind === "chat" ? "Delete chat" : edit?.kind === "memory" ? "Forget preferences" : "Delete project";
  return (
    <Modal transparent animationType="fade" onRequestClose={back}>
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={styles.shade}>
        <Pressable accessible={false} onPress={back} style={StyleSheet.absoluteFill} />
        <SafeAreaView accessibilityViewIsModal style={styles.drawer}>
          <View style={ui.between}>
            <Text accessibilityRole="header" style={ui.heading}>{heading}</Text>
            <ChatIcon name="close" label={edit ? "Cancel" : "Close history"} press={back} disabled={action.busy} />
          </View>
          <ScrollView key={heading} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" contentContainerStyle={styles.content}>
            {!edit ? <>
              <Pressable accessibilityRole="button" style={styles.row} onPress={() => open(undefined, filter)}>
                <Glyph name="write" /><Text style={ui.title}>New chat</Text>
              </Pressable>
              <TextInput style={ui.field} accessibilityLabel="Search chat titles" placeholder="Search chats" placeholderTextColor={colors.muted}
                value={search} onChangeText={setSearch} autoCapitalize="none" returnKeyType="search" />
              <Notice message={library.error} retry={library.refresh} />
              {library.data && <>
                <View style={ui.between}>
                  <Text style={ui.detail}>Projects</Text>
                  <ChatIcon name="add" label="New project" press={() => manage({ kind: "project" })} />
                </View>
                {filter && <Link label="All chats" onPress={() => { setFilter(undefined); setSearch(""); }} />}
                {!projects.length && <Link label="Create project" onPress={() => manage({ kind: "project" })} />}
                {projects.map(p => <View key={p.id} style={[styles.item, p.id === filter && styles.selected]}>
                  <Pressable accessibilityRole="button" accessibilityState={{ selected: p.id === filter }}
                    style={[styles.row, ui.grow]} onPress={() => { setFilter(p.id); setSearch(""); }}>
                    <Glyph name="folder" /><Text style={[ui.title, ui.grow]} numberOfLines={2}>{p.name}</Text>
                  </Pressable>
                  <ChatIcon name="more" label={"Edit project " + p.name} press={() => manage({ kind: "project", item: p })} />
                </View>)}
              </>}
              <Notice message={history.error} retry={history.refresh} />
              {history.busy && !history.data ? <Text style={ui.detail}>Loading chats…</Text> :
                groups.length === 0 && <Text style={ui.detail}>{search ? "No matching chat titles." : "Your chats will appear here."}</Text>}
              {groups.map(group => <View key={group.name}>
                <Text style={styles.label}>{group.name}</Text>
                {group.chats.map(chat => <View key={chat.id} style={[styles.item, chat.id === current && styles.selected]}>
                  <Pressable style={[styles.row, ui.grow]} accessibilityRole="button" accessibilityState={{ selected: current === chat.id }} onPress={() => open(chat)}>
                    <Text style={ui.title} numberOfLines={1}>{chat.title}</Text>
                  </Pressable>
                  <ChatIcon name="more" label={"Manage chat " + chat.title} press={() => manage({ kind: "chat", item: chat })} />
                </View>)}
              </View>)}
            </> : <>
              {confirm ? (
                <Text style={ui.body}>{edit.kind === "memory" ? "Forget these preferences and turn off memory? Chats will stay available."
                  : edit.kind === "project" ? "Delete the project? Your chats will stay in your history."
                  : "Permanently delete this chat and all its messages?"}</Text>
              ) : edit.kind === "memory" ? <>
                <Text style={ui.detail}>Save defaults for spending questions and reports across your devices. You can override them in a question.</Text>
                <Text style={styles.label}>Currency</Text>
                <View style={ui.row}>{chatCurrencies.map(currency => <Choice key={currency} label={currency}
                  selected={currency === memory.currency} onPress={() => setMemory({ ...memory, currency })} />)}</View>
                <Text style={styles.label}>Time range</Text>
                <View style={ui.row}>{chatPeriods.map(days => <Choice key={days} label={days + " days"}
                  selected={days === memory.days} onPress={() => setMemory({ ...memory, days })} />)}</View>
                <Text style={styles.label}>Report view</Text>
                <View style={ui.row}>{Object.entries(chatCharts).map(([chart, label]) => <Choice key={chart} label={label}
                  selected={chart === memory.chart} onPress={() => setMemory({ ...memory, chart: chart as ChatMemory["chart"] })} />)}</View>
                <Text style={ui.detail}>Only these choices are saved in memory. They stay in Woney. AI permission is separate.</Text>
              </> : <>
                <Field label={edit.kind === "chat" ? "Chat title" : "Project name"} editable={!action.busy}
                  maxLength={edit.kind === "chat" ? 120 : 80} value={name} onChangeText={setName} />
                {edit.kind === "chat" ? <>
                  <Text style={styles.label}>Project</Text>
                  <View style={ui.row}>
                    <Choice label="No project" selected={!target} onPress={() => setTarget(null)} />
                    {projects.map(p => <Choice key={p.id} label={p.name} selected={target === p.id} onPress={() => setTarget(p.id)} />)}
                  </View>
                  <Action label={edit.item.pinned ? "Unpin chat" : "Pin chat"} secondary onPress={() => save("pin")} disabled={action.busy} />
                </> : <Text style={ui.detail}>Keep related chats together. Attachments are temporary and never shared between chats.</Text>}
              </>}
              <Notice message={action.error} />
              <Action busy={action.busy} disabled={action.busy || (!confirm && edit.kind !== "memory" && !name.trim())}
                label={confirm ? deleteLabel : edit.kind === "memory" ? "Save preferences" : edit.kind === "project" && !edit.item ? "Create project" : "Save changes"}
                onPress={() => save(confirm ? "delete" : "save")} />
              {(edit.kind === "memory" ? saved : edit.item) && <Link disabled={action.busy} label={confirm ? "Cancel" : deleteLabel}
                onPress={() => setConfirm(!confirm)} />}
            </>}
          </ScrollView>
          {!edit && <Pressable style={styles.row} accessibilityRole="button" disabled={!library.data} onPress={() => manage({ kind: "memory" })}>
            <Glyph name="memory" /><Text style={[ui.title, ui.grow]}>Memory</Text>
            <Text style={ui.caption}>{library.data ? saved ? "On" : "Off" : "Unavailable"}</Text>
          </Pressable>}
        </SafeAreaView>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  shade: { flex: 1, backgroundColor: "rgba(8,18,16,.4)" },
  drawer: { width: "89%", maxWidth: 420, flex: 1, paddingHorizontal: 16, backgroundColor: colors.bg },
  row: { flexDirection: "row", alignItems: "center", minHeight: 48, gap: 10, paddingHorizontal: 8 },
  item: { flexDirection: "row", alignItems: "center", borderRadius: 12 },
  selected: { backgroundColor: colors.accentSoft },
  send: { backgroundColor: colors.accent, borderRadius: 24 },
  label: { ...ui.caption, marginTop: 14, marginBottom: 4 },
  content: { paddingBottom: 34, gap: 8 },
});
