/**
 * HUD "Sessions" tab: one row per Claude Code session from the session feed (docs/SPEC.md "Session feed").
 *
 * Transport: the WebSocket `/v1/ws` (snapshot, then transitions; `{type: "resume", after}` after a reconnect). A browser
 * WebSocket cannot send headers, so a viewer with a token / scope / run (sent as headers, never in a URL) reads the same
 * feed over HTTP instead: `GET /v1/sessions` (snapshot) + `GET /v1/sessions/stream` (SSE, resumed with Last-Event-ID).
 * State lives in the pure reducer of sessions.ts (unit-tested); this file is the connection and the list.
 */
import { useEffect, useReducer, useState } from "react";
import { useSceneConfig } from "./config";
import { focusHit } from "./search";
import { createSseParser } from "./sse";
import { authHeaders } from "./useSceneSetup";
import { world } from "./world";
import { feedWsUrl, initialSessions, sessionKey, relTime, sessionsReducer, sessionTitle, STATE_LABEL, visibleSessions, type FeedStatus, type SessionRow, type SessionsState } from "./sessions";

/** what /live/health says about final capture (null: unknown yet) */
export type FeedInfo = { finals: boolean | null; ingestAuth: boolean };

const FLASH_MS = 1600;
const FILTER_KEY = "agentglow.hud.sessions.activeOnly";

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((res) => {
    const t = window.setTimeout(res, ms);
    signal.addEventListener("abort", () => (window.clearTimeout(t), res()), { once: true });
  });
const backoff = (n: number) => Math.min(1000 * 2 ** n, 15_000) * (0.75 + Math.random() * 0.5);

/** The live session feed for this scene's server and viewer (`enabled` false: no connection, e.g. the simulator). */
export function useSessionFeed(enabled: boolean): [SessionsState, FeedInfo] {
  const { source, scope, run, token } = useSceneConfig();
  const [st, dispatch] = useReducer(sessionsReducer, undefined, initialSessions);
  const [info, setInfo] = useState<FeedInfo>({ finals: null, ingestAuth: false });

  useEffect(() => {
    if (!enabled) return;
    const ctl = new AbortController();
    const { signal } = ctl;
    const headers = authHeaders({ scope, run, token });
    const now = () => Date.now();
    const deliver = (msg: unknown) => {
      const m = msg as { type?: string; id?: string };
      if (m && m.type === "transition" && typeof m.id === "string") lastId = m.id;
      dispatch({ type: "message", msg, now: now() });
    };
    const setStatus = (status: FeedStatus) => dispatch({ type: "status", status });
    let lastId = "";

    fetch(`${source}/live/health`, { headers, signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((h) => h && setInfo({ finals: h.finals === true, ingestAuth: h.ingest_auth === true }))
      .catch(() => undefined);

    // WebSocket: no headers needed (dev viewers without a filter)
    const viaWs = async () => {
      let fails = 0;
      while (!signal.aborted) {
        const code = await new Promise<number>((res) => {
          let opened = false;
          let resumed = false;
          const ws = new WebSocket(feedWsUrl(source, location));
          const stop = () => ws.close(1000);
          signal.addEventListener("abort", stop, { once: true });
          ws.onopen = () => {
            opened = true;
            fails = 0;
          };
          ws.onmessage = (e) => {
            let msg: unknown;
            try {
              msg = JSON.parse(String(e.data));
            } catch {
              return;
            }
            const from = lastId;
            deliver(msg);
            // a reconnect: the snapshot is the truth, then ask for the transitions missed meanwhile
            if ((msg as { type?: string }).type === "sessions" && from && !resumed) {
              resumed = true;
              ws.send(JSON.stringify({ type: "resume", after: from }));
            }
          };
          ws.onclose = (e) => {
            signal.removeEventListener("abort", stop);
            res(opened ? e.code : -1);
          };
        });
        if (signal.aborted) return;
        if (code === 1008) return setStatus("denied");
        if (code === -1) fails++;
        setStatus(code === -1 ? "unavailable" : "reconnecting");
        await wait(backoff(fails), signal);
      }
    };

    // HTTP: snapshot + SSE stream, both with the viewer's headers
    const viaHttp = async () => {
      let fails = 0;
      while (!signal.aborted) {
        const sse = createSseParser((d) => {
          try {
            deliver({ type: "transition", ...JSON.parse(d) });
          } catch {
            /* not JSON: skip */
          }
        }, lastId);
        try {
          const h: Record<string, string> = { ...headers, accept: "text/event-stream" };
          if (lastId) h["last-event-id"] = lastId;
          const r = await fetch(`${source}/v1/sessions/stream`, { headers: h, cache: "no-store", signal });
          if (r.status === 401 || r.status === 403) return setStatus("denied");
          if (!r.ok || !r.body) throw new Error(`stream ${r.status}`);
          // the stream is open: now the snapshot (a transition racing it is ordered by `since` in the reducer)
          const s = await fetch(`${source}/v1/sessions`, { headers, cache: "no-store", signal });
          if (s.ok) deliver({ type: "sessions", ...(await s.json()) });
          fails = 0;
          const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            sse.feed(value);
          }
          setStatus("reconnecting");
        } catch {
          if (signal.aborted) return;
          fails++;
          setStatus("unavailable");
        }
        await wait(backoff(fails), signal);
      }
    };

    setStatus("connecting");
    void (Object.keys(headers).length || typeof WebSocket === "undefined" ? viaHttp() : viaWs());
    return () => ctl.abort();
  }, [enabled, source, scope, run, token]);

  return [st, info];
}

/** The newest drawn agent of a session (its Claude Code runs are `<session_id>:<n>`), to fly the camera to it. */
function sessionAgent(sessionId: string): string | null {
  let runId: string | null = null;
  for (const r of world.runs.values()) if (r.id.startsWith(`${sessionId}:`)) runId = r.id; // insertion order: newest last
  if (!runId) return null;
  let any: string | null = null;
  for (const i of world.instances.values()) {
    if (i.run !== runId || i.exitAt) continue;
    if (!i.parent) return i.id;
    any ??= i.id;
  }
  return any;
}

const clock = (t: number) => new Date(t).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });

