/**
 * Sessions page state: the session feed (docs/SPEC.md "Session feed", backend `sessions.py`) folded into rows and
 * per-session chat threads. Pure and dependency-free (no DOM, no React, no TS-only syntax beyond types: unit-tested
 * from cli/test with Node's type stripping). sessionFeed.ts owns the connection; this module only reduces its messages.
 *
 * Messages: a `sessions` snapshot (the truth: replaces every row), `transition`s (one state change each; one older
 * than the row's `since` is a late replay and only advances the resume id), `resumed` after a `{type: "resume"}`,
 * `message`s (one chat message each: appended to its session's thread, deduplicated by id), `history` (a
 * `GET /v1/sessions/{id}/messages` answer: merged into the thread, which then counts as loaded) and `removed` (the
 * session left the server's list: dismissed, or ended and expired; its row and thread go; one older than the row's
 * `since` is a late replay and only advances the resume id; without `at` it is this viewer's own dismiss).
 */

export const SESSION_STATES = ["working", "done", "needs_you", "failed", "idle", "ended"] as const;
export type SessionState = (typeof SESSION_STATES)[number];

/** One session as the server sends it (sessions.py `session_shape`). */
export type Session = {
  session_id: string;
  host: string;
  title: string | null;
  cwd_name: string | null;
  state: SessionState;
  since: number;
  last_message: string | null;
  needs: string | null;
};

/** One state change (sessions.py `transition_shape`). */
export type Transition = {
  id: string;
  session_id: string;
  host: string;
  title: string | null;
  cwd_name: string | null;
  from: SessionState | null;
  to: SessionState;
  at: number;
  last_message?: string;
  needs?: string;
};

/** One chat message (sessions.py `message_shape`): a user prompt or the assistant's final reply. */
export type ChatMessage = {
  id: string;
  session_id: string;
  host: string;
  role: "user" | "assistant";
  text: string;
  at: number;
};

/** A session's thread as this viewer has it. */
export type Thread = {
  messages: ChatMessage[];
  /** a history answer arrived (else only live messages since the page opened) */
  loaded: boolean;
  /** capture is on, but the server keeps the text from this viewer (no ingest key) */
  hidden: boolean;
};

/** What the server keeps (from a history answer; null: not known yet). */
export type Capture = { prompts: boolean | null; finals: boolean | null };

/** Messages kept per thread (the server keeps the same number per session). */
export const THREAD_MAX = 200;

/** A row: the session plus when this viewer last saw it change (0: never; drives the change highlight). */
export type SessionRow = Session & { changedAt: number };

export type FeedStatus = "connecting" | "live" | "reconnecting" | "denied" | "unavailable";

export type SessionsState = {
  host: string | null;
  rows: Record<string, SessionRow>;
  /** the newest transition id seen: sent as `{type: "resume", after}` (WS) / Last-Event-ID (SSE) after a reconnect */
  lastId: string;
  status: FeedStatus;
  /** false after a resume the server could not fully replay (server restarted, or older than its buffer) */
  complete: boolean;
  /** chat threads by sessionKey */
  threads: Record<string, Thread>;
  /** the newest message id seen live: sent as `messages_after` in a resume */
  lastMsgId: string;
  /** snapshots received: a new one after the first means a reconnect (the open thread re-reads its history) */
  snapshots: number;
  capture: Capture;
};

export type SessionsAction =
  | { type: "message"; msg: unknown; now: number }
  | { type: "status"; status: FeedStatus };

export const initialSessions = (): SessionsState => ({
  host: null,
  rows: {},
  lastId: "",
  status: "connecting",
  complete: true,
  threads: {},
  lastMsgId: "",
  snapshots: 0,
  capture: { prompts: null, finals: null },
});

/** Row key: a hub pooling several machines keys sessions by (host, session_id). */
export const sessionKey = (host: string, sessionId: string) => `${host}\u0000${sessionId}`;

const isState = (s: unknown): s is SessionState => typeof s === "string" && (SESSION_STATES as readonly string[]).includes(s);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

function toSession(o: unknown): Session | null {
  if (!o || typeof o !== "object") return null;
  const s = o as Record<string, unknown>;
  if (typeof s.session_id !== "string" || !isState(s.state)) return null;
  return {
    session_id: s.session_id,
    host: str(s.host) ?? "",
    title: str(s.title),
    cwd_name: str(s.cwd_name),
    state: s.state,
    since: typeof s.since === "number" ? s.since : 0,
    last_message: str(s.last_message),
    needs: s.state === "needs_you" ? str(s.needs) : null,
  };
}

