import { useEffect, useRef, useState } from "react";
import {
  chatCharts, chatCurrencies, chatPeriods, chatGroups, initialChatMemory,
  type ChatLibrary, type ChatMemory, type ChatProject, type ConversationResponse,
} from "@woney/api-client";
import { api } from "@/lib/api";
import styles from "./assistant.module.css";

const paths = {
  panel: "M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM9 4v16",
  add: "M5 12h14M12 5v14",
  write: "M19 13v5a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V8a3 3 0 0 1 3-3h5m7-2 3 3-10 10H8v-3Z",
  find: "M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0Zm-2 5 5 5",
  folder: "M3 6q0-2 2-2h5l3 3h6q2 0 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z",
  more: "M5 12h.3m6.5 0h.3m6.5 0h.3",
  arrow: "M12 20V4m-7 7 7-7 7 7",
  memory: "M6 4h12v17l-6-4-6 4Z",
  close: "m6 6 12 12M18 6 6 18",
  fill: "M5 6h13v12M6 18 18 6",
};
export function Glyph({ name }: { name: keyof typeof paths }) {
  return <svg width="20" height="20" viewBox="0 0 24 24" stroke="currentColor" fill="none"
    strokeLinecap="round" strokeLinejoin="round" strokeWidth={name === "more" ? 3 : 1.7}
    aria-hidden="true"><path d={paths[name]} /></svg>;
}

type Edit =
  | { kind: "memory" }
  | { kind: "project"; item?: ChatProject }
  | { kind: "chat"; item: ConversationResponse };

type Props = {
  household: string;
  library?: ChatLibrary;
  failed: boolean;
  reload: () => Promise<void>;
  history: ConversationResponse[];
  failedHistory: boolean;
  reloadHistory: () => Promise<void>;
  current?: string;
  project?: string | null;
  start: (project?: string | null, keepDrawer?: boolean) => void;
  close: () => void;
  busy: boolean;
  choose: (id: string) => void;
  move: (project: string | null) => void;
};