const STATUS_TEXT: Record<FeedStatus, string> = {
  connecting: "connecting",
  live: "live",
  reconnecting: "reconnecting",
  denied: "not authorized",
  unavailable: "feed unreachable",
};

function loadFilter(): boolean {
  try {
    return localStorage.getItem(FILTER_KEY) === "1";
  } catch {
    return false;
  }
}

export function SessionPanel({ st, info }: { st: SessionsState; info: FeedInfo }) {
  const [activeOnly, setActiveOnly] = useState(loadFilter);
  const [open, setOpen] = useState<string | null>(null);
  const [, tick] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => tick((x) => x + 1), 5000); // relative times
    return () => clearInterval(t);
  }, []);
  const toggleFilter = () => {
    setActiveOnly((v) => {
      try {
        localStorage.setItem(FILTER_KEY, v ? "0" : "1");
      } catch {
        /* storage blocked */
      }
      return !v;
    });
  };
  const now = Date.now();
  const all = Object.values(st.rows);
  const rows = visibleSessions(all, activeOnly);
  const hiddenN = all.length - rows.length;
  const anyMessage = all.some((r) => r.last_message);
  // why last messages are missing: capture off on the server, or kept from viewers without the ingest key
  const hint = anyMessage || !all.length ? null : info.finals === false ? "off" : info.finals && info.ingestAuth ? "key" : null;

  return (
    <div className="ss-panel">
      <div className="ss-bar">
        <button className={`ss-filter${activeOnly ? " on" : ""}`} onClick={toggleFilter} aria-pressed={activeOnly} title="Hide sessions that are ended or idle">
          hide ended / idle{activeOnly && hiddenN > 0 ? ` (${hiddenN})` : ""}
        </button>
        <span className="ss-conn" data-status={st.status} role="status" title={st.complete ? undefined : "Some transitions were missed (server restarted): the list is the server's current snapshot"}>
          <i />
          {STATUS_TEXT[st.status]}
          {st.host ? ` · ${st.host}` : ""}
        </span>
      </div>
      {hint === "off" && (
        <p className="ss-hint">
          <b>capture off</b> · last messages are not kept. Start the server with <code>AGENTGLOW_CAPTURE_FINALS=1</code> to see each session's last reply.
        </p>
      )}
      {hint === "key" && (
        <p className="ss-hint">
          <b>last messages hidden</b> · the server only shows them to callers with the ingest key.
        </p>
      )}
      {st.status === "denied" ? (
        <p className="hs-empty">The server refused this viewer (bad or missing token): no session list.</p>
      ) : !all.length ? (
        <p className="hs-empty">{st.status === "live" ? "No Claude Code sessions yet. They appear here from the Claude Code hooks (POST /v1/claude-code)." : st.status === "unavailable" ? "The session feed is not reachable on this server (needs /v1/ws or /v1/sessions). Retrying." : "Waiting for the session feed…"}</p>
      ) : !rows.length ? (
        <p className="hs-empty">Every session is ended or idle. <button className="ap-link" onClick={toggleFilter}>Show them</button></p>
      ) : (
        <ul className="ss-list">
          {rows.map((r) => {
            const k = sessionKey(r.host, r.session_id);
            return <SessionItem key={k} r={r} now={now} open={open === k} onToggle={() => setOpen((o) => (o === k ? null : k))} capture={info.finals !== false} />;
          })}
        </ul>
      )}
    </div>
  );
}