function snapshot(st: SessionsState, msg: Record<string, unknown>, now: number): SessionsState {
  const list = Array.isArray(msg.sessions) ? msg.sessions : [];
  const host = str(msg.host);
  const rows: Record<string, SessionRow> = {};
  const first = st.host === null && !Object.keys(st.rows).length; // the first snapshot does not flash every row
  for (const o of list) {
    const s = toSession(o);
    if (!s) continue;
    if (!s.host) s.host = host ?? "";
    const k = sessionKey(s.host, s.session_id);
    const old = st.rows[k];
    const changed = !old || old.state !== s.state || old.since !== s.since || old.last_message !== s.last_message;
    rows[k] = { ...s, changedAt: first ? 0 : changed ? now : old.changedAt };
  }
  // threads of sessions the server dropped go with them
  const threads: Record<string, Thread> = {};
  for (const k of Object.keys(st.threads)) if (rows[k]) threads[k] = st.threads[k];
  return { ...st, host, rows, threads, snapshots: st.snapshots + 1 };
}

/** "<epoch>-m<seq>" -> seq (0 when not a message id) */
export const messageSeq = (id: string) => {
  const m = /-m(\d+)$/.exec(id);
  return m ? Number(m[1]) : 0;
};

function toMessage(o: unknown, host: string): ChatMessage | null {
  if (!o || typeof o !== "object") return null;
  const m = o as Record<string, unknown>;
  if (typeof m.id !== "string" || typeof m.session_id !== "string" || typeof m.text !== "string") return null;
  if (m.role !== "user" && m.role !== "assistant") return null;
  return { id: m.id, session_id: m.session_id, host: str(m.host) ?? host, role: m.role, text: m.text, at: typeof m.at === "number" ? m.at : 0 };
}

const byTime = (a: ChatMessage, b: ChatMessage) => a.at - b.at || messageSeq(a.id) - messageSeq(b.id);

/** Thread `old` plus `add`, deduplicated by id, oldest first, at most THREAD_MAX. */
export function mergeMessages(old: ChatMessage[], add: ChatMessage[]): ChatMessage[] {
  if (!add.length) return old;
  const seen = new Set(old.map((m) => m.id));
  const fresh = add.filter((m) => !seen.has(m.id) && (seen.add(m.id), true));
  if (!fresh.length) return old;
  const last = old[old.length - 1];
  const all = last && fresh.every((m) => byTime(last, m) <= 0) ? [...old, ...fresh] : [...old, ...fresh].sort(byTime);
  return all.length > THREAD_MAX ? all.slice(all.length - THREAD_MAX) : all;
}

const emptyThread = (): Thread => ({ messages: [], loaded: false, hidden: false });

function message(st: SessionsState, o: Record<string, unknown>): SessionsState {
  const m = toMessage(o, st.host ?? "");
  if (!m) return st;
  const k = sessionKey(m.host, m.session_id);
  const t = st.threads[k] ?? emptyThread();
  const messages = mergeMessages(t.messages, [m]);
  return { ...st, lastMsgId: m.id, threads: messages === t.messages ? st.threads : { ...st.threads, [k]: { ...t, messages } } };
}

function history(st: SessionsState, o: Record<string, unknown>): SessionsState {
  if (typeof o.session_id !== "string") return st;
  const host = str(o.host) ?? st.host ?? "";
  const list = (Array.isArray(o.messages) ? o.messages : []).map((x) => toMessage(x, host)).filter((x): x is ChatMessage => !!x);
  const k = sessionKey(host, o.session_id);
  const t = st.threads[k] ?? emptyThread();
  const cap = o.capture && typeof o.capture === "object" ? (o.capture as Record<string, unknown>) : null;
  const capture = cap ? { prompts: cap.prompts === true, finals: cap.finals === true } : st.capture;
  return { ...st, capture, threads: { ...st.threads, [k]: { messages: mergeMessages(t.messages, list), loaded: true, hidden: o.hidden === true } } };
}

/** The thread of a session ("empty, not loaded" when none yet). */
export const threadOf = (st: SessionsState, host: string, sessionId: string): Thread => st.threads[sessionKey(host, sessionId)] ?? emptyThread();

