/**
 * "/sessions": the Claude Code sessions as chat threads, a calm reading page (no 3D scene).
 * Left: every session from the session feed (state pills, needs-you first, host chip, relative time). Right: the
 * selected session's conversation (the user's prompts and the assistant's replies, markdown rendered safely), live
 * over the feed's WebSocket. Phone width: the list is the page, a tap opens the thread (Back returns).
 * Text needs capture on the server (AGENTGLOW_CAPTURE_PROMPTS / AGENTGLOW_CAPTURE_FINALS); the page says when it is off.
 * Selection lives in the URL hash (`#<session id>`), so a thread can be linked and the browser's Back works.
 * Keyboard: j / k (or the arrow keys inside the list, Home / End) move between sessions; Escape on a phone thread goes back;
 * Delete (or Backspace) on a focused row dismisses it, like its x button (DELETE /v1/sessions/{id}).
 * Rows that share a title show the short session id after it.
 */
import "./sessions-page.css";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { BASE, DEMO } from "./demo";
import { Markdown } from "./scenes/shared/MessageMarkdown";
import { useSessionFeed, type FeedInfo } from "./scenes/shared/sessionFeed";
import { duplicateTitles, relTime, sessionKey, sessionTitle, shortId, STATE_LABEL, threadOf, visibleSessions, type ChatMessage, type FeedStatus, type SessionRow, type SessionsState, type Thread } from "./scenes/shared/sessions";

const FILTER_KEY = "agentglow.sessions.activeOnly";
const NARROW = "(max-width: 760px)";
const FLASH_MS = 1600;
const CLAMP_PX = 440; // older long messages fold to this height ("Show all" opens them)

const STATUS_TEXT: Record<FeedStatus, string> = {
  connecting: "connecting",
  live: "live",
  reconnecting: "reconnecting",
  denied: "not authorized",
  unavailable: "feed unreachable",
};

const clock = (t: number) => new Date(t).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
const full = (t: number) => new Date(t).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
const dayOf = (t: number) => new Date(t).toDateString();
function dayLabel(t: number): string {
  const d = new Date(t);
  const today = new Date();
  const y = new Date(today.getTime() - 86_400_000);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  return d.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
}