function SessionItem({ r, now, open, onToggle, capture }: { r: SessionRow; now: number; open: boolean; onToggle: () => void; capture: boolean }) {
  const title = sessionTitle(r);
  const agent = open ? sessionAgent(r.session_id) : null;
  const detailId = `ss-d-${r.host}-${r.session_id}`.replace(/[^A-Za-z0-9_-]/g, "_");
  return (
    <li className={`ss-row${open ? " is-open" : ""}`} data-state={r.state}>
      {r.changedAt > 0 && now - r.changedAt < FLASH_MS * 2 && <span key={r.changedAt} className="ss-glow" aria-hidden />}
      <button className="ss-main" onClick={onToggle} aria-expanded={open} aria-controls={detailId}>
        <span className="ss-top">
          <span className="ss-title" title={title}>
            {title}
          </span>
          <span className="ss-host" title={`host ${r.host}`}>
            {r.host}
          </span>
        </span>
        <span className="ss-mid">
          <span className="ss-pill" data-state={r.state}>
            <i />
            {STATE_LABEL[r.state]}
          </span>
          <span className="ss-since" title={clock(r.since)}>
            {relTime(r.since, now)}
          </span>
          {r.title && r.cwd_name && <span className="ss-cwd">{r.cwd_name}</span>}
        </span>
        {r.state === "needs_you" && r.needs && <span className="ss-needs">{r.needs}</span>}
        {r.last_message && <span className="ss-msg">{r.last_message}</span>}
      </button>
      {open && (
        <div className="ss-detail" id={detailId}>
          {r.last_message ? <p className="ss-full">{r.last_message}</p> : <p className="ss-full is-off">{capture ? "No reply yet." : "Last messages are not captured (AGENTGLOW_CAPTURE_FINALS is off)."}</p>}
          <dl>
            <dt>{STATE_LABEL[r.state]} since</dt>
            <dd>
              {clock(r.since)} ({relTime(r.since, now)} ago)
            </dd>
            {r.changedAt > 0 && (
              <>
                <dt>seen change</dt>
                <dd>{clock(r.changedAt)}</dd>
              </>
            )}
            {r.cwd_name && (
              <>
                <dt>folder</dt>
                <dd>{r.cwd_name}</dd>
              </>
            )}
            <dt>host</dt>
            <dd>{r.host}</dd>
            <dt>session</dt>
            <dd className="ss-id">{r.session_id}</dd>
          </dl>
          {agent && (
            <button className="ss-focus" onClick={() => focusHit({ kind: "agent", id: agent, label: title, sub: "" })}>
              Show in scene
            </button>
          )}
        </div>
      )}
    </li>
  );
}