export function Library(props: Props) {
  const { project, library, household, history, current, busy, start, close } = props;
  const [search, setSearch] = useState("");
  const [edit, setEdit] = useState<Edit>();
  const [name, setName] = useState("");
  const [destination, setDestination] = useState("");
  const [memory, setMemory] = useState(initialChatMemory);
  const [saving, setSaving] = useState(false);
  const [issue, setIssue] = useState("");
  const [deleting, setDeleting] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const groups = chatGroups(history, search, project);
  function manage(item: Edit) {
    setIssue("");
    setDeleting(false);
    setEdit(item);
    setMemory(library?.memory ?? initialChatMemory);
    setName(item.kind === "chat" ? item.item.title : item.kind === "project" ? item.item?.name ?? "" : "");
    setDestination(item.kind === "chat" ? item.item.project_id ?? "" : "");
  }
  useEffect(() => {
    if (edit) dialog.current?.showModal();
    else dialog.current?.close();
  }, [edit]);

  async function save(task: "save" | "delete" | "pin") {
    if (!edit || saving) return;
    setSaving(true);
    setIssue("");
    const remove = task === "delete";
    try {
      if (edit.kind === "memory") {
        await api.saveChatMemory(household, remove ? null : memory);
        await props.reload();
      } else if (edit.kind === "project") {
        if (remove && edit.item) {
          await api.deleteChatProject(household, edit.item.id);
          if (project === edit.item.id) props.move(null);
          await Promise.all([props.reload(), props.reloadHistory()]);
        } else {
          const saved = await api.saveChatProject(household, name.trim(), edit.item?.id);
          await props.reload();
          if (!edit.item) { setSearch(""); start(saved.id); }
        }
      } else {
        const chat = edit.item;
        if (remove) {
          await api.deleteConversation(chat.id);
          if (current === chat.id) start(project);
        } else if (task === "pin") {
          await api.organizeChat(chat.id, { pinned: !chat.pinned });
        } else {
          const updated = await api.organizeChat(chat.id, {
            ...(chat.title === name.trim() ? {} : { title: name.trim() }),
            project_id: destination || null,
          });
          if (current === chat.id) props.move(updated.project_id ?? null);
        }
        await props.reloadHistory();
      }
      setEdit(undefined);
    } catch {
      setIssue("Couldn’t confirm that change. Check your connection, then refresh your chats.");
    } finally {
      setSaving(false);
    }
  }

  const deletingText = edit?.kind === "chat" ? "Permanently delete this chat and its messages?"
    : edit?.kind === "project" ? "Delete this project? All its chats will stay in your history."
    : "Forget your preferences and turn off memory? Your chat history stays available.";
  const title = edit?.kind === "memory" ? "Memory" : edit?.kind === "chat" ? "Manage chat"
    : edit?.item ? "Edit project" : "New project";
  const deleteName = edit?.kind === "chat" ? "Delete chat" : edit?.kind === "memory" ? "Forget preferences" : "Delete project";

  return (
    <aside className={styles.library} aria-label="Conversations">
      <div className={styles.pair}>
        <button className={styles.row} disabled={busy} onClick={() => start(project)}>
          <Glyph name="write" /> New chat
        </button>
        <button className={styles.icon} aria-label="Close history" onClick={close}><Glyph name="panel" /></button>
      </div>
      <label className={styles.search}><Glyph name="find" />
        <input aria-label="Search chat titles" type="search" placeholder="Search chats" value={search}
          onChange={event => setSearch(event.target.value)} />
      </label>
      <div className={styles.scroll}>
        {props.failed ? <button className={styles.row} onClick={props.reload}>Retry projects and memory</button> : library && (
          <>
            <div className={styles.pair}>
              <h2>Projects</h2>
              <button className={styles.icon} disabled={busy} aria-label="New project" title="New project" onClick={() => manage({ kind: "project" })}><Glyph name="add" /></button>
            </div>
            {!!project && <button className={styles.row} disabled={busy} onClick={() => { setSearch(""); start(null, true); }}>All chats</button>}
            {library.projects.length === 0 && <button className={styles.row} disabled={busy} onClick={() => manage({ kind: "project" })}><Glyph name="folder" /> Create project</button>}
            {library.projects.map(p => (
              <div className={styles.pair} key={p.id} data-selected={p.id === project}>
                <button className={styles.row} disabled={busy} aria-pressed={p.id === project}
                  onClick={() => { setSearch(""); start(p.id, true); }}><Glyph name="folder" /><span>{p.name}</span></button>
                <button className={styles.icon} disabled={busy} aria-label={"Edit project " + p.name} onClick={() => manage({ kind: "project", item: p })}><Glyph name="more" /></button>
              </div>
            ))}
          </>
        )}
        {props.failedHistory ? <button className={styles.row} onClick={props.reloadHistory}>Retry history</button>
          : groups.length === 0 ? <p className={styles.hint}>{search ? "No matching chat titles." : "Your chats will appear here."}</p>
          : groups.map(group => (
            <section key={group.name}>
              <h2>{group.name}</h2>
              {group.chats.map(c => (
                <div className={"chat-items " + styles.pair} key={c.id} data-selected={current === c.id}>
                  <button className={styles.row} aria-current={current === c.id ? "true" : undefined} disabled={busy}
                    onClick={() => props.choose(c.id)}><span>{c.title}</span></button>
                  <button className={styles.icon} aria-label={"Manage chat " + c.title} disabled={busy} onClick={() => manage({ kind: "chat", item: c })}><Glyph name="more" /></button>
                </div>
              ))}
            </section>
          ))}
      </div>
      <button className={styles.row + " " + styles.memory} disabled={busy || !library} onClick={() => manage({ kind: "memory" })}>
        <Glyph name="memory" /> Memory <small>{library ? library.memory ? "On" : "Off" : props.failed ? "Unavailable" : "…"}</small>
      </button>

      <dialog className={styles.modal} ref={dialog} aria-labelledby="manage-title"
        onCancel={event => { if (saving) event.preventDefault(); else setEdit(undefined); }}>
        {edit && <form onSubmit={event => { event.preventDefault(); void save(deleting ? "delete" : "save"); }}>
          <div className={styles.pair}><h3 id="manage-title">{title}</h3>
            <button type="button" className={styles.icon} aria-label="Close" disabled={saving} onClick={() => setEdit(undefined)}><Glyph name="close" /></button>
          </div>
          {deleting ? <p>{deletingText}</p> : edit.kind === "memory" ? (
            <>
              <p>Save defaults for spending questions and reports across your devices. You can override them in a question.</p>
              <label>Currency<select value={memory.currency} onChange={e => setMemory({ ...memory, currency: e.target.value })}>
                {chatCurrencies.map(c => <option key={c}>{c}</option>)}
              </select></label>
              <label>Time range<select value={memory.days} onChange={e => setMemory({ ...memory, days: Number(e.target.value) as ChatMemory["days"] })}>
                {chatPeriods.map(days => <option key={days} value={days}>Last {days} days</option>)}
              </select></label>
              <label>Report view<select value={memory.chart} onChange={e => setMemory({ ...memory, chart: e.target.value as ChatMemory["chart"] })}>
                {Object.entries(chatCharts).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </select></label>
              <p>Only these choices are saved in memory. They stay in Woney. AI permission is separate.</p>
            </>
          ) : (
            <>
              <label>{edit.kind === "chat" ? "Chat title" : "Project name"}
                <input autoFocus required maxLength={edit.kind === "chat" ? 120 : 80} value={name} placeholder={edit.kind === "project" ? "e.g. First home" : undefined} onChange={event => setName(event.target.value)} />
              </label>
              {edit.kind === "chat" && <>
                {library && <label>Project<select value={destination} onChange={e => setDestination(e.target.value)}>
                  <option value="">No project</option>
                  {library.projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select></label>}
                <button type="button" className="btn btn-ghost" disabled={saving} onClick={() => void save("pin")}>{edit.item.pinned ? "Unpin chat" : "Pin chat"}</button>
              </>}
              {edit.kind === "project" && <p>Keep related chats together. Attachments are temporary and never shared between chats.</p>}
            </>
          )}
          {issue && <p role="alert">{issue}</p>}
          <div className={styles.end}>
            {(edit.kind === "memory" ? !!library?.memory : edit.item) && <button className={styles.danger} type="button" disabled={saving} onClick={() => setDeleting(!deleting)}>{deleting ? "Cancel" : deleteName}</button>}
            <button className="btn btn-primary" disabled={saving || (!deleting && edit.kind !== "memory" && !name.trim())}>
              {saving ? "Saving…" : deleting ? deleteName : edit.kind === "memory" ? "Save preferences" : edit.kind === "project" && !edit.item ? "Create project" : "Save changes"}
            </button>
          </div>
        </form>}
      </dialog>
    </aside>
  );
}
