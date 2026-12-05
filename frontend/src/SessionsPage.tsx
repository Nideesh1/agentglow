/**
 * "/sessions": the Claude Code sessions as chat threads, a calm reading page (no 3D scene).
 * Left: every session from the session feed (state pills, needs-you first, host chip, relative time). Right: the
 * selected session's conversation (the user's prompts and the assistant's replies, markdown rendered safely), live
 * over the feed's WebSocket. Phone width: the list is the page, a tap opens the thread (Back returns).
 * Text needs capture on the server (AGENTGLOW_CAPTURE_PROMPTS / AGENTGLOW_CAPTURE_FINALS); the page says when it is off.
 * Selection lives in the URL hash (`#<session id>`), so a thread can be linked and the browser's Back works.
 */
import "./sessions-page.css";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BASE, DEMO } from "./demo";
import { Markdown } from "./scenes/shared/MessageMarkdown";
import { useSessionFeed, type FeedInfo } from "./scenes/shared/sessionFeed";
import { relTime, sessionKey, sessionTitle, STATE_LABEL, threadOf, visibleSessions, type ChatMessage, type FeedStatus, type SessionRow, type SessionsState, type Thread } from "./scenes/shared/sessions";

const FILTER_KEY = "agentglow.sessions.activeOnly";
const NARROW = "(max-width: 760px)";
const FLASH_MS = 1600;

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

function useHashSelection(): [string, (id: string) => void, () => void] {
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
  const clear = () => {
    if (pushed.current) {
      pushed.current = false;
      history.back();
    } else {
      history.replaceState(null, "", `${location.pathname}${location.search}`);
      setId("");
    }
  };
  return [id, select, clear];
}

function loadFilter(): boolean {
  try {
    return localStorage.getItem(FILTER_KEY) === "1";
  } catch {
    return false;
  }
}

export default function SessionsPage() {
  const { st, info, loadHistory } = useSessionFeed(!DEMO);
  const narrow = useMedia(NARROW);
  const [sel, select, clearSel] = useHashSelection();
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
            <a href={`${BASE}${location.search}`} className="sx-home" title="All views (theme gallery)">
              <span className="sx-dot" aria-hidden />
              AgentGlow
            </a>
            <h1>
              Sessions
              {needs > 0 && <em title={`${needs} session(s) need you`}>{needs}</em>}
            </h1>
          </header>
          <div className="sx-bar">
            <button className={`sx-filter${activeOnly ? " on" : ""}`} onClick={toggleFilter} aria-pressed={activeOnly} title="Hide sessions that are ended or idle">
              hide ended / idle{activeOnly && all.length - rows.length > 0 ? ` (${all.length - rows.length})` : ""}
            </button>
            <Conn st={st} />
          </div>
          <SessionList st={st} rows={rows} all={all.length} current={current} narrow={narrow} onPick={select} onShowAll={toggleFilter} />
        </aside>
      )}
      {showThread && (
        <main className="sx-main">
          {current ? (
            <ThreadView key={sessionKey(current.host, current.session_id)} row={current} thread={threadOf(st, current.host, current.session_id)} info={info} st={st} onBack={narrow ? clearSel : null} />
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

function Conn({ st }: { st: SessionsState }) {
  return (
    <span className="sx-conn" data-status={st.status} role="status" title={st.complete ? undefined : "Some updates were missed (server restarted): the list is the server's current snapshot"}>
      <i aria-hidden />
      {STATUS_TEXT[st.status]}
      {st.host ? ` · ${st.host}` : ""}
    </span>
  );
}

function SessionList({ st, rows, all, current, narrow, onPick, onShowAll }: { st: SessionsState; rows: SessionRow[]; all: number; current: SessionRow | null; narrow: boolean; onPick: (id: string) => void; onShowAll: () => void }) {
  const now = Date.now();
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
  return (
    <ul className="sx-list">
      {rows.map((r) => {
        const on = !narrow && current?.session_id === r.session_id && current.host === r.host;
        const t = threadOf(st, r.host, r.session_id);
        const last = t.messages[t.messages.length - 1];
        const preview = r.state === "needs_you" && r.needs ? r.needs : (last?.text ?? r.last_message ?? "");
        return (
          <li key={sessionKey(r.host, r.session_id)} className={`sx-row${on ? " on" : ""}`} data-state={r.state}>
            {r.changedAt > 0 && now - r.changedAt < FLASH_MS * 2 && <span key={r.changedAt} className="sx-glow" aria-hidden />}
            <button onClick={() => onPick(r.session_id)} aria-current={on ? "true" : undefined}>
              <span className="sx-row-top">
                <span className="sx-title">{sessionTitle(r)}</span>
                <span className="sx-since" title={full(r.since)}>
                  {relTime(r.since, now)}
                </span>
              </span>
              <span className="sx-row-mid">
                <Pill state={r.state} />
                <span className="sx-host" title={`host ${r.host}`}>
                  {r.host}
                </span>
                {r.title && r.cwd_name && <span className="sx-cwd">{r.cwd_name}</span>}
              </span>
              {preview && (
                <span className={`sx-preview${r.state === "needs_you" && r.needs ? " is-needs" : ""}`}>
                  {last && last.role === "user" && !(r.state === "needs_you" && r.needs) ? "You: " : ""}
                  {preview.replace(/```[\w+#.-]*|[*_`#>]+/g, "").replace(/\s+/g, " ").trim().slice(0, 220)}
                </span>
              )}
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

function ThreadView({ row, thread, info, st, onBack }: { row: SessionRow; thread: Thread; info: FeedInfo; st: SessionsState; onBack: (() => void) | null }) {
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true); // follow new messages while the reader is at the bottom
  const seen = useRef(0);
  const msgs = thread.messages;
  const now = Date.now();
  const title = sessionTitle(row);
  const lastId = msgs[msgs.length - 1]?.id ?? "";
  const [unread, setUnread] = useState(0);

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

  return (
    <section className="sx-thread" aria-label={`Conversation: ${title}`}>
      <header className="sx-thead">
        {onBack && (
          <button className="sx-back" onClick={onBack} aria-label="Back to sessions">
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden>
              <path d="M10 3L5 8l5 5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            Sessions
          </button>
        )}
        <div className="sx-thead-main">
          <h2 title={title}>{title}</h2>
          <div className="sx-meta">
            <Pill state={row.state} />
            <span title={full(row.since)}>since {relTime(row.since, now) === "now" ? "just now" : `${relTime(row.since, now)} ago`}</span>
            <span className="sx-host">{row.host}</span>
            {row.cwd_name && <span className="sx-cwd">{row.cwd_name}</span>}
          </div>
        </div>
      </header>
      <div className="sx-scroll" ref={scroller} onScroll={onScroll} tabIndex={0} aria-label="Messages">
        <div className="sx-measure">
          <Notices thread={thread} info={info} st={st} />
          {!msgs.length && !thread.hidden && (
            <p className="sx-empty">{thread.loaded ? "No messages kept for this session yet. New prompts and replies show up here as they happen." : "Loading the conversation…"}</p>
          )}
          <ol className="sx-msgs" aria-live="polite" aria-relevant="additions">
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
                        <Markdown text={m.text} />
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
      {unread > 0 && (
        <button className="sx-jump" onClick={toBottom}>
          {unread} new ↓
        </button>
      )}
    </section>
  );
}