function useMedia(q: string): boolean {
  const [m, setM] = useState(() => typeof matchMedia !== "undefined" && matchMedia(q).matches);
  useEffect(() => {
    const mq = matchMedia(q);
    const on = () => setM(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [q]);
  return m;
}

const hashId = () => decodeURIComponent(location.hash.replace(/^#/, ""));

function useHashSelection(): [string, (id: string) => void, () => void, (id: string) => void] {
  const [id, setId] = useState(hashId);
  const pushed = useRef(false);
  useEffect(() => {
    const on = () => setId(hashId());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  const select = (next: string) => {
    if (next === hashId()) return;
    pushed.current = true;
    location.hash = encodeURIComponent(next); // a history entry: Back returns to the list on a phone
  };
  /** keyboard moves: the same selection without a history entry per keypress */
  const swap = (next: string) => {
    if (next === hashId()) return;
    history.replaceState(null, "", `${location.pathname}${location.search}#${encodeURIComponent(next)}`);
    setId(next);
  };
  const clear = () => {
    if (pushed.current) {
      pushed.current = false;
      history.back();
    } else {
      history.replaceState(null, "", `${location.pathname}${location.search}`);
      setId("");
    }
  };
  return [id, select, clear, swap];
}

function loadFilter(): boolean {
  try {
    return localStorage.getItem(FILTER_KEY) === "1";
  } catch {
    return false;
  }
}

export default function SessionsPage() {
  const { st, info, loadHistory, dismiss } = useSessionFeed(!DEMO);
  const narrow = useMedia(NARROW);
  const [sel, select, clearSel, swapSel] = useHashSelection();
  const [activeOnly, setActiveOnly] = useState(loadFilter);
  const [, tick] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => tick((x) => x + 1), 5000); // relative times
    return () => clearInterval(t);
  }, []);

  const all = Object.values(st.rows);
  const rows = visibleSessions(all, activeOnly);
  const needs = all.filter((r) => r.state === "needs_you").length;
  // wide screens show a thread right away (the selected one, else the top of the list); phones start on the list
  const picked = all.find((r) => r.session_id === sel) ?? null;
  const current = picked ?? (narrow ? null : (rows[0] ?? null));
  const showThread = !narrow || !!picked;
  // a linked session the server no longer has (expired, or the server restarted): say so instead of a silent switch
  const stale = !!sel && !picked && st.status === "live" && st.snapshots > 0;
  const multiHost = new Set(all.map((r) => r.host)).size > 1; // one host: the bar names it once, rows skip the chip
  const dups = duplicateTitles(rows); // listed rows sharing a title get their short session id
  const listRef = useRef<HTMLUListElement>(null);
  const [said, setSaid] = useState("");

  // dismiss: the row goes (every viewer gets the server's removed frame); focus and the selection move to a neighbour
  const onDismiss = (r: SessionRow) => {
    const i = rows.findIndex((x) => x.session_id === r.session_id && x.host === r.host);
    const next = rows[i + 1] ?? rows[i - 1] ?? null;
    void dismiss(r.host, r.session_id).then((ok) => {
      setSaid(ok ? `Dismissed ${sessionTitle(r)}.` : `Could not dismiss ${sessionTitle(r)}.`);
      if (!ok) return;
      if (picked?.session_id === r.session_id) (next && !narrow ? swapSel(next.session_id) : clearSel());
      if (next) listRef.current?.querySelector<HTMLElement>(`button[data-id="${CSS.escape(next.session_id)}"]`)?.focus();
    });
  };
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;

  // phone: opening a thread moves focus to its title, Back returns it to the row it came from (never lost on <body>)
  const pickedId = picked?.session_id ?? "";
  const lastOpen = useRef("");
  useEffect(() => {
    if (!narrow) return;
    if (pickedId) {
      lastOpen.current = pickedId;
      document.querySelector<HTMLElement>(".sx-thead h2")?.focus({ preventScroll: true });
    } else if (lastOpen.current) {
      listRef.current?.querySelector<HTMLElement>(`button[data-id="${CSS.escape(lastOpen.current)}"]`)?.focus();
      lastOpen.current = "";
    }
  }, [pickedId, narrow]);

  // j / k anywhere, arrows / Home / End inside the list: move between sessions (wide: the thread follows; phone list:
  // focus moves, Enter opens; phone thread: the next thread opens). Escape on a phone thread returns to the list.
  const keys = useRef({ rows, current, narrow, picked, swapSel, clearSel });
  keys.current = { rows, current, narrow, picked, swapSel, clearSel };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target instanceof HTMLElement ? e.target : null;
      if (t?.closest("input, textarea, select, [contenteditable=''], [contenteditable='true']")) return;
      const k = keys.current;
      if (e.key === "Escape" && k.narrow && k.picked) {
        e.preventDefault();
        k.clearSel();
        return;
      }
      const inList = !!t?.closest(".sx-list");
      const rowBtn = t?.closest<HTMLElement>(".sx-row > button");
      const rowId = rowBtn?.dataset.id ?? rowBtn?.dataset.for;
      if (inList && (e.key === "Delete" || e.key === "Backspace") && rowId) {
        const r = k.rows.find((x) => x.session_id === rowId);
        if (r) {
          e.preventDefault();
          dismissRef.current(r);
        }
        return;
      }
      const step = e.key === "j" || (inList && e.key === "ArrowDown") ? 1 : e.key === "k" || (inList && e.key === "ArrowUp") ? -1 : 0;
      const edge = inList && (e.key === "Home" || e.key === "End") ? e.key : "";
      if ((!step && !edge) || !k.rows.length) return;
      e.preventDefault();
      const focusedId = rowId;
      const fromId = k.narrow && !k.picked ? focusedId : (k.current?.session_id ?? focusedId);
      const at = k.rows.findIndex((r) => r.session_id === fromId);
      const i = edge === "Home" ? 0 : edge === "End" ? k.rows.length - 1 : at < 0 ? (step > 0 ? 0 : k.rows.length - 1) : Math.min(k.rows.length - 1, Math.max(0, at + step));
      const next = k.rows[i];
      if (!k.narrow || k.picked) k.swapSel(next.session_id);
      if (inList || !k.narrow) listRef.current?.querySelector<HTMLElement>(`button[data-id="${CSS.escape(next.session_id)}"]`)?.focus({ preventScroll: false });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    document.title = needs ? `(${needs}) Sessions · AgentGlow` : "Sessions · AgentGlow";
  }, [needs]);

  // the open thread reads its history on open and again after every reconnect (missed messages, server restarts)
  const curId = current?.session_id ?? "";
  useEffect(() => {
    if (curId) loadHistory(curId);
  }, [curId, st.snapshots > 1 ? st.snapshots : 0, loadHistory]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggleFilter = () =>
    setActiveOnly((v) => {
      try {
        localStorage.setItem(FILTER_KEY, v ? "0" : "1");
      } catch {
        /* storage blocked */
      }
      return !v;
    });

  return (
    <div className={`sx${narrow ? " is-narrow" : ""}${narrow && picked ? " is-thread" : ""}`}>
      {(!narrow || !picked) && (
        <aside className="sx-side" aria-label="Sessions">
          <header className="sx-brand">
            <h1>
              Sessions
              {needs > 0 && (
                <em title={`${needs} ${needs === 1 ? "session needs" : "sessions need"} you`}>
                  {needs}
                  <span className="sx-sr"> {needs === 1 ? "needs" : "need"} you</span>
                </em>
              )}
            </h1>
            <a href={`${BASE}${location.search}`} className="sx-home" title="All views (theme gallery)">
              <span className="sx-dot" aria-hidden />
              AgentGlow
            </a>
          </header>
          <div className="sx-bar">
            <button className={`sx-filter${activeOnly ? " on" : ""}`} onClick={toggleFilter} aria-pressed={activeOnly} title="Hide sessions that are ended or idle">
              hide ended / idle{activeOnly && all.length - rows.length > 0 ? ` (${all.length - rows.length})` : ""}
            </button>
            <Conn st={st} />
          </div>
          {narrow && stale && <StaleLink onDismiss={clearSel} />}
          <SessionList st={st} rows={rows} all={all.length} current={current} narrow={narrow} multiHost={multiHost} dups={dups} listRef={listRef} onPick={select} onShowAll={toggleFilter} onDismiss={onDismiss} />
          {rows.length > 0 && (
            <p className="sx-keys" aria-hidden>
              {rows.length > 1 && (
                <>
                  <kbd>j</kbd> <kbd>k</kbd> to move,{" "}
                </>
              )}
              <kbd>Del</kbd> to dismiss
            </p>
          )}
          <p className="sx-sr" role="status">
            {said}
          </p>
        </aside>
      )}
      {showThread && (
        <main className="sx-main">
          {stale && <StaleLink onDismiss={clearSel} />}
          {current ? (
            <ThreadView key={sessionKey(current.host, current.session_id)} row={current} thread={threadOf(st, current.host, current.session_id)} info={info} st={st} multiHost={multiHost} dup={dups.has(sessionKey(current.host, current.session_id))} onBack={narrow ? clearSel : null} />
          ) : (
            <div className="sx-blank">
              <p>{st.status === "live" ? "No Claude Code sessions yet." : st.status === "denied" ? "Not authorized." : "Waiting for the session feed…"}</p>
            </div>
          )}
        </main>
      )}
    </div>
  );
}

function StaleLink({ onDismiss }: { onDismiss: () => void }) {
  return (
    <div className="sx-stale" role="status">
      <span>The linked session is not on this server any more (it expired, or the server restarted).</span>
      <button className="sx-link" onClick={onDismiss}>
        Dismiss
      </button>
    </div>
  );
}

function Conn({ st }: { st: SessionsState }) {
  return (
    <span className="sx-conn" data-status={st.status} role="status" title={st.complete ? undefined : "Some updates were missed (server restarted): the list is the server's current snapshot"}>
      <i aria-hidden />
      <span title={st.host ? `host ${st.host}` : undefined}>
        {STATUS_TEXT[st.status]}
        {st.host ? ` · ${st.host}` : ""}
      </span>
    </span>
  );
}

function SessionList({ st, rows, all, current, narrow, multiHost, dups, listRef, onPick, onShowAll, onDismiss }: { st: SessionsState; rows: SessionRow[]; all: number; current: SessionRow | null; narrow: boolean; multiHost: boolean; dups: Set<string>; listRef: RefObject<HTMLUListElement | null>; onPick: (id: string) => void; onShowAll: () => void; onDismiss: (r: SessionRow) => void }) {
  const now = Date.now();
  const [focusId, setFocusId] = useState("");
  if (DEMO) return <p className="sx-empty">The session list needs a running AgentGlow server with Claude Code hooks: <code>npx agentglow setup</code>.</p>;
  if (st.status === "denied") return <p className="sx-empty">The server refused this viewer (bad or missing token): no session list.</p>;
  if (!all)
    return (
      <p className="sx-empty">
        {st.status === "live" ? (
          <>
            No Claude Code sessions yet. They appear here from the Claude Code hooks (<code>POST /v1/claude-code</code>).
          </>
        ) : st.status === "unavailable" ? (
          "The session feed is not reachable on this server. Retrying."
        ) : (
          "Waiting for the session feed…"
        )}
      </p>
    );
  if (!rows.length)
    return (
      <p className="sx-empty">
        Every session is ended or idle.{" "}
        <button className="sx-link" onClick={onShowAll}>
          Show them
        </button>
      </p>
    );
  // roving tabindex: Tab enters the list on one row (the focused, else the open, else the first); arrows move inside
  const tabId = rows.some((r) => r.session_id === focusId) ? focusId : !narrow && current ? current.session_id : rows[0].session_id;
  return (
    <ul className="sx-list" ref={listRef} aria-label="Claude Code sessions">
      {rows.map((r) => {
        const on = !narrow && current?.session_id === r.session_id && current.host === r.host;
        const t = threadOf(st, r.host, r.session_id);
        const last = t.messages[t.messages.length - 1];
        const preview = r.state === "needs_you" && r.needs ? r.needs : (last?.text ?? r.last_message ?? "");
        const dup = dups.has(sessionKey(r.host, r.session_id));
        const name = sessionTitle(r);
        return (
          <li key={sessionKey(r.host, r.session_id)} className={`sx-row${on ? " on" : ""}`} data-state={r.state}>
            {r.changedAt > 0 && now - r.changedAt < FLASH_MS * 2 && <span key={r.changedAt} className="sx-glow" aria-hidden />}
            <button data-id={r.session_id} tabIndex={r.session_id === tabId ? 0 : -1} onFocus={() => setFocusId(r.session_id)} onClick={() => onPick(r.session_id)} aria-current={on ? "true" : undefined}>
              <span className="sx-row-top">
                <span className="sx-title">
                  {name}
                  {dup && <span className="sx-sid"> · {shortId(r.session_id)}</span>}
                </span>
                <span className="sx-since" title={`In this state since ${full(r.since)}`}>
                  {relTime(r.since, now)}
                  <span className="sx-sr">{relTime(r.since, now) === "now" ? "" : " ago"}</span>
                </span>
              </span>
              <span className="sx-row-mid">
                <Pill state={r.state} />
                {multiHost && (
                  <span className="sx-host" title={`host ${r.host}`}>
                    {r.host}
                  </span>
                )}
                {r.title && r.cwd_name && <span className="sx-cwd">{r.cwd_name}</span>}
              </span>
              {preview && (
                <span className={`sx-preview${r.state === "needs_you" && r.needs ? " is-needs" : ""}`}>
                  {last && last.role === "user" && !(r.state === "needs_you" && r.needs) ? "You: " : ""}
                  {preview.replace(/```[\w+#.-]*|[*_`#>]+/g, "").replace(/\s+/g, " ").trim().slice(0, 220)}
                </span>
              )}
            </button>
            <button className="sx-x" data-for={r.session_id} tabIndex={r.session_id === tabId ? 0 : -1} onFocus={() => setFocusId(r.session_id)} onClick={() => onDismiss(r)} aria-label={`Dismiss ${name}${dup ? ` (${shortId(r.session_id)})` : ""}`} title="Dismiss: remove from the list (Delete). It comes back if the session is active again.">
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden>
                <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
              </svg>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function Pill({ state }: { state: SessionRow["state"] }) {
  return (
    <span className="sx-pill" data-state={state}>
      <i aria-hidden />
      {STATE_LABEL[state]}
    </span>
  );
}

/** Why text is missing: the server's capture switches (history answer, else /live/health) or the ingest key. */
function Notices({ thread, info, st }: { thread: Thread; info: FeedInfo; st: SessionsState }) {
  const prompts = st.capture.prompts ?? info.prompts;
  const finals = st.capture.finals ?? info.finals;
  if (thread.hidden)
    return (
      <div className="sx-notice" role="note">
        <b>Messages hidden.</b> This server keeps them, but only shows them to callers with its ingest key.
      </div>
    );
  return (
    <>
      {prompts === false && (
        <div className="sx-notice" role="note">
          <b>Prompt capture is off:</b> your messages are not kept. Start the server with <code>AGENTGLOW_CAPTURE_PROMPTS=1</code> (127.0.0.1 only) to see them.
        </div>
      )}
      {finals === false && (
        <div className="sx-notice" role="note">
          <b>Reply capture is off:</b> Claude's replies are not kept. Start the server with <code>AGENTGLOW_CAPTURE_FINALS=1</code> (or prompt capture) to see them.
        </div>
      )}
    </>
  );
}

const LINK_TEXT: Partial<Record<FeedStatus, string>> = {
  reconnecting: "Reconnecting to the feed. New messages appear when it is back; this thread shows what arrived before.",
  unavailable: "The session feed is unreachable. This thread shows what arrived before; the page keeps retrying.",
  denied: "The server refused this viewer (bad or missing token), so this thread no longer updates.",
};

/**
 * A message's text; an older long one folds to CLAMP_PX with "Show all" (it opens by itself when focus enters it).
 * Decided when the message first renders: a message that arrived live and was read open never folds under the reader.
 */
function MessageBody({ text, foldable: foldNow }: { text: string; foldable: boolean }) {
  const [foldable] = useState(foldNow);
  const ref = useRef<HTMLDivElement>(null);
  const [tall, setTall] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    setTall(!!el && foldable && el.scrollHeight > CLAMP_PX * 1.4); // never fold just a few lines away
  }, [text, foldable]);
  const folded = tall && !open;
  return (
    <>
      <div ref={ref} className={`sx-body${folded ? " is-folded" : ""}`} onFocus={folded ? () => setOpen(true) : undefined}>
        <Markdown text={text} />
      </div>
      {tall && (
        <button type="button" className="sx-more" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? "Show less" : "Show all"}
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden>
            <path d={open ? "M4 10l4-4 4 4" : "M4 6l4 4 4-4"} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      )}
    </>
  );
}

function ThreadView({ row, thread, info, st, multiHost, dup, onBack }: { row: SessionRow; thread: Thread; info: FeedInfo; st: SessionsState; multiHost: boolean; dup: boolean; onBack: (() => void) | null }) {
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true); // follow new messages while the reader is at the bottom
  const seen = useRef(0);
  const msgs = thread.messages;
  const now = Date.now();
  const title = sessionTitle(row);
  const lastId = msgs[msgs.length - 1]?.id ?? "";
  const [unread, setUnread] = useState(0);
  const [said, setSaid] = useState(""); // screen readers hear one short line per new message, not the whole reply
  const prevLast = useRef(lastId);
  useEffect(() => {
    const was = prevLast.current;
    prevLast.current = lastId;
    const m = msgs[msgs.length - 1];
    if (!was || !m || was === lastId || !msgs.some((x) => x.id === was)) return; // first load / history merge: silent
    setSaid(m.role === "user" ? "New prompt in this session." : "Claude replied.");
  }, [lastId]); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const added = msgs.length - seen.current;
    seen.current = msgs.length;
    if (stick.current || !added) {
      el.scrollTop = el.scrollHeight;
      setUnread(0);
    } else if (added > 0) setUnread((n) => n + added);
  }, [lastId, msgs.length, row.state]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (stick.current) setUnread(0);
  };
  const toBottom = () => {
    const el = scroller.current;
    if (!el) return;
    stick.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    setUnread(0);
  };

  const groups = useMemo(() => {
    const out: { day: string; at: number; items: ChatMessage[] }[] = [];
    for (const m of msgs) {
      const d = dayOf(m.at);
      if (!out.length || out[out.length - 1].day !== d) out.push({ day: d, at: m.at, items: [] });
      out[out.length - 1].items.push(m);
    }
    return out;
  }, [msgs]);
  const waiting = row.state === "working" && (!msgs.length || msgs[msgs.length - 1].role === "user");
  // fold older long messages: every prompt but the newest, every reply but the newest (the one being read)
  const lastOf = { user: "", assistant: "" } as Record<ChatMessage["role"], string>;
  for (const m of msgs) lastOf[m.role] = m.id;
  const rel = relTime(row.since, now);
  const link = LINK_TEXT[st.status];

  return (
    <section className="sx-thread" aria-label={`Conversation: ${title}`}>
      <header className="sx-thead">
        {onBack && (
          <button className="sx-back" onClick={onBack} aria-label="Back to sessions">
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden>
              <path d="M10 3L5 8l5 5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span>Sessions</span>
          </button>
        )}
        <div className="sx-thead-main">
          <h2 title={title} tabIndex={-1}>
            {title}
            {dup && <span className="sx-sid"> · {shortId(row.session_id)}</span>}
          </h2>
          <div className="sx-meta">
            <Pill state={row.state} />
            <span title={`In this state since ${full(row.since)}`}>{rel === "now" ? "just now" : `${rel} ago`}</span>
            {multiHost && <span className="sx-host">{row.host}</span>}
            {row.title && row.cwd_name && <span className="sx-cwd">{row.cwd_name}</span>}
          </div>
        </div>
      </header>
      {link && (
        <p className="sx-linkstate" data-status={st.status} role="status">
          {link}
        </p>
      )}
      <div className="sx-scroll" ref={scroller} onScroll={onScroll} tabIndex={0} aria-label="Messages">
        <div className="sx-measure">
          <Notices thread={thread} info={info} st={st} />
          {!msgs.length && !thread.hidden && (
            <p className="sx-empty">{thread.loaded ? "No messages kept for this session yet. New prompts and replies show up here as they happen." : "Loading the conversation…"}</p>
          )}
          <ol className="sx-msgs">
            {groups.map((g) => (
              <li key={g.day} className="sx-day">
                <div className="sx-daysep">
                  <span>{dayLabel(g.at)}</span>
                </div>
                <ol>
                  {g.items.map((m) => (
                    <li key={m.id} className={`sx-msg is-${m.role}`}>
                      <div className="sx-who">
                        <b>{m.role === "user" ? "You" : "Claude"}</b>
                        <time dateTime={new Date(m.at).toISOString()} title={full(m.at)}>
                          {clock(m.at)}
                        </time>
                      </div>
                      <div className="sx-bubble">
                        <MessageBody text={m.text} foldable={m.id !== lastOf[m.role]} />
                      </div>
                    </li>
                  ))}
                </ol>
              </li>
            ))}
          </ol>
          {row.state === "needs_you" && (
            <div className="sx-needs" role="status">
              <b>Needs you</b>
              {row.needs ? ` · ${row.needs}` : ""}
            </div>
          )}
          {waiting && (
            <div className="sx-typing" role="status" aria-label="Claude is working">
              <i />
              <i />
              <i />
              <span>working</span>
            </div>
          )}
          {row.state === "failed" && <div className="sx-failed" role="status">The turn ended on an error{row.last_message ? `: ${row.last_message}` : "."}</div>}
          <p className="sx-foot">Read only: reply in the session's terminal.</p>
        </div>
      </div>
      <p className="sx-sr" role="status">
        {said}
      </p>
      {unread > 0 && (
        <button className="sx-jump" onClick={toBottom}>
          {unread} new
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden>
            <path d="M8 3v10M4 9l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      )}
    </section>
  );
}