function removed(st: SessionsState, t: Record<string, unknown>): SessionsState {
  if (typeof t.session_id !== "string") return st;
  const id = str(t.id) ?? st.lastId;
  const k = sessionKey(str(t.host) ?? st.host ?? "", t.session_id);
  const old = st.rows[k];
  if (!old || (typeof t.at === "number" && t.at < old.since)) return id === st.lastId ? st : { ...st, lastId: id }; // gone, or listed again since
  const rows = { ...st.rows };
  delete rows[k];
  const threads = { ...st.threads };
  delete threads[k];
  return { ...st, lastId: id, rows, threads };
}

function transition(st: SessionsState, t: Record<string, unknown>, now: number): SessionsState {
  if (typeof t.session_id !== "string" || !isState(t.to)) return st;
  const id = str(t.id) ?? st.lastId;
  const host = str(t.host) ?? st.host ?? "";
  const k = sessionKey(host, t.session_id);
  const old = st.rows[k];
  const at = typeof t.at === "number" ? t.at : now;
  if (old && at < old.since) return { ...st, lastId: id }; // a replay the snapshot already covers
  const to = t.to;
  const row: SessionRow = {
    session_id: t.session_id,
    host,
    title: str(t.title) ?? old?.title ?? null,
    cwd_name: str(t.cwd_name) ?? old?.cwd_name ?? null,
    state: to,
    since: at,
    // the reply arrives with done / failed; any other move keeps the previous one
    last_message: str(t.last_message) ?? old?.last_message ?? null,
    needs: to === "needs_you" ? (str(t.needs) ?? "needs your input") : null,
    changedAt: now,
  };
  return { ...st, lastId: id, rows: { ...st.rows, [k]: row } };
}

export function sessionsReducer(st: SessionsState, a: SessionsAction): SessionsState {
  if (a.type === "status") return st.status === a.status ? st : { ...st, status: a.status };
  const m = a.msg;
  if (!m || typeof m !== "object") return st;
  const msg = m as Record<string, unknown>;
  switch (msg.type) {
    case "sessions":
      return { ...snapshot(st, msg, a.now), status: "live" };
    case "transition":
      return transition(st, msg, a.now);
    case "removed":
      return removed(st, msg);
    case "resumed":
      return { ...st, complete: msg.complete !== false };
    case "message":
      return message(st, msg);
    case "history":
      return history(st, msg);
    default:
      return st; // error / unknown: the panel keeps what it has
  }
}

/** needs_you first, then working, then the most recent change. */
const RANK: Record<SessionState, number> = { needs_you: 0, working: 1, failed: 2, done: 2, idle: 2, ended: 2 };

export function sortSessions<T extends Session>(rows: Iterable<T>): T[] {
  return [...rows].sort((a, b) => RANK[a.state] - RANK[b.state] || b.since - a.since || a.session_id.localeCompare(b.session_id));
}

/** The rows the panel lists: sorted, and without ended / idle sessions when `activeOnly`. */
export function visibleSessions<T extends Session>(rows: Iterable<T>, activeOnly: boolean): T[] {
  const all = sortSessions(rows);
  return activeOnly ? all.filter((s) => s.state !== "ended" && s.state !== "idle") : all;
}

export const STATE_LABEL: Record<SessionState, string> = {
  working: "working",
  done: "done",
  needs_you: "needs you",
  failed: "failed",
  idle: "idle",
  ended: "ended",
};

/** The row title: the session title, else the working directory's name, else a short id. */
export const sessionTitle = (s: Pick<Session, "title" | "cwd_name" | "session_id">) => s.title || s.cwd_name || `session ${s.session_id.slice(0, 8)}`;

/** Keys (sessionKey) of the rows whose title another listed row also shows: they get a short session id. */
export function duplicateTitles<T extends Session>(rows: Iterable<T>): Set<string> {
  const by = new Map<string, string[]>();
  for (const r of rows) {
    const t = sessionTitle(r);
    by.set(t, [...(by.get(t) ?? []), sessionKey(r.host, r.session_id)]);
  }
  return new Set([...by.values()].filter((ks) => ks.length > 1).flat());
}

/** The short session id shown next to a duplicate title. */
export const shortId = (sessionId: string) => sessionId.slice(0, 8);

/** "now", "12s", "4m", "3h", "2d" since `t` (epoch ms). */
export function relTime(t: number, now: number): string {
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 5) return "now";
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/** WebSocket URL of the feed for an agentglow server base ("" = this page's origin). */
export function feedWsUrl(source: string, loc: { protocol: string; host: string }): string {
  if (!source) return `${loc.protocol === "https:" ? "wss:" : "ws:"}//${loc.host}/v1/ws`;
  return `${source.replace(/^http(s?):/i, (_m, s: string) => `ws${s}:`)}/v1/ws`;
}
